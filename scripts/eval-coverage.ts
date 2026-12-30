#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildSourceInventory, type ReferenceAnnotation } from '../src/coverage/inventory.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	parseTransformationMarkdown,
	persistReconciliationPages,
	type SourceInventoryInput,
	type SourceRegionInput,
} from '../src/coverage/matcher.ts';
import {
	auditInventoryAgainstReferences,
	benchmarkCoverageOverhead,
	type ControlEvaluationInput,
	type CoverageQualificationReport,
	collectQualificationEnvironment,
	evaluateInjectedFailureScenarios,
	formatQualificationReport,
	type InjectedFailureCase,
	measureDirectoryBytes,
	measureFalseAlarmRates,
	type OverheadBenchmarkReport,
	type QualificationSourceRevision,
	verifyEnforcementEnabled,
	verifyRenderBuffersBounded,
} from '../src/coverage/metrics.ts';
import { verifyPackagedEpub } from '../src/coverage/packaging.ts';
import { COVERAGE_VERIFIER_VERSION, ENGINE_CAPABILITIES } from '../src/coverage/provenance.ts';
import { coordinateLocalRecovery } from '../src/coverage/recovery.ts';
import { fingerprint, initializeCoverage, writeSourceInventory } from '../src/coverage/store.ts';
import { reconcileAndVerifyCheckpoints } from '../src/coverage/verifiers.ts';
import { buildEpubFromWorkspace } from '../src/epub/builder.ts';
import { writeBookManifest, writePageFile } from '../src/markdown/page-serializer.ts';
import type { PageDocument } from '../src/types/domain.ts';
import { type Block, type Sample, scenarios } from '../test/fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../test/fixtures/coverage/checkpoints.ts';
import { generateNotesPdf } from '../test/fixtures/coverage/generate.ts';
import {
	type Book,
	reference,
	relationships,
	type Source,
} from '../test/fixtures/coverage/reference.ts';

const ROOT = resolve(import.meta.dirname, '..');
const FIXTURES_DIR = resolve(ROOT, 'test/fixtures/coverage');

function readPackageVersion(): string {
	const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
		version?: string;
	};
	return pkg.version ?? '0.1.0';
}

export function collectSourceRevision(root = ROOT): QualificationSourceRevision {
	const gitEnvironment = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
	);
	const runGit = (...args: string[]) =>
		execFileSync('/usr/bin/git', args, {
			cwd: root,
			env: gitEnvironment,
			maxBuffer: 64 * 1024 * 1024,
		});
	const headSha = runGit('rev-parse', 'HEAD').toString('utf8').trim();
	const status = runGit('status', '--porcelain', '--untracked-files=all').toString('utf8');
	const trackedDiff = runGit('diff', '--binary', 'HEAD', '--');
	const untrackedPaths = runGit('ls-files', '--others', '--exclude-standard', '-z')
		.toString('utf8')
		.split('\0')
		.filter(Boolean)
		.sort(
			(left, right) =>
				left.localeCompare(right, 'en') || (left < right ? -1 : Number(left > right)),
		);
	const hash = createHash('sha256').update(trackedDiff);
	for (const path of untrackedPaths) {
		const absolutePath = resolve(root, path);
		const isSymlink = lstatSync(absolutePath).isSymbolicLink();
		hash
			.update('\0')
			.update(path)
			.update('\0')
			.update(isSymlink ? 'symlink\0' : 'file\0')
			.update(
				isSymlink ? readlinkSync(absolutePath, { encoding: 'buffer' }) : readFileSync(absolutePath),
			)
			.update('\0');
	}
	return {
		headSha,
		workingTreeStatus: status.trim().length > 0 ? 'dirty' : 'clean',
		workingTreeSha256: hash.digest('hex'),
	};
}

export function writeQualificationReport(
	report: CoverageQualificationReport,
	outputPath: string,
): string {
	const absolutePath = resolve(outputPath);
	mkdirSync(dirname(absolutePath), { recursive: true });
	writeFileSync(absolutePath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
	return absolutePath;
}

export function annotationsForBook(book: Book): {
	annotations: ReferenceAnnotation[];
	excludedNoiseCount: number;
} {
	const refs: Record<string, Source> = reference();
	const annotations: ReferenceAnnotation[] = [];
	let excludedNoiseCount = 0;
	for (const [id, src] of Object.entries(refs)) {
		if (src.book !== book) continue;
		if (src.exclude) {
			excludedNoiseCount += 1;
		}
		annotations.push({ id, page: src.page, kind: src.kind, bbox: src.bbox });
	}
	return { annotations, excludedNoiseCount };
}

export function fixtureSourceInventory(book: Book): SourceInventoryInput {
	const refs: Record<string, Source> = reference();
	const regions: SourceRegionInput[] = [];
	const pages = new Set<number>();
	const perPageOrder = new Map<number, number>();

	for (const [id, src] of Object.entries(refs)) {
		if (src.book !== book) continue;
		pages.add(src.page);
		const order = perPageOrder.get(src.page) ?? 0;
		perPageOrder.set(src.page, order + 1);
		const rels = relationships
			.filter(([from]) => from === id)
			.flatMap(([, relation, to]) => {
				const target = refs[to];
				return target ? [{ relation, targetPage: target.page, targetRegionId: to }] : [];
			});
		regions.push({
			id,
			page: src.page,
			order,
			kind: src.kind,
			bbox: src.bbox,
			lines: src.lines.map(text => ({ nativeText: text })),
			...(src.marks ? { marks: src.marks } : {}),
			relationships: rels,
			...(src.exclude ? { excluded: { reason: src.exclude } } : {}),
		});
	}

	return { selectedPages: [...pages].sort((a, b) => a - b), regions };
}

function sourceInventoryFromDocument(
	document: Awaited<ReturnType<typeof buildSourceInventory>>,
): SourceInventoryInput {
	const pageFailures = document.pages.flatMap(page =>
		page.status === 'error' ? [{ page: page.page, reason: page.error }] : [],
	);
	return {
		selectedPages: document.selectedPages,
		regions: document.pages.flatMap(page =>
			page.status === 'ok'
				? page.regions.map(region => ({
						id: region.id,
						page: region.page,
						order: region.order,
						kind: region.kind,
						bbox: region.bbox,
						column: region.column,
						lines: region.lines.map(line => ({
							bbox: line.bbox,
							...(line.nativeText !== undefined ? { nativeText: line.nativeText } : {}),
							...(line.leadingSpaces !== undefined ? { leadingSpaces: line.leadingSpaces } : {}),
							...(line.fontSize !== undefined ? { fontSize: line.fontSize } : {}),
						})),
						marks: region.marks.map(mark => ({ kind: mark.kind, bbox: mark.bbox })),
						relationships: region.relationships.map(relationship => ({
							relation: relationship.relation,
							targetPage: relationship.targetPage,
							targetRegionId: relationship.targetRegionId,
						})),
						ambiguous: region.ambiguous,
					}))
				: [],
		),
		...(pageFailures.length > 0 ? { pageFailures } : {}),
	};
}

export function extractionInputFromSample(sample: Sample): CheckpointInput {
	const refs: Record<string, Source> = reference();
	const items: CheckpointOutputItem[] = sample.blocks.map((block: Block, index: number) => ({
		location: `blocks#block-${index}`,
		page: block.page,
		order: index,
		kind: block.kind,
		bbox: block.bbox,
		bboxMeasured: true,
		lines: block.lines,
		text: block.lines.join('\n'),
		...(block.continues ? { continuesFromPrev: true } : {}),
		...(block.marks ? { marks: block.marks } : {}),
		...(block.kind === 'figure'
			? {
					asset: {
						src: 'path.svg',
						present: sample.asset !== undefined,
						...(sample.asset !== undefined ? { svgContent: sample.asset } : {}),
					},
				}
			: {}),
	}));

	const exclusions = sample.exclusions.map(ex => {
		const target = refs[ex.id];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return { items, exclusions };
}

export function transformationInputFromRun(
	run: Awaited<ReturnType<typeof controlRun>>,
): CheckpointInput {
	const refs: Record<string, Source> = reference();
	const exclusions = run.transformation.exclusions.map(ex => {
		const target = refs[ex.id];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return parseTransformationMarkdown(run.transformation.markdown, {
		exclusions,
		...(run.transformation.asset !== undefined
			? { assets: { 'path.svg': { present: true, svgContent: run.transformation.asset } } }
			: { assets: { 'path.svg': { present: false } } }),
	});
}

export function exclusionsFromSample(sample: Sample): NonNullable<CheckpointInput['exclusions']> {
	const refs: Record<string, Source> = reference();
	return sample.exclusions.map(ex => {
		const target = refs[ex.id];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});
}

export async function runOfflineQualification(options?: {
	iterations?: number;
	warmupIterations?: number;
}): Promise<CoverageQualificationReport> {
	const sourceRevision = collectSourceRevision(ROOT);
	const env = collectQualificationEnvironment({
		pdf2epubVersion: readPackageVersion(),
		modelVersions: {
			mode: 'deterministic-offline-no-weights',
			fixtures: 'notes.pdf + signals.pdf',
		},
	});

	// 1) Mandatory enforcement check
	const enforcement = await verifyEnforcementEnabled();

	// 2) Independent inventory audit against hand-authored PDF annotations
	const notesMeta = annotationsForBook('notes');
	const signalsMeta = annotationsForBook('signals');
	const inventoryAudit = await auditInventoryAgainstReferences([
		{
			book: 'notes',
			pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
			annotations: notesMeta.annotations,
			excludedNoiseCount: notesMeta.excludedNoiseCount,
		},
		{
			book: 'signals',
			pdfPath: resolve(FIXTURES_DIR, 'signals.pdf'),
			annotations: signalsMeta.annotations,
			excludedNoiseCount: signalsMeta.excludedNoiseCount,
		},
	]);

	// 3) All 35 injected critical failure scenarios (location + earliest checkpoint)
	const cases: InjectedFailureCase[] = [];
	for (const sc of scenarios) {
		const run = await exercise(sc);
		cases.push({
			fault: sc.fault,
			book: sc.book,
			checkpoint: sc.checkpoint,
			inventory: fixtureSourceInventory(sc.book),
			extraction: extractionInputFromSample(run.extraction),
			transformation: transformationInputFromRun(run),
			packagingEpub: run.packaging,
			packagingExclusions: exclusionsFromSample(run.extraction),
			expected: {
				page: sc.expected.page,
				region: sc.expected.region,
				category: sc.expected.category,
				...('output' in sc.expected && sc.expected.output
					? { outputText: sc.expected.output.text }
					: {}),
			},
		});
	}
	const injectedFailures = await evaluateInjectedFailureScenarios(cases);

	// 4) Per-kind false alarms + zero unnecessary human intervention on supported controls
	const controlVariants = ['notes', 'reflowed-notes', 'signals'] as const;
	const controls: ControlEvaluationInput[] = [];
	for (const variant of controlVariants) {
		const book: Book = variant === 'signals' ? 'signals' : 'notes';
		const run = await controlRun(variant);
		controls.push({
			name: variant,
			inventory: fixtureSourceInventory(book),
			extraction: extractionInputFromSample(run.extraction),
			transformation: transformationInputFromRun(run),
			packagingEpub: run.packaging,
			packagingExclusions: exclusionsFromSample(run.extraction),
		});
	}
	const falseAlarms = await measureFalseAlarmRates(controls);

	// 5) Render buffer bound proof (page-by-page cap vs unbounded full-book renders)
	const renderBufferBound = await verifyRenderBuffersBounded({
		pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
		maxBufferBytes: 2 * 1024 * 1024,
		simulatedWidth: 800,
		simulatedHeight: 1000,
	});

	// 6) Resource overhead comparison: identical `notes.pdf` workspace conversion/build (verification OFF vs ON)
	const notesControl = await controlRun('notes');
	const notesInv = fixtureSourceInventory('notes');
	const deleteFormulaScenario = scenarios.find(
		s => s.fault === 'delete-formula' && s.checkpoint === 'transformation',
	);
	const brokenRun = deleteFormulaScenario ? await exercise(deleteFormulaScenario) : notesControl;
	const brokenTrans = transformationInputFromRun(brokenRun);

	const measureScratchDiskBytes = (dir: string): number => {
		if (!existsSync(dir)) return 0;
		const persistentTopLevel = new Set([
			'book.json',
			'pages',
			'out.epub',
			'coverage',
			'.coverage-enabled',
		]);
		let total = 0;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (persistentTopLevel.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) total += measureDirectoryBytes(full);
			else if (entry.isFile()) total += statSync(full).size;
		}
		return total;
	};

	const benchDir = mkdtempSync(join(tmpdir(), 'pdf2epub-overhead-bench-'));
	const notesBenchmarkPdfPath = join(benchDir, 'notes-50.pdf');
	writeFileSync(notesBenchmarkPdfPath, generateNotesPdf(50));
	const notesBenchmarkPdfBytes = statSync(notesBenchmarkPdfPath).size;
	let overhead: OverheadBenchmarkReport;
	let finalBenchmarkEpubPath = '';
	let finalBenchmarkInventory = notesInv;
	let inventoryPagesPerRun = 0;
	let persistedCoveragePagesPerRun = 0;
	let packageVerifiedPagesPerRun = 0;
	let relationshipsPerRun = 0;
	let verifiedRegionsPerRun = 0;
	try {
		const mkConf = () => ({
			composite: 0.99,
			ocr: 0.99,
			dictionary: 0.99,
			garble: 0.99,
			flagged: false,
			reasons: [] as string[],
		});
		const mkBlock = (
			id: string,
			kind: 'heading' | 'paragraph' | 'code' | 'table',
			text: string,
			bbox: { x: number; y: number; width: number; height: number },
		) => ({
			id,
			kind,
			...(kind === 'heading' ? { headingLevel: 1 } : {}),
			text,
			bbox,
			confidence: mkConf(),
		});

		const refById = reference();
		const pageTemplates: PageDocument[] = [
			{
				frontmatter: {
					page: 1,
					status: 'reviewed',
					confidence: 0.99,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					mkBlock('p1-b1', 'heading', refById.title.lines.join('\n'), refById.title.bbox),
					mkBlock('p1-b2', 'paragraph', refById.left.lines.join('\n'), refById.left.bbox),
					mkBlock('p1-b3', 'paragraph', refById.right.lines.join('\n'), refById.right.bbox),
					mkBlock('p1-b4', 'paragraph', refById.first.lines.join('\n'), refById.first.bbox),
					mkBlock('p1-b5', 'paragraph', refById.second.lines.join('\n'), refById.second.bbox),
					mkBlock(
						'p1-b6',
						'paragraph',
						`---\n\n${refById.note.lines.join('\n')}`,
						refById.note.bbox,
					),
					mkBlock('p1-b7', 'paragraph', refById.footer.lines.join('\n'), refById.footer.bbox),
				],
			},
			{
				frontmatter: {
					page: 2,
					status: 'reviewed',
					confidence: 0.99,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					mkBlock(
						'p2-b1',
						'table',
						'<table><tr><td>Tide</td><td>Limit</td></tr><tr><td>Low</td><td></td></tr><tr><td>High</td><td><u>4</u></td></tr></table>',
						refById.grid.bbox,
					),
					mkBlock('p2-b2', 'paragraph', refById.formula.lines.join('\n'), refById.formula.bbox),
				],
			},
			{
				frontmatter: {
					page: 3,
					status: 'reviewed',
					confidence: 0.99,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
					codeContinuesToNext: true,
				},
				blocks: [mkBlock('p3-b1', 'code', refById.start.lines.join('\n'), refById.start.bbox)],
			},
			{
				frontmatter: {
					page: 4,
					status: 'reviewed',
					confidence: 0.99,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
					codeContinuesFromPrev: true,
					codeContinuesToNext: true,
					codeContinuationUsesSourceIndentation: true,
				},
				blocks: [mkBlock('p4-b1', 'code', refById.middle.lines.join('\n'), refById.middle.bbox)],
			},
			{
				frontmatter: {
					page: 5,
					status: 'reviewed',
					confidence: 0.99,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
					codeContinuesFromPrev: true,
					codeContinuationUsesSourceIndentation: true,
				},
				blocks: [mkBlock('p5-b1', 'code', refById.end.lines.join('\n'), refById.end.bbox)],
			},
		];
		const benchPages: PageDocument[] = Array.from({ length: 50 }, (_, index) => {
			const template = pageTemplates[index % pageTemplates.length];
			if (!template) throw new Error('Missing notes workspace page template');
			const pageNumber = index + 1;
			const section = String(pageNumber).padStart(3, '0');
			return {
				frontmatter: { ...template.frontmatter, page: pageNumber },
				blocks: [
					mkBlock(`p${pageNumber}-section`, 'heading', `Section ${section}`, {
						x: 0.06,
						y: 0.035,
						width: 0.6,
						height: 0.04,
					}),
					...template.blocks.map((block, blockIndex) =>
						mkBlock(`p${pageNumber}-b${blockIndex + 1}`, block.kind, block.text, block.bbox),
					),
				],
			};
		});

		const benchMarkdown = benchPages
			.flatMap(p => p.blocks.map(b => (b.kind === 'code' ? `\`\`\`\n${b.text}\n\`\`\`` : b.text)))
			.join('\n\n')
			.replaceAll('\n```\n\n```\n', '\n');
		const benchTrans = parseTransformationMarkdown(benchMarkdown);
		const benchExtraction = parseTransformationMarkdown(benchMarkdown, {
			artifactName: 'extraction',
		});

		const writeWorkspacePages = (dir: string): void => {
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(join(dir, 'pages'), { recursive: true });
			writeBookManifest(dir, {
				title: 'Notes Benchmark',
				author: 'Fixture',
				language: 'en',
				sourcePdf: notesBenchmarkPdfPath,
				totalPages: benchPages.length,
				scannedPages: benchPages.map(p => p.frontmatter.page),
				threshold: 0.8,
				ocrEngine: 'mineru',
				createdAt: '2026-01-01T00:00:00Z',
				updatedAt: '2026-01-01T00:00:00Z',
				stats: {
					cleanPages: benchPages.length,
					flaggedPages: 0,
					reviewedPages: benchPages.length,
					totalFlaggedBlocks: 0,
				},
			});
			for (const p of benchPages) writePageFile(dir, p);
		};

		overhead = await benchmarkCoverageOverhead({
			workloadName: 'notes-50.pdf workspace build (verification off vs on, no-model offline)',
			iterations: options?.iterations ?? 10,
			warmupIterations: options?.warmupIterations ?? 2,
			benchmarkContext: {
				fixtureName: 'notes-50.pdf',
				fixturePages: benchPages.length,
				fixtureBytes: notesBenchmarkPdfBytes,
				cacheState: `${options?.warmupIterations ?? 2} warmup pairs; no model weights; in-process/JIT warm; OS page-cache state uncontrolled`,
			},
			verificationIncludesBaseline: true,
			sampleBaselineTempDiskBytes: () => measureScratchDiskBytes(join(benchDir, 'off')),
			sampleVerificationTempDiskBytes: () => measureScratchDiskBytes(join(benchDir, 'on')),
			runBaseline: async () => {
				const offDir = join(benchDir, 'off');
				writeWorkspacePages(offDir);
				await buildEpubFromWorkspace({
					bookDir: offDir,
					outputPath: join(offDir, 'out.epub'),
				});
				return { tempDiskBytes: measureScratchDiskBytes(offDir) };
			},
			runOrdinaryChecks: async () => {
				const phaseTimingsMs: Record<string, number> = {};
				const onDir = join(benchDir, 'on');
				let phaseStart = performance.now();
				writeWorkspacePages(onDir);
				phaseTimingsMs.workspaceSetup = performance.now() - phaseStart;

				phaseStart = performance.now();
				const notesInvDoc = await buildSourceInventory(notesBenchmarkPdfPath);
				const sourceInventory = sourceInventoryFromDocument(notesInvDoc);
				finalBenchmarkInventory = sourceInventory;
				inventoryPagesPerRun = notesInvDoc.selectedPages.length;
				phaseTimingsMs.sourceInventory = performance.now() - phaseStart;
				phaseStart = performance.now();
				const multi = reconcileAndVerifyCheckpoints(sourceInventory, {
					extraction: benchExtraction,
					transformation: benchTrans,
				});
				phaseTimingsMs.reconciliation = performance.now() - phaseStart;

				const manifest = {
					version: 1 as const,
					pdfSha256: notesInvDoc.pdfSha256,
					selectedPages: sourceInventory.selectedPages,
					engine: 'mineru' as const,
					engineVersion: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
					configSha256: fingerprint('bench'),
					verifierVersion: COVERAGE_VERIFIER_VERSION,
				};
				phaseStart = performance.now();
				initializeCoverage(onDir, manifest);
				writeSourceInventory(onDir, manifest, sourceInventory);
				phaseTimingsMs.coverageManifestAndInventory = performance.now() - phaseStart;
				const transformationResult = multi.byCheckpoint.transformation;
				if (!transformationResult) {
					throw new Error(
						'Benchmark transformation checkpoint did not produce reconciliation results',
					);
				}
				phaseStart = performance.now();
				const coveragePages = persistReconciliationPages({
					bookDir: onDir,
					manifest,
					result: transformationResult,
				});
				persistedCoveragePagesPerRun = coveragePages.length;
				const persistedRegions = coveragePages.flatMap(page => page.regions);
				relationshipsPerRun = persistedRegions.reduce(
					(sum, region) => sum + region.relationships.length,
					0,
				);
				verifiedRegionsPerRun = persistedRegions.filter(
					region => region.disposition.state === 'verified',
				).length;
				phaseTimingsMs.coveragePagePersistence = performance.now() - phaseStart;

				// Run the ACTUAL coverage-enabled build (enforces policy, validates archive, writes coverage/report.json)
				const builtEpubPath = join(onDir, 'out.epub');
				packageVerifiedPagesPerRun = 0;
				phaseStart = performance.now();
				await buildEpubFromWorkspace({
					bookDir: onDir,
					outputPath: builtEpubPath,
					onPhaseTiming: (phase, durationMs, verifiedPageCount) => {
						const phaseName =
							phase === 'epubRender' ? 'epubArchiveRendering' : 'mandatoryPackagedEpubVerification';
						phaseTimingsMs[phaseName] = (phaseTimingsMs[phaseName] ?? 0) + durationMs;
						if (phase === 'packagedEpubVerification') {
							packageVerifiedPagesPerRun = verifiedPageCount ?? 0;
						}
					},
				});
				phaseTimingsMs.publicationBuild = performance.now() - phaseStart;
				if (
					inventoryPagesPerRun !== benchPages.length ||
					persistedCoveragePagesPerRun !== benchPages.length ||
					packageVerifiedPagesPerRun !== benchPages.length
				) {
					throw new Error(
						'Every benchmark sample must inventory, persist, and verify all fixture pages',
					);
				}
				finalBenchmarkEpubPath = builtEpubPath;

				return {
					peakBufferBytes: notesInvDoc.peakBufferBytes,
					tempDiskBytes: measureScratchDiskBytes(onDir),
					coverageStoreBytes: measureDirectoryBytes(join(onDir, 'coverage')),
					phaseTimingsMs,
				};
			},
			runRecovery: async () => {
				const recRes = await coordinateLocalRecovery({
					inventory: notesInv,
					checkpoint: 'transformation',
					input: brokenTrans,
					executor: {
						async runStrategy(req) {
							return {
								observations: [
									{
										source: 'mineru',
										version: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
										bbox: req.region.bbox,
										text: req.region.lines.map(l => l.nativeText ?? '').join('\n'),
									},
								],
								replacementItems: [
									{
										location: `recovered#${req.region.id}`,
										page: req.region.page,
										order: req.region.order,
										kind: req.region.kind,
										bbox: req.region.bbox,
										bboxMeasured: true,
										lines: req.region.lines.map(l => l.nativeText ?? ''),
										text: req.region.lines.map(l => l.nativeText ?? '').join('\n'),
									},
								],
							};
						},
					},
				});
				if (
					recRes.regionReports.length === 0 ||
					!recRes.regionReports.every(r => r.finalState === 'verified')
				) {
					throw new Error(
						`Benchmark recovery did not verify cleanly: ${JSON.stringify(recRes.regionReports.map(r => ({ id: r.regionId, state: r.finalState })))}`,
					);
				}
			},
		});

		// The publication build already performs mandatory archive verification in each timed pair.
		// Independently recheck the final artifact once outside the timed workload.
		const pkgVerify = await verifyPackagedEpub({
			epub: finalBenchmarkEpubPath,
			inventory: finalBenchmarkInventory,
		});
		if (
			pkgVerify.packageStatus !== 'valid' ||
			!pkgVerify.verified ||
			pkgVerify.verified.findings.length > 0
		) {
			throw new Error(
				`Benchmark EPUB failed packaged verification: status=${pkgVerify.packageStatus}, findings=${JSON.stringify(pkgVerify.verified?.findings ?? [])}`,
			);
		}
		overhead.benchmarkContext.inventoryPagesPerRun = inventoryPagesPerRun;
		overhead.benchmarkContext.persistedCoveragePagesPerRun = persistedCoveragePagesPerRun;
		overhead.benchmarkContext.packageVerifiedPagesPerRun = packageVerifiedPagesPerRun;
		overhead.benchmarkContext.relationshipsPerRun = relationshipsPerRun;
		overhead.benchmarkContext.verifiedRegionsPerRun = verifiedRegionsPerRun;
	} finally {
		rmSync(benchDir, { recursive: true, force: true });
	}

	const unmetTargets: string[] = [...overhead.unmetTargets];
	if (!enforcement.enforcementEnabled) unmetTargets.push('Mandatory enforcement is disabled');
	if (inventoryAudit.observedCriticalMisses > 0) {
		unmetTargets.push(
			`Inventory audit had ${inventoryAudit.observedCriticalMisses} critical miss(es)`,
		);
	}
	if (injectedFailures.observedCriticalMisses > 0) {
		unmetTargets.push(
			`Injected failure suite had ${injectedFailures.observedCriticalMisses} critical miss(es)`,
		);
	}
	if (!falseAlarms.allWithinCeilings) {
		unmetTargets.push('False-alarm ceilings or zero-intervention gate exceeded');
	}
	if (!renderBufferBound.bounded || !renderBufferBound.allPagesOk) {
		unmetTargets.push('Render buffers exceeded configured cap');
	}

	return {
		version: 2,
		scope: 'cleared-offline-fixtures',
		containsRawPrivateData: false,
		sourceRevision,
		environment: env,
		enforcement,
		inventoryAudit,
		injectedFailures,
		falseAlarms,
		renderBufferBound,
		overhead,
		unmetTargets,
	};
}

// Run when invoked directly via CLI (`pnpm run eval:coverage`)
const isDirectMain =
	process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isDirectMain) {
	const jsonMode = process.argv.includes('--json');
	const outputIndex = process.argv.indexOf('--output');
	const outputPath = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined;
	if (
		outputIndex >= 0 &&
		(!outputPath ||
			outputPath.startsWith('--') ||
			process.argv.includes('--output', outputIndex + 1))
	) {
		throw new Error('--output requires exactly one file path');
	}
	if (outputPath && !jsonMode) {
		throw new Error('--output requires --json');
	}
	const iterationsArg = process.argv
		.find(arg => arg.startsWith('--iterations='))
		?.slice('--iterations='.length);
	const iterationsIndex = process.argv.indexOf('--iterations');
	const iterationsText =
		iterationsArg ?? (iterationsIndex >= 0 ? process.argv[iterationsIndex + 1] : undefined);
	const iterations = iterationsText === undefined ? undefined : Number(iterationsText);
	if (
		(iterationsIndex >= 0 || iterationsArg !== undefined) &&
		(!iterationsText ||
			!/^\d+$/.test(iterationsText) ||
			!Number.isSafeInteger(iterations) ||
			Number(iterations) < 1)
	) {
		throw new Error('--iterations must be a positive integer');
	}
	const report = await runOfflineQualification(
		iterations === undefined ? undefined : { iterations },
	);
	if (jsonMode) {
		if (outputPath) {
			writeQualificationReport(report, outputPath);
		}
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(formatQualificationReport(report));
	}
	const hardFailure =
		!report.enforcement.enforcementEnabled ||
		report.inventoryAudit.observedCriticalMisses > 0 ||
		report.injectedFailures.observedCriticalMisses > 0 ||
		!report.falseAlarms.allWithinCeilings ||
		!report.renderBufferBound.bounded ||
		!report.renderBufferBound.allPagesOk ||
		!report.overhead.wallTimeTargetMet;
	if (hardFailure) {
		process.exitCode = 1;
	}
}
