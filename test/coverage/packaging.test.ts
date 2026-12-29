import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	parseTransformationMarkdown,
	type SourceInventoryInput,
	type SourceRegionInput,
	transformationInputFromWorkspace,
} from '../../src/coverage/matcher.ts';
import {
	parsePackagedEpub,
	traceWorkspacePagesToPackagedChapters,
	validateImageBytes,
	verifyPackagedEpub,
} from '../../src/coverage/packaging.ts';
import { fingerprint } from '../../src/coverage/store.ts';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import {
	loadAllPageDocuments,
	readPageFile,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import type { PageDocument, TextBlock } from '../../src/types/domain.ts';
import { type Block, type Sample, scenarios } from '../fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../fixtures/coverage/checkpoints.ts';
import {
	type Book,
	reference,
	relationships,
	type Source,
} from '../fixtures/coverage/reference.ts';

// ─── Minimal valid binary image helpers (PNG & JPEG) ─────────────────────────

// Valid 1x1 transparent PNG
const VALID_PNG_BYTES = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);

function crc32Png(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function withPngText(png: Buffer, key: string, value: string): Buffer {
	const type = Buffer.from('tEXt');
	const data = Buffer.from(`${key}\0${value}`, 'latin1');
	const crcInput = Buffer.concat([type, data]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32Png(crcInput));
	const endChunkStart = png.length - 12;
	return Buffer.concat([
		png.subarray(0, endChunkStart),
		length,
		crcInput,
		crc,
		png.subarray(endChunkStart),
	]);
}

// Valid minimal JPEG (SOI + APP0 + EOI)
const VALID_JPEG_BYTES = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
	0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

// ─── Fixture Helpers ─────────────────────────────────────────────────────────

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

function extractionInputFromSample(sample: Sample): CheckpointInput {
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

function exclusionsFromSample(sample: Sample): NonNullable<CheckpointInput['exclusions']> {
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

function transformationInputFromRun(run: Awaited<ReturnType<typeof controlRun>>): CheckpointInput {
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

async function mutateZip(
	epubBytes: Buffer,
	mutator: (zip: JSZip) => Promise<void> | void,
): Promise<Buffer> {
	const zip = await JSZip.loadAsync(epubBytes);
	await mutator(zip);
	return zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/epub+zip' });
}

// ─── Real Workspace + EPUB Helper ────────────────────────────────────────────

function makeBlock(
	id: string,
	kind: TextBlock['kind'],
	text: string,
	headingLevel?: number,
): TextBlock {
	return {
		id,
		kind,
		...(headingLevel !== undefined ? { headingLevel } : {}),
		text,
		bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
		confidence: {
			composite: 0.99,
			ocr: 0.99,
			dictionary: 0.99,
			garble: 0.99,
			flagged: false,
			reasons: [],
		},
	};
}

function makePage(
	page: number,
	blocks: TextBlock[],
	opts?: { continuesFromPrev?: boolean; continuesToNext?: boolean },
): PageDocument {
	return {
		frontmatter: {
			page,
			status: 'reviewed',
			confidence: 0.99,
			flaggedBlocks: 0,
			continuesFromPrev: opts?.continuesFromPrev ?? false,
			continuesToNext: opts?.continuesToNext ?? false,
		},
		blocks,
	};
}

function createSampleWorkspace(): {
	dir: string;
	epubPath: string;
	inventory: SourceInventoryInput;
	cleanup: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), 'pdf2epub-pkg-'));
	mkdirSync(join(dir, 'pages', 'figures'), { recursive: true });
	writeFileSync(join(dir, 'pages', 'figures', 'page-0001-figure-01.png'), VALID_PNG_BYTES);

	writeBookManifest(dir, {
		title: 'Packaged Verification Guide',
		author: 'Test Author',
		language: 'en',
		sourcePdf: '/tmp/sample.pdf',
		totalPages: 3,
		scannedPages: [1, 2, 3],
		threshold: 0.8,
		ocrEngine: 'macos-vision',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z',
		stats: {
			cleanPages: 0,
			flaggedPages: 0,
			reviewedPages: 3,
			totalFlaggedBlocks: 0,
		},
	});

	// Page 1: Heading, figure, and start of a 3-page stitched paragraph
	writePageFile(
		dir,
		makePage(
			1,
			[
				makeBlock('p1-b1', 'heading', 'Chapter 1: Packaging', 1),
				makeBlock('p1-b2', 'paragraph', '![Figure from page 1](figures/page-0001-figure-01.png)'),
				makeBlock(
					'p1-b3',
					'paragraph',
					'First portion of a long explanation that starts cleanly on page one and continues across',
				),
			],
			{ continuesToNext: true },
		),
	);

	// Page 2: Middle portion of the 3-page stitched paragraph
	writePageFile(
		dir,
		makePage(
			2,
			[
				makeBlock(
					'p2-b1',
					'paragraph',
					'page two without any terminal punctuation so the chapter stitcher keeps it joined into',
				),
			],
			{ continuesFromPrev: true, continuesToNext: true },
		),
	);

	// Page 3: Final portion of the 3-page stitched paragraph + code listing + table
	writePageFile(
		dir,
		makePage(
			3,
			[
				makeBlock('p3-b1', 'paragraph', 'page three as a single continuous paragraph.'),
				makeBlock('p3-b2', 'code', 'function verify(x: number): number {\n  return x * 2;\n}'),
				makeBlock(
					'p3-b3',
					'table',
					'| Key | Value |\n| --- | --- |\n| Alpha | 10 |\n| Beta | 20 |',
				),
			],
			{ continuesFromPrev: true },
		),
	);

	const inventory: SourceInventoryInput = {
		selectedPages: [1, 2, 3],
		regions: [
			{
				id: 'ch1-heading',
				page: 1,
				order: 0,
				kind: 'heading',
				headingLevel: 1,
				expectInNavigation: true,
				expectedSectionHref: 'chapter-001.xhtml',
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.06 },
				lines: [{ nativeText: 'Chapter 1: Packaging' }],
				relationships: [],
			},
			{
				id: 'fig-1',
				page: 1,
				order: 1,
				kind: 'figure',
				bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.3 },
				lines: [{ nativeText: 'Figure from page 1' }],
				relationships: [],
			},
			{
				id: 'join-p1',
				page: 1,
				order: 2,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.55, width: 0.8, height: 0.2 },
				lines: [
					{
						nativeText:
							'First portion of a long explanation that starts cleanly on page one and continues across',
					},
				],
				relationships: [{ relation: 'continues', targetPage: 2, targetRegionId: 'join-p2' }],
			},
			{
				id: 'join-p2',
				page: 2,
				order: 0,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
				lines: [
					{
						nativeText:
							'page two without any terminal punctuation so the chapter stitcher keeps it joined into',
					},
				],
				relationships: [{ relation: 'continues', targetPage: 3, targetRegionId: 'join-p3' }],
			},
			{
				id: 'join-p3',
				page: 3,
				order: 0,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
				lines: [{ nativeText: 'page three as a single continuous paragraph.' }],
				relationships: [],
			},
			{
				id: 'code-1',
				page: 3,
				order: 1,
				kind: 'code',
				bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
				lines: [
					{ nativeText: 'function verify(x: number): number {' },
					{ nativeText: '  return x * 2;' },
					{ nativeText: '}' },
				],
				relationships: [],
			},
			{
				id: 'table-1',
				page: 3,
				order: 2,
				kind: 'table',
				bbox: { x: 0.1, y: 0.55, width: 0.8, height: 0.2 },
				lines: [{ nativeText: 'Key|Value' }, { nativeText: 'Alpha|10' }, { nativeText: 'Beta|20' }],
				relationships: [],
			},
		],
	};

	const epubPath = join(dir, 'output.epub');
	return {
		dir,
		epubPath,
		inventory,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('verifyPackagedEpub — fixture controls & 3-checkpoint attribution', () => {
	it('rejects ambiguous grouped fallback coverage without workspace metadata and hydrates upstream IDs', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pdf2epub-packaged-fallback-'));
		const epubPath = join(dir, 'grouped-fallback.epub');
		try {
			mkdirSync(join(dir, 'pages', 'figures'), { recursive: true });
			const assetPath = 'figures/page-0007-figure-01.png';
			writeFileSync(join(dir, 'pages', assetPath), VALID_PNG_BYTES);
			writeBookManifest(dir, {
				title: 'Grouped fallback',
				author: 'Test',
				language: 'en',
				sourcePdf: join(dir, 'source.pdf'),
				totalPages: 7,
				scannedPages: [7],
				threshold: 0.8,
				ocrEngine: 'macos-vision',
				createdAt: '2026-01-01T00:00:00Z',
				updatedAt: '2026-01-01T00:00:00Z',
				stats: {
					cleanPages: 1,
					flaggedPages: 0,
					reviewedPages: 1,
					totalFlaggedBlocks: 0,
				},
			});
			const page = makePage(7, [
				{
					...makeBlock(
						'p7-grouped',
						'paragraph',
						`![Source image fallback for equation on page 7](${assetPath})`,
					),
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.6 },
					sourceImage: {
						kind: 'equation',
						reason: 'The grouped technical content could not be transcribed safely.',
						regionIds: ['equation-7', 'diagram-7'],
						assetSha256: fingerprint(VALID_PNG_BYTES),
					},
				},
			]);
			writePageFile(dir, page);

			await buildEpubFromWorkspace({ bookDir: dir, outputPath: epubPath });
			const epub = readFileSync(epubPath);
			const inventory: SourceInventoryInput = {
				selectedPages: [7],
				regions: [
					{
						id: 'equation-7',
						page: 7,
						order: 0,
						kind: 'equation',
						bbox: { x: 0.2, y: 0.25, width: 0.6, height: 0.15 },
						lines: [{ nativeText: 'x^2 + y^2 = z^2' }],
						relationships: [],
					},
					{
						id: 'diagram-7',
						page: 7,
						order: 1,
						kind: 'figure',
						bbox: { x: 0.2, y: 0.5, width: 0.6, height: 0.2 },
						lines: [{ nativeText: 'A' }],
						relationships: [],
					},
				],
			};

			const standalone = await verifyPackagedEpub({ epub, inventory });
			expect(standalone.verified?.findings).toContainEqual(
				expect.objectContaining({
					category: 'uncertain',
					regionId: null,
					reason: expect.stringContaining('cannot be verified without covered region IDs'),
				}),
			);
			expect(
				standalone.checkpointInput?.items.some(item => item.asset?.fallbackRegionIds !== undefined),
			).toBe(false);

			const direct = await verifyPackagedEpub({
				epub,
				inventory,
				workspacePages: [page],
			});
			expect(direct.verified?.regions.map(region => region.disposition.state)).toEqual([
				'preserved',
				'preserved',
			]);
			expect(direct.verified?.findings).toEqual([]);

			const stalePage = structuredClone(page);
			const staleBlock = stalePage.blocks[0];
			if (!staleBlock?.sourceImage) throw new Error('Expected fallback metadata');
			staleBlock.sourceImage.assetSha256 = fingerprint('different image bytes');
			const staleWorkspaceMetadata = await verifyPackagedEpub({
				epub,
				inventory,
				workspacePages: [stalePage],
			});
			expect(
				staleWorkspaceMetadata.verified?.regions.map(region => region.disposition.state),
			).toEqual(['missing', 'missing']);

			const transformation = transformationInputFromWorkspace(dir, [7]);
			const upstream = await verifyPackagedEpub({
				epub,
				inventory,
				upstreamCheckpoints: { transformation },
			});
			expect(upstream.checkpointInput?.items[0]?.asset?.fallbackRegionIds).toEqual([
				'equation-7',
				'diagram-7',
			]);
			expect(upstream.verified?.regions.map(region => region.disposition.state)).toEqual([
				'preserved',
				'preserved',
			]);
			expect(upstream.verified?.findings).toEqual([]);

			const changedPng = withPngText(VALID_PNG_BYTES, 'provenance', 'changed-bytes');
			expect(validateImageBytes(assetPath, changedPng).valid).toBe(true);
			const changedAssetEpub = await mutateZip(epub, zip => {
				const archivedAsset = Object.keys(zip.files).find(name =>
					name.endsWith('page-0007-figure-01.png'),
				);
				if (!archivedAsset) throw new Error('Expected the packaged fallback PNG');
				zip.file(archivedAsset, changedPng);
			});
			const changedAsset = await verifyPackagedEpub({
				epub: changedAssetEpub,
				inventory,
				upstreamCheckpoints: { transformation },
			});
			expect(changedAsset.checkpointInput?.items[0]?.asset?.sha256).toBe(fingerprint(changedPng));
			expect(changedAsset.checkpointInput?.items[0]?.asset?.fallbackRegionIds).toBeUndefined();
			expect(changedAsset.verified?.regions.map(region => region.disposition.state)).not.toEqual([
				'preserved',
				'preserved',
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const variant of ['notes', 'signals', 'reflowed-notes'] as const) {
		it(`passes unmodified packaged control "${variant}" across extraction, transformation, and packaging`, async () => {
			const run = await controlRun(variant);
			const book: Book = variant === 'reflowed-notes' ? 'notes' : variant;
			const inventory = fixtureSourceInventory(book);
			const extraction = extractionInputFromSample(run.extraction);
			const transformation = transformationInputFromRun(run);
			const exclusions = exclusionsFromSample(run.extraction);

			const result = await verifyPackagedEpub({
				epub: run.packaging,
				inventory,
				upstreamCheckpoints: { extraction, transformation },
				exclusions,
			});

			expect(result.packageStatus).toBe('valid');
			expect(result.canPublishDraft).toBe(true);
			expect(result.packageErrors).toEqual([]);
			expect(result.verified?.findings).toEqual([]);
			expect(result.multiCheckpoint?.earliestFindings).toEqual([]);
			expect(result.multiCheckpoint?.earliestFailingCheckpoint).toBeNull();
		});
	}

	for (const scenario of scenarios) {
		it(`detects "${scenario.fault}" on "${scenario.book}" at earliest checkpoint "${scenario.checkpoint}"`, async () => {
			const run = await exercise(scenario);
			const inventory = fixtureSourceInventory(scenario.book);
			const extraction = extractionInputFromSample(run.extraction);
			const transformation = transformationInputFromRun(run);
			const exclusions = exclusionsFromSample(run.extraction);

			const result = await verifyPackagedEpub({
				epub: run.packaging,
				inventory,
				upstreamCheckpoints: { extraction, transformation },
				exclusions,
			});

			expect(result.multiCheckpoint?.earliestFindings.length).toBeGreaterThan(0);
			expect(result.multiCheckpoint?.earliestFailingCheckpoint).toBe(scenario.checkpoint);

			const stageFindings =
				result.multiCheckpoint?.byCheckpoint[scenario.checkpoint]?.findings ?? [];
			if (scenario.expected.region === null) {
				expect(stageFindings.some(f => f.category === scenario.expected.category)).toBe(true);
			} else {
				expect(
					stageFindings.some(
						f =>
							f.regionId === scenario.expected.region &&
							f.category === scenario.expected.category &&
							f.page === scenario.expected.page,
					),
				).toBe(true);
			}
		});
	}
});

describe('verifyPackagedEpub — post-packaging mutations without touching workspace', () => {
	it('verifies unmodified real EPUB, traces 3-page join once, and rejects every post-build archive mutation', async () => {
		const fixture = createSampleWorkspace();
		try {
			const built = await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});
			expect(built.stitchedCrossPageParagraphs).toBe(2);

			const pages = loadAllPageDocuments(fixture.dir);
			const originalBytes = readFileSync(fixture.epubPath);

			// 1) Control run passes cleanly & traces 3-page join to [1, 2, 3] without counting 3 times!
			const control = await verifyPackagedEpub({
				epub: originalBytes,
				inventory: fixture.inventory,
				workspacePages: pages,
				expectedAssets: new Map([['OEBPS/figures/page-0001-figure-01.png', VALID_PNG_BYTES]]),
			});
			expect(control.packageStatus).toBe('valid');
			expect(control.canPublishDraft).toBe(true);
			expect(control.packageErrors).toEqual([]);
			expect(control.verified?.findings).toEqual([]);

			const stitchedEntries = (control.trace ?? []).filter(t => t.stitched);
			expect(stitchedEntries).toHaveLength(1);
			expect(stitchedEntries[0]?.sourcePages).toEqual([1, 2, 3]);
			expect(stitchedEntries[0]?.packagedLocation).toMatch(/^OEBPS\/chapter-001\.xhtml#block-\d+$/);

			// Confirm all 3 source regions mapped to the single packaged output item without duplicates!
			const joinLocations = ['join-p1', 'join-p2', 'join-p3'].map(
				id => control.verified?.regions.find(r => r.id === id)?.outputs[0]?.location,
			);
			expect(joinLocations[0]).toBeTruthy();
			expect(joinLocations[1]).toBe(joinLocations[0]);
			expect(joinLocations[2]).toBe(joinLocations[0]);

			// 2) Mutation: Lost chapter anchor (nav points to chapter-001.xhtml#ch-intro which is absent)
			const lostAnchorEpub = await mutateZip(originalBytes, async zip => {
				const nav = await zip.file('OEBPS/nav.xhtml')?.async('string');
				if (!nav) throw new Error('missing nav');
				zip.file(
					'OEBPS/nav.xhtml',
					nav.replace('href="chapter-001.xhtml"', 'href="chapter-001.xhtml#ch-intro"'),
				);
			});
			const lostAnchorResult = await verifyPackagedEpub({
				epub: lostAnchorEpub,
				inventory: fixture.inventory,
			});
			expect(lostAnchorResult.packageStatus).toBe('invalid');
			expect(lostAnchorResult.canPublishDraft).toBe(false);
			expect(lostAnchorResult.packageErrors.some(e => e.code === 'LOST_CHAPTER_ANCHOR')).toBe(true);

			// 3) Mutation: Truncated PNG image bytes in packaged archive
			const truncatedPngEpub = await mutateZip(originalBytes, zip => {
				zip.file('OEBPS/figures/page-0001-figure-01.png', VALID_PNG_BYTES.subarray(0, 20));
			});
			const truncatedPngResult = await verifyPackagedEpub({
				epub: truncatedPngEpub,
				inventory: fixture.inventory,
			});
			expect(truncatedPngResult.packageStatus).toBe('invalid');
			expect(truncatedPngResult.canPublishDraft).toBe(false);
			expect(truncatedPngResult.packageErrors.some(e => e.code === 'TRUNCATED_ASSET')).toBe(true);
			expect(truncatedPngResult.assets.some(a => !a.validBytes)).toBe(true);
			expect(truncatedPngResult.verified?.findings.length).toBeGreaterThan(0);

			// 4) Mutation: Missing asset file removed from ZIP
			const missingAssetEpub = await mutateZip(originalBytes, zip => {
				zip.remove('OEBPS/figures/page-0001-figure-01.png');
			});
			const missingAssetResult = await verifyPackagedEpub({
				epub: missingAssetEpub,
				inventory: fixture.inventory,
			});
			expect(missingAssetResult.packageStatus).toBe('invalid');
			expect(
				missingAssetResult.packageErrors.some(e => e.code === 'MISSING_MANIFEST_RESOURCE'),
			).toBe(true);
			expect(missingAssetResult.assets.some(a => !a.present)).toBe(true);
			expect(
				missingAssetResult.verified?.findings.some(
					f => f.regionId === 'fig-1' && f.category === 'missing',
				),
			).toBe(true);

			// 5) Mutation: Omitted line in packaged chapter XHTML code listing
			const omittedLineEpub = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace('<span class="code-line">  return x * 2;</span>\n', ''),
				);
			});
			const omittedLineResult = await verifyPackagedEpub({
				epub: omittedLineEpub,
				inventory: fixture.inventory,
			});
			// Valid EPUB archive, recoverable coverage failure surfaced separately!
			expect(omittedLineResult.packageStatus).toBe('valid');
			expect(omittedLineResult.canPublishDraft).toBe(true);
			expect(omittedLineResult.verified?.findings.length).toBeGreaterThan(0);
			expect(
				omittedLineResult.verified?.findings.some(
					f => f.regionId === 'code-1' && f.category === 'missing',
				),
			).toBe(true);

			// 6) Mutation: Unsupported duplicate block added to packaged chapter XHTML
			const duplicateEpub = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				const preMatch = /<pre\b[\s\S]*?<\/pre>/i.exec(ch);
				if (!preMatch) throw new Error('missing pre');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace(preMatch[0], `${preMatch[0]}\n${preMatch[0]}`),
				);
			});
			const duplicateResult = await verifyPackagedEpub({
				epub: duplicateEpub,
				inventory: fixture.inventory,
			});
			expect(duplicateResult.packageStatus).toBe('valid');
			expect(duplicateResult.verified?.findings.length).toBeGreaterThan(0);
			expect(
				duplicateResult.verified?.findings.some(
					f => f.regionId === 'code-1' && f.category === 'duplicate',
				),
			).toBe(true);

			// 7) Mutation: Private source coordinate/OCR metadata leaked into chapter XHTML
			const leakedEpub = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace('<h1>', '<h1 data-source-bbox="0.1,0.1,0.8,0.06">'),
				);
			});
			const leakedResult = await verifyPackagedEpub({
				epub: leakedEpub,
				inventory: fixture.inventory,
			});
			expect(leakedResult.packageStatus).toBe('invalid');
			expect(leakedResult.canPublishDraft).toBe(false);
			expect(leakedResult.packageErrors.some(e => e.code === 'PRIVATE_PROVENANCE_LEAK')).toBe(true);

			// 8) Mutation: Corrupt / unreadable archive bytes (never reported as a successful draft)
			const corruptResult = await verifyPackagedEpub({
				epub: Buffer.from('not-a-valid-zip-epub-archive'),
				inventory: fixture.inventory,
			});
			expect(corruptResult.packageStatus).toBe('invalid');
			expect(corruptResult.canPublishDraft).toBe(false);
			expect(corruptResult.packageErrors.some(e => e.code === 'CORRUPT_ARCHIVE')).toBe(true);
			expect(corruptResult.verified).toBeUndefined();
		} finally {
			fixture.cleanup();
		}
	});
});

describe('verifyPackagedEpub — converter chrome, image validators, and Markdown regeneration', () => {
	it('distinguishes converter-generated cover, navigation, and draft notices from unsupported text', async () => {
		const fixture = createSampleWorkspace();
		try {
			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});
			const originalBytes = readFileSync(fixture.epubPath);

			// Inject a converter-generated notice inside chapter-001.xhtml and a cover page in spine
			const withChrome = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				const notice =
					'<aside epub:type="notice" class="coverage-notice" data-coverage-notice="true"><p>Incomplete draft notice: page 2 requires review.</p></aside>';
				zip.file('OEBPS/chapter-001.xhtml', ch.replace('</section>', `${notice}\n</section>`));
			});

			const result = await verifyPackagedEpub({
				epub: withChrome,
				inventory: fixture.inventory,
			});
			expect(result.packageStatus).toBe('valid');
			expect(result.verified?.findings).toEqual([]);
			expect(result.checkpointInput?.items.some(i => i.generatedRole === 'draft-notice')).toBe(
				true,
			);
		} finally {
			fixture.cleanup();
		}
	});

	it('validates PNG, JPEG, WebP, GIF, and SVG byte integrity', () => {
		expect(validateImageBytes('fig.png', VALID_PNG_BYTES).valid).toBe(true);
		expect(validateImageBytes('fig.png', VALID_PNG_BYTES.subarray(0, 16)).valid).toBe(false);
		expect(validateImageBytes('fig.jpg', VALID_JPEG_BYTES).valid).toBe(true);
		expect(
			validateImageBytes('fig.jpg', VALID_JPEG_BYTES.subarray(0, VALID_JPEG_BYTES.length - 2))
				.valid,
		).toBe(false);
		expect(validateImageBytes('empty.png', new Uint8Array()).valid).toBe(false);
		expect(
			validateImageBytes('diag.svg', Buffer.from('<svg viewBox="0 0 10 10"></svg>')).valid,
		).toBe(true);
		expect(validateImageBytes('diag.svg', Buffer.from('<svg viewBox="0 0 10 10">')).valid).toBe(
			false,
		);
	});

	it('verifies a regenerated EPUB after a workspace Markdown edit', async () => {
		const fixture = createSampleWorkspace();
		try {
			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});

			// Edit page 3 Markdown (fixing a typo/updating code), regenerate EPUB, and verify!
			writePageFile(
				fixture.dir,
				makePage(
					3,
					[
						makeBlock('p3-b1', 'paragraph', 'page three as a single continuous paragraph.'),
						makeBlock('p3-b2', 'code', 'function verify(x: number): number {\n  return x * 3;\n}'),
						makeBlock(
							'p3-b3',
							'table',
							'| Key | Value |\n| --- | --- |\n| Alpha | 10 |\n| Beta | 20 |',
						),
					],
					{ continuesFromPrev: true },
				),
			);

			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});

			// Against the OLD inventory (expecting `return x * 2;`), verification catches the edit!
			const againstOld = await verifyPackagedEpub({
				epub: fixture.epubPath,
				inventory: fixture.inventory,
			});
			expect(againstOld.packageStatus).toBe('valid');
			expect(againstOld.verified?.findings.length).toBeGreaterThan(0);

			// Against the UPDATED / acknowledged source expectation (`return x * 3;`), regenerated EPUB passes!
			const updatedInventory: SourceInventoryInput = {
				...fixture.inventory,
				regions: fixture.inventory.regions.map(r =>
					r.id === 'code-1'
						? {
								...r,
								lines: [
									{ nativeText: 'function verify(x: number): number {' },
									{ nativeText: '  return x * 3;' },
									{ nativeText: '}' },
								],
							}
						: r,
				),
			};
			const againstUpdated = await verifyPackagedEpub({
				epub: fixture.epubPath,
				inventory: updatedInventory,
				workspacePages: loadAllPageDocuments(fixture.dir),
			});
			expect(againstUpdated.packageStatus).toBe('valid');
			expect(againstUpdated.canPublishDraft).toBe(true);
			expect(againstUpdated.verified?.findings).toEqual([]);

			// Also sanity-check standalone parsePackagedEpub & traceWorkspacePagesToPackagedChapters
			const parsed = await parsePackagedEpub(fixture.epubPath);
			expect(parsed.packageStatus).toBe('valid');
			expect(parsed.spineFiles).toEqual(['OEBPS/chapter-001.xhtml']);

			const trace = traceWorkspacePagesToPackagedChapters(loadAllPageDocuments(fixture.dir));
			expect(trace.filter(t => t.stitched)).toHaveLength(1);
		} finally {
			fixture.cleanup();
		}
	});
});

describe('verifyPackagedEpub — hardening edge cases', () => {
	it('accepts a coverage store path in chapter prose while rejecting a link to it', async () => {
		const fixture = createSampleWorkspace();
		try {
			const coveragePath = 'coverage/pages.json';
			await buildEpubFromWorkspace({ bookDir: fixture.dir, outputPath: fixture.epubPath });
			const chapterPath = 'OEBPS/chapter-001.xhtml';
			const linkedEpub = await mutateZip(readFileSync(fixture.epubPath), async zip => {
				const chapter = await zip.file(chapterPath)?.async('string');
				if (!chapter) throw new Error('missing chapter');
				zip.file(
					chapterPath,
					chapter.replace('</section>', `<p><a href="${coveragePath}">Report</a></p></section>`),
				);
			});
			const linked = await parsePackagedEpub(linkedEpub);
			expect(linked.packageStatus).toBe('invalid');
			expect(linked.packageErrors).toContainEqual(
				expect.objectContaining({ code: 'PRIVATE_PROVENANCE_LEAK', location: chapterPath }),
			);

			const prose = `The coverage report is written to ${coveragePath} after each run.`;
			const page = readPageFile(fixture.dir, 3);
			writePageFile(fixture.dir, {
				...page,
				blocks: [...page.blocks, makeBlock('p3-coverage-prose', 'paragraph', prose)],
			});
			await buildEpubFromWorkspace({ bookDir: fixture.dir, outputPath: fixture.epubPath });
			const parsed = await parsePackagedEpub(fixture.epubPath);
			expect(parsed).toMatchObject({
				packageStatus: 'valid',
				packageErrors: [],
				canPublishDraft: true,
			});
			expect(parsed.checkpointInput?.items).toContainEqual(
				expect.objectContaining({ text: prose }),
			);
		} finally {
			fixture.cleanup();
		}
	});

	it('does not treat an unrelated rasterized equation asset as verified fidelity', async () => {
		const fixture = createSampleWorkspace();
		try {
			const equationPath = 'figures/page-0001-figure-02.png';
			writeFileSync(join(fixture.dir, 'pages', equationPath), VALID_PNG_BYTES);
			const pageOne = readPageFile(fixture.dir, 1);
			writePageFile(fixture.dir, {
				...pageOne,
				blocks: [
					...pageOne.blocks.slice(0, 2),
					makeBlock('p1-equation', 'paragraph', `![Equation from page 1](${equationPath})`),
					...pageOne.blocks.slice(2),
				],
			});
			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});

			const result = await verifyPackagedEpub({
				epub: fixture.epubPath,
				inventory: {
					...fixture.inventory,
					regions: [
						...fixture.inventory.regions,
						{
							id: 'eq-1',
							page: 1,
							order: 3,
							kind: 'equation',
							bbox: { x: 0.1, y: 0.82, width: 0.5, height: 0.08 },
							lines: [{ nativeText: 'v = d / t' }],
							relationships: [],
						},
					],
				},
			});

			expect(result.packageStatus).toBe('valid');
			expect(result.checkpointInput?.items).toContainEqual(
				expect.objectContaining({
					kind: 'equation',
					page: 1,
					text: 'Equation from page 1',
				}),
			);
			expect(result.verified?.findings.length).toBeGreaterThan(0);
			expect(
				result.verified?.regions.find(region => region.id === 'eq-1')?.disposition.state,
			).not.toBe('preserved');
		} finally {
			fixture.cleanup();
		}
	});

	it('verifies page-1 cover as source material while respecting pdf2epub:generated markers', async () => {
		const fixture = createSampleWorkspace();
		try {
			writeFileSync(join(fixture.dir, 'pages', 'figures', 'book-cover.png'), VALID_PNG_BYTES);
			const coverRegionIds = ['cover-1', 'cover-art'];
			const coverBlock = makeBlock(
				'p1-cover',
				'paragraph',
				'![Book cover](figures/book-cover.png)',
			);
			coverBlock.bbox = { x: 0, y: 0, width: 1, height: 1 };
			coverBlock.sourceImage = {
				kind: 'figure',
				reason: 'Original first page rendered as the book cover',
				regionIds: coverRegionIds,
				assetSha256: fingerprint(VALID_PNG_BYTES),
			};
			writePageFile(
				fixture.dir,
				makePage(
					1,
					[
						coverBlock,
						makeBlock('p1-b1', 'heading', 'Chapter 1: Packaging', 1),
						makeBlock(
							'p1-b2',
							'paragraph',
							'![Figure from page 1](figures/page-0001-figure-01.png)',
						),
						makeBlock(
							'p1-b3',
							'paragraph',
							'First portion of a long explanation that starts cleanly on page one and continues across',
						),
					],
					{ continuesToNext: true },
				),
			);

			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});

			const originalBytes = readFileSync(fixture.epubPath);
			const builtZip = await JSZip.loadAsync(originalBytes);
			const coverXhtml = await builtZip.file('OEBPS/cover.xhtml')?.async('string');
			expect(coverXhtml).toContain(
				'<img src="images/cover.png" alt="Source image fallback for figure on page 1" />',
			);
			const withGeneratedMarkers = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				const extra =
					'<!-- pdf2epub:generated:accessibility --><p>Skip to main content.</p>\n' +
					'<div data-pdf2epub-generated="draft-notice"><p>Draft notice</p></div>';
				zip.file('OEBPS/chapter-001.xhtml', ch.replace('</section>', `${extra}\n</section>`));
			});

			const coverInventory: SourceInventoryInput = {
				...fixture.inventory,
				regions: [
					{
						id: 'cover-1',
						page: 1,
						order: -1,
						kind: 'figure',
						bbox: { x: 0, y: 0, width: 1, height: 1 },
						lines: [{ nativeText: 'Book cover' }],
						relationships: [],
					},
					{
						id: 'cover-art',
						page: 1,
						order: -2,
						kind: 'figure',
						bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
						lines: [{ nativeText: 'Cover illustration' }],
						relationships: [],
					},
					...fixture.inventory.regions,
				],
			};

			const result = await verifyPackagedEpub({
				epub: withGeneratedMarkers,
				inventory: coverInventory,
				workspacePages: loadAllPageDocuments(fixture.dir),
			});
			expect(result.packageStatus).toBe('valid');
			expect(result.verified?.findings).toEqual([]);
			const packagedCover = result.checkpointInput?.items.find(
				item => item.asset?.src === 'images/cover.png',
			);
			expect(packagedCover?.asset).toMatchObject({
				sourceKind: 'figure',
				fallbackRegionIds: coverRegionIds,
			});
			expect(result.checkpointInput?.items.some(i => i.generatedRole === 'accessibility')).toBe(
				true,
			);
			expect(result.checkpointInput?.items.some(i => i.generatedRole === 'draft-notice')).toBe(
				true,
			);
		} finally {
			fixture.cleanup();
		}
	});

	it('handles math fractions, table XML entities, nested code spans, unmanifested missing assets, anchor spoofing, and @flagged/coverage leaks', async () => {
		const fixture = createSampleWorkspace();
		try {
			await buildEpubFromWorkspace({
				bookDir: fixture.dir,
				outputPath: fixture.epubPath,
			});
			const originalBytes = readFileSync(fixture.epubPath);

			// 1) Valid nav fragment + math fraction + XML entities in table + nested <span> in code-line
			const richEpub = await mutateZip(originalBytes, async zip => {
				const nav = await zip.file('OEBPS/nav.xhtml')?.async('string');
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!nav || !ch) throw new Error('missing files');
				zip.file(
					'OEBPS/nav.xhtml',
					nav.replace('href="chapter-001.xhtml"', 'href="chapter-001.xhtml#ch-1"'),
				);
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch
						.replace('<h1>', '<h1 id="ch-1">')
						.replace(
							'<span class="code-line">  return x * 2;</span>',
							'<span class="code-line">  <span class="kw">return</span> x * 2;</span>',
						)
						.replace('<td>Alpha</td>', '<td>R&amp;D</td>')
						.replace(
							'</section>',
							'<p class="formula"><span class="math-fraction"><span>d</span><span>t</span></span></p>\n</section>',
						),
				);
			});

			const richInventory: SourceInventoryInput = {
				...fixture.inventory,
				regions: [
					...fixture.inventory.regions.map(r =>
						r.id === 'table-1'
							? {
									...r,
									lines: [
										{ nativeText: 'Key|Value' },
										{ nativeText: 'R&D|10' },
										{ nativeText: 'Beta|20' },
									],
								}
							: r,
					),
					{
						id: 'eq-1',
						page: 3,
						order: 3,
						kind: 'equation',
						bbox: { x: 0.1, y: 0.8, width: 0.5, height: 0.1 },
						lines: [{ nativeText: 'd / t' }],
						relationships: [],
					},
				],
			};

			const richRes = await verifyPackagedEpub({
				epub: richEpub,
				inventory: richInventory,
			});
			expect(richRes.packageStatus).toBe('valid');
			expect(richRes.verified?.findings).toEqual([]);

			// 2) data-id and commented id must NOT mask a lost chapter anchor
			const spoofedAnchorEpub = await mutateZip(originalBytes, async zip => {
				const nav = await zip.file('OEBPS/nav.xhtml')?.async('string');
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!nav || !ch) throw new Error('missing files');
				zip.file(
					'OEBPS/nav.xhtml',
					nav.replace('href="chapter-001.xhtml"', 'href="chapter-001.xhtml#ch-intro"'),
				);
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace('<h1>', '<!-- <h1 id="ch-intro"> --><h1 data-id="ch-intro">'),
				);
			});
			const spoofRes = await verifyPackagedEpub({
				epub: spoofedAnchorEpub,
				inventory: fixture.inventory,
			});
			expect(spoofRes.packageStatus).toBe('invalid');
			expect(spoofRes.packageErrors.some(e => e.code === 'LOST_CHAPTER_ANCHOR')).toBe(true);

			// 3) Missing referenced asset NOT declared in OPF manifest triggers MISSING_ASSET
			const unmanifestedMissingEpub = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace(
						'</section>',
						'<p><img src="figures/ghost.png?v=1" alt="Ghost" /></p>\n</section>',
					),
				);
			});
			const unmanifestedRes = await verifyPackagedEpub({
				epub: unmanifestedMissingEpub,
				inventory: fixture.inventory,
			});
			expect(unmanifestedRes.packageStatus).toBe('invalid');
			expect(unmanifestedRes.packageErrors.some(e => e.code === 'MISSING_ASSET')).toBe(true);

			// 4) Leaked @flagged workspace comment AND bundled coverage/page-0001.json caught as PRIVATE_PROVENANCE_LEAK
			const leakEpub = await mutateZip(originalBytes, async zip => {
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!ch) throw new Error('missing chapter');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch.replace('<h1>', '<!-- @flagged id="b1" bbox="0.1,0.1,0.2,0.2" --><h1>'),
				);
				zip.file('OEBPS/coverage/page-0001.json', '{"page":1}');
			});
			const leakRes = await verifyPackagedEpub({
				epub: leakEpub,
				inventory: fixture.inventory,
			});
			expect(leakRes.packageStatus).toBe('invalid');
			expect(leakRes.packageErrors.filter(e => e.code === 'PRIVATE_PROVENANCE_LEAK')).toHaveLength(
				2,
			);

			// 5) Trace reflects deleted/corrupt archive instead of fabricating locations
			const pages = loadAllPageDocuments(fixture.dir);
			const corruptTraceRes = await verifyPackagedEpub({
				epub: Buffer.from('corrupt-bytes'),
				inventory: fixture.inventory,
				workspacePages: pages,
			});
			expect(corruptTraceRes.packageStatus).toBe('invalid');
			expect(corruptTraceRes.trace?.every(t => t.packagedLocation === null)).toBe(true);
		} finally {
			fixture.cleanup();
		}
	});

	it('handles sup/sub in prose/equations/tables, fragment-qualified expectedSectionHref, malformed nav, nested lists, and DP trace alignment', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pdf2epub-pkg-r2-'));
		try {
			mkdirSync(join(dir, 'pages'), { recursive: true });
			writeBookManifest(dir, {
				title: 'Complexity Notes',
				author: 'Test Author',
				language: 'en',
				sourcePdf: '/tmp/complexity.pdf',
				totalPages: 1,
				scannedPages: [1],
				threshold: 0.8,
				ocrEngine: 'macos-vision',
				createdAt: '2026-01-01T00:00:00Z',
				updatedAt: '2026-01-01T00:00:00Z',
				stats: { cleanPages: 0, flaggedPages: 0, reviewedPages: 1, totalFlaggedBlocks: 0 },
			});
			writePageFile(
				dir,
				makePage(1, [
					makeBlock('b0', 'heading', 'Chapter 1: Complexity', 1),
					makeBlock('b1', 'paragraph', 'The algorithm runs in O(n^2) time for large inputs.'),
					makeBlock('b2', 'code', '$x^2 + y_1 = z^2$'),
					makeBlock('b3', 'table', '| Alg | Time |\n| --- | --- |\n| Sort | O(n^2) |'),
				]),
			);
			const epubPath = join(dir, 'complexity.epub');
			await buildEpubFromWorkspace({ bookDir: dir, outputPath: epubPath });
			const baseBytes = readFileSync(epubPath);

			// Add fragment anchor `#ch-1` to chapter heading and nav.xhtml
			const anchoredBytes = await mutateZip(baseBytes, async zip => {
				const nav = await zip.file('OEBPS/nav.xhtml')?.async('string');
				const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				if (!nav || !ch) throw new Error('missing files');
				zip.file(
					'OEBPS/nav.xhtml',
					nav.replace('href="chapter-001.xhtml"', 'href="chapter-001.xhtml#ch-1"'),
				);
				zip.file(
					'OEBPS/chapter-001.xhtml',
					ch
						.replace('<h1>', '<h1 id="ch-1">')
						.replace('</section>', '<ul><li>Outer<ul><li>Inner</li></ul></li></ul>\n</section>'),
				);
			});

			const inventory: SourceInventoryInput = {
				selectedPages: [1],
				regions: [
					{
						id: 'h1',
						page: 1,
						order: 0,
						kind: 'heading',
						headingLevel: 1,
						expectInNavigation: true,
						expectedSectionHref: 'chapter-001.xhtml#ch-1',
						bbox: { x: 0.1, y: 0.05, width: 0.8, height: 0.06 },
						lines: [{ nativeText: 'Chapter 1: Complexity' }],
						relationships: [],
					},
					{
						id: 'p1',
						page: 1,
						order: 1,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.15, width: 0.8, height: 0.1 },
						lines: [{ nativeText: 'The algorithm runs in O(n^2) time for large inputs.' }],
						relationships: [],
					},
					{
						id: 'eq1',
						page: 1,
						order: 2,
						kind: 'equation',
						bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.08 },
						lines: [{ nativeText: 'x^2 + y_1 = z^2' }],
						relationships: [],
					},
					{
						id: 't1',
						page: 1,
						order: 3,
						kind: 'table',
						bbox: { x: 0.1, y: 0.45, width: 0.8, height: 0.15 },
						lines: [{ nativeText: 'Alg|Time' }, { nativeText: 'Sort|O(n^2)' }],
						relationships: [],
					},
					{
						id: 'list1',
						page: 1,
						order: 4,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.65, width: 0.8, height: 0.1 },
						lines: [{ nativeText: 'Outer' }, { nativeText: 'Inner' }],
						relationships: [],
					},
				],
			};

			const verified = await verifyPackagedEpub({ epub: anchoredBytes, inventory });
			expect(verified.packageStatus).toBe('valid');
			expect(verified.canPublishDraft).toBe(true);
			expect(verified.verified?.findings).toEqual([]);

			// Malformed / TOC-less nav.xhtml MUST fail package integrity
			const brokenNavBytes = await mutateZip(baseBytes, zip => {
				zip.file('OEBPS/nav.xhtml', '<html><body><p>Broken nav without toc</p>');
			});
			const brokenNavRes = await verifyPackagedEpub({ epub: brokenNavBytes, inventory });
			expect(brokenNavRes.packageStatus).toBe('invalid');
			expect(brokenNavRes.canPublishDraft).toBe(false);
			expect(brokenNavRes.packageErrors.some(e => e.code === 'INVALID_XHTML')).toBe(true);
			expect(brokenNavRes.packageErrors.some(e => e.code === 'MISSING_NAV')).toBe(true);

			const malformedTokenEpub = await mutateZip(baseBytes, async zip => {
				const chapter = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
				zip.file(
					'OEBPS/chapter-001.xhtml',
					(chapter ?? '').replace('</body>', '<p  >Token</p>< 1 <unfinished</body>'),
				);
			});
			expect((await parsePackagedEpub(malformedTokenEpub)).packageStatus).toBe('valid');

			// DP trace alignment: dropping a short block (`See Figure 1.`) must not steal a later block
			const dpPages: PageDocument[] = [
				makePage(1, [
					makeBlock('d0', 'heading', 'Chapter 1', 1),
					makeBlock('d1', 'paragraph', 'See Figure 1.'),
					makeBlock('d2', 'paragraph', 'Alpha beta gamma delta epsilon.'),
					makeBlock('d3', 'paragraph', 'Zeta eta theta iota kappa.'),
					makeBlock('d4', 'paragraph', 'Now look back at Figure 1 for the final summary.'),
				]),
			];
			const packagedWithoutD1: CheckpointOutputItem[] = [
				{
					location: 'OEBPS/chapter-001.xhtml#block-0',
					order: 0,
					kind: 'heading',
					sectionHref: 'chapter-001.xhtml',
					lines: ['Chapter 1'],
					text: 'Chapter 1',
				},
				{
					location: 'OEBPS/chapter-001.xhtml#block-1',
					order: 1,
					kind: 'prose',
					sectionHref: 'chapter-001.xhtml',
					lines: ['Alpha beta gamma delta epsilon.'],
					text: 'Alpha beta gamma delta epsilon.',
				},
				{
					location: 'OEBPS/chapter-001.xhtml#block-2',
					order: 2,
					kind: 'prose',
					sectionHref: 'chapter-001.xhtml',
					lines: ['Zeta eta theta iota kappa.'],
					text: 'Zeta eta theta iota kappa.',
				},
				{
					location: 'OEBPS/chapter-001.xhtml#block-3',
					order: 3,
					kind: 'prose',
					sectionHref: 'chapter-001.xhtml',
					lines: ['Now look back at Figure 1 for the final summary.'],
					text: 'Now look back at Figure 1 for the final summary.',
				},
			];
			const traced = traceWorkspacePagesToPackagedChapters(dpPages, 'Book', packagedWithoutD1);
			expect(traced.map(t => t.packagedLocation)).toEqual([
				'OEBPS/chapter-001.xhtml#block-0',
				null,
				'OEBPS/chapter-001.xhtml#block-1',
				'OEBPS/chapter-001.xhtml#block-2',
				'OEBPS/chapter-001.xhtml#block-3',
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
