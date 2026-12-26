import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeBookLayout } from '../../src/coverage/layout-context.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	parseTransformationMarkdown,
	persistReconciliationPages,
	reconcileCheckpoint,
	reconcileCheckpoints,
	type SourceInventoryInput,
	type SourceRegionInput,
	sourceInventoryFromBookLayout,
	transformationInputFromWorkspace,
} from '../../src/coverage/matcher.ts';
import { type CoverageManifest, CoverageManifestSchema } from '../../src/coverage/model.ts';
import {
	COVERAGE_VERIFIER_VERSION,
	computePageContentDigest,
} from '../../src/coverage/provenance.ts';
import { fingerprint, initializeCoverage, readCoveragePage } from '../../src/coverage/store.ts';
import { writePageFile } from '../../src/markdown/page-serializer.ts';
import { type Block, type Sample, scenarios } from '../fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../fixtures/coverage/checkpoints.ts';
import {
	type Book,
	reference,
	relationships,
	type Source,
} from '../fixtures/coverage/reference.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const NOTES_PDF = resolve(import.meta.dirname, '../fixtures/coverage/notes.pdf');

function fixtureSourceInventory(book: Book): SourceInventoryInput {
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
				return target
					? [
							{
								relation,
								targetPage: target.page,
								targetRegionId: to,
							},
						]
					: [];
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

	return {
		selectedPages: [...pages].sort((a, b) => a - b),
		regions,
	};
}

function extractionInputFromSample(sample: Sample): CheckpointInput {
	const refs = reference();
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

	// Map exclusion claims using geometry/page (never passing fixture IDs as matching keys!)
	const exclusions = sample.exclusions.map(ex => {
		const target = refs[ex.id as keyof typeof refs];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return { items, exclusions };
}

function transformationInputFromRun(run: Awaited<ReturnType<typeof controlRun>>): CheckpointInput {
	const refs = reference();
	const exclusions = run.transformation.exclusions.map(ex => {
		const target = refs[ex.id as keyof typeof refs];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return parseTransformationMarkdown(run.transformation.markdown, {
		artifactName: 'markdown',
		assets: {
			'path.svg': {
				src: 'path.svg',
				present: run.transformation.asset !== undefined,
				...(run.transformation.asset !== undefined ? { svgContent: run.transformation.asset } : {}),
			},
		},
		exclusions,
	});
}

describe('Bidirectional source/output reconciliation (01.06)', () => {
	it('counts sentence boundaries around quotes, citations, and malformed citations', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'punctuation',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Alpha."[2] Beta.[x] Gamma.' }],
					relationships: [],
				},
			],
		};
		const output: CheckpointInput = {
			items: [
				{
					location: 'block-0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: ['Alpha."[2] Beta.[x] Gamma.'],
					text: 'Alpha."[2] Beta.[x] Gamma.',
				},
			],
		};

		const result = reconcileCheckpoints(inventory, { extraction: output });
		expect(result.earliestFindings).toEqual([]);
	});

	it('keeps multiple images on one Markdown line as prose', () => {
		const parsed = parseTransformationMarkdown('![one](one.png) ![two](two.png)', {
			assets: {
				'one.png': { src: 'one.png', present: true },
				'two.png': { src: 'two.png', present: true },
			},
		});
		expect(parsed.items).toHaveLength(1);
		expect(parsed.items[0]).toMatchObject({
			kind: 'prose',
			text: '![one](one.png) ![two](two.png)',
		});
	});

	it('requires preserved fallbacks to cover source line and mark bounds', () => {
		const source: SourceRegionInput = {
			id: 'technical',
			page: 1,
			order: 0,
			kind: 'table',
			bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
			lines: [
				{
					nativeText: 'Technical body',
					bbox: { x: 0.58, y: 0.12, width: 0.12, height: 0.03 },
				},
			],
			marks: [
				{
					kind: 'border',
					bbox: { x: 0.08, y: 0.3, width: 0.1, height: 0.04 },
				},
			],
			relationships: [],
		};
		const item: CheckpointOutputItem = {
			location: 'pages/page-0001.md#block-1',
			page: 1,
			order: 0,
			kind: 'figure',
			bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
			bboxMeasured: true,
			lines: ['![fallback](figures/page-0001-figure-1.png)'],
			asset: {
				src: 'figures/page-0001-figure-1.png',
				present: true,
				sourceKind: 'table',
				fallbackReason: 'Ambiguous table boundaries',
				fallbackRegionIds: [source.id],
			},
		};
		const inventory = { selectedPages: [1], regions: [source] };

		const clipped = reconcileCheckpoint('transformation', inventory, { items: [item] });
		expect(clipped.regions[0]?.disposition.state).toBe('conflicting');
		expect(clipped.findings.some(finding => finding.category === 'clipped')).toBe(true);

		const covered = reconcileCheckpoint('transformation', inventory, {
			items: [{ ...item, bbox: { x: 0.08, y: 0.1, width: 0.62, height: 0.24 } }],
		});
		expect(covered.regions[0]?.disposition.state).toBe('preserved');

		const { bbox: _bbox, ...itemWithoutBounds } = item;
		const packagingWithoutBounds = reconcileCheckpoint('packaging', inventory, {
			items: [{ ...itemWithoutBounds, bboxMeasured: false }],
		});
		expect(packagingWithoutBounds.regions[0]?.disposition.state).toBe('preserved');
	});

	it('passes intact controls, legal reflow, side-by-side sequential flow, and identical passages at distinct locations', async () => {
		for (const variant of ['notes', 'signals', 'reflowed-notes'] as const) {
			const book: Book = variant === 'signals' ? 'signals' : 'notes';
			const inventory = fixtureSourceInventory(book);
			const run = await controlRun(variant);

			const result = reconcileCheckpoints(inventory, {
				extraction: extractionInputFromSample(run.extraction),
				transformation: transformationInputFromRun(run),
			});

			expect(result.earliestFailingCheckpoint).toBeNull();
			expect(result.earliestFindings).toEqual([]);

			if (book === 'notes') {
				const trans = result.byCheckpoint.transformation;
				expect(trans).toBeDefined();
				// Identical passages at distinct source locations (`first`, `second`) both verified with distinct outputs!
				const first = trans?.regions.find(r => r.id === 'first');
				const second = trans?.regions.find(r => r.id === 'second');
				expect(first?.disposition.state).toBe('verified');
				expect(second?.disposition.state).toBe('verified');
				expect(first?.outputs[0]?.location).not.toBe(second?.outputs[0]?.location);

				// 3-page stitched code listing preserves all 3 origins with distinct ordered outputRanges!
				const start = trans?.regions.find(r => r.id === 'start');
				const middle = trans?.regions.find(r => r.id === 'middle');
				const end = trans?.regions.find(r => r.id === 'end');
				expect(start?.disposition.state).toBe('verified');
				expect(middle?.disposition.state).toBe('verified');
				expect(end?.disposition.state).toBe('verified');
				expect(start?.outputs[0]?.location).toBe(middle?.outputs[0]?.location);
				expect(middle?.outputs[0]?.location).toBe(end?.outputs[0]?.location);
				expect(start?.outputs[0]?.outputRange?.end).toBeLessThanOrEqual(
					middle?.outputs[0]?.outputRange?.start ?? -1,
				);
				expect(middle?.outputs[0]?.outputRange?.end).toBeLessThanOrEqual(
					end?.outputs[0]?.outputRange?.start ?? -1,
				);
			} else {
				const trans = result.byCheckpoint.transformation;
				// Scanner specks stay excluded, figure is preserved, next-page caption is verified.
				expect(trans?.regions.find(r => r.id === 'dust')?.disposition.state).toBe('excluded');
				expect(trans?.regions.find(r => r.id === 'diagram')?.disposition.state).toBe('preserved');
				expect(trans?.regions.find(r => r.id === 'caption')?.disposition.state).toBe('verified');
			}
		}
	});

	it('detects every extraction/transformation failure scenario at maximum OCR confidence and attributes earliest failing checkpoint', async () => {
		const targetScenarios = scenarios.filter(
			s =>
				(s.checkpoint === 'extraction' || s.checkpoint === 'transformation') &&
				// `mark` (lose-underline) is specialized table-mark verification owned by 01.07
				s.expected.category !== 'mark',
		);

		expect(targetScenarios.length).toBeGreaterThanOrEqual(20);

		for (const scenario of targetScenarios) {
			const inventory = fixtureSourceInventory(scenario.book);
			const run = await exercise(scenario);
			const result = reconcileCheckpoints(inventory, {
				extraction: extractionInputFromSample(run.extraction),
				transformation: transformationInputFromRun(run),
			});

			expect(
				result.earliestFailingCheckpoint,
				`Expected earliest failing checkpoint "${scenario.checkpoint}" for ${scenario.fault}@${scenario.checkpoint}`,
			).toBe(scenario.checkpoint);

			const matching = result.earliestFindings.find(f => {
				if (f.earliestCheckpoint !== scenario.checkpoint) return false;
				if (f.category !== scenario.expected.category) return false;
				if (f.page !== scenario.expected.page) return false;
				if (scenario.expected.region === null) {
					return (
						f.regionId === null && (f.outputText ?? '').includes(scenario.expected.output.text)
					);
				}
				return f.regionId === scenario.expected.region;
			});

			expect(
				matching,
				`Missing expected finding for ${scenario.fault}@${scenario.checkpoint}: got ${JSON.stringify(result.earliestFindings)}`,
			).toBeDefined();
		}
	});

	it('preserves all three origins of a 3-page stitched paragraph and handles one-to-many splits (figure+caption and split prose)', () => {
		// ── A) 3-page stitched paragraph (many-to-one) ──
		const stitchedInventory: SourceInventoryInput = {
			selectedPages: [1, 2, 3],
			regions: [
				{
					id: 'p1-para',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.8, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'First part opens the argument cleanly.' }],
					relationships: [{ relation: 'continues', targetPage: 2, targetRegionId: 'p2-para' }],
				},
				{
					id: 'p2-para',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Second part carries the proof forward.' }],
					relationships: [{ relation: 'continues', targetPage: 3, targetRegionId: 'p3-para' }],
				},
				{
					id: 'p3-para',
					page: 3,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Third part states the final conclusion.' }],
					relationships: [],
				},
			],
		};

		const stitchedMd =
			'First part opens the argument cleanly. Second part carries the proof forward. Third part states the final conclusion.';
		const stitchedRes = reconcileCheckpoint(
			'transformation',
			stitchedInventory,
			parseTransformationMarkdown(stitchedMd),
		);

		expect(stitchedRes.findings).toEqual([]);
		const r1 = stitchedRes.regions.find(r => r.id === 'p1-para');
		const r2 = stitchedRes.regions.find(r => r.id === 'p2-para');
		const r3 = stitchedRes.regions.find(r => r.id === 'p3-para');
		expect(r1?.disposition.state).toBe('verified');
		expect(r2?.disposition.state).toBe('verified');
		expect(r3?.disposition.state).toBe('verified');
		expect(r1?.outputs[0]?.location).toBe('markdown#block-0');
		expect(r2?.outputs[0]?.location).toBe('markdown#block-0');
		expect(r3?.outputs[0]?.location).toBe('markdown#block-0');
		expect(
			stitchedMd.slice(r1?.outputs[0]?.outputRange?.start, r1?.outputs[0]?.outputRange?.end),
		).toContain('First part');
		expect(
			stitchedMd.slice(r2?.outputs[0]?.outputRange?.start, r2?.outputs[0]?.outputRange?.end),
		).toContain('Second part');
		expect(
			stitchedMd.slice(r3?.outputs[0]?.outputRange?.start, r3?.outputs[0]?.outputRange?.end),
		).toContain('Third part');

		// Injecting invented text into the stitched paragraph is flagged as unsupported output!
		const stitchedWithInvention =
			'First part opens the argument cleanly. Second part carries the proof forward. Third part states the final conclusion. Completely invented editorial remark here.';
		const inventedRes = reconcileCheckpoint(
			'transformation',
			stitchedInventory,
			parseTransformationMarkdown(stitchedWithInvention),
		);
		expect(
			inventedRes.findings.some(f => f.category === 'unsupported' && f.regionId === null),
		).toBe(true);

		// ── B) One-to-many splits: combined figure+caption split into separate image & caption, plus split prose ──
		const splitInventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fig-and-cap',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
					lines: [{ nativeText: 'Figure 2. Architecture diagram overview.' }],
					relationships: [],
				},
				{
					id: 'long-prose',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.3 },
					lines: [
						{ nativeText: 'Alpha paragraph opens the discussion clearly.' },
						{ nativeText: 'Beta paragraph closes with concrete details.' },
					],
					relationships: [],
				},
			],
		};

		const splitMd = [
			'![Architecture diagram](arch.png)',
			'',
			'Figure 2. Architecture diagram overview.',
			'',
			'Alpha paragraph opens the discussion clearly.',
			'',
			'Beta paragraph closes with concrete details.',
		].join('\n');

		const splitRes = reconcileCheckpoint(
			'transformation',
			splitInventory,
			parseTransformationMarkdown(splitMd, {
				assets: { 'arch.png': { src: 'arch.png', present: true } },
			}),
		);

		expect(splitRes.findings).toEqual([]);
		const figReg = splitRes.regions.find(r => r.id === 'fig-and-cap');
		expect(figReg?.disposition.state).toBe('preserved');
		expect(figReg?.outputs.map(o => o.location)).toEqual(['markdown#block-0', 'markdown#block-1']);

		const proseReg = splitRes.regions.find(r => r.id === 'long-prose');
		expect(proseReg?.disposition.state).toBe('verified');
		expect(proseReg?.outputs.map(o => o.location)).toEqual([
			'markdown#block-2',
			'markdown#block-3',
		]);
		expect(proseReg?.outputs[0]?.sourceRange?.end).toBeLessThanOrEqual(
			proseReg?.outputs[1]?.sourceRange?.start ?? -1,
		);
	});

	it('uses geometry only to propose matches: missing evidence stays uncertain and contradictory evidence cannot pass', () => {
		// 1) Scanned region with no native text and only a single uncorroborated OCR reading at exact bbox -> uncertain!
		const scannedInventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'scan-p1-r1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.03 } }],
					relationships: [],
				},
			],
		};
		const scanRes = reconcileCheckpoint('extraction', scannedInventory, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					bboxMeasured: true,
					lines: ['Unverified OCR guess'],
					observations: [
						{
							source: 'mineru',
							version: '2.0',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
							text: 'Unverified OCR guess',
						},
					],
				},
			],
		});
		expect(scanRes.regions[0]?.disposition.state).toBe('uncertain');

		// 2) Exact geometry overlap (IoU = 1.0) with contradictory text -> conflicting!
		const nativeInventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'nat-p1-r1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'The tide ebbs after sunset.' }],
					relationships: [],
				},
			],
		};
		const contraRes = reconcileCheckpoint('extraction', nativeInventory, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					bboxMeasured: true,
					lines: ['Completely unrelated hallucinated sentence.'],
				},
			],
		});
		expect(contraRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(contraRes.findings[0]?.category).toBe('contradiction');

		// 3) Disagreeing multi-engine observations -> conflicting!
		const multiObsRes = reconcileCheckpoint('extraction', nativeInventory, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					bboxMeasured: true,
					lines: ['The tide ebbs after sunset.'],
					observations: [
						{
							source: 'mineru',
							version: '2.0',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
							text: 'The tide ebbs after sunset.',
						},
						{
							source: 'glm-ocr',
							version: '1.0',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
							text: 'Totally different alternate reading.',
						},
					],
				},
			],
		});
		expect(multiObsRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(multiObsRes.findings[0]?.category).toBe('contradiction');
	});

	it('prevents generated navigation, accessibility text, and draft notices from satisfying missing body text or flagging as unsupported', () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'body-1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Essential printed body paragraph.' }],
					relationships: [],
				},
			],
		};

		const mdWithOnlyGenerated = [
			'<nav epub:type="toc"><ol><li><a href="body.xhtml">Essential printed body paragraph.</a></li></ol></nav>',
			'',
			'<!-- pdf2epub:generated:draft-notice -->',
			'Draft export notice: Essential printed body paragraph. unresolved on page 1.',
			'',
			'<!-- pdf2epub:generated:accessibility -->',
			'Accessibility summary for page 1.',
		].join('\n');

		const res = reconcileCheckpoint(
			'transformation',
			inventory,
			parseTransformationMarkdown(mdWithOnlyGenerated),
		);

		// Generated items were recognized as generated, NOT flagged as unsupported book text...
		expect(res.generatedLocations).toHaveLength(3);
		expect(res.outputFindings).toEqual([]);
		// ...and they CANNOT satisfy the missing body paragraph!
		expect(res.regions[0]?.disposition.state).toBe('missing');
		expect(res.findings).toHaveLength(1);
		expect(res.findings[0]?.category).toBe('missing');
		expect(res.findings[0]?.regionId).toBe('body-1');
	});

	it('keeps failed inventory pages explicit instead of treating them as empty pages', () => {
		const result = reconcileCheckpoint(
			'transformation',
			{
				selectedPages: [2],
				regions: [],
				pageFailures: [{ page: 2, reason: 'render failed' }],
			},
			{ items: [] },
		);

		expect(result.findings).toContainEqual(
			expect.objectContaining({
				category: 'uncertain',
				page: 2,
				regionId: null,
				reason: expect.stringContaining('render failed'),
			}),
		);
		expect(result.outputFindings).toContainEqual(
			expect.objectContaining({
				candidatePage: 2,
				location: 'pdf:page-2',
			}),
		);
	});

	it('persists reconciliation outcomes stably through coverage store and integrates with 01.04 layout and workspace Markdown', async () => {
		const bookDir = createTempDir();
		const layout = await analyzeBookLayout(NOTES_PDF, { pages: [1, 2] });
		const inventory = sourceInventoryFromBookLayout(layout);

		// Write matching workspace pages for pages 1 and 2
		const p1Blocks = inventory.regions
			.filter(r => r.page === 1 && !r.excluded)
			.map((r, idx) => ({
				id: `p1-b${idx}`,
				kind: r.kind === 'heading' ? ('heading' as const) : ('paragraph' as const),
				...(r.kind === 'heading' ? { headingLevel: 1 } : {}),
				text: r.lines.map(l => l.nativeText ?? '').join('\n'),
				bbox: r.bbox,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			}));
		const p2Blocks = inventory.regions
			.filter(r => r.page === 2 && !r.excluded)
			.map((r, idx) => {
				if (r.kind === 'table') {
					const rows = r.lines.map(l => (l.nativeText ?? '').split('|').map(c => c.trim()));
					const header = rows[0] ?? [];
					const gfm = [
						`| ${header.join(' | ')} |`,
						`| ${header.map(() => '---').join(' | ')} |`,
						...rows.slice(1).map(row => `| ${row.join(' | ')} |`),
					].join('\n');
					return {
						id: `p2-b${idx}`,
						kind: 'table' as const,
						text: gfm,
						bbox: r.bbox,
						confidence: {
							composite: 1,
							ocr: 1,
							dictionary: 1,
							garble: 1,
							flagged: false,
							reasons: [],
						},
					};
				}
				return {
					id: `p2-b${idx}`,
					kind: 'paragraph' as const,
					text: r.lines.map(l => l.nativeText ?? '').join('\n'),
					bbox: r.bbox,
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				};
			});

		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: p1Blocks,
		});
		writePageFile(bookDir, {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: p2Blocks,
		});

		const manifest: CoverageManifest = CoverageManifestSchema.parse({
			version: 1,
			pdfSha256: layout.pdfSha256,
			selectedPages: [1, 2],
			engine: 'mineru',
			engineVersion: 'mineru-standard-2.0',
			configSha256: fingerprint('config'),
			verifierVersion: COVERAGE_VERIFIER_VERSION,
		});
		initializeCoverage(bookDir, manifest);

		const wsInput = transformationInputFromWorkspace(bookDir, [1, 2]);
		const firstRun = reconcileCheckpoint('transformation', inventory, wsInput);
		expect(firstRun.findings).toEqual([]);

		const written = persistReconciliationPages({
			bookDir,
			manifest,
			result: firstRun,
		});
		expect(written).toHaveLength(2);

		const stalePriorPages = structuredClone(written);
		for (const priorPage of stalePriorPages) {
			priorPage.outputFindings.push({
				location: `obsolete-page-${priorPage.page}`,
				checkpoint: 'transformation',
				reason: 'old output is no longer present',
			});
			for (const region of priorPage.regions) {
				region.disposition = { state: 'missing', reason: 'old unresolved result' };
			}
		}
		const refreshed = persistReconciliationPages({
			bookDir,
			manifest,
			result: firstRun,
			priorPages: stalePriorPages,
		});
		expect(refreshed.every(page => page.outputFindings.length === 0)).toBe(true);
		expect(
			refreshed.every(page =>
				page.regions.every(region => region.disposition.state === 'verified'),
			),
		).toBe(true);

		// Reload from disk and verify outcomes are 100% stable after persistence!
		const digests = new Map([1, 2].map(p => [p, computePageContentDigest(bookDir, p)]));
		for (const page of [1, 2]) {
			const loaded = readCoveragePage(bookDir, manifest, page, digests);
			expect(loaded.status).toBe('current');
			if (loaded.status !== 'current') continue;
			const orig = written.find(w => w.page === page);
			expect(loaded.data).toEqual(orig);
			expect(loaded.data.regions.every(r => r.disposition.state === 'verified')).toBe(true);
		}

		// Also check per-page workspace broken continuation detection!
		const contDir = createTempDir();
		writeFileSync(join(contDir, 'dummy.pdf'), 'pdf');
		writePageFile(contDir, {
			frontmatter: {
				page: 3,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesToNext: false, // broken join!
			},
			blocks: [
				{
					id: 'p3-c',
					kind: 'code',
					text: 'def count(levels):\n    n = 0',
					bbox: { x: 0.1, y: 0.8, width: 0.4, height: 0.08 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		});
		writePageFile(contDir, {
			frontmatter: {
				page: 4,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesFromPrev: false, // broken join!
			},
			blocks: [
				{
					id: 'p4-c',
					kind: 'code',
					text: '    for level in levels:\n        n += level',
					bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.08 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		});

		const contInv: SourceInventoryInput = {
			selectedPages: [3, 4],
			regions: [
				{
					id: 'start',
					page: 3,
					order: 0,
					kind: 'code',
					bbox: { x: 0.1, y: 0.8, width: 0.4, height: 0.08 },
					lines: [{ nativeText: 'def count(levels):' }, { nativeText: '    n = 0' }],
					relationships: [{ relation: 'continues', targetPage: 4, targetRegionId: 'middle' }],
				},
				{
					id: 'middle',
					page: 4,
					order: 0,
					kind: 'code',
					bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.08 },
					lines: [{ nativeText: '    for level in levels:' }, { nativeText: '        n += level' }],
					relationships: [],
				},
			],
		};

		const brokenContRes = reconcileCheckpoint(
			'transformation',
			contInv,
			transformationInputFromWorkspace(contDir, [3, 4]),
		);
		expect(brokenContRes.findings).toEqual([
			expect.objectContaining({
				checkpoint: 'transformation',
				category: 'continuity',
				page: 4,
				regionId: 'middle',
			}),
		]);
	});

	it('catches invented/duplicated tails inside 1-to-1 blocks, extra table rows/code lines, 1-word dropped sentences, and many-to-many regroupings', () => {
		// 1) Invented tail & duplicated paragraph inside a 1-to-1 block + extra table row + extra code line
		const inv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'p1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Open the gate.[1]' }, { nativeText: 'Pause. Read twice.' }],
					relationships: [],
				},
				{
					id: 't1',
					page: 1,
					order: 1,
					kind: 'table',
					bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'A|B' }, { nativeText: '1|2' }],
					relationships: [],
				},
				{
					id: 'c1',
					page: 1,
					order: 2,
					kind: 'code',
					bbox: { x: 0.1, y: 0.55, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'x = 1' }, { nativeText: 'y = 2' }],
					relationships: [],
				},
			],
		};

		// 1a) Appended invented sentence + extra fabricated table row + extra fabricated code line
		const taintedMd = [
			'Open the gate.[1] Pause. Read twice. Completely invented editorial tail.',
			'',
			'| A | B |',
			'| --- | --- |',
			'| 1 | 2 |',
			'| 9 | 9 |',
			'',
			'```',
			'x = 1',
			'y = 2',
			'z = 999',
			'```',
		].join('\n');
		const taintedRes = reconcileCheckpoint(
			'transformation',
			inv,
			parseTransformationMarkdown(taintedMd),
		);
		expect(
			taintedRes.findings.filter(f => f.category === 'unsupported').map(f => f.outputText),
		).toEqual(
			expect.arrayContaining([
				expect.stringContaining('Completely invented editorial tail'),
				expect.stringContaining('9 | 9'),
				expect.stringContaining('z = 999'),
			]),
		);

		// 1b) Duplicated text inside same 1-to-1 paragraph (`"Listen again. Listen again."`)
		const dupSelfInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 's1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
					lines: [{ nativeText: 'Listen again.' }],
					relationships: [],
				},
			],
		};
		const dupSelfRes = reconcileCheckpoint(
			'transformation',
			dupSelfInv,
			parseTransformationMarkdown('Listen again. Listen again.'),
		);
		expect(dupSelfRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(dupSelfRes.findings.some(f => f.category === 'duplicate' && f.regionId === 's1')).toBe(
			true,
		);

		// 2) One-word dropped sentence ("Pause.") MUST be caught as missing!
		const dropOneWordRes = reconcileCheckpoint(
			'transformation',
			{ selectedPages: [1], regions: [inv.regions[0] as SourceRegionInput] },
			parseTransformationMarkdown('Open the gate.[1] Read twice.'),
		);
		expect(dropOneWordRes.regions[0]?.disposition.state).toBe('missing');
		expect(dropOneWordRes.findings[0]?.category).toBe('missing');

		// 3) Partial truncation (50% surviving) stays linked to its outputLocation without false `unsupported`!
		const truncInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'long-1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [
						{ nativeText: 'Alpha beta gamma delta epsilon.' },
						{ nativeText: 'Zeta eta theta iota kappa.' },
					],
					relationships: [],
				},
			],
		};
		const truncRes = reconcileCheckpoint(
			'transformation',
			truncInv,
			parseTransformationMarkdown('Alpha beta gamma delta epsilon.'),
		);
		expect(truncRes.regions[0]?.disposition.state).toBe('missing');
		expect(truncRes.regions[0]?.outputs[0]?.location).toBe('markdown#block-0');
		expect(truncRes.findings.some(f => f.category === 'unsupported')).toBe(false);

		// 4) True many-to-many regrouping: O1 = S1 + first half of S2, O2 = second half of S2!
		const m2mInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 's1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'First source sentence stays intact.' }],
					relationships: [],
				},
				{
					id: 's2',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.25, width: 0.8, height: 0.12 },
					lines: [
						{ nativeText: 'Second source opening half joins block one.' },
						{ nativeText: 'Second source closing half moves to block two.' },
					],
					relationships: [],
				},
			],
		};
		const m2mMd = [
			'First source sentence stays intact. Second source opening half joins block one.',
			'',
			'Second source closing half moves to block two.',
		].join('\n');
		const m2mRes = reconcileCheckpoint(
			'transformation',
			m2mInv,
			parseTransformationMarkdown(m2mMd),
		);
		expect(m2mRes.findings).toEqual([]);
		expect(m2mRes.regions.find(r => r.id === 's1')?.outputs).toHaveLength(1);
		expect(m2mRes.regions.find(r => r.id === 's2')?.outputs.map(o => o.location)).toEqual([
			'markdown#block-0',
			'markdown#block-1',
		]);
	});

	it('catches scanned 12->8 line loss, shifted figure crops, transitive order & footnote inversions, blank-page & markdown parser edge cases', async () => {
		// 1) Scanned 12-line box returning only 8 lines MUST fail as missing even with 2 agreeing observations!
		const twelveLines = Array.from({ length: 12 }, (_, idx) => ({
			bbox: { x: 0.1, y: 0.1 + idx * 0.05, width: 0.8, height: 0.03 },
		}));
		const scannedInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'scan-12',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
					lines: twelveLines,
					relationships: [],
				},
			],
		};
		const eightLines = Array.from({ length: 8 }, (_, idx) => `Scanned line number ${idx + 1}.`);
		const scan12Res = reconcileCheckpoint('extraction', scannedInv, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
					bboxMeasured: true,
					lines: eightLines,
					observations: [
						{
							source: 'mineru',
							version: '2.0',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
							text: eightLines.join('\n'),
						},
						{
							source: 'glm-ocr',
							version: '1.0',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
							text: eightLines.join('\n'),
						},
					],
				},
			],
		});
		expect(scan12Res.regions[0]?.disposition.state).toBe('missing');

		// 2) Shifted figure crop (same width & height, shifted right so containment < 0.85) -> clipped!
		const figInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fig-1',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.1, y: 0.2, width: 0.4, height: 0.2 },
					lines: [],
					relationships: [],
				},
			],
		};
		const shiftedFigRes = reconcileCheckpoint('extraction', figInv, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.25, y: 0.2, width: 0.4, height: 0.2 },
					bboxMeasured: true,
					lines: [],
					asset: { src: 'fig.png', present: true },
				},
			],
		});
		expect(shiftedFigRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(shiftedFigRes.findings[0]?.category).toBe('clipped');

		// 3) Transitive precedes (A -> B -> C where B is missing, C precedes A) + footnote before citing block!
		const relInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'A',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Alpha citing statement.[1]' }],
					relationships: [
						{ relation: 'precedes', targetPage: 1, targetRegionId: 'B' },
						{ relation: 'footnote', targetPage: 1, targetRegionId: 'FN' },
					],
				},
				{
					id: 'B',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.25, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Beta missing bridge paragraph.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'C' }],
				},
				{
					id: 'C',
					page: 1,
					order: 2,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Gamma closing statement.' }],
					relationships: [],
				},
				{
					id: 'FN',
					page: 1,
					order: 3,
					kind: 'footnote',
					bbox: { x: 0.1, y: 0.85, width: 0.8, height: 0.05 },
					lines: [{ nativeText: '[1] Footnote explanation here.' }],
					relationships: [],
				},
			],
		};
		// Output places FN and C BEFORE A, while B is missing!
		const relMd = [
			'[1] Footnote explanation here.',
			'',
			'Gamma closing statement.',
			'',
			'Alpha citing statement.[1]',
		].join('\n');
		const relRes = reconcileCheckpoint(
			'transformation',
			relInv,
			parseTransformationMarkdown(relMd),
		);
		expect(relRes.findings.some(f => f.category === 'order' && f.regionId === 'A')).toBe(true);
		expect(relRes.findings.some(f => f.category === 'order' && f.regionId === 'FN')).toBe(true);

		// 4) Interior blank page invention localized to blank page 2 (between matched pages 1 and 3)
		const blankMidInv: SourceInventoryInput = {
			selectedPages: [1, 2, 3],
			regions: [
				{
					id: 'p1-r1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Page one real paragraph.' }],
					relationships: [],
				},
				{
					id: 'p3-r1',
					page: 3,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Page three real paragraph.' }],
					relationships: [],
				},
			],
		};
		const blankMidMd = [
			'Page one real paragraph.',
			'',
			'Hallucinated text on blank page two.',
			'',
			'Page three real paragraph.',
		].join('\n');
		const blankMidRes = reconcileCheckpoint(
			'transformation',
			blankMidInv,
			parseTransformationMarkdown(blankMidMd),
		);
		expect(blankMidRes.findings).toEqual([
			expect.objectContaining({
				category: 'unsupported',
				page: 2,
				regionId: null,
			}),
		]);

		// 5) Markdown parser: standalone generated comment followed by blank line MUST NOT swallow next real paragraph,
		//    and 4-backtick code fences containing ``` stay intact!
		const mdEdge = [
			'<!-- pdf2epub:generated:draft-notice -->',
			'',
			'Real paragraph that must stay content.',
			'',
			'````',
			'```',
			'nested fence',
			'```',
			'````',
		].join('\n');
		const parsedEdge = parseTransformationMarkdown(mdEdge);
		expect(parsedEdge.items).toHaveLength(2);
		expect(parsedEdge.items[0]?.generatedRole).toBeUndefined();
		expect(parsedEdge.items[0]?.text).toBe('Real paragraph that must stay content.');
		expect(parsedEdge.items[1]?.kind).toBe('code');
		expect(parsedEdge.items[1]?.lines).toEqual(['```', 'nested fence', '```']);

		// 6) Extraction hallucination at region's bbox is attributed ONLY to extraction (not transformation)!
		const hallInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'h1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Printed truth on page one.' }],
					relationships: [],
				},
			],
		};
		const hallMulti = reconcileCheckpoints(hallInv, {
			extraction: {
				items: [
					{
						location: 'blocks#0',
						page: 1,
						order: 0,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
						bboxMeasured: true,
						lines: ['Completely hallucinated OCR output.'],
					},
				],
			},
			transformation: parseTransformationMarkdown('Completely hallucinated OCR output.'),
		});
		expect(hallMulti.earliestFailingCheckpoint).toBe('extraction');
		expect(hallMulti.earliestFindings.every(f => f.earliestCheckpoint === 'extraction')).toBe(true);

		// 7) Duplicated figure is caught as `duplicate` (not merely `unsupported`) & workspace uses 1-based `#block-1`!
		const dupFigInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fig-a',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.3 },
					lines: [],
					relationships: [],
				},
			],
		};
		const dupFigMd = ['![Diagram](fig.png)', '', '![Diagram](fig.png)'].join('\n');
		const dupFigRes = reconcileCheckpoint(
			'transformation',
			dupFigInv,
			parseTransformationMarkdown(dupFigMd, {
				assets: { 'fig.png': { src: 'fig.png', present: true } },
			}),
		);
		expect(dupFigRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(dupFigRes.findings.some(f => f.category === 'duplicate' && f.regionId === 'fig-a')).toBe(
			true,
		);

		const wsDir = createTempDir();
		writePageFile(wsDir, {
			frontmatter: {
				page: 1,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p1-b1',
					kind: 'paragraph',
					text: 'Hello world.',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		});
		const wsItems = transformationInputFromWorkspace(wsDir, [1]);
		expect(wsItems.items[0]?.location).toBe('pages/page-0001.md#block-1');
	});

	it('handles duplicated table rows without cellText slicing, catches interior inventions/duplicates, footnote sentence drops, page-2 tail attribution, and markdown parser boundaries', () => {
		// 1) Duplicated table row -> `conflicting` (`duplicate`), NOT `missing`!
		const tableInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 't-dup',
					page: 1,
					order: 0,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					lines: [{ nativeText: 'A|B' }, { nativeText: '1|2' }],
					relationships: [],
				},
			],
		};
		const dupTableMd = ['| A | B |', '| --- | --- |', '| 1 | 2 |', '| 1 | 2 |'].join('\n');
		const dupTableRes = reconcileCheckpoint(
			'transformation',
			tableInv,
			parseTransformationMarkdown(dupTableMd),
		);
		expect(dupTableRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(
			dupTableRes.findings.some(f => f.category === 'duplicate' && f.regionId === 't-dup'),
		).toBe(true);
		expect(dupTableRes.findings.some(f => f.category === 'missing')).toBe(false);

		// 2) Interior invented sentence AND interior duplicated sentence inside a 1-to-1 prose block!
		const intInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'int-1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'First sentence opens. Second sentence closes.' }],
					relationships: [],
				},
			],
		};
		const intHallRes = reconcileCheckpoint(
			'transformation',
			intInv,
			parseTransformationMarkdown(
				'First sentence opens. Completely hallucinated remark. Second sentence closes.',
			),
		);
		expect(
			intHallRes.findings.some(
				f => f.category === 'unsupported' && (f.outputText ?? '').includes('hallucinated remark'),
			),
		).toBe(true);

		const intDupInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'int-dup',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'First. Second. Third.' }],
					relationships: [],
				},
			],
		};
		const intDupRes = reconcileCheckpoint(
			'transformation',
			intDupInv,
			parseTransformationMarkdown('First. Second. Second. Third.'),
		);
		expect(intDupRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(
			intDupRes.findings.some(f => f.category === 'duplicate' && f.regionId === 'int-dup'),
		).toBe(true);

		// 3) One-word dropped sentence immediately after footnote marker (`...[1] Wait.`) -> missing!
		const fnDropInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fn-sent',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [
						{ nativeText: 'The early morning tide shifts slowly near the harbor wall.[1] Wait.' },
					],
					relationships: [],
				},
			],
		};
		const fnDropRes = reconcileCheckpoint(
			'transformation',
			fnDropInv,
			parseTransformationMarkdown('The early morning tide shifts slowly near the harbor wall.[1]'),
		);
		expect(fnDropRes.regions[0]?.disposition.state).toBe('missing');

		// 4) Page-2 invented tail attributes `page: 2` (NOT page 1) and deduplicates cleanly to `extraction`!
		const twoPageInv: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [
				{
					id: 'p1-a',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Page one normal paragraph.' }],
					relationships: [],
				},
				{
					id: 'p2-a',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Page two normal paragraph.' }],
					relationships: [],
				},
			],
		};
		const tailMulti = reconcileCheckpoints(twoPageInv, {
			extraction: {
				items: [
					{
						location: 'blocks#0',
						page: 1,
						order: 0,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
						bboxMeasured: true,
						lines: ['Page one normal paragraph.'],
					},
					{
						location: 'blocks#1',
						page: 2,
						order: 1,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
						bboxMeasured: true,
						lines: ['Page two normal paragraph. Hallucinated tail on page two.'],
					},
				],
			},
			transformation: parseTransformationMarkdown(
				'Page one normal paragraph.\n\nPage two normal paragraph. Hallucinated tail on page two.',
			),
		});
		expect(tailMulti.earliestFailingCheckpoint).toBe('extraction');
		expect(tailMulti.earliestFindings).toHaveLength(1);
		expect(tailMulti.earliestFindings[0]).toMatchObject({
			earliestCheckpoint: 'extraction',
			category: 'unsupported',
			page: 2,
		});

		// 5) Markdown parser: `|`-prose before `---` is NOT a table, and solo generated comment before `# Heading` does NOT swallow heading!
		const mdBoundary = [
			'Compare A | B carefully:',
			'---',
			'<!-- pdf2epub:generated:draft-notice -->',
			'# Real Chapter Heading',
		].join('\n');
		const parsedBoundary = parseTransformationMarkdown(mdBoundary);
		expect(parsedBoundary.items[0]?.kind).toBe('prose');
		expect(parsedBoundary.items[1]?.kind).toBe('heading');
		expect(parsedBoundary.items[1]?.generatedRole).toBeUndefined();
		expect(parsedBoundary.items[1]?.text).toBe('Real Chapter Heading');

		// 6) Scanned non-figure extraction bbox clipping uses disposition `conflicting` (`category: 'clipped'`)!
		const clippedNonFigInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'scan-clip',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.4 },
					lines: [
						{ bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 } },
						{ bbox: { x: 0.1, y: 0.45, width: 0.8, height: 0.05 } },
					],
					relationships: [],
				},
			],
		};
		const clippedNonFigRes = reconcileCheckpoint('extraction', clippedNonFigInv, {
			items: [
				{
					location: 'blocks#0',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					bboxMeasured: true,
					lines: ['Line 1', 'Line 2'],
				},
			],
		});
		expect(clippedNonFigRes.regions[0]?.disposition.state).toBe('conflicting');
		expect(clippedNonFigRes.findings[0]?.category).toBe('clipped');

		// 7) Deleted table sharing header does NOT steal intact later table; Markdown emphasis (`*...*`) is not flagged unsupported;
		//    and interior extra tokens inside equations are caught!
		const twoTablesInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'tbl-1',
					page: 1,
					order: 0,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Metric|Value' }, { nativeText: 'Alpha|10' }],
					relationships: [],
				},
				{
					id: 'tbl-2',
					page: 1,
					order: 1,
					kind: 'table',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Metric|Value' }, { nativeText: 'Beta|20' }],
					relationships: [],
				},
			],
		};
		const onlyTbl2Md = ['| Metric | Value |', '| --- | --- |', '| Beta | 20 |'].join('\n');
		const twoTablesRes = reconcileCheckpoint(
			'transformation',
			twoTablesInv,
			parseTransformationMarkdown(onlyTbl2Md),
		);
		expect(twoTablesRes.regions.find(r => r.id === 'tbl-1')?.disposition.state).toBe('missing');
		expect(twoTablesRes.regions.find(r => r.id === 'tbl-2')?.disposition.state).toBe('verified');

		const emphInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'em-1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					lines: [{ nativeText: 'Permit valid until dusk.' }],
					relationships: [],
				},
				{
					id: 'eq-1',
					page: 1,
					order: 1,
					kind: 'equation',
					bbox: { x: 0.1, y: 0.25, width: 0.5, height: 0.05 },
					lines: [{ nativeText: 'v = d / t' }],
					relationships: [],
				},
			],
		};
		const emphAndEqRes = reconcileCheckpoint(
			'transformation',
			emphInv,
			parseTransformationMarkdown('*Permit valid until dusk.*\n\nv = d + 999 / t'),
		);
		expect(emphAndEqRes.regions.find(r => r.id === 'em-1')?.disposition.state).toBe('verified');
		expect(emphAndEqRes.regions.find(r => r.id === 'eq-1')?.disposition.state).toBe('conflicting');
		expect(
			emphAndEqRes.findings.some(
				f => f.category === 'unsupported' && (f.outputText ?? '').includes('999'),
			),
		).toBe(true);
	});

	it('verifies raster equation text instead of treating asset presence as fidelity evidence', () => {
		const bbox = { x: 0.2, y: 0.3, width: 0.4, height: 0.08 };
		const result = reconcileCheckpoint(
			'transformation',
			{
				selectedPages: [1],
				regions: [
					{
						id: 'eq-raster',
						page: 1,
						order: 0,
						kind: 'equation',
						bbox,
						lines: [{ nativeText: 'E = mc^2' }],
						relationships: [],
					},
				],
			},
			{
				items: [
					{
						location: 'pages/page-0001.md#block-1',
						page: 1,
						order: 0,
						kind: 'equation',
						bbox,
						bboxMeasured: true,
						lines: ['E = mc^2'],
						text: 'E = mc^2',
						asset: { src: 'figures/equation.png', present: true },
					},
				],
			},
		);
		expect(result.regions[0]?.disposition).toEqual({
			state: 'verified',
			evidence: expect.stringContaining('Equation symbols verified'),
		});
		expect(result.findings).toEqual([]);
	});
});
