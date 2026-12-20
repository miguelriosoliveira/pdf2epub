#!/usr/bin/env node
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSourceInventory, type ReferenceAnnotation } from '../src/coverage/inventory.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	parseTransformationMarkdown,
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
	verifyEnforcementEnabled,
	verifyRenderBuffersBounded,
} from '../src/coverage/metrics.ts';
import { verifyPackagedEpub } from '../src/coverage/packaging.ts';
import {
	COVERAGE_VERIFIER_VERSION,
	computePageContentDigest,
	ENGINE_CAPABILITIES,
} from '../src/coverage/provenance.ts';
import { coordinateLocalRecovery } from '../src/coverage/recovery.ts';
import {
	fingerprint,
	initializeCoverage,
	manifestFingerprint,
	writeCoveragePage,
	writeSourceInventory,
} from '../src/coverage/store.ts';
import { reconcileAndVerifyCheckpoints } from '../src/coverage/verifiers.ts';
import { buildEpubFromWorkspace } from '../src/epub/builder.ts';
import { writeBookManifest, writePageFile } from '../src/markdown/page-serializer.ts';
import type { PageDocument } from '../src/types/domain.ts';
import { type Block, type Sample, scenarios } from '../test/fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../test/fixtures/coverage/checkpoints.ts';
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
}): Promise<CoverageQualificationReport> {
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
	const notesPdfPath = resolve(FIXTURES_DIR, 'notes.pdf');
	const notesControl = await controlRun('notes');
	const notesInv = fixtureSourceInventory('notes');
	const notesExt = extractionInputFromSample(notesControl.extraction);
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
	let overhead: OverheadBenchmarkReport;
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
		const benchPages: PageDocument[] = [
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

		const benchMarkdown = benchPages
			.flatMap(p => p.blocks.map(b => (b.kind === 'code' ? `\`\`\`\n${b.text}\n\`\`\`` : b.text)))
			.join('\n\n')
			.replaceAll('\n```\n\n```\n', '\n');
		const benchTrans = parseTransformationMarkdown(benchMarkdown);

		const writeWorkspacePages = (dir: string): void => {
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(join(dir, 'pages'), { recursive: true });
			writeBookManifest(dir, {
				title: 'Notes Benchmark',
				author: 'Fixture',
				language: 'en',
				sourcePdf: notesPdfPath,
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
			workloadName: 'notes.pdf workspace build (verification off vs on, no-model offline)',
			iterations: options?.iterations ?? 3,
			warmupIterations: 1,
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
				const onDir = join(benchDir, 'on');
				writeWorkspacePages(onDir);

				const notesInvDoc = await buildSourceInventory(notesPdfPath);
				const multi = reconcileAndVerifyCheckpoints(notesInv, {
					extraction: notesExt,
					transformation: benchTrans,
				});

				const manifest = {
					version: 1 as const,
					pdfSha256: notesInvDoc.pdfSha256,
					selectedPages: notesInv.selectedPages,
					engine: 'mineru' as const,
					engineVersion: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
					configSha256: fingerprint('bench'),
					verifierVersion: COVERAGE_VERIFIER_VERSION,
				};
				initializeCoverage(onDir, manifest);
				writeSourceInventory(onDir, manifest, notesInv);
				const manifestSha = manifestFingerprint(manifest);
				const transRegions = multi.byCheckpoint.transformation?.regions ?? [];
				for (const pageNum of notesInv.selectedPages) {
					writeCoveragePage(onDir, manifest, {
						version: 1,
						manifestSha256: manifestSha,
						page: pageNum,
						checkpoint: 'transformation',
						contributors: [
							{ page: pageNum, contentSha256: computePageContentDigest(onDir, pageNum) },
						],
						regions: transRegions
							.filter(r => r.page === pageNum)
							.map((r, idx) => ({
								id: r.id,
								order: idx,
								kind: r.kind,
								bbox: r.bbox,
								relationships: [],
								observations: [],
								outputs: r.outputs.map(o => ({ location: o.location })),
								recovery: [],
								disposition: r.disposition,
							})),
						outputFindings: [],
					});
				}

				// Run the ACTUAL coverage-enabled build (enforces policy, validates archive, writes coverage/report.json)
				const builtEpubPath = join(onDir, 'out.epub');
				await buildEpubFromWorkspace({
					bookDir: onDir,
					outputPath: builtEpubPath,
				});

				// Verify the actually generated EPUB archive against source regions and fail loudly if invalid
				const pkgVerify = await verifyPackagedEpub({
					epub: builtEpubPath,
					inventory: notesInv,
				});
				if (pkgVerify.packageStatus !== 'valid' || (pkgVerify.verified?.findings.length ?? 0) > 0) {
					throw new Error(
						`Benchmark EPUB failed packaged verification: status=${pkgVerify.packageStatus}, findings=${JSON.stringify(pkgVerify.verified?.findings ?? [])}`,
					);
				}

				return {
					peakBufferBytes: notesInvDoc.peakBufferBytes,
					tempDiskBytes: measureScratchDiskBytes(onDir),
					coverageStoreBytes: measureDirectoryBytes(join(onDir, 'coverage')),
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
		version: 1,
		scope: 'cleared-offline-fixtures',
		containsRawPrivateData: false,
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
	const report = await runOfflineQualification();
	if (jsonMode) {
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
		!report.renderBufferBound.allPagesOk;
	if (hardFailure) {
		process.exitCode = 1;
	}
}
