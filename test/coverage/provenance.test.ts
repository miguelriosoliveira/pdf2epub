import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
	applyRecoveredCheckpointToWorkspace,
	refreshWorkspaceEvidenceFromSource,
} from '../../src/coverage/evidence.ts';
import { LocalOcrRecoveryExecutor } from '../../src/coverage/local-ocr-recovery.ts';
import { transformationInputFromWorkspace } from '../../src/coverage/matcher.ts';
import { CoverageManifestSchema } from '../../src/coverage/model.ts';
import {
	acknowledgeUserModification,
	beginWorkspaceStateManifestMigration,
	COVERAGE_VERIFIER_VERSION,
	captureOcrBatchProvenance,
	computePageContentDigest,
	computeRecognitionConfigSha256,
	getEngineCapabilities,
	getTrustedOcrBounds,
	getTrustedOcrMarginReadings,
	getUnacknowledgedEditLocations,
	getUnchangedLegacySourceImageFallbackLocations,
	inspectWorkspaceCoverage,
	MARKDOWN_PLACEHOLDER_BBOX,
	migrateWorkspaceStateManifestFingerprint,
	persistOcrProvenance,
	reconcileWorkspaceEdits,
	recordRegionRetry,
	resumeWorkspaceStateManifestMigration,
	verifyLegacyWorkspaceFromSource,
} from '../../src/coverage/provenance.ts';
import type { ImageFallbackHandler, LocalStrategyExecutor } from '../../src/coverage/recovery.ts';
import {
	fingerprint,
	initializeCoverage,
	manifestFingerprint,
	readCoveragePage,
	writeCoveragePage,
	writeSourceInventory,
} from '../../src/coverage/store.ts';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import {
	readPageFile,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import { applyGlmReading } from '../../src/ocr/glm-ocr.ts';
import { importMineruArchive } from '../../src/ocr/mineru-import.ts';
import { attachMineruGlmProvenance } from '../../src/ocr/mineru-provider.ts';
import { writeStructuredOcrToWorkspace } from '../../src/pipeline/scan-writer.ts';
import type { OcrPageResult, PageDocument } from '../../src/types/domain.ts';
import { startReviewServer } from '../../src/web/server.ts';
import { generateNotesPdf } from '../fixtures/coverage/generate.ts';
import { notesBenchmarkReference } from '../fixtures/coverage/reference.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const NOTES_PDF = resolve(import.meta.dirname, '../fixtures/coverage/notes.pdf');
const SIGNALS_PDF = resolve(import.meta.dirname, '../fixtures/coverage/signals.pdf');

function makeBookManifest(
	bookDir: string,
	sourcePdf: string,
	pages: number[],
	engine: 'mineru' | 'macos-vision' | 'tesseract' = 'mineru',
) {
	const now = new Date().toISOString();
	writeBookManifest(bookDir, {
		title: 'Coverage Test Book',
		author: 'Test Author',
		language: 'en',
		sourcePdf,
		totalPages: Math.max(...pages, 1),
		scannedPages: pages,
		threshold: 0.82,
		ocrEngine: engine,
		createdAt: now,
		updatedAt: now,
		stats: { cleanPages: pages.length, flaggedPages: 0, reviewedPages: 0, totalFlaggedBlocks: 0 },
	});
}

describe('OCR provenance, workspace edits and reloads (01.05)', () => {
	it('retains measured OCR margin readings only while the original page is unchanged', async () => {
		const bookDir = createTempDir();
		const line = {
			text: 'Section 002',
			confidence: 0.96,
			bbox: { x: 0.1, y: 0.02, width: 0.3, height: 0.02 },
		};
		const page: PageDocument = {
			frontmatter: {
				page: 2,
				runningHeaders: ['Section 002'],
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		};
		writePageFile(bookDir, page);
		const captured = captureOcrBatchProvenance({
			engine: 'macos-vision',
			ocrPages: [
				{
					page: 2,
					widthPx: 1200,
					heightPx: 1800,
					lines: [line, { ...line, source: 'text-layer' }],
					textLayerLines: [{ ...line, source: 'text-layer' }],
				},
			],
			documents: [page],
		});
		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint('margin source'),
			engine: 'macos-vision',
			configSha256: fingerprint('margin settings'),
			selectedPages: [2],
			documents: [page],
			provenance: captured,
		});
		expect(getTrustedOcrMarginReadings(bookDir, saved.manifest).get(2)).toEqual([line]);
		page.frontmatter.runningHeaders = ['Reader edited the margin'];
		writePageFile(bookDir, page);
		expect(getTrustedOcrMarginReadings(bookDir, saved.manifest).size).toBe(0);
		expect(reconcileWorkspaceEdits(bookDir, saved.manifest).status).toBe('reconciled');
		expect(getTrustedOcrMarginReadings(bookDir, saved.manifest).size).toBe(0);
		const state = JSON.parse(
			readFileSync(join(bookDir, 'coverage', 'workspace-state.json'), 'utf8'),
		) as {
			pages: Record<string, { originalOcrMarginReadings?: (typeof line)[] }>;
		};
		expect(state.pages['2']?.originalOcrMarginReadings).toEqual([line]);
	});

	it('uses attested OCR confidence only for verified recovered headings', async () => {
		const bookDir = createTempDir();
		const sourcePdf = join(bookDir, 'notes.pdf');
		writeFileSync(sourcePdf, generateNotesPdf(5));
		const selectedPages = [1, 2, 3, 4, 5];
		const sectionLines = notesBenchmarkReference(5);
		const documents = selectedPages.map<PageDocument>(page => ({
			frontmatter: {
				page,
				runningHeaders: [page === 3 ? 'Secti0n 003' : `Section ${String(page).padStart(3, '0')}`],
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks:
				page === 4
					? [
							{
								id: 'p4-original-review',
								kind: 'heading',
								headingLevel: 1,
								text: 'Section 004',
								bbox: MARKDOWN_PLACEHOLDER_BBOX,
								confidence: {
									composite: 0.4,
									ocr: 0.4,
									dictionary: 1,
									garble: 1,
									flagged: true,
									reasons: ['preexisting-review'],
								},
							},
						]
					: [],
		}));
		const ocrPages: OcrPageResult[] = selectedPages.map(page => {
			const line = sectionLines[`p${page}-section`];
			if (!line) throw new Error(`Missing independent section reference for page ${page}`);
			return {
				page,
				widthPx: 1200,
				heightPx: 1800,
				lines: [
					{
						text: page === 3 ? 'Secti0n 003' : (line.lines[0] ?? ''),
						confidence: page === 2 ? 0.4 : 0.96,
						bbox: line.bbox,
					},
				],
			};
		});
		makeBookManifest(bookDir, sourcePdf, selectedPages, 'macos-vision');
		for (const document of documents) writePageFile(bookDir, document);
		const provenance = captureOcrBatchProvenance({
			engine: 'macos-vision',
			ocrPages,
			documents,
		});
		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint(readFileSync(sourcePdf)),
			engine: 'macos-vision',
			configSha256: fingerprint('attested margin settings'),
			selectedPages,
			documents,
			provenance,
		});
		const local = new LocalOcrRecoveryExecutor({ sourcePdf });
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy(request) {
					return request.strategy === 'native-text'
						? local.runStrategy(request)
						: { observations: [] };
				},
			},
		});
		if (!refreshed.ok) throw new Error(refreshed.details);

		const accepted = readPageFile(bookDir, 1).blocks.find(block => block.text === 'Section 001');
		const lowConfidence = readPageFile(bookDir, 2).blocks.find(
			block => block.text === 'Section 002',
		);
		const mismatched = readPageFile(bookDir, 3).blocks.find(block => block.text === 'Section 003');
		const preexisting = readPageFile(bookDir, 4).blocks.find(block => block.text === 'Section 004');
		expect(accepted).toMatchObject({
			kind: 'heading',
			confidence: { flagged: false, reasons: [] },
		});
		expect(lowConfidence?.confidence).toMatchObject({ flagged: true });
		expect(lowConfidence?.confidence.reasons).toContain('ocr:0.40');
		expect(mismatched?.confidence).toMatchObject({ flagged: true });
		expect(preexisting?.confidence).toMatchObject({
			flagged: true,
			reasons: ['preexisting-review'],
		});
		// The original digest remains tied to extraction and cannot be rebound after recovery edits.
		expect(getTrustedOcrMarginReadings(bookDir, refreshed.manifest).size).toBe(0);
		expect(getTrustedOcrMarginReadings(bookDir, saved.manifest).size).toBe(0);
	});

	it('trusts original OCR bounds only while the whole page and its assets remain unchanged', async () => {
		const bookDir = createTempDir();
		const bbox = { x: 0.1, y: 0.2, width: 0.4, height: 0.05 };
		const page: PageDocument = {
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
					text: 'Original OCR text',
					bbox,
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
		};
		writePageFile(bookDir, page);
		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint('trusted bounds source'),
			engine: 'mineru',
			configSha256: fingerprint('trusted bounds settings'),
			selectedPages: [1],
			documents: [page],
			provenance: [
				{
					page: 1,
					blocks: [
						{
							blockId: 'p1-b1',
							kind: 'prose',
							bbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: '1',
									bbox,
									bboxMeasured: true,
									text: 'Original OCR text',
								},
							],
							extractedText: 'Original OCR text',
						},
					],
				},
			],
		});
		expect(getTrustedOcrBounds(bookDir, saved.manifest).get('pages/page-0001.md#block-1')).toEqual({
			bbox,
			text: 'Original OCR text',
			kind: 'prose',
		});
		const record = saved.pages[0];
		if (!record) throw new Error('Expected initial OCR coverage record');
		writeCoveragePage(bookDir, saved.manifest, { ...record, regions: [] });
		expect(getTrustedOcrBounds(bookDir, saved.manifest).get('pages/page-0001.md#block-1')).toEqual({
			bbox,
			text: 'Original OCR text',
			kind: 'prose',
		});
		writeCoveragePage(bookDir, saved.manifest, record);
		const block = page.blocks[0];
		if (!block) throw new Error('Expected OCR block');
		block.text = 'Reader edit';
		writePageFile(bookDir, page);
		expect(getTrustedOcrBounds(bookDir, saved.manifest).size).toBe(0);
		expect(reconcileWorkspaceEdits(bookDir, saved.manifest).status).toBe('reconciled');
		expect(getTrustedOcrBounds(bookDir, saved.manifest).size).toBe(0);
	});

	it('does not trust cover assets changed after OCR provenance capture', async () => {
		const bookDir = createTempDir();
		const assetPath = join(bookDir, 'pages', 'figures', 'book-cover.png');
		mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
		const capturedAsset = Buffer.from('captured source cover');
		writeFileSync(assetPath, capturedAsset);
		const page: PageDocument = {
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
					id: 'p1-cover',
					kind: 'paragraph',
					text: '![Book cover](figures/book-cover.png)',
					bbox: { x: 0, y: 0, width: 1, height: 1 },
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
		};
		writePageFile(bookDir, page);
		const captured = captureOcrBatchProvenance({
			bookDir,
			engine: 'tesseract',
			ocrPages: [{ page: 1, widthPx: 1600, heightPx: 2200, lines: [] }],
			documents: [page],
		});
		writeFileSync(assetPath, 'replacement cover after capture');
		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint('cover capture race source'),
			engine: 'tesseract',
			configSha256: fingerprint('cover capture race config'),
			selectedPages: [1],
			documents: [page],
			provenance: captured,
		});
		expect(captured[0]?.blocks[0]?.assetSha256).toBe(fingerprint(capturedAsset));
		expect(getTrustedOcrBounds(bookDir, saved.manifest).size).toBe(0);
	});

	it('does not trust OCR bounds when a document changes after provenance capture', async () => {
		const bookDir = createTempDir();
		const bbox = { x: 0.1, y: 0.2, width: 0.4, height: 0.05 };
		const page: PageDocument = {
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
					text: 'Original OCR text',
					bbox,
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
		};
		writePageFile(bookDir, page);
		const provenance = captureOcrBatchProvenance({
			engine: 'tesseract',
			ocrPages: [
				{
					page: 1,
					widthPx: 1600,
					heightPx: 2200,
					lines: [{ text: 'Original OCR text', confidence: 1, bbox }],
				},
			],
			documents: [page],
		});
		const block = page.blocks[0];
		if (!block) throw new Error('Expected OCR block');
		block.text = 'Changed after capture';
		writePageFile(bookDir, page);
		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint('capture mismatch source'),
			engine: 'tesseract',
			configSha256: fingerprint('capture mismatch settings'),
			selectedPages: [1],
			documents: [page],
			provenance,
		});

		expect(getTrustedOcrBounds(bookDir, saved.manifest).size).toBe(0);
	});
	it.each([
		'unchanged source cover',
		'cover edited during recovery',
		'cover asset changed after fallback',
	] as const)('handles %s', async scenario => {
		const bookDir = createTempDir();
		const concurrentEdit = scenario === 'cover edited during recovery';
		const changedAfterFallback = scenario === 'cover asset changed after fallback';
		const selectedPages = concurrentEdit ? [1, 2] : [1];
		makeBookManifest(bookDir, NOTES_PDF, selectedPages, 'macos-vision');
		const bbox = { x: 0, y: 0, width: 1, height: 1 };
		const text = '![Book cover](figures/book-cover.png)';
		const page: PageDocument = {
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
					id: 'p1-cover',
					kind: 'paragraph',
					text,
					bbox,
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
		};
		const documents = concurrentEdit
			? [page, { frontmatter: { ...page.frontmatter, page: 2 }, blocks: [] }]
			: [page];
		writeStructuredOcrToWorkspace(bookDir, documents, [
			{
				path: 'figures/book-cover.png',
				data: Buffer.from(
					'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
					'base64',
				),
			},
		]);
		await persistOcrProvenance({
			bookDir,
			pdfPath: NOTES_PDF,
			engine: 'macos-vision',
			configSha256: fingerprint('cover'),
			selectedPages,
			documents,
			provenance: [
				{
					page: 1,
					blocks: [
						{
							blockId: 'p1-cover',
							kind: 'figure',
							bbox,
							bboxMeasured: true,
							observations: [
								{ source: 'macos-vision', version: '1', bbox, bboxMeasured: true, text },
							],
							extractedText: text,
						},
					],
				},
			],
		});
		if (concurrentEdit) {
			const assetPath = join(bookDir, 'pages', 'figures', 'book-cover.png');
			const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
				fallback: false,
				recoveryExecutor: {
					async runStrategy() {
						writeFileSync(assetPath, 'new cover');
						return { observations: [] };
					},
				},
			});
			expect(refreshed).toMatchObject({ ok: false, reason: 'local-recovery-failed' });
			expect(readFileSync(assetPath, 'utf8')).toBe('new cover');
			expect(readPageFile(bookDir, 1).blocks[0]?.sourceImage).toBeUndefined();
			return;
		}
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, { fallback: false });
		if (!refreshed.ok) throw new Error(refreshed.details);
		const saved = readPageFile(bookDir, 1);
		expect(saved.blocks).toHaveLength(1);
		expect(saved.blocks[0]?.sourceImage?.regionIds).toHaveLength(
			refreshed.inventory.regions.length,
		);
		const assetPath = join(bookDir, 'pages', 'figures', 'book-cover.png');
		expect(saved.blocks[0]?.sourceImage?.assetSha256).toBe(fingerprint(readFileSync(assetPath)));
		const repeated = await refreshWorkspaceEvidenceFromSource(bookDir, { fallback: false });
		expect(repeated.ok).toBe(true);
		expect(readPageFile(bookDir, 1).blocks).toHaveLength(1);
		if (changedAfterFallback) {
			writeFileSync(assetPath, 'reader changed cover asset');
			const changed = await refreshWorkspaceEvidenceFromSource(bookDir, { fallback: false });
			if (!changed.ok) throw new Error(changed.details);
			const changedBlock = readPageFile(bookDir, 1).blocks[0];
			expect(changedBlock?.sourceImage).toBeUndefined();
			expect(readFileSync(assetPath, 'utf8')).toBe('reader changed cover asset');
			return;
		}
		const built = await buildEpubFromWorkspace({
			bookDir,
			outputPath: join(bookDir, 'book.epub'),
		});
		expect(built.report.summary).toMatchObject({
			unresolvedRegions: 0,
			unresolvedOutputFindings: 0,
		});
	});
	it.each(['changed asset', 'other engine'] as const)(
		'does not trust cover provenance for %s',
		async scenario => {
			const bookDir = createTempDir();
			const engine = scenario === 'other engine' ? 'mineru' : 'macos-vision';
			makeBookManifest(bookDir, NOTES_PDF, [1], engine);
			const bbox = { x: 0, y: 0, width: 1, height: 1 };
			const text = '![Book cover](figures/book-cover.png)';
			const page: PageDocument = {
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
						id: 'p1-cover',
						kind: 'paragraph',
						text,
						bbox,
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
			};
			writeStructuredOcrToWorkspace(
				bookDir,
				[page],
				[
					{
						path: 'figures/book-cover.png',
						data: Buffer.from(
							'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
							'base64',
						),
					},
				],
			);
			await persistOcrProvenance({
				bookDir,
				pdfPath: NOTES_PDF,
				engine,
				configSha256: fingerprint('cover'),
				selectedPages: [1],
				documents: [page],
				provenance: [
					{
						page: 1,
						blocks: [
							{
								blockId: 'p1-cover',
								kind: 'figure',
								bbox,
								bboxMeasured: true,
								observations: [{ source: engine, version: '1', bbox, bboxMeasured: true, text }],
								extractedText: text,
							},
						],
					},
				],
			});
			if (scenario === 'changed asset') {
				writeFileSync(join(bookDir, 'pages', 'figures', 'book-cover.png'), 'changed');
			}
			const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, { fallback: false });
			if (!refreshed.ok) throw new Error(refreshed.details);
			const saved = readPageFile(bookDir, 1);
			expect(saved.blocks.find(block => block.text === text)?.sourceImage).toBeUndefined();
			expect(saved.blocks.length).toBeGreaterThan(1);
		},
	);
	it('refuses verifier migration if the original source PDF is unavailable', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'source.pdf');
		writeFileSync(pdfPath, readFileSync(NOTES_PDF));
		makeBookManifest(bookDir, pdfPath, [1], 'mineru');
		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		});
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const manifestBefore = readFileSync(join(bookDir, 'coverage', 'manifest.json'), 'utf8');
		rmSync(pdfPath);
		const result = await refreshWorkspaceEvidenceFromSource(bookDir);
		expect(result).toMatchObject({ ok: false, reason: 'source-unavailable' });
		expect(readFileSync(join(bookDir, 'coverage', 'manifest.json'), 'utf8')).toBe(manifestBefore);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('stale');
	});
	it('retains the migration record while workspace state cannot be read', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'heading',
					kind: 'heading',
					text: 'Field notes',
					bbox: { x: 0.06, y: 0.067, width: 0.34, height: 0.045 },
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
		};
		writePageFile(bookDir, page);
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const block = page.blocks[0];
		if (!block) throw new Error('Expected editable heading');
		block.text = 'Field note';
		writePageFile(bookDir, page);
		reconcileWorkspaceEdits(bookDir, old.manifest);
		const current = readCoveragePage(
			bookDir,
			old.manifest,
			1,
			new Map([[1, computePageContentDigest(bookDir, 1)]]),
		);
		if (current.status !== 'current') throw new Error('Expected reconciled coverage');
		const updatedManifest = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
		beginWorkspaceStateManifestMigration(bookDir, old.manifest, updatedManifest);
		initializeCoverage(bookDir, updatedManifest, [
			{ ...current.data, manifestSha256: manifestFingerprint(updatedManifest) },
		]);

		const statePath = join(bookDir, 'coverage', 'workspace-state.json');
		const savedStatePath = join(bookDir, 'coverage', 'workspace-state.saved.json');
		const migrationPath = join(bookDir, 'coverage', 'workspace-state-migration.json');
		renameSync(statePath, savedStatePath);
		mkdirSync(statePath);
		migrateWorkspaceStateManifestFingerprint(bookDir, old.manifest, updatedManifest);
		expect(existsSync(migrationPath)).toBe(true);
		resumeWorkspaceStateManifestMigration(bookDir, updatedManifest);
		expect(existsSync(migrationPath)).toBe(true);
		rmSync(statePath, { recursive: true, force: true });
		renameSync(savedStatePath, statePath);

		resumeWorkspaceStateManifestMigration(bookDir, updatedManifest);
		expect(existsSync(migrationPath)).toBe(false);
		expect(getUnacknowledgedEditLocations(bookDir, updatedManifest).size).toBeGreaterThan(0);
	});
	it('keeps an invalid migration record without throwing after rebinding workspace state', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		});
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const updatedManifest = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
		const migrationPath = join(bookDir, 'coverage', 'workspace-state-migration.json');
		beginWorkspaceStateManifestMigration(bookDir, old.manifest, updatedManifest);
		writeFileSync(migrationPath, '{invalid migration record');
		initializeCoverage(
			bookDir,
			updatedManifest,
			old.pages.map(page => ({ ...page, manifestSha256: manifestFingerprint(updatedManifest) })),
		);

		expect(() =>
			migrateWorkspaceStateManifestFingerprint(bookDir, old.manifest, updatedManifest),
		).not.toThrow();
		expect(readFileSync(migrationPath, 'utf8')).toBe('{invalid migration record');
		const workspaceState = JSON.parse(
			readFileSync(join(bookDir, 'coverage', 'workspace-state.json'), 'utf8'),
		) as { manifestSha256: string };
		expect(workspaceState.manifestSha256).toBe(manifestFingerprint(updatedManifest));
	});
	it.each(['before', 'after'] as const)(
		'preserves a user edit when migration resumes %s the manifest switch',
		async interrupted => {
			const bookDir = createTempDir();
			makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
			const page: PageDocument = {
				frontmatter: {
					page: 1,
					status: 'reviewed',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: 'heading',
						kind: 'heading',
						text: 'Field notes',
						bbox: { x: 0.06, y: 0.067, width: 0.34, height: 0.045 },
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
			};
			writePageFile(bookDir, page);
			const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
			if (!old.ok) throw new Error(old.details);
			const block = page.blocks[0];
			if (!block) throw new Error('Expected editable heading');
			block.text = 'Field note';
			writePageFile(bookDir, page);
			expect(reconcileWorkspaceEdits(bookDir, old.manifest).status).toBe('reconciled');
			if (interrupted === 'after') {
				const current = readCoveragePage(
					bookDir,
					old.manifest,
					1,
					new Map([[1, computePageContentDigest(bookDir, 1)]]),
				);
				if (current.status !== 'current') throw new Error('Expected reconciled coverage');
				const updatedManifest = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
				initializeCoverage(bookDir, updatedManifest, [
					{ ...current.data, manifestSha256: manifestFingerprint(updatedManifest) },
				]);
				expect(inspectWorkspaceCoverage(bookDir).status).toBe('damaged');
			}

			const executor = new LocalOcrRecoveryExecutor({ sourcePdf: NOTES_PDF });
			let headingTargeted = false;
			const recoveryExecutor: LocalStrategyExecutor = {
				async runStrategy(request) {
					if (
						request.strategy === 'native-text' &&
						request.region.lines.some(line => line.nativeText === 'Field notes')
					) {
						headingTargeted = true;
					}
					return request.strategy === 'native-text'
						? executor.runStrategy(request)
						: { observations: [], note: 'OCR is outside this migration test' };
				},
			};
			const result = await refreshWorkspaceEvidenceFromSource(bookDir, {
				fallback: false,
				recoveryExecutor,
			});
			if (!result.ok) throw new Error(result.details);
			expect(readPageFile(bookDir, 1).blocks.some(item => item.text === block.text)).toBe(true);
			expect(headingTargeted).toBe(true);
			const retried = await refreshWorkspaceEvidenceFromSource(bookDir, {
				fallback: false,
				recoveryExecutor,
			});
			if (!retried.ok) throw new Error(retried.details);
			expect(readPageFile(bookDir, 1).blocks.some(item => item.text === block.text)).toBe(true);
		},
	);
	it('does not carry an earlier acknowledgement across a later edit and verifier migration', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'heading',
					kind: 'heading',
					text: 'Field notes',
					bbox: { x: 0.06, y: 0.067, width: 0.34, height: 0.045 },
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
		};
		writePageFile(bookDir, page);
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const firstPage = old.pages[0];
		if (!firstPage) throw new Error('Expected coverage page');
		const heading = firstPage.regions.find(region =>
			region.observations.some(observation => observation.text === 'Field notes'),
		);
		if (!heading) throw new Error('Expected heading evidence');
		writeCoveragePage(bookDir, old.manifest, {
			...firstPage,
			regions: firstPage.regions.map(region =>
				region.id === heading.id
					? {
							...region,
							disposition: { state: 'user-modified', acknowledged: true, reason: 'Earlier edit' },
						}
					: region,
			),
		});
		const block = page.blocks[0];
		if (!block) throw new Error('Expected editable block');
		block.text = 'Another user edit';
		writePageFile(bookDir, page);
		const before = readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8');
		const result = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
		});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(result.details);
		expect(readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8')).toBe(before);
		const updated = result.pages
			.flatMap(record => record.regions)
			.find(region => region.id === heading.id);
		expect(updated).toBeDefined();
		expect(updated?.disposition.state).not.toBe('user-modified');
		expect(inspectWorkspaceCoverage(bookDir).unverified).toBe(true);
	});
	it('preserves an acknowledged edit baseline across verifier migration', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'heading',
					kind: 'heading',
					text: 'Field notes',
					bbox: { x: 0.06, y: 0.067, width: 0.34, height: 0.045 },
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
		};
		writePageFile(bookDir, page);
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const initialPage = old.pages[0];
		if (!initialPage) throw new Error('Expected initial coverage page');
		const heading = initialPage.regions.find(region =>
			region.observations.some(observation => observation.text === 'Field notes'),
		);
		if (!heading) throw new Error('Expected heading evidence');

		const block = page.blocks[0];
		if (!block) throw new Error('Expected editable heading');
		block.text = 'Field note';
		writePageFile(bookDir, page);
		expect(reconcileWorkspaceEdits(bookDir, old.manifest).status).toBe('reconciled');
		acknowledgeUserModification(bookDir, old.manifest, {
			page: 1,
			regionId: heading.id,
			reason: 'Keep this reviewed wording',
		});
		expect(getUnacknowledgedEditLocations(bookDir, old.manifest).size).toBe(0);

		const migrated = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
		});
		if (!migrated.ok) throw new Error(migrated.details);
		expect(migrated.manifest.verifierVersion).toBe(COVERAGE_VERIFIER_VERSION);

		const editedPage = readPageFile(bookDir, 1);
		editedPage.blocks.push({
			id: 'inserted-after-migration',
			kind: 'paragraph',
			text: 'An unrelated new paragraph.',
			bbox: MARKDOWN_PLACEHOLDER_BBOX,
			confidence: {
				composite: 1,
				ocr: 1,
				dictionary: 1,
				garble: 1,
				flagged: false,
				reasons: [],
			},
		});
		writePageFile(bookDir, editedPage);
		const reconciliation = reconcileWorkspaceEdits(bookDir, migrated.manifest);
		expect(reconciliation.status).toBe('reconciled');
		expect(reconciliation.invalidatedRegions.some(region => region.regionId === heading.id)).toBe(
			false,
		);
		const current = readCoveragePage(
			bookDir,
			migrated.manifest,
			1,
			new Map([[1, computePageContentDigest(bookDir, 1)]]),
		);
		if (current.status !== 'current') throw new Error('Expected current reconciled page');
		expect(
			current.data.regions.find(region => region.id === heading.id)?.disposition,
		).toMatchObject({
			state: 'user-modified',
			acknowledged: true,
		});
	});
	it('recovers a verifier migration interrupted before writing its new inventory', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		});
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		expect(old.ok).toBe(true);
		if (!old.ok) throw new Error(old.details);
		writeSourceInventory(bookDir, old.manifest, { selectedPages: [1], regions: [] });
		const updated = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
		initializeCoverage(
			bookDir,
			updated,
			old.pages.map(page => ({
				...page,
				manifestSha256: manifestFingerprint(updated),
			})),
		);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('damaged');
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
		});
		expect(refreshed.ok).toBe(true);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('current');
	});

	it('protects edits made after an interrupted verifier switch', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		});
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		writeSourceInventory(bookDir, old.manifest, { selectedPages: [1], regions: [] });
		const updated = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
		initializeCoverage(
			bookDir,
			updated,
			old.pages.map(page => ({ ...page, manifestSha256: manifestFingerprint(updated) })),
		);

		const page = readPageFile(bookDir, 1);
		page.blocks.push({
			id: 'reader-edit-after-switch',
			kind: 'paragraph',
			text: 'Reader preferred wording after interruption.',
			bbox: MARKDOWN_PLACEHOLDER_BBOX,
			confidence: {
				composite: 1,
				ocr: 1,
				dictionary: 1,
				garble: 1,
				flagged: false,
				reasons: [],
			},
		});
		writePageFile(bookDir, page);
		const before = readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8');
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('stale');

		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
		});
		if (!refreshed.ok) throw new Error(refreshed.details);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('current');
		expect(readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8')).toBe(before);
	});

	it('keeps an edited code block protected after migration retries and image fallback', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [3], 'mineru');
		const page: PageDocument = {
			frontmatter: {
				page: 3,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'code-edit',
					kind: 'code',
					text: 'def count(levels):\\n    n = 0',
					bbox: { x: 0.096875, y: 0.837, width: 0.34375, height: 0.066 },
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
		};
		writePageFile(bookDir, page);
		const old = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		if (!old.ok) throw new Error(old.details);
		const editedBlock = page.blocks[0];
		if (!editedBlock) throw new Error('Expected editable code block');
		editedBlock.text = 'def count(levels):\\n    total = 0';
		writePageFile(bookDir, page);
		expect(reconcileWorkspaceEdits(bookDir, old.manifest).status).toBe('reconciled');
		const current = readCoveragePage(
			bookDir,
			old.manifest,
			3,
			new Map([[3, computePageContentDigest(bookDir, 3)]]),
		);
		if (current.status !== 'current')
			throw new Error('Expected current pre-migration page evidence');
		const updatedManifest = { ...old.manifest, verifierVersion: COVERAGE_VERIFIER_VERSION };
		beginWorkspaceStateManifestMigration(bookDir, old.manifest, updatedManifest);
		initializeCoverage(bookDir, updatedManifest, [
			{ ...current.data, manifestSha256: manifestFingerprint(updatedManifest) },
		]);

		let attempts = 0;
		let fallbacks = 0;
		const recoveryExecutor: LocalStrategyExecutor = {
			async runStrategy(request) {
				attempts++;
				return {
					observations: [
						{
							source: `local:${request.strategy}`,
							version: 'migration-test',
							bbox: request.area,
							text: `partial code evidence ${attempts}`,
						},
					],
				};
			},
		};
		const fallback: ImageFallbackHandler = {
			async requestFallback(request) {
				fallbacks++;
				const src = 'figures/page-0003-code-fallback.png';
				const assetPath = join(bookDir, 'pages', src);
				mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
				writeFileSync(assetPath, Buffer.from([137, 80, 78, 71]));
				return {
					asset: {
						src,
						present: true,
						bytes: new Uint8Array([137, 80, 78, 71]),
						width: 600,
						height: 120,
					},
					bbox: request.contextBBox,
				};
			},
		};

		const first = await refreshWorkspaceEvidenceFromSource(bookDir, {
			recoveryExecutor,
			fallback,
		});
		if (!first.ok) throw new Error(first.details);
		expect(attempts).toBe(3);
		expect(fallbacks).toBeGreaterThan(0);
		expect(readPageFile(bookDir, 3).blocks[0]?.text).toBe(editedBlock.text);

		const second = await refreshWorkspaceEvidenceFromSource(bookDir, {
			recoveryExecutor,
			fallback,
		});
		if (!second.ok) throw new Error(second.details);
		expect(readPageFile(bookDir, 3).blocks[0]?.text).toBe(editedBlock.text);
	});

	it('refreshes an unchanged legacy table fallback and protects a changed crop', async () => {
		const createLegacyTableWorkspace = async () => {
			const bookDir = createTempDir();
			makeBookManifest(bookDir, NOTES_PDF, [2], 'mineru');
			mkdirSync(join(bookDir, 'pages', 'figures'), { recursive: true });
			writePageFile(bookDir, {
				frontmatter: {
					page: 2,
					status: 'reviewed',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: 'legacy-table',
						kind: 'paragraph',
						text: '![Source image fallback for table Tide Limit Low High 4 on page 2](figures/page-0002-figure-01.png)',
						bbox: { x: 0.121875, y: 0.1725, width: 0.75625, height: 0.23 },
						sourceImage: {
							kind: 'table',
							reason: 'Legacy source table fallback',
						},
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
			writeFileSync(
				join(bookDir, 'pages', 'figures', 'page-0002-figure-01.png'),
				Buffer.from([1, 2, 3, 4]),
			);
			const old = await verifyLegacyWorkspaceFromSource(bookDir, {
				verifierVersion: '0.2.0',
			});
			if (!old.ok) throw new Error(old.details);
			const legacyTable = old.pages
				.flatMap(record => record.regions)
				.find(region => region.kind === 'table');
			const fallbackPage = old.pages.find(record => record.page === 2);
			const fallbackBlock = readPageFile(bookDir, 2).blocks[0];
			if (!legacyTable || !fallbackPage || !fallbackBlock) {
				throw new Error('Expected the legacy table fallback and source region');
			}
			const fallbackLocation = 'pages/page-0002.md#block-1';
			writeCoveragePage(bookDir, old.manifest, {
				...fallbackPage,
				regions: fallbackPage.regions.map(region =>
					region.id === legacyTable.id
						? { ...region, outputs: [{ location: fallbackLocation }] }
						: region,
				),
			});
			const statePath = join(bookDir, 'coverage', 'workspace-state.json');
			const workspaceState = JSON.parse(readFileSync(statePath, 'utf8')) as {
				pages: Record<
					string,
					{ regions: Record<string, Record<string, unknown> | undefined> | undefined }
				>;
			};
			const pageState = workspaceState.pages['2'];
			const regionState = pageState?.regions?.[legacyTable.id];
			if (!pageState?.regions || !regionState) {
				throw new Error('Expected legacy workspace state for the table source region');
			}
			pageState.regions[legacyTable.id] = {
				...regionState,
				blockText: fallbackBlock.text,
				assetSha256: fingerprint(
					readFileSync(join(bookDir, 'pages', 'figures', 'page-0002-figure-01.png')),
				),
				blockIndex: 0,
				headingLevel: null,
			};
			writeFileSync(statePath, `${JSON.stringify(workspaceState, null, '\t')}\n`);
			return { bookDir, old };
		};
		const makeFallback = (bookDir: string) => {
			let fallbackCalls = 0;
			const handler: ImageFallbackHandler = {
				async requestFallback(request) {
					fallbackCalls++;
					const assetPath = `figures/page-0002-table-${fallbackCalls}.png`;
					const bytes = new Uint8Array([137, 80, 78, 71, fallbackCalls]);
					writeFileSync(join(bookDir, 'pages', assetPath), bytes);
					return {
						asset: {
							src: assetPath,
							present: true,
							bytes,
							width: 600,
							height: 180,
						},
						bbox: request.bbox,
					};
				},
			};
			return { handler, calls: () => fallbackCalls };
		};
		const recoveryExecutor: LocalStrategyExecutor = {
			async runStrategy() {
				return { observations: [] };
			},
		};

		const unchangedWorkspace = await createLegacyTableWorkspace();
		expect(
			getUnchangedLegacySourceImageFallbackLocations(
				unchangedWorkspace.bookDir,
				unchangedWorkspace.old.manifest,
			).has('pages/page-0002.md#block-1'),
		).toBe(true);
		const unchangedFallback = makeFallback(unchangedWorkspace.bookDir);
		const refreshed = await refreshWorkspaceEvidenceFromSource(unchangedWorkspace.bookDir, {
			recoveryExecutor,
			fallback: unchangedFallback.handler,
		});
		if (!refreshed.ok) throw new Error(refreshed.details);
		expect(unchangedFallback.calls()).toBeGreaterThan(0);
		const recovered = readPageFile(unchangedWorkspace.bookDir, 2).blocks.find(
			block => block.sourceImage?.kind === 'table',
		);
		expect(recovered?.sourceImage?.assetSha256).toBeDefined();
		expect(recovered?.text).toContain('page-0002-table-');

		const editedWorkspace = await createLegacyTableWorkspace();
		const changedAssetPath = join(
			editedWorkspace.bookDir,
			'pages',
			'figures',
			'page-0002-figure-01.png',
		);
		const editedCrop = Buffer.from([9, 8, 7, 6]);
		writeFileSync(changedAssetPath, editedCrop);
		const originalText = readPageFile(editedWorkspace.bookDir, 2).blocks[0]?.text;
		const editedFallback = makeFallback(editedWorkspace.bookDir);
		const editedRefresh = await refreshWorkspaceEvidenceFromSource(editedWorkspace.bookDir, {
			recoveryExecutor,
			fallback: editedFallback.handler,
		});
		if (!editedRefresh.ok) throw new Error(editedRefresh.details);
		expect(editedFallback.calls()).toBeGreaterThan(0);
		expect(readPageFile(editedWorkspace.bookDir, 2).blocks[0]?.text).toBe(originalText);
		expect(readFileSync(changedAssetPath)).toEqual(editedCrop);
	});

	it('upgrades a stale verifier when refreshing evidence without overwriting user edits', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'user-edit',
					kind: 'paragraph',
					text: 'A user edit must survive revalidation.',
					bbox: MARKDOWN_PLACEHOLDER_BBOX,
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
		};
		writePageFile(bookDir, page);
		const created = await verifyLegacyWorkspaceFromSource(bookDir, { verifierVersion: '0.2.0' });
		expect(created.ok).toBe(true);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('stale');
		const editedBlock = page.blocks[0];
		if (!editedBlock) throw new Error('Expected the user edit block');
		editedBlock.text = 'An edit made after the old evidence was recorded.';
		writePageFile(bookDir, page);
		const before = readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8');
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
		});
		expect(refreshed.ok).toBe(true);
		if (!refreshed.ok) throw new Error(refreshed.details);
		expect(refreshed.manifest.verifierVersion).toBe(COVERAGE_VERIFIER_VERSION);
		expect(inspectWorkspaceCoverage(bookDir).status).toBe('current');
		expect(readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8')).toBe(before);
	});

	it('reconciles edits on a stale current page before recovery can replace them', async () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, NOTES_PDF, [1], 'mineru');
		const sourceText = 'Open the gate.[1]\nPause. Read twice.';
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'editable-prose',
					kind: 'paragraph',
					text: sourceText,
					bbox: { x: 0.06, y: 0.1775, width: 0.34, height: 0.065 },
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
		};
		writePageFile(bookDir, page);
		const created = await verifyLegacyWorkspaceFromSource(bookDir);
		if (!created.ok) throw new Error(created.details);
		const editedText = sourceText.replace('Read twice.', 'Read once.');
		const editedBlock = page.blocks[0];
		if (!editedBlock) throw new Error('Expected editable OCR output');
		editedBlock.text = editedText;
		writePageFile(bookDir, page);

		let attempts = 0;
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			fallback: false,
			recoveryExecutor: {
				async runStrategy(request) {
					attempts++;
					return {
						observations: [
							{
								source: `local:${request.strategy}`,
								version: 'edit-protection-regression',
								bbox: request.area,
								text: sourceText,
							},
						],
					};
				},
			},
		});
		if (!refreshed.ok) throw new Error(refreshed.details);
		expect(attempts).toBeGreaterThan(0);
		expect(readPageFile(bookDir, 1).blocks[0]?.text).toBe(editedText);
		expect(
			getUnacknowledgedEditLocations(bookDir, refreshed.manifest).has('pages/page-0001.md#block-1'),
		).toBe(true);
	});

	it('reports usable, damaged and stale snapshot pages while keeping publication fail-closed', async () => {
		const bookDir = createTempDir();
		const selectedPages = [1, 2, 3];
		const documents = selectedPages.map(
			(page): PageDocument => ({
				frontmatter: {
					page,
					status: 'clean',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [],
			}),
		);
		for (const document of documents) writePageFile(bookDir, document);
		await persistOcrProvenance({
			bookDir,
			pdfSha256: fingerprint('snapshot damage source'),
			engine: 'mineru',
			configSha256: fingerprint('snapshot damage settings'),
			selectedPages,
			documents,
			provenance: [],
		});

		const snapshotPath = join(bookDir, 'coverage', 'pages.json');
		const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
			pages: Array<Record<string, unknown>>;
		};
		snapshot.pages = snapshot.pages.map(page => {
			if (page.page === 2) return { ...page, regions: 'corrupt page payload' };
			if (page.page === 3) return { ...page, manifestSha256: fingerprint('stale page') };
			return page;
		});
		writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, '\t')}\n`);

		expect(inspectWorkspaceCoverage(bookDir)).toMatchObject({
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: 'invalid',
			details: expect.stringContaining(
				'Coverage records need repair: page 2 is invalid. Stale pages also need review: 3. Current page evidence remains usable for pages 1.',
			),
			usablePages: [1],
			pagesNeedingRepair: [2],
			stalePages: [3],
		});
	});

	it('preserves intact pages when an incremental scan replaces the damaged snapshot page', async () => {
		const bookDir = createTempDir();
		const selectedPages = [1, 2, 3];
		const survivingText = 'Coverage evidence that survives a neighboring page repair.';
		const survivingBbox = { x: 0.1, y: 0.15, width: 0.8, height: 0.08 };
		const documents = selectedPages.map(
			(page): PageDocument => ({
				frontmatter: {
					page,
					status: 'clean',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks:
					page === 1
						? [
								{
									id: 'p1-b1',
									kind: 'paragraph',
									text: survivingText,
									bbox: survivingBbox,
									confidence: {
										composite: 1,
										ocr: 1,
										dictionary: 1,
										garble: 1,
										flagged: false,
										reasons: [],
									},
								},
							]
						: [],
			}),
		);
		for (const document of documents) writePageFile(bookDir, document);
		const scanSettings = {
			bookDir,
			pdfSha256: fingerprint('incremental recovery source'),
			engine: 'mineru' as const,
			configSha256: fingerprint('incremental recovery settings'),
		};
		const initial = await persistOcrProvenance({
			...scanSettings,
			selectedPages,
			documents,
			provenance: [
				{
					page: 1,
					blocks: [
						{
							blockId: 'p1-b1',
							kind: 'prose',
							bbox: survivingBbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: survivingBbox,
									bboxMeasured: true,
									text: survivingText,
								},
							],
							extractedText: survivingText,
						},
					],
				},
			],
		});
		writeSourceInventory(bookDir, initial.manifest, {
			selectedPages,
			regions: [
				{
					id: 'src-p1-r1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: survivingBbox,
					lines: [{ nativeText: survivingText }],
					relationships: [],
				},
			],
		});
		const initialPage1 = initial.pages.find(page => page.page === 1);
		if (!initialPage1) throw new Error('Expected page 1 coverage evidence');
		const initialRegion = initialPage1.regions[0];
		if (!initialRegion) throw new Error('Expected a region on page 1');
		const preservedRegion = {
			...initialRegion,
			disposition: { state: 'verified' as const, evidence: 'matched against the generated EPUB' },
		};
		writeCoveragePage(bookDir, initial.manifest, {
			...initialPage1,
			regions: [preservedRegion],
		});

		const snapshotPath = join(bookDir, 'coverage', 'pages.json');
		const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
			pages: Array<Record<string, unknown>>;
		};
		snapshot.pages = snapshot.pages.map(page =>
			page.page === 3 ? { ...page, regions: 'corrupt page payload' } : page,
		);
		writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, '\t')}\n`);

		const page3 = documents.find(document => document.frontmatter.page === 3);
		if (!page3) throw new Error('Expected the rescan to include page 3');
		const rescanned = await persistOcrProvenance({
			...scanSettings,
			selectedPages: [3],
			documents: [page3],
			provenance: [],
			preserveExistingPages: true,
		});
		const currentContent = new Map(
			selectedPages.map(page => [page, computePageContentDigest(bookDir, page)]),
		);

		expect(rescanned.pages.map(page => page.page)).toEqual(selectedPages);
		const rescannedPage1 = rescanned.pages.find(page => page.page === 1);
		expect(rescannedPage1?.regions).toEqual([preservedRegion]);
		expect(rescannedPage1?.regions[0]?.outputs[0]?.location).toContain('#block-1');
		expect(rescannedPage1?.regions[0]?.disposition).toEqual(preservedRegion.disposition);
		for (const page of selectedPages) {
			expect(readCoveragePage(bookDir, rescanned.manifest, page, currentContent).status).toBe(
				'current',
			);
		}
		expect(inspectWorkspaceCoverage(bookDir)).toMatchObject({ status: 'current' });
	});

	it('reconciles omitted source regions before certifying a matching EPUB', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'book.pdf');
		writeFileSync(pdfPath, 'unchanged source');
		makeBookManifest(bookDir, pdfPath, [2]);
		const text = 'Body paragraph with a missing coverage record.';
		const bbox = { x: 0.1, y: 0.15, width: 0.8, height: 0.08 };
		const doc: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'paragraph',
					text,
					bbox,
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
		};
		writePageFile(bookDir, doc);
		const saved = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256: fingerprint('settings'),
			selectedPages: [2],
			documents: [doc],
			provenance: [],
		});
		const [page] = saved.pages;
		if (!page) throw new Error('Expected a page record');
		writeCoveragePage(bookDir, saved.manifest, {
			...page,
			checkpoint: 'transformation',
			regions: [],
			outputFindings: [],
		});
		writeSourceInventory(bookDir, saved.manifest, {
			selectedPages: [2],
			regions: [
				{
					id: 'src-p2-r1',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox,
					lines: [{ nativeText: text }],
					relationships: [],
				},
			],
		});
		const built = await buildEpubFromWorkspace({ bookDir, outputPath: join(bookDir, 'book.epub') });
		expect(built.report.summary).toMatchObject({ totalRegions: 1, accountedForRegions: 1 });
	});

	it('refuses to apply recovered output after concurrent workspace edits', () => {
		const bookDir = createTempDir();
		makeBookManifest(bookDir, join(bookDir, 'book.pdf'), [1]);
		const page: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'needs-review',
				confidence: 0.8,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p1-b1',
					kind: 'paragraph',
					text: 'Original output',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					confidence: {
						composite: 0.8,
						ocr: 0.8,
						dictionary: 0.8,
						garble: 0.8,
						flagged: true,
						reasons: ['test'],
					},
				},
			],
		};
		writePageFile(bookDir, page);
		const expectedInput = transformationInputFromWorkspace(bookDir, [1]);
		const originalBlock = page.blocks[0];
		if (!originalBlock) throw new Error('Expected the test page to contain one block');
		const editedPage = {
			...page,
			blocks: [{ ...originalBlock, text: 'Concurrent reviewer correction' }],
		};
		writePageFile(bookDir, editedPage);

		expect(() =>
			applyRecoveredCheckpointToWorkspace(bookDir, expectedInput, expectedInput, [1]),
		).toThrow('Workspace changed while local recovery was running');
		expect(readPageFile(bookDir, 1).blocks[0]?.text).toBe('Concurrent reviewer correction');
	});

	it('persists MinerU + GLM-OCR observations for clean and flagged blocks without promoting placeholder boxes or keeping archives', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'book.pdf');
		writeFileSync(pdfPath, 'synthetic pdf bytes for mineru test');

		const zip = new JSZip();
		zip.file(
			'middle_json.json',
			JSON.stringify({
				schema: 'docvortex.middle',
				schema_version: '2.0',
				pages: [
					{
						page_idx: 1,
						blocks: [
							{
								type: 'paragraph_title',
								bbox: [0.1, 0.1, 0.5, 0.14],
								content: 'Chapter Notes',
							},
							{
								type: 'text',
								bbox: [0.1, 0.18, 0.85, 0.28],
								content: 'Clean paragraph that should keep real bounds and raw reading.',
							},
							{
								type: 'code',
								bbox: [0.1, 0.34, 0.82, 0.46],
								content: [
									{ type: 'code_body', content: '    shifted >>= 1;\n    return shifted;' },
								],
							},
							// Intentionally omit bbox: must NOT be promoted to measured evidence!
							{
								type: 'text',
								content: 'Unmeasured text block without engine coordinates.',
							},
						],
					},
				],
			}),
		);

		const archiveBytes = await zip.generateAsync({ type: 'uint8array' });
		const {
			documents,
			assets,
			provenance: initialProv,
		} = await importMineruArchive(archiveBytes, [2]);

		// Simulate GLM-OCR secondary readings (both an agreement on a clean block and disagreement on code)
		const cleanBlock = documents[0]?.blocks[1];
		const codeBlock = documents[0]?.blocks[2];
		expect(cleanBlock).toBeDefined();
		expect(codeBlock).toBeDefined();
		if (!cleanBlock || !codeBlock) return;

		const readings = new Map<string, string | null>([
			[cleanBlock.id, 'Clean paragraph that should keep real bounds and raw reading.'],
			[codeBlock.id, '    shifted >>>= 1;\n    return shifted;'],
		]);
		applyGlmReading(codeBlock, readings.get(codeBlock.id) ?? null);
		expect(codeBlock.confidence.flagged).toBe(true);
		expect(cleanBlock.confidence.flagged).toBe(false);

		const cropBoxes = new Map([
			[cleanBlock.id, cleanBlock.bbox],
			[codeBlock.id, codeBlock.bbox],
		]);
		const provenance = attachMineruGlmProvenance({
			provenance: initialProv,
			documents,
			cropBoxes,
			readings,
		});

		const binaryAssets = assets.filter(
			(asset): asset is { path: string; data: Uint8Array } => 'data' in asset,
		);
		writeStructuredOcrToWorkspace(bookDir, documents, binaryAssets);
		makeBookManifest(bookDir, pdfPath, [2], 'mineru');

		const configSha256 = computeRecognitionConfigSha256({
			engine: 'mineru',
			language: 'en',
			dpi: 220,
		});
		const persisted = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256,
			selectedPages: [2],
			documents,
			provenance,
		});

		expect(persisted.rejectedPlaceholderCount).toBe(1);
		expect(persisted.capabilities.integrated).toBe(true);
		expect(persisted.capabilities.supportedCapabilities).toContain('secondary-ocr');
		expect(persisted.capabilities.missingCapabilities).toContain('line-bounds');

		// Reload from coverage store and verify real bounds, stable IDs, and both primary + GLM observations
		const digests = new Map([[2, computePageContentDigest(bookDir, 2)]]);
		const reloaded = readCoveragePage(bookDir, persisted.manifest, 2, digests);
		expect(reloaded.status).toBe('current');
		if (reloaded.status !== 'current') return;

		// Only the 3 measured blocks become CoverageRegions; the unmeasured block is an outputFinding!
		expect(reloaded.data.regions).toHaveLength(3);
		expect(reloaded.data.outputFindings).toEqual([
			{
				location: 'pages/page-0002.md#block-4',
				candidatePage: 2,
				checkpoint: 'extraction',
				reason: 'unmeasured-bbox:placeholder-rejected',
			},
		]);

		// Clean (unflagged) paragraph retains real bounds + both MinerU and GLM-OCR readings
		const cleanRegion = reloaded.data.regions[1];
		expect(cleanRegion?.id).toBe('src-p2-r2');
		expect(cleanRegion?.bbox.x).toBeCloseTo(0.1, 6);
		expect(cleanRegion?.bbox.y).toBeCloseTo(0.18, 6);
		expect(cleanRegion?.bbox.width).toBeCloseTo(0.75, 6);
		expect(cleanRegion?.bbox.height).toBeCloseTo(0.1, 6);
		expect(cleanRegion?.observations.map(o => o.source)).toEqual(['mineru', 'glm-ocr']);
		expect(cleanRegion?.disposition).toEqual({ state: 'unverified' });

		// Flagged code block retains verbatim MinerU reading AND GLM-OCR disagreement reading
		const codeRegion = reloaded.data.regions[2];
		expect(codeRegion?.observations.map(o => o.source)).toEqual(['mineru', 'glm-ocr']);
		expect(codeRegion?.observations[0]?.text).toBe('    shifted >>= 1;\n    return shifted;');
		expect(codeRegion?.observations[1]?.text).toBe('    shifted >>>= 1;\n    return shifted;');

		// Markdown stays editable and clean (no coverage JSON stuffed into pages/page-0002.md)
		const rawMd = readFileSync(join(bookDir, 'pages', 'page-0002.md'), 'utf8');
		expect(rawMd).not.toContain('src-p2-r');
		expect(rawMd).not.toContain('manifestSha256');

		// No temporary archives or full page renders retained inside coverage/
		const coverageFiles = readdirSync(join(bookDir, 'coverage')).sort();
		expect(coverageFiles).toEqual(['manifest.json', 'page-0002.json', 'workspace-state.json']);
		expect(coverageFiles.every(f => f.endsWith('.json'))).toBe(true);
	});

	it('captures MinerU+GLM layout-recovery observations and rejects unmeasured placeholder boxes across all adapters', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'layout.pdf');
		writeFileSync(pdfPath, 'layout recovery pdf');

		const zip = new JSZip();
		zip.file(
			'middle_json.json',
			JSON.stringify({
				schema: 'docvortex.middle',
				schema_version: '2.0',
				pages: [
					{
						page_idx: 1,
						blocks: [
							{
								type: 'code',
								bbox: [0.08, 0.1, 0.85, 0.28],
								content: [
									{
										type: 'code_body',
										content: 'Left Example:\n  for (int i = 0; i < n; i++) {\n    work(i);\n  }',
									},
								],
							},
							{
								type: 'code',
								bbox: [0.08, 0.35, 0.88, 0.9],
								content: [
									{
										type: 'code_body',
										content:
											'void run() {\n  step();\n}\nThis trailing sentence explains the code.',
									},
								],
							},
						],
					},
				],
			}),
		);

		const { documents, provenance: initialProv } = await importMineruArchive(
			await zip.generateAsync({ type: 'uint8array' }),
			[2],
		);
		const colBlock = documents[0]?.blocks[0];
		const tailBlock = documents[0]?.blocks[1];
		if (!colBlock || !tailBlock) throw new Error('Expected MinerU blocks');

		// Simulate layout-recovery mutations: columns converts code -> table; trailing-text adds recovered-text block;
		// plus an unmeasured synthetic block that must be rejected.
		colBlock.kind = 'table';
		colBlock.text =
			'<table><thead><tr><th>Left</th><th>Right</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>';
		documents[0]?.blocks.push(
			{
				id: `${tailBlock.id}-recovered-text`,
				kind: 'paragraph',
				text: 'This trailing sentence explains the code.',
				bbox: { x: 0.08, y: 0.86, width: 0.8, height: 0.04 },
				confidence: {
					composite: 0.5,
					ocr: 1,
					dictionary: 1,
					garble: 1,
					flagged: true,
					reasons: ['glm-ocr:recovered-text'],
				},
			},
			{
				id: 'p2-unmeasured-synthetic',
				kind: 'paragraph',
				text: 'Injected synthetic block with placeholder box.',
				bbox: MARKDOWN_PLACEHOLDER_BBOX,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			},
		);

		const cropBoxes = new Map([
			[`${colBlock.id}-left`, { x: 0.08, y: 0.1, width: 0.36, height: 0.18 }],
			[`${colBlock.id}-right`, { x: 0.48, y: 0.1, width: 0.37, height: 0.18 }],
			[`${tailBlock.id}-tail`, { x: 0.08, y: 0.86, width: 0.8, height: 0.04 }],
		]);
		const readings = new Map<string, string | null>([
			[`${colBlock.id}-left`, 'Left Example:\n  work(i);'],
			[`${colBlock.id}-right`, 'Right Example:\n  work(j);'],
			[`${tailBlock.id}-tail`, 'This trailing sentence explains the code.'],
		]);

		const initialObsLen = initialProv[0]?.blocks[0]?.observations.length ?? 0;
		const attached = attachMineruGlmProvenance({
			provenance: initialProv,
			documents,
			cropBoxes,
			readings,
		});
		// Caller provenance was NOT mutated in place
		expect(initialProv[0]?.blocks[0]?.observations.length).toBe(initialObsLen);

		// Columns block updated to kind='table' and keeps MinerU + both GLM-OCR column readings
		const attachedCol = attached[0]?.blocks[0];
		expect(attachedCol?.kind).toBe('table');
		expect(attachedCol?.observations.map(o => o.source)).toEqual(['mineru', 'glm-ocr', 'glm-ocr']);

		// Recovered trailing-text block is attributed to glm-ocr (NOT mineru) with measured crop bounds
		const attachedRecovered = attached[0]?.blocks[2];
		expect(attachedRecovered?.bboxMeasured).toBe(true);
		expect(attachedRecovered?.observations.map(o => o.source)).toEqual(['glm-ocr']);

		// Unmeasured synthetic block is NOT promoted to measured evidence!
		const attachedSynthetic = attached[0]?.blocks[3];
		expect(attachedSynthetic?.bboxMeasured).toBe(false);

		// Vision/Tesseract figure placeholder check: figure without figureCandidates or overlapping lines is NOT measured
		const placeholderFigureProv = captureOcrBatchProvenance({
			engine: 'tesseract',
			ocrPages: [{ page: 2, widthPx: 1600, heightPx: 2200, lines: [] }],
			documents: [
				{
					frontmatter: {
						page: 2,
						status: 'clean',
						confidence: 1,
						flaggedBlocks: 0,
						continuesFromPrev: false,
						continuesToNext: false,
					},
					blocks: [
						{
							id: 'p2-fig-placeholder',
							kind: 'paragraph',
							text: '![Figure from page 2](figures/page-0002-figure-01.png)',
							bbox: MARKDOWN_PLACEHOLDER_BBOX,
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
				},
			],
		});
		expect(placeholderFigureProv[0]?.blocks[0]?.bboxMeasured).toBe(false);
	});

	it('preserves untouched post-processed and acknowledged regions, catches secondary-OCR edits, figure asset tampering, continuation flag changes, and incremental scans', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'book.pdf');
		writeFileSync(pdfPath, 'incremental and edge-case pdf');
		const figureRel = 'figures/page-0002-figure-01.png';
		const figureAbs = join(bookDir, 'pages', figureRel);
		const doc2: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesToNext: true,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'paragraph',
					// Post-processed single-line prose whose raw Vision OCR observation had a newline!
					text: 'First line joined cleanly with second line.',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b2',
					kind: 'paragraph',
					text: `![Figure from page 2](${figureRel})`,
					bbox: { x: 0.1, y: 0.25, width: 0.6, height: 0.2 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b3',
					kind: 'code',
					text: 'let x = a >> 1;',
					bbox: { x: 0.1, y: 0.6, width: 0.8, height: 0.12 },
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
		};
		writePageFile(bookDir, doc2);
		writeStructuredOcrToWorkspace(
			bookDir,
			[],
			[{ path: figureRel, data: Buffer.from('original-png') }],
		);
		makeBookManifest(bookDir, pdfPath, [2], 'mineru');

		const b0 = doc2.blocks[0];
		const b1 = doc2.blocks[1];
		const b2 = doc2.blocks[2];
		if (!b0 || !b1 || !b2) throw new Error('Expected doc2 blocks');

		const configSha256 = computeRecognitionConfigSha256({
			engine: 'mineru',
			language: 'en',
			dpi: 220,
		});
		const firstScan = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256,
			selectedPages: [2],
			documents: [doc2],
			provenance: [
				{
					page: 2,
					blocks: [
						{
							blockId: 'p2-b1',
							kind: 'prose',
							bbox: b0.bbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: b0.bbox,
									bboxMeasured: true,
									text: 'First line joined cleanly\nwith second line.',
								},
							],
							extractedText: b0.text,
						},
						{
							blockId: 'p2-b2',
							kind: 'figure',
							bbox: b1.bbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: b1.bbox,
									bboxMeasured: true,
									text: 'Diagram label inside figure',
								},
							],
							extractedText: b1.text,
						},
						{
							blockId: 'p2-b3',
							kind: 'code',
							bbox: b2.bbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: b2.bbox,
									bboxMeasured: true,
									text: 'let x = a >> 1;',
								},
								{
									source: 'glm-ocr',
									version: 'glm-ocr-1.0',
									bbox: b2.bbox,
									bboxMeasured: true,
									text: 'let x = a >>> 1;',
								},
							],
							extractedText: b2.text,
						},
					],
				},
			],
		});

		// Incremental scan adds page 3 while preserving page 2 and wiring the seam continuation!
		const doc3: PageDocument = {
			frontmatter: {
				page: 3,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesFromPrev: true,
			},
			blocks: [
				{
					id: 'p3-b1',
					kind: 'code',
					text: 'return x;',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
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
		};
		const p3b0 = doc3.blocks[0];
		if (!p3b0) throw new Error('Expected doc3 block');
		writePageFile(bookDir, doc3);
		makeBookManifest(bookDir, pdfPath, [2, 3], 'mineru');

		// Expanding expectedManifest before incremental persistence reports STALE (never damaged!)
		const expandedExpected = { ...firstScan.manifest, selectedPages: [2, 3] };
		expect(inspectWorkspaceCoverage(bookDir, expandedExpected)).toMatchObject({
			status: 'stale',
			isLegacy: false,
			manifestStale: true,
			stalePages: [3],
		});

		const incremental = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256,
			selectedPages: [3],
			documents: [doc3],
			provenance: [
				{
					page: 3,
					blocks: [
						{
							blockId: 'p3-b1',
							kind: 'code',
							bbox: p3b0.bbox,
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: p3b0.bbox,
									bboxMeasured: true,
									text: 'return x;',
								},
							],
							extractedText: p3b0.text,
						},
					],
				},
			],
			preserveExistingPages: true,
		});
		expect(incremental.manifest.selectedPages).toEqual([2, 3]);
		expect(incremental.pages[0]?.regions[2]?.relationships).toEqual([
			{ relation: 'continues-to', page: 3, regionId: 'src-p3-r1' },
		]);
		expect(incremental.pages[1]?.regions[0]?.relationships).toEqual([
			{ relation: 'continues-from', page: 2, regionId: 'src-p2-r3' },
		]);

		// Mark page 2 & 3 verified, and mark src-p2-r1 explicitly user-modified
		const manifest = incremental.manifest;
		const markVerified = () => {
			const digests = new Map([2, 3].map(p => [p, computePageContentDigest(bookDir, p)]));
			for (const p of [2, 3]) {
				const cur = readCoveragePage(bookDir, manifest, p, digests);
				if (cur.status !== 'current') throw new Error('expected current');
				writeCoveragePage(bookDir, manifest, {
					...cur.data,
					regions: cur.data.regions.map(r => ({
						...r,
						disposition: { state: 'verified' as const, evidence: 'ok' },
					})),
				});
			}
		};
		markVerified();
		acknowledgeUserModification(bookDir, manifest, {
			page: 2,
			regionId: 'src-p2-r1',
			reason: 'intentional prose formatting',
		});

		// A) Edit code block to match secondary GLM-OCR observation (`>>>`): MUST still invalidate BOTH halves
		// AND keep untouched post-processed prose (`user-modified`) + figure (`verified`) intact!
		const p2Edit = readPageFile(bookDir, 2);
		const p2EditCode = p2Edit.blocks[2];
		if (!p2EditCode) throw new Error('Expected code block on page 2');
		p2EditCode.text = 'let x = a >>> 1;';
		writePageFile(bookDir, p2Edit);
		const glmEditRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(glmEditRes.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r3', reason: 'text-edited' },
			{ page: 3, regionId: 'src-p3-r1', reason: 'dependent-link-invalidated' },
		]);
		const afterGlmDigests = new Map([2, 3].map(p => [p, computePageContentDigest(bookDir, p)]));
		const p2AfterGlm = readCoveragePage(bookDir, manifest, 2, afterGlmDigests);
		expect(p2AfterGlm.status).toBe('current');
		if (p2AfterGlm.status !== 'current') return;
		expect(p2AfterGlm.data.regions.find(r => r.id === 'src-p2-r1')?.disposition.state).toBe(
			'user-modified',
		);
		expect(p2AfterGlm.data.regions.find(r => r.id === 'src-p2-r2')?.disposition.state).toBe(
			'verified',
		);

		// B) Corrupt/replace figure PNG on disk: MUST invalidate the figure region!
		writeFileSync(figureAbs, Buffer.from('corrupted-png-bytes'));
		const assetRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(assetRes.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r2', reason: 'asset-changed' },
		]);

		// C) Toggle continuation frontmatter flag: MUST invalidate BOTH halves of split listing!
		markVerified();
		const p2FlagEdit = readPageFile(bookDir, 2);
		p2FlagEdit.frontmatter.codeContinuesToNext = false;
		writePageFile(bookDir, p2FlagEdit);
		const flagRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(flagRes.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r3', reason: 'continuation-boundary-changed' },
			{ page: 3, regionId: 'src-p3-r1', reason: 'dependent-link-invalidated' },
		]);

		// D) Un-reconciled edit on preserved page BEFORE incremental scan is NOT silently re-blessed as verified!
		markVerified();
		const p2Unreconciled = readPageFile(bookDir, 2);
		const p2First = p2Unreconciled.blocks[0];
		if (!p2First) throw new Error('Expected first block on page 2');
		p2First.text = 'Unreconciled manual edit made prior to scanning page 4.';
		writePageFile(bookDir, p2Unreconciled);
		const doc4: PageDocument = {
			frontmatter: {
				page: 4,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p4-b1',
					kind: 'heading',
					headingLevel: 1,
					text: 'Chapter Heading',
					bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.06 },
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
		};
		writePageFile(bookDir, doc4);
		makeBookManifest(bookDir, pdfPath, [2, 3, 4], 'mineru');
		const incWithEdit = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256,
			selectedPages: [4],
			documents: [doc4],
			provenance: [
				{
					page: 4,
					blocks: [
						{
							blockId: 'p4-b1',
							kind: 'heading',
							bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.06 },
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.06 },
									bboxMeasured: true,
									text: 'Chapter Heading',
								},
							],
							extractedText: 'Chapter Heading',
						},
					],
				},
			],
			preserveExistingPages: true,
		});
		const p2Preserved = incWithEdit.pages.find(p => p.page === 2);
		expect(p2Preserved?.regions.find(r => r.id === 'src-p2-r1')?.disposition).toEqual({
			state: 'unverified',
		});

		// E) Heading-level edit (`#` -> `###`) invalidates the heading region!
		const p4Digests = new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]));
		const p4Cur = readCoveragePage(bookDir, incWithEdit.manifest, 4, p4Digests);
		if (p4Cur.status !== 'current') throw new Error('expected current page 4');
		writeCoveragePage(bookDir, incWithEdit.manifest, {
			...p4Cur.data,
			regions: p4Cur.data.regions.map(r => ({
				...r,
				disposition: { state: 'verified' as const, evidence: 'ok' },
			})),
		});
		const p4Edit = readPageFile(bookDir, 4);
		const p4Heading = p4Edit.blocks[0];
		if (!p4Heading) throw new Error('Expected heading on page 4');
		p4Heading.headingLevel = 3;
		writePageFile(bookDir, p4Edit);
		const headingRes = reconcileWorkspaceEdits(bookDir, incWithEdit.manifest);
		expect(headingRes.invalidatedRegions).toEqual([
			{ page: 4, regionId: 'src-p4-r1', reason: 'heading-level-changed' },
		]);

		// F) Book cover PNG tampering invalidates page 1's cover region!
		const coverDir = createTempDir();
		const coverPdf = join(coverDir, 'cover.pdf');
		writeFileSync(coverPdf, 'cover test pdf');
		const coverDoc: PageDocument = {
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
					id: 'p1-cover',
					kind: 'paragraph',
					text: '![Book cover](figures/book-cover.png)',
					bbox: { x: 0, y: 0, width: 1, height: 1 },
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
		};
		writePageFile(coverDir, coverDoc);
		writeStructuredOcrToWorkspace(
			coverDir,
			[],
			[{ path: 'figures/book-cover.png', data: Buffer.from('cover-v1') }],
		);
		makeBookManifest(coverDir, coverPdf, [1], 'mineru');
		const coverSaved = await persistOcrProvenance({
			bookDir: coverDir,
			pdfPath: coverPdf,
			engine: 'mineru',
			configSha256,
			selectedPages: [1],
			documents: [coverDoc],
			provenance: [
				{
					page: 1,
					blocks: [
						{
							blockId: 'p1-cover',
							kind: 'figure',
							bbox: { x: 0, y: 0, width: 1, height: 1 },
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: { x: 0, y: 0, width: 1, height: 1 },
									bboxMeasured: true,
									text: '![Book cover](figures/book-cover.png)',
								},
							],
							extractedText: '![Book cover](figures/book-cover.png)',
						},
					],
				},
			],
		});
		expect(getTrustedOcrBounds(coverDir, coverSaved.manifest).size).toBe(1);
		writeFileSync(join(coverDir, 'pages', 'figures', 'book-cover.png'), Buffer.from('cover-v2'));
		expect(getTrustedOcrBounds(coverDir, coverSaved.manifest).size).toBe(0);
		const coverRes = reconcileWorkspaceEdits(coverDir, coverSaved.manifest);
		expect(coverRes.invalidatedRegions).toEqual([
			{ page: 1, regionId: 'src-p1-r1', reason: 'asset-changed' },
		]);
	});

	it('integrates Vision and Tesseract with explicit capabilities and keeps unintegrated engines unverified', async () => {
		const visionDir = createTempDir();
		const pdfPath = join(visionDir, 'sample.pdf');
		writeFileSync(pdfPath, 'sample pdf bytes');

		const ocrPages: OcrPageResult[] = [
			{
				page: 2,
				widthPx: 1600,
				heightPx: 2200,
				lines: [
					{
						text: 'Vision measured paragraph line one with enough words to score well.',
						confidence: 0.99,
						bbox: { x: 0.1, y: 0.15, width: 0.78, height: 0.025 },
					},
					{
						text: 'Vision measured paragraph line two completing the clean paragraph.',
						confidence: 0.98,
						bbox: { x: 0.1, y: 0.18, width: 0.74, height: 0.025 },
					},
				],
				textLayerLines: [
					{
						text: 'Native PDF text layer reading for verification.',
						confidence: 1,
						bbox: { x: 0.1, y: 0.15, width: 0.78, height: 0.055 },
						source: 'text-layer',
					},
				],
			},
		];

		const visionDocs = processOcrPagesToDocuments(ocrPages, { profile: 'narrative' });
		for (const doc of visionDocs) writePageFile(visionDir, doc);
		makeBookManifest(visionDir, pdfPath, [2], 'macos-vision');

		const visionProv = captureOcrBatchProvenance({
			engine: 'macos-vision',
			ocrPages,
			documents: visionDocs,
		});
		const visionSaved = await persistOcrProvenance({
			bookDir: visionDir,
			pdfPath,
			engine: 'macos-vision',
			configSha256: computeRecognitionConfigSha256({
				engine: 'macos-vision',
				language: 'en',
				dpi: 220,
				layoutProfile: 'narrative',
			}),
			selectedPages: [2],
			documents: visionDocs,
			provenance: visionProv,
		});

		expect(visionSaved.capabilities.missingCapabilities).toEqual(['secondary-ocr']);
		expect(visionSaved.pages[0]?.regions[0]?.observations.map(o => o.source)).toEqual([
			'macos-vision',
			'text-layer',
		]);
		expect(visionSaved.pages[0]?.regions[0]?.bbox.y).toBeCloseTo(0.15, 2);

		// Tesseract fixture: missing capabilities are explicit
		const tessDir = createTempDir();
		const tessPdf = join(tessDir, 'sample.pdf');
		writeFileSync(tessPdf, 'sample pdf bytes');
		const tessOcrPages: OcrPageResult[] = [
			{
				page: 2,
				widthPx: 1600,
				heightPx: 2200,
				lines: ocrPages[0]?.lines ?? [],
			},
		];
		const tessDocs = processOcrPagesToDocuments(tessOcrPages, { profile: 'narrative' });
		// Add a synthetic placeholder-only block (simulating an unmeasured block)
		tessDocs[0]?.blocks.push({
			id: 'p2-placeholder',
			kind: 'paragraph',
			text: 'Block with zero-area placeholder bbox.',
			bbox: { x: 0, y: 0, width: 0, height: 0 },
			confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
		});
		for (const doc of tessDocs) writePageFile(tessDir, doc);
		makeBookManifest(tessDir, tessPdf, [2], 'tesseract');

		const tessProv = captureOcrBatchProvenance({
			engine: 'tesseract',
			ocrPages: tessOcrPages,
			documents: tessDocs,
		});
		const tessSaved = await persistOcrProvenance({
			bookDir: tessDir,
			pdfPath: tessPdf,
			engine: 'tesseract',
			configSha256: computeRecognitionConfigSha256({
				engine: 'tesseract',
				language: 'en',
				dpi: 220,
				layoutProfile: 'narrative',
			}),
			selectedPages: [2],
			documents: tessDocs,
			provenance: tessProv,
		});

		expect(tessSaved.capabilities.missingCapabilities).toEqual([
			'secondary-ocr',
			'figure-crops',
			'native-text-layer',
		]);
		expect(tessSaved.rejectedPlaceholderCount).toBe(1);
		expect(tessSaved.pages[0]?.regions).toHaveLength(1);
		expect(tessSaved.pages[0]?.regions[0]?.observations.map(o => o.source)).toEqual(['tesseract']);

		// Unintegrated engine capabilities are explicit and cannot claim verification
		const unintegrated = getEngineCapabilities('custom-unverified-ocr');
		expect(unintegrated.integrated).toBe(false);
		expect(unintegrated.supportedCapabilities).toEqual([]);
		expect(unintegrated.missingCapabilities.length).toBeGreaterThan(0);

		const mineruIdentity = getEngineCapabilities('mineru').defaultEngineVersion;
		const visionIdentity = getEngineCapabilities('macos-vision').defaultEngineVersion;
		const tesseractIdentity = getEngineCapabilities('tesseract').defaultEngineVersion;
		expect(mineruIdentity).toContain('checkpoint:unknown');
		expect(visionIdentity).toContain('adapter-sha256:');
		expect(tesseractIdentity).toMatch(/^tesseract\.js:\d+\.\d+\.\d+;traineddata:unknown$/);
		expect(visionIdentity).not.toBe('macos-vision-1.0');
	});

	it('tracks inserts, deletes, reorders, split-listing edits, retries and cleared flags across reloads', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'book.pdf');
		writeFileSync(pdfPath, 'split listing book bytes');

		const doc2: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'needs-review',
				confidence: 0.5,
				flaggedBlocks: 1,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesToNext: true,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'paragraph',
					text: 'Alpha paragraph introducing the algorithm.',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b2',
					kind: 'paragraph',
					text: 'Beta paragraph explaining the loop invariant.',
					bbox: { x: 0.1, y: 0.24, width: 0.8, height: 0.08 },
					confidence: {
						composite: 0.5,
						ocr: 0.8,
						dictionary: 0.8,
						garble: 1,
						flagged: true,
						reasons: ['ocr:low-confidence'],
					},
				},
				{
					id: 'p2-b3',
					kind: 'paragraph',
					text: 'Gamma paragraph summarizing complexity bounds.',
					bbox: { x: 0.1, y: 0.38, width: 0.8, height: 0.08 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b4',
					kind: 'code',
					text: 'function search(items: number[], target: number) {\n  let low = 0;\n  let high = items.length - 1;',
					bbox: { x: 0.1, y: 0.58, width: 0.8, height: 0.24 },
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
		};
		const doc3: PageDocument = {
			frontmatter: {
				page: 3,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
				codeContinuesFromPrev: true,
			},
			blocks: [
				{
					id: 'p3-b1',
					kind: 'code',
					text: '  while (low <= high) {\n    const mid = (low + high) >> 1;\n    if (items[mid] === target) return mid;\n  }\n  return -1;\n}',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.28 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p3-b2',
					kind: 'paragraph',
					text: 'Unrelated closing paragraph on page three.',
					bbox: { x: 0.1, y: 0.48, width: 0.8, height: 0.08 },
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
		};
		const doc4: PageDocument = {
			frontmatter: {
				page: 4,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p4-b1',
					kind: 'paragraph',
					text: 'Completely independent page four content.',
					bbox: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 },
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
		};

		for (const doc of [doc2, doc3, doc4]) writePageFile(bookDir, doc);
		makeBookManifest(bookDir, pdfPath, [2, 3, 4], 'mineru');

		const prov = [doc2, doc3, doc4].map(doc => ({
			page: doc.frontmatter.page,
			blocks: doc.blocks.map(b => ({
				blockId: b.id,
				kind: b.kind === 'code' ? ('code' as const) : ('prose' as const),
				bbox: b.bbox,
				bboxMeasured: true,
				observations: [
					{
						source: 'mineru',
						version: 'mineru-standard-2.0',
						bbox: b.bbox,
						bboxMeasured: true,
						text: b.text,
					},
				],
				extractedText: b.text,
			})),
		}));

		const saved = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256: computeRecognitionConfigSha256({ engine: 'mineru', language: 'en', dpi: 220 }),
			selectedPages: [2, 3, 4],
			documents: [doc2, doc3, doc4],
			provenance: prov,
		});
		const { manifest } = saved;

		// Verify split listing continuation links were recorded symmetrically
		expect(saved.pages[0]?.regions[3]?.relationships).toEqual([
			{ relation: 'continues-to', page: 3, regionId: 'src-p3-r1' },
		]);
		expect(saved.pages[1]?.regions[0]?.relationships).toEqual([
			{ relation: 'continues-from', page: 2, regionId: 'src-p2-r4' },
		]);

		// Simulate prior verification on all regions so selective invalidation is clearly visible
		const markAllVerified = () => {
			const digests = new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]));
			for (const p of [2, 3, 4]) {
				const cur = readCoveragePage(bookDir, manifest, p, digests);
				if (cur.status !== 'current') throw new Error(`Expected current page ${p}`);
				writeCoveragePage(bookDir, manifest, {
					...cur.data,
					regions: cur.data.regions.map(r =>
						r.outputs.length > 0
							? { ...r, disposition: { state: 'verified' as const, evidence: 'checked' } }
							: r,
					),
				});
			}
		};
		markAllVerified();

		// 1) Clearing a review flag via review server keeps real bbox & does NOT mark user-modified
		const server = await startReviewServer({ bookDir, port: 0 });
		try {
			const acceptRes = await fetch(`${server.url}/api/pages/2/accept`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p2-b2' }),
			});
			expect(acceptRes.ok).toBe(true);
		} finally {
			await server.close();
		}
		const afterAcceptDigests = new Map(
			[2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]),
		);
		const p2AfterAccept = readCoveragePage(bookDir, manifest, 2, afterAcceptDigests);
		expect(p2AfterAccept.status).toBe('current');
		if (p2AfterAccept.status !== 'current') return;
		const betaAfterAccept = p2AfterAccept.data.regions.find(r => r.id === 'src-p2-r2');
		// Even though Markdown no longer has <!-- @flagged bbox="..." -->, real bbox is preserved!
		expect(betaAfterAccept?.bbox).toEqual({ x: 0.1, y: 0.24, width: 0.8, height: 0.08 });
		expect(betaAfterAccept?.bbox).not.toEqual(MARKDOWN_PLACEHOLDER_BBOX);
		expect(betaAfterAccept?.disposition.state).not.toBe('user-modified');

		// 2) Insert a paragraph on page 2: stable IDs preserved, inserted block recorded as outputFinding
		const p2Doc = readPageFile(bookDir, 2);
		p2Doc.blocks.splice(1, 0, {
			id: 'inserted',
			kind: 'paragraph',
			text: 'Brand new user inserted commentary paragraph.',
			bbox: MARKDOWN_PLACEHOLDER_BBOX,
			confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
		});
		writePageFile(bookDir, p2Doc);
		const insertRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(insertRes.status).toBe('reconciled');
		expect(insertRes.insertedOutputs).toEqual([
			{ page: 2, location: 'pages/page-0002.md#block-2' },
		]);
		const afterInsertDigests = new Map(
			[2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]),
		);
		const p2AfterInsert = readCoveragePage(bookDir, manifest, 2, afterInsertDigests);
		expect(p2AfterInsert.status).toBe('current');
		if (p2AfterInsert.status !== 'current') return;
		expect(p2AfterInsert.data.regions.map(r => [r.id, r.outputs[0]?.location])).toEqual([
			['src-p2-r1', 'pages/page-0002.md#block-1'],
			['src-p2-r2', 'pages/page-0002.md#block-3'],
			['src-p2-r3', 'pages/page-0002.md#block-4'],
			['src-p2-r4', 'pages/page-0002.md#block-5'],
		]);
		expect(p2AfterInsert.data.regions.every(r => r.disposition.state === 'verified')).toBe(true);

		// 3) Reorder Alpha and Beta (after removing inserted block): stable IDs follow text, order invalidated
		const p2Reorder = readPageFile(bookDir, 2);
		const alpha = p2Reorder.blocks[0];
		const beta = p2Reorder.blocks[2];
		const gamma = p2Reorder.blocks[3];
		const codePart1 = p2Reorder.blocks[4];
		if (!alpha || !beta || !gamma || !codePart1) throw new Error('Missing expected blocks');
		p2Reorder.blocks = [beta, alpha, gamma, codePart1];
		writePageFile(bookDir, p2Reorder);
		const reorderRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(reorderRes.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r1', reason: 'order-changed' },
			{ page: 2, regionId: 'src-p2-r2', reason: 'order-changed' },
		]);
		const p2AfterReorder = readCoveragePage(
			bookDir,
			manifest,
			2,
			new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)])),
		);
		expect(p2AfterReorder.status).toBe('current');
		if (p2AfterReorder.status !== 'current') return;
		// Stable IDs stayed glued to their original source content even though positions swapped!
		expect(p2AfterReorder.data.regions.find(r => r.id === 'src-p2-r1')?.outputs[0]?.location).toBe(
			'pages/page-0002.md#block-2',
		);
		expect(p2AfterReorder.data.regions.find(r => r.id === 'src-p2-r2')?.outputs[0]?.location).toBe(
			'pages/page-0002.md#block-1',
		);
		// Unrelated Gamma and code listing remain verified!
		expect(p2AfterReorder.data.regions.find(r => r.id === 'src-p2-r3')?.disposition.state).toBe(
			'verified',
		);
		expect(p2AfterReorder.data.regions.find(r => r.id === 'src-p2-r4')?.disposition.state).toBe(
			'verified',
		);

		// 4) Remove Gamma and mark page reviewed: cleared review flag is NOT intentional removal!
		const p2Remove = readPageFile(bookDir, 2);
		p2Remove.blocks = [alpha, beta, codePart1];
		p2Remove.frontmatter.status = 'reviewed';
		writePageFile(bookDir, p2Remove);
		const removeRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(removeRes.invalidatedRegions).toContainEqual({
			page: 2,
			regionId: 'src-p2-r3',
			reason: 'region-removed',
		});
		const p2AfterRemove = readCoveragePage(
			bookDir,
			manifest,
			2,
			new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)])),
		);
		expect(p2AfterRemove.status).toBe('current');
		if (p2AfterRemove.status !== 'current') return;
		const gammaRemoved = p2AfterRemove.data.regions.find(r => r.id === 'src-p2-r3');
		expect(gammaRemoved?.outputs).toEqual([]);
		expect(gammaRemoved?.disposition).toEqual({ state: 'unverified' });
		expect(gammaRemoved?.observations[0]?.text).toBe(
			'Gamma paragraph summarizing complexity bounds.',
		);

		// Only explicit acknowledgement marks a region user-modified
		const acked = acknowledgeUserModification(bookDir, manifest, {
			page: 2,
			regionId: 'src-p2-r3',
			reason: 'Reader confirmed paragraph should be omitted',
		});
		expect(acked.regions.find(r => r.id === 'src-p2-r3')?.disposition).toEqual({
			state: 'user-modified',
			acknowledged: true,
			reason: 'Reader confirmed paragraph should be omitted',
		});

		// 5) Edit second half of split listing on page 3: invalidates BOTH halves, preserves unrelated regions & user edits
		markAllVerified();
		const p3Edit = readPageFile(bookDir, 3);
		if (!p3Edit.blocks[0]) throw new Error('Missing page 3 code block');
		p3Edit.blocks[0].text =
			'  while (low <= high) {\n    const mid = (low + high) >>> 1;\n    if (items[mid] === target) return mid;\n  }\n  return -1;\n}';
		writePageFile(bookDir, p3Edit);
		const editedP3Markdown = readFileSync(join(bookDir, 'pages', 'page-0003.md'), 'utf8');

		// Before reconciliation, both page 2 (linked neighbor) and page 3 are stale; page 4 stays current!
		const preDigests = new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]));
		expect(readCoveragePage(bookDir, manifest, 2, preDigests)).toEqual({
			status: 'unverified',
			reason: 'stale',
		});
		expect(readCoveragePage(bookDir, manifest, 3, preDigests)).toEqual({
			status: 'unverified',
			reason: 'stale',
		});
		expect(readCoveragePage(bookDir, manifest, 4, preDigests).status).toBe('current');

		const splitRes = reconcileWorkspaceEdits(bookDir, manifest);
		expect(splitRes.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r4', reason: 'dependent-link-invalidated' },
			{ page: 3, regionId: 'src-p3-r1', reason: 'text-edited' },
		]);

		const postDigests = new Map([2, 3, 4].map(p => [p, computePageContentDigest(bookDir, p)]));
		const p2Post = readCoveragePage(bookDir, manifest, 2, postDigests);
		const p3Post = readCoveragePage(bookDir, manifest, 3, postDigests);
		const p4Post = readCoveragePage(bookDir, manifest, 4, postDigests);
		expect(p2Post.status).toBe('current');
		expect(p3Post.status).toBe('current');
		expect(p4Post.status).toBe('current');
		if (p2Post.status !== 'current' || p3Post.status !== 'current' || p4Post.status !== 'current')
			return;

		// Both halves of the split listing are invalidated
		expect(p2Post.data.regions.find(r => r.id === 'src-p2-r4')?.disposition).toEqual({
			state: 'unverified',
		});
		expect(p3Post.data.regions.find(r => r.id === 'src-p3-r1')?.disposition).toEqual({
			state: 'unverified',
		});
		// Original MinerU reading is still intact
		expect(p3Post.data.regions.find(r => r.id === 'src-p3-r1')?.observations[0]?.text).toContain(
			'>> 1',
		);
		// Unrelated regions on page 2, page 3, and page 4 remain verified!
		expect(p2Post.data.regions.find(r => r.id === 'src-p2-r1')?.disposition.state).toBe('verified');
		expect(p3Post.data.regions.find(r => r.id === 'src-p3-r2')?.disposition.state).toBe('verified');
		expect(p4Post.data.regions.find(r => r.id === 'src-p4-r1')?.disposition.state).toBe('verified');

		// 6) Retry preserves original evidence, unrelated mappings, and user edits; rejects placeholder boxes
		expect(() =>
			recordRegionRetry(bookDir, manifest, {
				page: 3,
				regionId: 'src-p3-r1',
				checkpoint: 'extraction',
				strategy: 'high-dpi-crop',
				reason: 'verify shift operator',
				observations: [
					{
						source: 'glm-ocr',
						version: 'glm-ocr-1.0',
						bbox: MARKDOWN_PLACEHOLDER_BBOX,
						bboxMeasured: false,
						text: 'bad placeholder',
					},
				],
				outcome: 'rejected',
				nextAction: 'none',
			}),
		).toThrow(/placeholder/);

		const afterRetry = recordRegionRetry(bookDir, manifest, {
			page: 3,
			regionId: 'src-p3-r1',
			checkpoint: 'extraction',
			strategy: 'high-dpi-crop',
			reason: 'verify shift operator',
			observations: [
				{
					source: 'glm-ocr',
					version: 'glm-ocr-1.0',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.28 },
					bboxMeasured: true,
					text: '  while (low <= high) {\n    const mid = (low + high) >>> 1;\n    if (items[mid] === target) return mid;\n  }\n  return -1;\n}',
				},
			],
			outcome: 'confirmed-user-edit',
			nextAction: 'reverify-join',
		});
		const retriedListing = afterRetry.regions.find(r => r.id === 'src-p3-r1');
		expect(retriedListing?.observations.map(o => o.source)).toEqual(['mineru', 'glm-ocr']);
		expect(retriedListing?.recovery).toHaveLength(1);
		expect(afterRetry.regions.find(r => r.id === 'src-p3-r2')?.disposition.state).toBe('verified');
		// User edits in Markdown were never touched!
		expect(readFileSync(join(bookDir, 'pages', 'page-0003.md'), 'utf8')).toBe(editedP3Markdown);
	});

	it('does not rerun recognition or invalidate coverage on stylesheet-only changes', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'book.pdf');
		writeFileSync(pdfPath, 'stylesheet test pdf');

		const doc: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'paragraph',
					text: 'Body paragraph unaffected by CSS changes.',
					bbox: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 },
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
		};
		writePageFile(bookDir, doc);
		makeBookManifest(bookDir, pdfPath, [2], 'mineru');

		const configA = computeRecognitionConfigSha256({
			engine: 'mineru',
			language: 'en',
			dpi: 220,
			stylesheet: 'body { font-family: Georgia; }',
		});
		const configB = computeRecognitionConfigSha256({
			engine: 'mineru',
			language: 'en',
			dpi: 220,
			stylesheet: 'body { font-family: Helvetica; line-height: 1.9; }',
			title: 'Renamed Title',
			author: 'Renamed Author',
		});
		expect(configA).toBe(configB);

		const saved = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'mineru',
			configSha256: configA,
			selectedPages: [2],
			documents: [doc],
			provenance: [
				{
					page: 2,
					blocks: [
						{
							blockId: 'p2-b1',
							kind: 'prose',
							bbox: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 },
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 },
									bboxMeasured: true,
									text: 'Body paragraph unaffected by CSS changes.',
								},
							],
							extractedText: 'Body paragraph unaffected by CSS changes.',
						},
					],
				},
			],
		});

		// Mark region verified before stylesheet-only rebuilds under mandatory publication policy
		const verifiedPage = structuredClone(saved.pages[0]);
		if (verifiedPage?.regions[0]) {
			verifiedPage.regions[0].disposition = { state: 'verified', evidence: 'matched-control' };
			writeCoveragePage(bookDir, saved.manifest, verifiedPage);
		}
		writeSourceInventory(bookDir, saved.manifest, {
			selectedPages: [2],
			regions: [
				{
					id: 'src-p2-r1',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 },
					lines: [{ nativeText: 'Body paragraph unaffected by CSS changes.' }],
					relationships: [],
				},
			],
		});

		const epub1 = join(bookDir, 'style-a.epub');
		const epub2 = join(bookDir, 'style-b.epub');
		const res1 = await buildEpubFromWorkspace({
			bookDir,
			outputPath: epub1,
			stylesheet: 'body { font-family: Georgia; }',
		});
		const res2 = await buildEpubFromWorkspace({
			bookDir,
			outputPath: epub2,
			stylesheet: 'body { font-family: Helvetica; font-size: 1.1em; }',
		});

		expect(res1.coverage.status).toBe('current');
		expect(res2.coverage.status).toBe('current');
		const zip2 = await JSZip.loadAsync(readFileSync(epub2));
		expect(await zip2.file('OEBPS/styles.css')?.async('string')).toContain('Helvetica');
		expect(reconcileWorkspaceEdits(bookDir, saved.manifest).status).toBe('unchanged');
	});

	it('exports legacy workspaces as unverified, offers non-destructive source verification, and never treats damaged stores as legacy', async () => {
		const bookDir = createTempDir();
		for (const page of [1, 3, 4]) {
			writePageFile(bookDir, {
				frontmatter: {
					page,
					status: 'reviewed',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: `p${page}-b1`,
						kind: 'heading',
						headingLevel: 1,
						text: page === 1 ? 'Field Notes' : `Page ${page} content`,
						bbox: MARKDOWN_PLACEHOLDER_BBOX,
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
		}
		makeBookManifest(bookDir, NOTES_PDF, [1, 3, 4], 'mineru');

		const bookJsonBefore = readFileSync(join(bookDir, 'book.json'), 'utf8');
		const pageMdBefore = readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8');

		// 1) Legacy workspace opens & exports under prior rules with unverified legacy designation
		const legacyInspection = inspectWorkspaceCoverage(bookDir);
		expect(legacyInspection).toMatchObject({
			status: 'legacy',
			isLegacy: true,
			unverified: true,
			canVerifyFromSource: true,
		});
		const epubPath = join(bookDir, 'legacy.epub');
		const built = await buildEpubFromWorkspace({ bookDir, outputPath: epubPath });
		expect(existsSync(epubPath)).toBe(true);
		expect(built.coverage).toMatchObject({ status: 'legacy', isLegacy: true, unverified: true });

		// 2) Non-destructive verification from available source PDF leaves workspace files untouched
		const verified = await verifyLegacyWorkspaceFromSource(bookDir);
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(readFileSync(join(bookDir, 'book.json'), 'utf8')).toBe(bookJsonBefore);
		expect(readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8')).toBe(pageMdBefore);
		expect(verified.pages[0]?.regions.length).toBeGreaterThan(0);
		// Measured regions came from independent PDF analysis, never Markdown placeholder boxes,
		// do not carry same-page `precedes` edges, and preserve caption direction (`figure` -> `has-caption`, `caption` -> `caption-for`).
		const captionLinks: Array<{ fromKind: string; relation: string }> = [];
		for (const page of verified.pages) {
			for (const region of page.regions) {
				expect(region.bbox).not.toEqual(MARKDOWN_PLACEHOLDER_BBOX);
				expect(region.relationships.some(rel => rel.relation === 'precedes')).toBe(false);
				for (const rel of region.relationships) {
					if (rel.relation === 'has-caption' || rel.relation === 'caption-for') {
						captionLinks.push({ fromKind: region.kind, relation: rel.relation });
					}
				}
			}
		}
		for (const link of captionLinks) {
			if (link.relation === 'has-caption') {
				expect(['figure', 'table']).toContain(link.fromKind);
			} else {
				expect(link.fromKind).toBe('caption');
			}
		}

		const migrationInspection = inspectWorkspaceCoverage(bookDir);
		expect(migrationInspection).toMatchObject({
			status: 'damaged',
			isLegacy: false,
			reason: 'missing',
			details: expect.stringContaining('Canonical source inventory is missing'),
		});

		const mismatchedSource = await refreshWorkspaceEvidenceFromSource(bookDir, {
			sourcePdfOverride: SIGNALS_PDF,
		});
		expect(mismatchedSource).toMatchObject({
			ok: false,
			reason: 'source-inspection-failed',
			details: expect.stringContaining('fingerprint does not match'),
		});

		const blankedPage = readPageFile(bookDir, 1);
		writePageFile(bookDir, { ...blankedPage, blocks: [] });
		const attemptsByRegion = new Map<string, number>();
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			recoveryExecutor: {
				async runStrategy(request) {
					attemptsByRegion.set(
						request.region.id,
						(attemptsByRegion.get(request.region.id) ?? 0) + 1,
					);
					const text = request.region.lines
						.map(line => line.nativeText ?? '')
						.filter(Boolean)
						.join('\n');
					if (!text) return { observations: [] };
					const observation = {
						source: 'test-local-ocr',
						version: 'deterministic',
						bbox: request.region.bbox,
						text,
					};
					return {
						observations: [observation],
						replacementItems: [
							{
								location:
									request.currentOutputItems[0]?.location ??
									`recovery:p${request.region.page}:${request.region.id}`,
								page: request.region.page,
								order: request.region.order,
								kind: request.region.kind,
								bbox: request.region.bbox,
								bboxMeasured: true,
								lines: text.split('\n'),
								text,
							},
						],
					};
				},
			},
		});
		expect(refreshed.ok).toBe(true);
		expect(readPageFile(bookDir, 1).blocks.length).toBeGreaterThan(0);
		expect([...attemptsByRegion.values()].every(attempts => attempts <= 3)).toBe(true);
		const currentInspection = inspectWorkspaceCoverage(bookDir);
		expect(currentInspection.status).toBe('current');
		if (currentInspection.status === 'current') {
			expect(currentInspection.inventory?.selectedPages).toEqual([1, 3, 4]);
			expect(currentInspection.inventory?.regions.length).toBeGreaterThan(0);
			expect(
				currentInspection.pages.some(page =>
					page.regions.some(region => region.recovery.length > 0),
				),
			).toBe(true);
		}
		writeFileSync(join(bookDir, 'pages', 'page-0001.md'), pageMdBefore);

		// 3) Damaged new store (corrupt manifest OR deleted coverage/) is NEVER treated as legacy!
		writeFileSync(join(bookDir, 'coverage', 'manifest.json'), '{ corrupt json');
		const corruptInspection = inspectWorkspaceCoverage(bookDir);
		expect(corruptInspection).toMatchObject({
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: 'invalid',
		});
		expect(await verifyLegacyWorkspaceFromSource(bookDir)).toMatchObject({
			ok: false,
			reason: 'not-legacy',
		});

		rmSync(join(bookDir, 'coverage'), { recursive: true, force: true });
		const deletedInspection = inspectWorkspaceCoverage(bookDir);
		expect(deletedInspection).toMatchObject({
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: 'missing',
		});
		expect(fingerprint(readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8'))).toBe(
			fingerprint(pageMdBefore),
		);
	});

	it('normalizes implicit heading levels, demoted headings, table captions, version changes, and missing baseline state', async () => {
		const bookDir = createTempDir();
		const pdfPath = join(bookDir, 'edge-cases.pdf');
		writeFileSync(pdfPath, 'edge case pdf bytes');
		const configSha256 = computeRecognitionConfigSha256({
			engine: 'macos-vision',
			language: 'en',
			dpi: 220,
		});

		// 1) Heading with omitted headingLevel (like Vision/Tesseract reconstructPageLayout)
		//    must NOT falsely invalidate as heading-level-changed when another block is edited!
		//    Plus table + adjacent caption MUST link symmetrically (`has-caption` / `caption-for`).
		const doc2: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p2-h1',
					kind: 'heading',
					// intentionally omitted headingLevel -> serializes as `# Section One`, parses back as headingLevel: 1
					text: 'Section One',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-tbl',
					kind: 'table',
					text: '| Key | Value |\n| --- | --- |\n| A | 1 |',
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.18 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-cap',
					kind: 'paragraph',
					text: 'Table 1.1: Summary metrics.',
					bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.04 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-p1',
					kind: 'paragraph',
					text: 'Body paragraph that will be edited.',
					bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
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
		};
		writePageFile(bookDir, doc2);
		makeBookManifest(bookDir, pdfPath, [2], 'macos-vision');

		const saved = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'macos-vision',
			configSha256,
			selectedPages: [2],
			documents: [doc2],
			provenance: [
				{
					page: 2,
					blocks: [
						{
							blockId: 'p2-h1',
							kind: 'heading',
							bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
							bboxMeasured: true,
							observations: [
								{
									source: 'macos-vision',
									version: 'macos-vision-1',
									bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
									bboxMeasured: true,
									text: 'Section One',
								},
							],
							extractedText: 'Section One',
						},
						{
							blockId: 'p2-tbl',
							kind: 'table',
							bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.18 },
							bboxMeasured: true,
							observations: [
								{
									source: 'macos-vision',
									version: 'macos-vision-1',
									bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.18 },
									bboxMeasured: true,
									text: '| Key | Value |\n| --- | --- |\n| A | 1 |',
								},
							],
							extractedText: '| Key | Value |\n| --- | --- |\n| A | 1 |',
						},
						{
							blockId: 'p2-cap',
							kind: 'caption',
							bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.04 },
							bboxMeasured: true,
							observations: [
								{
									source: 'macos-vision',
									version: 'macos-vision-1',
									bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.04 },
									bboxMeasured: true,
									text: 'Table 1.1: Summary metrics.',
								},
							],
							extractedText: 'Table 1.1: Summary metrics.',
						},
						{
							blockId: 'p2-p1',
							kind: 'prose',
							bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
							bboxMeasured: true,
							observations: [
								{
									source: 'macos-vision',
									version: 'macos-vision-1',
									bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
									bboxMeasured: true,
									text: 'Body paragraph that will be edited.',
								},
							],
							extractedText: 'Body paragraph that will be edited.',
						},
					],
				},
			],
		});

		// Table & caption are linked symmetrically!
		expect(saved.pages[0]?.regions[1]?.relationships).toEqual([
			{ relation: 'has-caption', page: 2, regionId: 'src-p2-r3' },
		]);
		expect(saved.pages[0]?.regions[2]?.relationships).toEqual([
			{ relation: 'caption-for', page: 2, regionId: 'src-p2-r2' },
		]);

		// Mark all verified, then edit only p2-p1; untouched heading p2-h1 must STAY verified!
		const markPage2Verified = (manifest = saved.manifest) => {
			const digests = new Map([[2, computePageContentDigest(bookDir, 2)]]);
			const cur = readCoveragePage(bookDir, manifest, 2, digests);
			if (cur.status !== 'current') throw new Error('expected current page 2');
			writeCoveragePage(bookDir, manifest, {
				...cur.data,
				regions: cur.data.regions.map(r => ({
					...r,
					disposition: { state: 'verified' as const, evidence: 'ok' },
				})),
			});
		};
		markPage2Verified();
		const edited = readPageFile(bookDir, 2);
		const bodyBlock = edited.blocks[3];
		if (!bodyBlock) throw new Error('expected body block');
		bodyBlock.text = 'Body paragraph after editing.';
		writePageFile(bookDir, edited);
		const rec = reconcileWorkspaceEdits(bookDir, saved.manifest);
		expect(rec.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r4', reason: 'text-edited' },
		]);

		// 2) Missing workspace-state.json fails closed when a page digest changes (e.g. heading level edit)!
		markPage2Verified();
		rmSync(join(bookDir, 'coverage', 'workspace-state.json'), { force: true });
		const headingEdit = readPageFile(bookDir, 2);
		const headingBlock = headingEdit.blocks[0];
		if (!headingBlock) throw new Error('expected heading block');
		headingBlock.headingLevel = 3;
		writePageFile(bookDir, headingEdit);
		const recNoState = reconcileWorkspaceEdits(bookDir, saved.manifest);
		expect(recNoState.invalidatedRegions).toEqual([
			{ page: 2, regionId: 'src-p2-r1', reason: 'baseline-missing' },
			{ page: 2, regionId: 'src-p2-r2', reason: 'baseline-missing' },
			{ page: 2, regionId: 'src-p2-r3', reason: 'baseline-missing' },
			{ page: 2, regionId: 'src-p2-r4', reason: 'text-edited' },
		]);

		// 3) Incremental scan with changed verifierVersion preserves recognition data but invalidates verified checks!
		markPage2Verified();
		const beforeVerifierChange = readCoveragePage(
			bookDir,
			saved.manifest,
			2,
			new Map([[2, computePageContentDigest(bookDir, 2)]]),
		);
		if (beforeVerifierChange.status !== 'current') throw new Error('expected current page 2');
		const firstRegion = beforeVerifierChange.data.regions[0];
		if (!firstRegion) throw new Error('expected a region to have an old exclusion');
		const editedRegion = beforeVerifierChange.data.regions[1];
		if (!editedRegion) throw new Error('expected a second region to be user modified');
		writeCoveragePage(bookDir, saved.manifest, {
			...beforeVerifierChange.data,
			regions: beforeVerifierChange.data.regions.map(region =>
				region.id === firstRegion.id
					? {
							...region,
							disposition: { state: 'excluded', reason: 'Previously deemed running matter' },
						}
					: region.id === editedRegion.id
						? {
								...region,
								disposition: {
									state: 'user-modified',
									acknowledged: true,
									reason: 'Reviewed edit',
								},
							}
						: region,
			),
		});
		const doc3: PageDocument = {
			frontmatter: {
				page: 3,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p3-p1',
					kind: 'paragraph',
					text: 'Page three body.',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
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
		};
		writePageFile(bookDir, doc3);
		makeBookManifest(bookDir, pdfPath, [2, 3], 'macos-vision');
		const incVerifierBump = await persistOcrProvenance({
			bookDir,
			pdfPath,
			engine: 'macos-vision',
			configSha256,
			verifierVersion: 'coverage-verifier-2',
			selectedPages: [3],
			documents: [doc3],
			provenance: [
				{
					page: 3,
					blocks: [
						{
							blockId: 'p3-p1',
							kind: 'prose',
							bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
							bboxMeasured: true,
							observations: [
								{
									source: 'macos-vision',
									version: 'macos-vision-1',
									bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
									bboxMeasured: true,
									text: 'Page three body.',
								},
							],
							extractedText: 'Page three body.',
						},
					],
				},
			],
			preserveExistingPages: true,
		});
		const p2AfterBump = incVerifierBump.pages.find(p => p.page === 2);
		expect(p2AfterBump?.regions.length).toBe(4);
		expect(p2AfterBump?.regions.find(r => r.id === firstRegion.id)?.disposition.state).toBe(
			'unverified',
		);
		expect(p2AfterBump?.regions.find(r => r.id === editedRegion.id)?.disposition).toEqual({
			state: 'user-modified',
			acknowledged: true,
			reason: 'Reviewed edit',
		});
		expect(
			p2AfterBump?.regions
				.filter(r => r.id !== editedRegion.id)
				.every(r => r.disposition.state === 'unverified'),
		).toBe(true);
		expect(p2AfterBump?.regions[0]?.observations.length).toBe(1);

		// 4) MinerU exercise heading demoted to paragraph updates provenance kind from 'heading' -> 'prose'!
		const demotedDoc: PageDocument = {
			frontmatter: {
				page: 5,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p5-ex1',
					kind: 'paragraph',
					text: '**Exercise 1.1:** Prove the claim.',
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.06 },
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
		};
		const attached = attachMineruGlmProvenance({
			documents: [demotedDoc],
			provenance: [
				{
					page: 5,
					blocks: [
						{
							blockId: 'p5-ex1',
							kind: 'heading',
							bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.06 },
							bboxMeasured: true,
							observations: [
								{
									source: 'mineru',
									version: 'mineru-standard-2.0',
									bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.06 },
									bboxMeasured: true,
									text: 'Exercise 1.1: Prove the claim.',
								},
							],
							extractedText: 'Exercise 1.1: Prove the claim.',
						},
					],
				},
			],
			readings: new Map(),
			cropBoxes: new Map(),
		});
		expect(attached[0]?.blocks[0]?.kind).toBe('prose');

		// 5) Legacy source verification on SIGNALS_PDF produces real figure/caption edges in the right direction!
		const signalsDir = createTempDir();
		for (const page of [3, 4]) {
			writePageFile(signalsDir, {
				frontmatter: {
					page,
					status: 'reviewed',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: `p${page}-b1`,
						kind: 'paragraph',
						text: `Page ${page} content.`,
						bbox: MARKDOWN_PLACEHOLDER_BBOX,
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
		}
		makeBookManifest(signalsDir, SIGNALS_PDF, [3, 4], 'mineru');
		const verifiedSignals = await verifyLegacyWorkspaceFromSource(signalsDir);
		expect(verifiedSignals.ok).toBe(true);
		if (!verifiedSignals.ok) return;
		const signalCaptionLinks: Array<{ fromKind: string; relation: string }> = [];
		for (const page of verifiedSignals.pages) {
			for (const region of page.regions) {
				for (const rel of region.relationships) {
					if (rel.relation === 'has-caption' || rel.relation === 'caption-for') {
						signalCaptionLinks.push({ fromKind: region.kind, relation: rel.relation });
					}
				}
			}
		}
		expect(signalCaptionLinks.length).toBeGreaterThan(0);
		for (const link of signalCaptionLinks) {
			if (link.relation === 'has-caption') {
				expect(['figure', 'table']).toContain(link.fromKind);
			} else {
				expect(link.fromKind).toBe('caption');
			}
		}
	});

	it('marks coverage stale when a known engine identity changes', async () => {
		const bookDir = createTempDir();
		writePageFile(bookDir, {
			frontmatter: {
				page: 1,
				status: 'reviewed',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p1-b1',
					kind: 'heading',
					headingLevel: 1,
					text: 'Field Notes',
					bbox: MARKDOWN_PLACEHOLDER_BBOX,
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
		makeBookManifest(bookDir, NOTES_PDF, [1], 'tesseract');
		const verified = await verifyLegacyWorkspaceFromSource(bookDir);
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;

		const manifestPath = join(bookDir, 'coverage', 'manifest.json');
		const changedManifest = CoverageManifestSchema.parse({
			...JSON.parse(readFileSync(manifestPath, 'utf8')),
			engineVersion: 'tesseract.js:0.0.0;traineddata:unknown',
		});
		const changedSha = manifestFingerprint(changedManifest);
		writeFileSync(manifestPath, `${JSON.stringify(changedManifest, null, '\t')}\n`);
		for (const page of changedManifest.selectedPages) {
			const pagePath = join(bookDir, 'coverage', `page-${String(page).padStart(4, '0')}.json`);
			const record = JSON.parse(readFileSync(pagePath, 'utf8'));
			record.manifestSha256 = changedSha;
			writeFileSync(pagePath, `${JSON.stringify(record, null, '\t')}\n`);
		}

		expect(inspectWorkspaceCoverage(bookDir)).toMatchObject({
			status: 'stale',
			manifestStale: true,
		});
	});
});
