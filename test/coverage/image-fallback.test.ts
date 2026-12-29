import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	applyRecoveredCheckpointToWorkspace,
	refreshWorkspaceEvidenceFromSource,
} from '../../src/coverage/evidence.ts';
import {
	SourceImageFallbackHandler,
	type SourceImageFallbackOptions,
} from '../../src/coverage/image-fallback.ts';
import {
	type CheckpointInput,
	persistReconciliationPages,
	reconcileCheckpoint,
	transformationInputFromWorkspace,
} from '../../src/coverage/matcher.ts';
import {
	parsePackagedEpub,
	traceWorkspacePagesToPackagedChapters,
} from '../../src/coverage/packaging.ts';
import { COVERAGE_VERIFIER_VERSION, ENGINE_CAPABILITIES } from '../../src/coverage/provenance.ts';
import type { FallbackHandoffRequest } from '../../src/coverage/recovery.ts';
import { fingerprint, initializeCoverage, writeSourceInventory } from '../../src/coverage/store.ts';
import { buildEpubFromWorkspace, stitchPagesAndGroupChapters } from '../../src/epub/builder.ts';
import {
	parsePageDocument,
	readBookManifest,
	readPageFile,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { renderMarkdownPreview } from '../../src/web/markdown-preview.ts';

const PNG_BYTES = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);
const tempDirs: string[] = [];

function createTempDir(): string {
	const path = mkdtempSync(join(tmpdir(), 'pdf2epub-image-fallback-'));
	tempDirs.push(path);
	return path;
}

function request(overrides: Partial<FallbackHandoffRequest> = {}): FallbackHandoffRequest {
	return {
		regionId: 'equation-7',
		page: 7,
		kind: 'equation',
		checkpoint: 'transformation',
		bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
		contextBBox: { x: 0.17, y: 0.275, width: 0.46, height: 0.17 },
		cropScope: 'region',
		coveredRegionIds: ['equation-7'],
		cause: 'Nested fraction could not be verified',
		attemptedStrategies: ['native-text', 'higher-resolution'],
		observations: [],
		relationships: [],
		...overrides,
	};
}

function cleanConfidence() {
	return {
		composite: 1,
		ocr: 1,
		dictionary: 1,
		garble: 1,
		flagged: false,
		reasons: [],
	};
}

afterEach(() => {
	for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('production source-image fallback', () => {
	it('reuses and closes a renderer for one recovery pass', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		let opens = 0;
		let closes = 0;
		const rendered: string[] = [];
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			useRenderSession: true,
			provider: {
				async renderPageImage() {
					throw new Error('Expected the session renderer');
				},
				async openRenderSession(path) {
					expect(path).toBe(sourcePdf);
					opens++;
					return {
						async renderPageImage(options) {
							rendered.push(options.outputPath);
							writeFileSync(options.outputPath, PNG_BYTES);
							return options.outputPath;
						},
						async close() {
							closes++;
						},
					};
				},
			},
		});
		await Promise.all([handler.requestFallback(request()), handler.requestFallback(request())]);
		await handler.close();
		await handler.close();
		expect(opens).toBe(1);
		expect(rendered).toHaveLength(2);
		expect(closes).toBe(1);
	});

	it('closes a session after a rendering failure and releases the reserved path', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		let closed = false;
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			useRenderSession: true,
			provider: {
				async renderPageImage() {
					throw new Error('Unexpected non-session render');
				},
				async openRenderSession() {
					return {
						async renderPageImage() {
							throw new Error('render failed');
						},
						async close() {
							closed = true;
						},
					};
				},
			},
		});
		try {
			await expect(handler.requestFallback(request())).rejects.toThrow('render failed');
		} finally {
			await handler.close();
		}
		expect(closed).toBe(true);
		expect(existsSync(join(bookDir, 'pages', 'figures', 'page-0007-figure-1.png.lock'))).toBe(
			false,
		);
	});

	it.each([
		{
			label: 'nested fraction',
			overrides: {},
		},
		{
			label: 'ambiguous code operator',
			overrides: {
				regionId: 'code-7',
				kind: 'code' as const,
				bbox: { x: 0.31, y: 0.42, width: 0.08, height: 0.02 },
				cause: 'The printed comparison operator could not be verified',
			},
		},
		{
			label: 'shaded matrix',
			overrides: {
				regionId: 'matrix-7',
				kind: 'table' as const,
				bbox: { x: 0.2, y: 0.4, width: 0.42, height: 0.18 },
				cause: 'Shaded matrix boundaries are ambiguous',
			},
		},
		{
			label: 'crossed-out digits',
			overrides: {
				regionId: 'digits-7',
				kind: 'prose' as const,
				bbox: { x: 0.55, y: 0.22, width: 0.12, height: 0.03 },
				cause: 'Crossed-out digits conflict with the OCR reading',
			},
		},
		{
			label: 'faint diagram',
			overrides: {
				regionId: 'diagram-7',
				kind: 'figure' as const,
				bbox: { x: 0.16, y: 0.55, width: 0.48, height: 0.25 },
				cause: 'Faint diagram lines were not recoverable',
			},
		},
		{
			label: 'uncertain multi-page listing',
			overrides: {
				regionId: 'listing-7',
				kind: 'code' as const,
				bbox: { x: 0.18, y: 0.72, width: 0.64, height: 0.2 },
				cause: 'The listing continues beyond the page and cannot be verified',
				relationships: [
					{
						relation: 'continues' as const,
						targetPage: 8,
						targetRegionId: 'listing-8',
					},
				],
			},
		},
	])('renders the smallest measured region for $label without OCR text', async ({ overrides }) => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		let renderOptions:
			| Parameters<SourceImageFallbackOptions['provider']['renderPageImage']>[0]
			| undefined;
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			dpi: 300,
			provider: {
				async renderPageImage(options) {
					renderOptions = options;
					mkdirSync(dirname(options.outputPath), { recursive: true });
					writeFileSync(options.outputPath, PNG_BYTES);
					return options.outputPath;
				},
			},
		});
		const fallbackRequest = request(overrides);

		const replacement = await handler.requestFallback(fallbackRequest);

		expect(renderOptions).toMatchObject({
			crop: fallbackRequest.bbox,
			cropPadding: false,
		});
		expect(replacement).toMatchObject({
			bbox: fallbackRequest.bbox,
			alt: `Source image fallback for ${fallbackRequest.kind} on page 7`,
			asset: {
				src: expect.stringMatching(/^figures\/page-0007-figure-\d+\.png$/),
				present: true,
				width: 1,
				height: 1,
			},
		});
		expect(replacement?.asset.bytes).toEqual(new Uint8Array(PNG_BYTES));
		expect(existsSync(join(bookDir, 'pages', replacement?.asset.src ?? ''))).toBe(true);
		expect(replacement?.alt).not.toContain(fallbackRequest.cause);
	});

	it('reserves distinct asset paths for concurrent fallback requests', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const writes: string[] = [];
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			provider: {
				async renderPageImage(options) {
					writes.push(options.outputPath);
					await Promise.resolve();
					writeFileSync(options.outputPath, PNG_BYTES);
					return options.outputPath;
				},
			},
		});

		const replacements = await Promise.all([
			handler.requestFallback(request({ regionId: 'equation-7-a' })),
			handler.requestFallback(request({ regionId: 'equation-7-b' })),
		]);
		const paths = replacements.map(replacement => replacement?.asset.src);

		expect(new Set(paths).size).toBe(2);
		expect(new Set(writes).size).toBe(2);
	});

	it('reports a missing PDF as a systemic input failure before rendering', async () => {
		const bookDir = createTempDir();
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf: join(bookDir, 'missing.pdf'),
			provider: {
				async renderPageImage(options) {
					throw new Error(`unexpected render ${options.outputPath}`);
				},
			},
		});

		await expect(handler.requestFallback(request({ page: 3, regionId: 'code-3' }))).rejects.toEqual(
			expect.objectContaining({
				name: 'SystemicRecoveryError',
				code: 'MISSING_INPUT',
			}),
		);
	});

	it('treats exhausted or read-only storage as a systemic fallback failure', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			provider: {
				async renderPageImage() {
					throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
				},
			},
		});

		await expect(handler.requestFallback(request())).rejects.toMatchObject({
			name: 'SystemicRecoveryError',
			code: 'EXHAUSTED_STORAGE',
			originalCode: 'EROFS',
		});
	});

	it('identifies the source page when rendering produces no usable asset', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			provider: {
				async renderPageImage(options) {
					mkdirSync(dirname(options.outputPath), { recursive: true });
					writeFileSync(options.outputPath, PNG_BYTES.subarray(0, 33));
					return options.outputPath;
				},
			},
		});

		await expect(
			handler.requestFallback(request({ page: 4, regionId: 'matrix-4' })),
		).rejects.toMatchObject({
			name: 'Error',
			message: expect.stringContaining('page 4'),
		});
	});

	it('keeps an unrenderable crop local so recovery can continue', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			provider: {
				async renderPageImage() {
					throw new Error('PDF renderer could not load the page');
				},
			},
		});

		await expect(handler.requestFallback(request({ page: 9 }))).rejects.toMatchObject({
			name: 'Error',
			message: expect.stringContaining('page 9'),
		});
	});

	it('reconstructs grouped fallback evidence from a serialized workspace page', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const bbox = { x: 0, y: 0, width: 1, height: 1 };
		const coveredRegionIds = ['equation-7', 'diagram-7'];
		const fallbackRequest = request({
			bbox,
			contextBBox: bbox,
			cropScope: 'page',
			coveredRegionIds,
		});
		writePageFile(bookDir, {
			frontmatter: {
				page: 7,
				status: 'needs-review',
				confidence: 0.4,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p7-grouped',
					kind: 'paragraph',
					text: 'uncertain grouped content',
					bbox,
					confidence: {
						composite: 0.4,
						ocr: 0.4,
						dictionary: 0.4,
						garble: 0,
						flagged: true,
						reasons: ['group requires image fallback'],
					},
				},
			],
		});
		const expectedInput = transformationInputFromWorkspace(bookDir, [7]);
		const handler = new SourceImageFallbackHandler({
			bookDir,
			sourcePdf,
			provider: {
				async renderPageImage(options) {
					mkdirSync(dirname(options.outputPath), { recursive: true });
					writeFileSync(options.outputPath, PNG_BYTES);
					return options.outputPath;
				},
			},
		});
		const replacement = await handler.requestFallback(fallbackRequest);
		if (!replacement) throw new Error('Expected the fallback handler to render a replacement.');
		const fallbackText =
			replacement.alt ?? `Source image fallback for ${fallbackRequest.kind} on page 7`;
		const fallbackItem: CheckpointInput['items'][number] = {
			location: 'pages/page-0007.md#block-1',
			page: 7,
			order: 0,
			kind: 'figure',
			bbox: replacement.bbox,
			bboxMeasured: true,
			lines: [fallbackText],
			text: fallbackText,
			asset: {
				src: replacement.asset.src,
				present: replacement.asset.present,
				...(replacement.asset.svgContent !== undefined
					? { svgContent: replacement.asset.svgContent }
					: {}),
				...(replacement.asset.width !== undefined ? { widthPx: replacement.asset.width } : {}),
				...(replacement.asset.height !== undefined ? { heightPx: replacement.asset.height } : {}),
				sourceKind: fallbackRequest.kind,
				fallbackReason: fallbackRequest.cause,
				fallbackRegionIds: coveredRegionIds,
			},
		};

		expect(
			applyRecoveredCheckpointToWorkspace(bookDir, { items: [fallbackItem] }, expectedInput, [7]),
		).toEqual([7]);
		const serialized = readFileSync(join(bookDir, 'pages', 'page-0007.md'), 'utf8');
		const parsed = parsePageDocument(serialized);
		expect(parsed.blocks[0]?.sourceImage).toEqual({
			kind: 'equation',
			reason: fallbackRequest.cause,
			regionIds: coveredRegionIds,
			assetSha256: fingerprint(PNG_BYTES),
		});

		const reconstructed = transformationInputFromWorkspace(bookDir, [7]);
		expect(reconstructed.items[0]?.asset?.fallbackRegionIds).toEqual(coveredRegionIds);
		const reconciled = reconcileCheckpoint(
			'transformation',
			{
				selectedPages: [7],
				regions: [
					{
						id: 'equation-7',
						page: 7,
						order: 0,
						kind: 'equation',
						bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
						lines: [],
						relationships: [],
					},
					{
						id: 'diagram-7',
						page: 7,
						order: 1,
						kind: 'figure',
						bbox: { x: 0.16, y: 0.55, width: 0.48, height: 0.25 },
						lines: [],
						relationships: [],
					},
				],
			},
			reconstructed,
		);
		expect(reconciled.regions.map(region => region.disposition.state)).toEqual([
			'preserved',
			'preserved',
		]);
		expect(reconciled.findings).toEqual([]);
	});

	it('reconciles grouped fallbacks end to end after refresh', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'synthetic source PDF');
		const assetPath = 'figures/page-0007-figure-123.png';
		const bbox = { x: 0.1, y: 0.2, width: 0.8, height: 0.6 };
		const coveredRegionIds = ['equation-7', 'diagram-7'];
		mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
		writeFileSync(join(bookDir, 'pages', assetPath), PNG_BYTES);
		writePageFile(bookDir, {
			frontmatter: {
				page: 7,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p7-grouped',
					kind: 'paragraph',
					text: `![Source image fallback for equation on page 7](${assetPath})`,
					bbox,
					confidence: cleanConfidence(),
					sourceImage: {
						kind: 'equation',
						reason: 'The grouped technical block could not be transcribed safely.',
						regionIds: coveredRegionIds,
						assetSha256: fingerprint(PNG_BYTES),
					},
				},
			],
		});
		writeBookManifest(bookDir, {
			title: 'Refreshed Fallback Book',
			author: 'Test',
			language: 'en',
			sourcePdf,
			totalPages: 7,
			scannedPages: [7],
			threshold: 0.82,
			ocrEngine: 'mineru',
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			stats: {
				cleanPages: 1,
				flaggedPages: 0,
				reviewedPages: 0,
				totalFlaggedBlocks: 0,
			},
		});
		const manifest = {
			version: 1 as const,
			pdfSha256: fingerprint('synthetic source PDF'),
			selectedPages: [7],
			engine: 'mineru' as const,
			engineVersion: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
			configSha256: '1'.repeat(64),
			verifierVersion: COVERAGE_VERIFIER_VERSION,
		};
		const inventory = {
			selectedPages: [7],
			regions: [
				{
					id: 'equation-7',
					page: 7,
					order: 0,
					kind: 'equation' as const,
					bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
					lines: [],
					relationships: [],
				},
				{
					id: 'diagram-7',
					page: 7,
					order: 1,
					kind: 'figure' as const,
					bbox: { x: 0.16, y: 0.55, width: 0.48, height: 0.25 },
					lines: [{ nativeText: 'A' }],
					marks: [
						{
							kind: 'arrow' as const,
							bbox: { x: 0.35, y: 0.6, width: 0.2, height: 0.03 },
						},
					],
					relationships: [],
				},
			],
		};
		initializeCoverage(bookDir, manifest);
		writeSourceInventory(bookDir, manifest, inventory);
		persistReconciliationPages({
			bookDir,
			manifest,
			result: reconcileCheckpoint(
				'transformation',
				inventory,
				transformationInputFromWorkspace(bookDir, [7]),
			),
		});

		let recoveryRuns = 0;
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			preferPersistedInventory: true,
			recoveryExecutor: {
				async runStrategy() {
					recoveryRuns++;
					return { observations: [] };
				},
			},
		});

		if (!refreshed.ok) throw new Error(`${refreshed.reason}: ${refreshed.details}`);
		expect(recoveryRuns).toBe(0);
		expect(refreshed.ok && refreshed.pages[0]?.regions).toMatchObject([
			{
				id: 'equation-7',
				disposition: { state: 'preserved' },
				outputs: [
					{
						assetPath,
						fallbackReason: 'The grouped technical block could not be transcribed safely.',
					},
				],
			},
			{
				id: 'diagram-7',
				disposition: { state: 'preserved' },
				outputs: [
					{
						assetPath,
						fallbackReason: 'The grouped technical block could not be transcribed safely.',
					},
				],
			},
		]);
		expect(transformationInputFromWorkspace(bookDir, [7]).items[0]?.asset).toMatchObject({
			src: assetPath,
			fallbackRegionIds: coveredRegionIds,
		});

		const epubPath = join(bookDir, 'refreshed-fallback.epub');
		const built = await buildEpubFromWorkspace({ bookDir, outputPath: epubPath });
		expect(existsSync(epubPath)).toBe(true);
		expect(built.report.summary.preservedImageRegions).toBe(2);
		expect(built.report.sections.imageRegions.map(region => region.regionId).sort()).toEqual(
			[...coveredRegionIds].sort(),
		);
	});

	it('round-trips measured fallback metadata and replaces only the affected workspace block', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'source');
		const fallbackRequest = request({
			bbox: { x: 0.23456789, y: 0.34567891, width: 0.41234567, height: 0.12345679 },
		});
		const assetPath = 'figures/page-0007-figure-123.png';
		mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
		writeFileSync(join(bookDir, 'pages', assetPath), PNG_BYTES);
		const original: PageDocument = {
			frontmatter: {
				page: 7,
				status: 'needs-review',
				confidence: 0.4,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p7-before',
					kind: 'paragraph',
					text: 'Adjacent prose stays selectable.',
					bbox: { x: 0.15, y: 0.15, width: 0.7, height: 0.05 },
					confidence: cleanConfidence(),
				},
				{
					id: 'p7-equation',
					kind: 'code',
					text: 'uncertain OCR guess',
					bbox: fallbackRequest.bbox,
					confidence: {
						composite: 0.4,
						ocr: 0.4,
						dictionary: 0.4,
						garble: 0,
						flagged: true,
						reasons: ['low confidence'],
					},
				},
				{
					id: 'p7-after',
					kind: 'paragraph',
					text: 'Following prose also remains selectable.',
					bbox: { x: 0.15, y: 0.48, width: 0.7, height: 0.05 },
					confidence: cleanConfidence(),
				},
			],
		};
		writePageFile(bookDir, original);
		const expectedInput = transformationInputFromWorkspace(bookDir, [7]);
		const before = expectedInput.items[0];
		const uncertain = expectedInput.items[1];
		const after = expectedInput.items[2];
		if (!before || !uncertain || !after) {
			throw new Error('Expected the workspace fixture to contain three blocks.');
		}
		writeBookManifest(bookDir, {
			title: 'Fallback Book',
			author: 'Test',
			language: 'en',
			sourcePdf,
			totalPages: 7,
			scannedPages: [7],
			threshold: 0.82,
			ocrEngine: 'mineru',
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			stats: {
				cleanPages: 0,
				flaggedPages: 1,
				reviewedPages: 0,
				totalFlaggedBlocks: 1,
			},
		});
		const replacementInput: CheckpointInput = {
			items: [
				before,
				{
					location: 'fallback:transformation:p7:equation-7',
					page: 7,
					order: uncertain.order,
					kind: 'figure',
					bbox: fallbackRequest.bbox,
					bboxMeasured: true,
					lines: ['Source image fallback for equation on page 7'],
					text: 'Source image fallback for equation on page 7',
					asset: {
						src: assetPath,
						present: true,
						widthPx: 1,
						heightPx: 1,
						sourceKind: 'equation',
						fallbackReason: 'Nested fraction could not be verified',
					},
				},
				after,
			],
		};

		expect(
			applyRecoveredCheckpointToWorkspace(bookDir, replacementInput, expectedInput, [7]),
		).toEqual([7]);
		const saved = readPageFile(bookDir, 7);

		expect(saved.blocks).toHaveLength(3);
		expect(saved.blocks[0]?.text).toBe('Adjacent prose stays selectable.');
		expect(saved.blocks[1]).toMatchObject({
			kind: 'paragraph',
			text: `![Source image fallback for equation on page 7](${assetPath})`,
			bbox: fallbackRequest.bbox,
			confidence: { flagged: false },
			sourceImage: {
				kind: 'equation',
				reason: 'Nested fraction could not be verified',
			},
		});
		expect(saved.blocks[2]?.text).toBe('Following prose also remains selectable.');
		expect(saved.blocks.some(block => block.text.includes('uncertain OCR guess'))).toBe(false);
		expect(saved.frontmatter).toMatchObject({
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
		});
		expect(readBookManifest(bookDir).stats).toEqual({
			cleanPages: 1,
			flaggedPages: 0,
			reviewedPages: 0,
			totalFlaggedBlocks: 0,
		});

		const serialized = readFileSync(join(bookDir, 'pages', 'page-0007.md'), 'utf8');
		expect(renderMarkdownPreview(parsePageDocument(serialized).blocks[1]?.text ?? '')).toContain(
			`src="/api/figures/page-0007-figure-123.png"`,
		);
		const { chapters } = stitchPagesAndGroupChapters([saved], 'Book');
		expect(chapters[0]?.items.map(item => item.kind)).toEqual(['paragraph', 'figure', 'paragraph']);

		const inventory = {
			selectedPages: [7],
			regions: [
				{
					id: 'prose-before-7',
					page: 7,
					order: 0,
					kind: 'prose' as const,
					bbox: { x: 0.15, y: 0.15, width: 0.7, height: 0.05 },
					lines: [{ nativeText: 'Adjacent prose stays selectable.' }],
					relationships: [],
				},
				{
					id: 'equation-7',
					page: 7,
					order: 1,
					kind: 'equation' as const,
					bbox: fallbackRequest.bbox,
					lines: [],
					relationships: [],
				},
				{
					id: 'prose-after-7',
					page: 7,
					order: 2,
					kind: 'prose' as const,
					bbox: { x: 0.15, y: 0.48, width: 0.7, height: 0.05 },
					lines: [{ nativeText: 'Following prose also remains selectable.' }],
					relationships: [],
				},
			],
		};
		const reconciled = reconcileCheckpoint(
			'transformation',
			inventory,
			transformationInputFromWorkspace(bookDir, [7]),
		);
		expect(reconciled.regions.map(region => region.disposition.state)).toEqual([
			'verified',
			'preserved',
			'verified',
		]);
		expect(reconciled.regions[1]?.outputs[0]).toMatchObject({
			assetPath,
			fallbackReason: 'Nested fraction could not be verified',
		});
		expect(reconciled.findings).toEqual([]);

		const epubPath = join(bookDir, 'fallback.epub');
		await buildEpubFromWorkspace({ bookDir, outputPath: epubPath });
		const packaged = await parsePackagedEpub(epubPath);
		expect(packaged.packageStatus).toBe('valid');
		const packagedReconciliation = reconcileCheckpoint(
			'packaging',
			inventory,
			packaged.checkpointInput ?? { items: [] },
		);
		expect(packagedReconciliation.regions.map(region => region.disposition.state)).toEqual([
			'verified',
			'preserved',
			'verified',
		]);
		expect(packagedReconciliation.findings).toEqual([]);
		const packagedText = JSON.stringify(
			packaged.checkpointInput?.items.map(item => ({
				kind: item.kind,
				text: item.text,
				asset: item.asset?.src,
			})),
		);
		expect(packagedText.match(/Source image fallback for equation on page 7/g)).toHaveLength(1);
		expect(packagedText).not.toContain('uncertain OCR guess');
		expect(packagedText).toContain('Adjacent prose stays selectable.');
		expect(packagedText).toContain('Following prose also remains selectable.');
		expect(
			traceWorkspacePagesToPackagedChapters(
				[saved],
				'Fallback Book',
				packaged.checkpointInput?.items,
			).map(entry => entry.packagedLocations.length),
		).toEqual([1, 1, 1]);
	});

	it('isolates malformed source-image metadata as explicit review evidence', () => {
		const malformed = [
			'---',
			'page: 7',
			'status: clean',
			'confidence: 1',
			'flaggedBlocks: 0',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
			'<!-- @source-image id="equation-7" bbox="0.2,0.3,0.4,0.12" kind="ZXF1YXRpb24" reason="ZmFsbGJhY2s" -->',
			'![Source image fallback for equation on page 7](figures/page-0007-figure-001.png)',
		].join('\n');

		const parsed = parsePageDocument(malformed);
		expect(parsed.blocks).toHaveLength(1);
		expect(parsed.blocks[0]).toMatchObject({
			text: '![Source image fallback for equation on page 7](figures/page-0007-figure-001.png)',
			confidence: {
				flagged: true,
				reasons: [
					expect.stringContaining('Source-image annotation is missing its closing marker.'),
				],
			},
		});
		expect(parsed.blocks[0]?.sourceImage).toBeUndefined();
	});

	it('persists one canonical fallback image link with the original source kind', () => {
		const bookDir = createTempDir();
		const assetPath = 'figures/page-0007-figure-901.png';
		mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
		writeFileSync(join(bookDir, 'pages', assetPath), PNG_BYTES);
		writePageFile(bookDir, {
			frontmatter: {
				page: 7,
				status: 'needs-review',
				confidence: 0.5,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'table-7',
					kind: 'paragraph',
					text: 'Ambiguous table',
					bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
					confidence: {
						composite: 0.5,
						ocr: 0.5,
						dictionary: 0.5,
						garble: 0.5,
						flagged: true,
						reasons: ['ambiguous'],
					},
				},
			],
		});
		const expectedInput = transformationInputFromWorkspace(bookDir, [7]);
		const input: CheckpointInput = {
			items: [
				{
					location: 'pages/page-0007.md#block-1',
					page: 7,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
					bboxMeasured: true,
					text: `![Existing fallback](${assetPath})`,
					lines: [`![Existing fallback](${assetPath})`],
					asset: {
						src: assetPath,
						present: true,
						sourceKind: 'table',
						fallbackReason: 'Ambiguous table boundaries',
					},
				},
			],
		};

		applyRecoveredCheckpointToWorkspace(bookDir, input, expectedInput, [7]);
		const block = readPageFile(bookDir, 7).blocks[0];
		expect(block?.kind).toBe('paragraph');
		expect(block?.text).toBe(`![Existing fallback](${assetPath})`);
		expect(block?.text.match(/!\[/g)).toHaveLength(1);
		expect(block?.sourceImage?.kind).toBe('table');
	});

	it('does not persist source-image metadata when the fallback asset has no path', () => {
		const bookDir = createTempDir();
		writePageFile(bookDir, {
			frontmatter: {
				page: 7,
				status: 'needs-review',
				confidence: 0.5,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'code-7',
					kind: 'paragraph',
					text: 'Ambiguous code',
					bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
					confidence: {
						composite: 0.5,
						ocr: 0.5,
						dictionary: 0.5,
						garble: 0.5,
						flagged: true,
						reasons: ['ambiguous'],
					},
				},
			],
		});
		const expectedInput = transformationInputFromWorkspace(bookDir, [7]);
		const input: CheckpointInput = {
			items: [
				{
					location: 'pages/page-0007.md#block-1',
					page: 7,
					order: 0,
					kind: 'code',
					bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.12 },
					bboxMeasured: true,
					text: 'Ambiguous code',
					lines: ['Ambiguous code'],
					asset: {
						present: true,
						sourceKind: 'code',
						fallbackReason: 'Ambiguous operator',
					},
				},
			],
		};

		applyRecoveredCheckpointToWorkspace(bookDir, input, expectedInput, [7]);
		const block = readPageFile(bookDir, 7).blocks[0];
		expect(block?.sourceImage).toBeUndefined();
		expect(block?.kind).toBe('code');
	});
});
