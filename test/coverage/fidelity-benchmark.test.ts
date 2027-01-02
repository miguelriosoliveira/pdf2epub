import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	buildFidelityArtifact,
	collectPackagedRegionText,
	fingerprintImplementation,
	scoreExactRegions,
	scoreProseSegments,
	selectSeededRandomBodyPages,
} from '../../src/coverage/fidelity-benchmark.ts';
import {
	areTableCellsPreserved,
	bindFidelityFallbacksToAnnotations,
	evaluatePackagedFidelity,
	scoreChapterNavigation,
	scoreFidelityTableCells,
	sourceInventoryFromFidelityBook,
} from '../../src/coverage/fidelity-evaluation.ts';
import {
	fidelityRuntimeMismatchFields,
	parseFidelityBenchmarkManifest,
} from '../../src/coverage/fidelity-manifest.ts';
import type { PackagedEpubVerificationResult } from '../../src/coverage/packaging.ts';
import type { PageDocument } from '../../src/types/domain.ts';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TEST_RUNTIME_LOCK = {
	pdf2epubVersion: '0.1.0',
	pdf2epubGitHead: 'b'.repeat(40),
	implementationSha256: 'c'.repeat(64),
	nodeVersion: 'v26.15.1',
	platform: 'darwin',
	architecture: 'arm64',
	mineruExecutableSource: 'project-local',
	mineruVersion: 'MinerU version: 4.2.3',
	glmPythonExecutableSource: 'project-local-glm',
	glmPythonVersion: '3.12.16',
	mlxVlmVersion: '0.8.0',
	glmModel: 'mlx-community/GLM-OCR-bf16',
	glmRevision: 'd'.repeat(40),
} as const;

describe('held-out fidelity scorer', () => {
	it('normalizes prose to NFC and reflows whitespace only', () => {
		const report = scoreProseSegments([
			{
				id: 'p1',
				sample: 'random',
				referenceText: 'Cafe\u0301\tkeeps\nits wording.',
				disposition: 'text',
				outputText: 'Café keeps its wording.',
			},
		]);

		expect(report.overall.characterAccuracy).toBe(1);
		expect(report.overall.editDistance).toBe(0);
		expect(report.overall.selectableProseCoverage).toBe(1);
	});

	it('counts a dropped paragraph as deletions and keeps random and difficult samples separate', () => {
		const kept = 'This paragraph remains.';
		const dropped = 'This paragraph was dropped.';
		const report = scoreProseSegments([
			{
				id: 'random-1',
				sample: 'random',
				referenceText: kept,
				disposition: 'text',
				outputText: kept,
			},
			{
				id: 'difficult-1',
				sample: 'difficult',
				referenceText: dropped,
				disposition: 'missing',
			},
		]);

		expect(report.overall.editDistance).toBe(Array.from(dropped).length);
		expect(report.overall.characterAccuracy).toBe(
			1 - Array.from(dropped).length / (Array.from(kept).length + Array.from(dropped).length),
		);
		expect(report.overall.selectableProseCoverage).toBe(
			Array.from(kept).length / (Array.from(kept).length + Array.from(dropped).length),
		);
		expect(report.bySample.random?.characterAccuracy).toBe(1);
		expect(report.bySample.difficult?.characterAccuracy).toBe(0);
	});

	it('counts only present output characters toward selectable prose coverage', () => {
		const report = scoreProseSegments([
			{
				id: 'partial',
				sample: 'random',
				referenceText: 'abcdefghij',
				disposition: 'text',
				outputText: 'abc',
			},
			{
				id: 'empty',
				sample: 'difficult',
				referenceText: 'klmnopqrst',
				disposition: 'text',
				outputText: '',
			},
		]);

		expect(report.bySample.random?.selectableProseCoverage).toBe(0.3);
		expect(report.bySample.difficult?.selectableProseCoverage).toBe(0);
		expect(report.bySample.difficult?.zeroTextFailure).toBe(true);
	});

	it('requires exact code and math text, including operators', () => {
		const report = scoreExactRegions([
			{
				id: 'equation-1',
				sample: 'difficult',
				kind: 'math',
				referenceText: 'x ≤ 2',
				outputText: 'x < 2',
			},
			{
				id: 'code-1',
				sample: 'random',
				kind: 'code',
				referenceText: 'if (x <= 2) {\n  keep();\n}',
				outputText: 'if (x < 2) {\n  keep();\n}',
			},
		]);

		expect(report.overall.total).toBe(2);
		expect(report.overall.matched).toBe(0);
		expect(report.overall.changed).toBe(2);
		expect(report.overall.matchRate).toBe(0);
		expect(report.byKind.math?.changed).toBe(1);
		expect(report.byKind.code?.changed).toBe(1);
		expect(report.byKindAndSample.math?.difficult?.changed).toBe(1);
		expect(report.byKindAndSample.code?.random?.changed).toBe(1);
	});

	it('uses a deterministic random page selection and distinguishes implementation snapshots', () => {
		const candidates = Array.from({ length: 20 }, (_, index) => index + 1);
		const selected = selectSeededRandomBodyPages('seed-10', 'book-1', candidates);
		expect(selected).toHaveLength(10);
		expect(selectSeededRandomBodyPages('seed-10', 'book-1', candidates)).toEqual(selected);
		expect(selectSeededRandomBodyPages('seed-11', 'book-1', candidates)).not.toEqual(selected);
		expect(
			fingerprintImplementation('diff-a', [{ path: 'src/runner.ts', contents: 'one' }]),
		).not.toBe(fingerprintImplementation('diff-b', [{ path: 'src/runner.ts', contents: 'one' }]));
		expect(
			fingerprintImplementation('same-diff', [{ path: 'src/runner.ts', contents: 'one' }]),
		).not.toBe(
			fingerprintImplementation('same-diff', [{ path: 'src/runner.ts', contents: 'two' }]),
		);
	});

	it('uses a successful ordinary build without invoking draft mode', async () => {
		const calls: string[][] = [];
		const result = await buildFidelityArtifact(
			'/private/work',
			'/private/book.epub',
			'/private/book-draft.epub',
			async args => {
				calls.push([...args]);
				return { exitCode: 0, peakRssBytes: 100 };
			},
		);

		expect(calls).toEqual([['build', '/private/work', '--out', '/private/book.epub']]);
		expect(result).toMatchObject({
			normalBuildSucceeded: true,
			usedDraftForDiagnostics: false,
			artifactPath: '/private/book.epub',
		});
	});

	it('uses the ordinary build for release and reserves draft mode for failed-build diagnostics', async () => {
		const calls: string[][] = [];
		const result = await buildFidelityArtifact(
			'/private/work',
			'/private/book.epub',
			'/private/book-draft.epub',
			async args => {
				calls.push([...args]);
				return calls.length === 1
					? { exitCode: 1, peakRssBytes: 100 }
					: { exitCode: 0, peakRssBytes: 200 };
			},
		);

		expect(calls).toEqual([
			['build', '/private/work', '--out', '/private/book.epub'],
			['build', '/private/work', '--out', '/private/book-draft.epub', '--draft'],
		]);
		expect(result).toMatchObject({
			normalBuildSucceeded: false,
			usedDraftForDiagnostics: true,
			exitCode: 0,
			peakRssBytes: 200,
			artifactPath: '/private/book-draft.epub',
		});
	});

	it('does not reflow whitespace inside exact table cell text', () => {
		const table = {
			id: 'table-space',
			page: 1,
			order: 0,
			sample: 'random' as const,
			kind: 'table' as const,
			bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
			tableCells: [
				{ row: 0, column: 0, referenceText: 'A B', empty: false, rowSpan: 1, colSpan: 1 },
			],
		};
		const result = scoreFidelityTableCells(
			table.tableCells,
			'<table><tr><td>A  B</td></tr></table>',
		);

		expect(result.matched).toBe(0);
		expect(result.changed).toBe(1);
	});

	it('accepts a complete verified table image fallback while reporting text and preservation separately', () => {
		const table = {
			id: 'table-fallback',
			page: 1,
			order: 0,
			sample: 'random' as const,
			kind: 'table' as const,
			bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
			tableCells: [
				{ row: 0, column: 0, referenceText: 'A', empty: false, rowSpan: 1, colSpan: 1 },
				{ row: 0, column: 1, referenceText: 'B', empty: false, rowSpan: 1, colSpan: 1 },
			],
		};
		const result = scoreFidelityTableCells(table.tableCells, undefined, true);

		expect(result).toMatchObject({
			total: 2,
			matched: 0,
			verifiedImageFallbacks: 2,
			matchRate: 0,
			preservationRate: 1,
		});
		expect(areTableCellsPreserved(result)).toBe(true);
	});

	it('distinguishes duplicate chapter titles by the packaged chapter target', () => {
		const result = scoreChapterNavigation(
			[
				{ id: 'a', title: 'Chapter', startPage: 1, endPage: 1 },
				{ id: 'b', title: 'Chapter', startPage: 2, endPage: 2 },
			],
			[
				{
					chapterId: 'chapter-001',
					chapterFilename: 'chapter-001.xhtml',
					chapterTitle: 'Chapter',
					blockIndex: 0,
					packagedLocation: 'OEBPS/chapter-001.xhtml#block-0',
					packagedLocations: ['OEBPS/chapter-001.xhtml#block-0'],
					kind: 'heading',
					sourcePages: [1],
					stitched: false,
					textPreview: 'Chapter',
				},
				{
					chapterId: 'chapter-002',
					chapterFilename: 'chapter-002.xhtml',
					chapterTitle: 'Chapter',
					blockIndex: 0,
					packagedLocation: 'OEBPS/chapter-002.xhtml#block-0',
					packagedLocations: ['OEBPS/chapter-002.xhtml#block-0'],
					kind: 'heading',
					sourcePages: [2],
					stitched: false,
					textPreview: 'Chapter',
				},
			],
			[{ label: 'Chapter', href: 'chapter-001.xhtml#block-0' }],
		);

		expect(result).toEqual({ matched: 1, expected: 2, allNavigable: false });
	});

	it('keeps exact-region whitespace significant and marks absent categories not applicable', () => {
		const report = scoreExactRegions([
			{
				id: 'code-1',
				sample: 'random',
				kind: 'code',
				referenceText: 'x = 1;',
				outputText: 'x  = 1;',
			},
		]);

		expect(report.overall.changed).toBe(1);
		expect(report.byKind.math?.total).toBe(0);
		expect(report.byKind.math?.matchRate).toBeNull();
	});

	it('reports verified code/math image crops separately from exact text matches', () => {
		const report = scoreExactRegions([
			{
				id: 'code-crop',
				sample: 'difficult',
				kind: 'code',
				referenceText: 'print(1)',
				verifiedImageFallback: true,
			},
			{
				id: 'math-text',
				sample: 'random',
				kind: 'math',
				referenceText: 'x = 1',
				outputText: 'x = 1',
			},
		]);

		expect(report.overall.matched).toBe(1);
		expect(report.overall.verifiedImageFallbacks).toBe(1);
		expect(report.overall.matchRate).toBe(0.5);
		expect(report.overall.preservationRate).toBe(1);
	});

	it('scores table cell signatures and empty cells exactly', () => {
		const report = scoreExactRegions([
			{
				id: 'table-1',
				sample: 'difficult',
				kind: 'table',
				referenceText: JSON.stringify([
					{ row: 0, column: 0, referenceText: 'Name', empty: false },
					{ row: 0, column: 1, referenceText: '', empty: true },
				]),
				outputText: JSON.stringify([
					{ row: 0, column: 0, referenceText: 'Name', empty: false },
					{ row: 0, column: 1, referenceText: '', empty: true },
				]),
			},
		]);

		expect(report.byKind.table?.matched).toBe(1);
		expect(report.byKind.table?.preservationRate).toBe(1);
	});

	it('reports all-image output as zero selectable coverage and a zero-text failure', () => {
		const report = scoreProseSegments([
			{
				id: 'p1',
				sample: 'random',
				referenceText: 'Readable prose must remain selectable.',
				disposition: 'verified-image-fallback',
			},
		]);

		expect(report.overall.characterAccuracy).toBe(0);
		expect(report.overall.selectableProseCoverage).toBe(0);
		expect(report.overall.verifiedImageFallbackShare).toBe(1);
		expect(report.overall.zeroTextFailure).toBe(true);
	});

	it('extracts the mapped text spans from packaged EPUB blocks', () => {
		const observations = collectPackagedRegionText(
			[
				{
					id: 'p1',
					outputs: [{ location: 'chapter-1#block-1', outputRange: { start: 0, end: 5 } }],
					verifiedImageFallback: false,
				},
				{ id: 'p2', outputs: [], verifiedImageFallback: true },
			],
			[
				{
					location: 'chapter-1#block-1',
					order: 0,
					kind: 'prose',
					lines: [],
					text: 'Hello world.',
				},
			],
		);

		expect(observations).toEqual([
			{ regionId: 'p1', outputText: 'Hello', verifiedImageFallback: false },
			{ regionId: 'p2', outputText: null, verifiedImageFallback: true },
		]);
	});

	it('binds only complete fallback crops to independently annotated source regions', () => {
		const pages = [
			{
				frontmatter: {
					page: 4,
					status: 'clean' as const,
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: 'fallback',
						kind: 'paragraph' as const,
						text: '',
						bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
						confidence: {
							composite: 1,
							ocr: 1,
							dictionary: 1,
							garble: 0,
							flagged: false,
							reasons: [],
						},
						sourceImage: {
							kind: 'code' as const,
							reason: 'uncertain source text',
							regionIds: ['converter-region'],
						},
					},
				],
			},
		];
		const annotations = [
			{
				id: 'reference-code',
				page: 4,
				order: 0,
				sample: 'difficult' as const,
				kind: 'code' as const,
				bbox: { x: 0.2, y: 0.15, width: 0.2, height: 0.1 },
			},
		];

		const bound = bindFidelityFallbacksToAnnotations(pages, annotations);
		expect(bound[0]?.blocks[0]?.sourceImage?.regionIds).toEqual(['reference-code']);
	});
});

describe('frozen fidelity corpus manifest', () => {
	function makeBook(index: number) {
		const featuresByBook = [
			['fiction', 'scanned', 'degraded-scan', 'footnotes'],
			['prose-nonfiction', 'native-text', 'multiple-columns'],
			['mathematics', 'scanned'],
			['code', 'native-text'],
			['code', 'native-text'],
			['mathematics', 'native-text'],
			['multiple-columns', 'scanned'],
			['fiction', 'native-text'],
		] as const;
		const annotations: Array<Record<string, unknown>> = [];
		const bookId = `book-${index + 1}`;
		const bodyPageCandidates = Array.from({ length: 20 }, (_, pageIndex) => pageIndex + 1);
		const randomPages = new Set(selectSeededRandomBodyPages('seed-10', bookId, bodyPageCandidates));
		const sampleForPage = (page: number) => (randomPages.has(page) ? 'random' : 'difficult');
		for (let page = 1; page <= 20; page += 1) {
			annotations.push({
				id: `${bookId}-page-${page}`,
				page,
				order: 0,
				sample: sampleForPage(page),
				kind: page === 1 ? 'prose' : 'visual-mark',
				bbox: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
				...(page === 1 ? { referenceText: 'x'.repeat(10_000), column: 0 } : {}),
			});
		}
		const addAnnotation = (kind: string, extra: Record<string, unknown> = {}) => {
			annotations.push({
				id: `${bookId}-${kind}`,
				page: 1,
				order: annotations.length,
				sample: sampleForPage(1),
				kind,
				bbox: { x: 0.4, y: 0.1, width: 0.2, height: 0.1 },
				...extra,
			});
		};
		const features = featuresByBook[index] ?? [];
		const featureSet = new Set<string>(features);
		if (featureSet.has('footnotes')) addAnnotation('footnote', { referenceText: 'Note.' });
		if (featureSet.has('mathematics')) addAnnotation('equation', { referenceText: 'x = 1' });
		const codeLanguage = index === 3 ? 'python' : index === 4 ? 'javascript' : undefined;
		if (codeLanguage)
			addAnnotation('code', { referenceText: 'x = 1', programmingLanguage: codeLanguage });
		if (featureSet.has('multiple-columns')) {
			addAnnotation('prose', { referenceText: 'Second column.', column: 1 });
		}

		return {
			id: bookId,
			role: index === 0 || index === 2 || index === 4 ? 'holdout' : 'development',
			...(index === 0 ? { holdoutKind: 'prose-scan' } : {}),
			...(index === 2 ? { holdoutKind: 'technical-scan' } : {}),
			...(index === 4 ? { holdoutKind: 'native-or-mixed' } : {}),
			pdfPath: `/private/corpus/book-${index + 1}.pdf`,
			pdfSha256: 'a'.repeat(64),
			totalPages: 20,
			language: index === 0 || index === 7 ? 'pt' : 'en',
			features: [...features],
			codeLanguages: codeLanguage ? [codeLanguage] : [],
			chapters: [{ id: 'chapter-1', title: 'Chapter 1', startPage: 1, endPage: 20 }],
			chapterListSecondReviewed: true,
			randomCandidatePages: bodyPageCandidates,
			randomCandidatePagesSecondReviewed: true,
			pageAudits: Array.from({ length: 20 }, (_, pageIndex) => ({
				page: pageIndex + 1,
				sample: sampleForPage(pageIndex + 1),
				allMeaningfulRegionsAnnotated: true,
				readingOrderSecondReviewed: true,
				ambiguousTextSecondReviewed: true,
			})),
			annotations,
			reviewMinutes: 0,
			authorization: {
				basis: 'public-domain',
				evidenceUrl: 'https://example.test/license',
				automatedProcessingAllowed: true,
			},
		};
	}

	it('reports intact figures, flagged errors, missed errors, and per-sample denominators', () => {
		const manifest = parseFidelityBenchmarkManifest({
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		});
		const sourceBook = manifest.books[0];
		if (!sourceBook) throw new Error('test corpus missing first book');
		const prose = sourceBook.annotations.find(annotation => annotation.kind === 'prose');
		if (!prose) throw new Error('test book missing prose annotation');
		const randomPage = sourceBook.pageAudits.find(audit => audit.sample === 'random')?.page;
		const difficultPage = sourceBook.pageAudits.find(audit => audit.sample === 'difficult')?.page;
		if (randomPage === undefined || difficultPage === undefined) {
			throw new Error('test book missing one of its seeded page samples');
		}
		const missedProse = {
			id: 'missed-prose',
			page: difficultPage,
			order: 2,
			sample: 'difficult' as const,
			kind: 'prose' as const,
			bbox: { x: 0.3, y: 0.2, width: 0.2, height: 0.1 },
			referenceText: 'A separate unflagged conversion error.',
		};
		const figure = {
			id: 'figure-1',
			page: randomPage,
			order: 2,
			sample: 'random' as const,
			kind: 'figure' as const,
			bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
		};
		const table = {
			id: 'table-1',
			page: randomPage,
			order: 2,
			sample: 'random' as const,
			kind: 'table' as const,
			bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
			tableCells: [
				{ row: 0, column: 0, referenceText: 'Alpha', empty: false, rowSpan: 1, colSpan: 1 },
				{ row: 0, column: 1, referenceText: 'Beta', empty: false, rowSpan: 1, colSpan: 1 },
			],
		};
		const missingTable = {
			id: 'table-missing',
			page: difficultPage,
			order: 2,
			sample: 'difficult' as const,
			kind: 'table' as const,
			bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
			tableCells: [
				{ row: 0, column: 0, referenceText: 'Missing', empty: false, rowSpan: 1, colSpan: 1 },
			],
		};
		const fallbackCode = {
			id: 'code-fallback',
			page: 5,
			order: 2,
			sample: 'random' as const,
			kind: 'code' as const,
			bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
			referenceText: 'print(1)',
			programmingLanguage: 'python',
		};
		const book = {
			...sourceBook,
			annotations: [
				...sourceBook.annotations,
				missedProse,
				figure,
				table,
				missingTable,
				fallbackCode,
			],
		};
		const figureSha = 'f'.repeat(64);
		const fallbackSha = 'e'.repeat(64);
		const verification = {
			packageStatus: 'valid',
			canPublishDraft: true,
			packageErrors: [],
			assets: [
				{
					archivePath: 'OEBPS/Images/figure.png',
					src: 'Images/figure.png',
					present: true,
					validBytes: true,
					byteLength: 4,
					sha256: figureSha,
				},
				{
					archivePath: 'OEBPS/Images/code.png',
					src: 'Images/code.png',
					present: true,
					validBytes: true,
					byteLength: 4,
					sha256: fallbackSha,
				},
			],
			checkpointInput: {
				items: [
					{
						location: 'chapter.xhtml#prose',
						page: prose.page,
						order: 0,
						kind: 'prose',
						lines: [],
						text: 'y'.repeat(prose.referenceText?.length ?? 0),
					},
					{
						location: 'chapter.xhtml#figure',
						page: figure.page,
						order: 1,
						kind: 'figure',
						lines: [],
						asset: {
							src: 'Images/figure.png',
							present: true,
							sha256: figureSha,
						},
					},
					{
						location: 'chapter.xhtml#table',
						page: table.page,
						order: 2,
						kind: 'table',
						lines: [],
						text: '<table><tr><td>Alpha</td><td>Changed</td><td>Extra</td></tr></table>',
					},
					{
						location: 'chapter.xhtml#code',
						page: fallbackCode.page,
						order: 3,
						kind: 'code',
						lines: [],
						asset: {
							src: 'Images/code.png',
							present: true,
							sha256: fallbackSha,
							fallbackReason: 'Unresolved source code preserved as an image',
							sourceKind: 'code',
							fallbackRegionIds: [fallbackCode.id],
						},
					},
				],
				navigationTargets: [{ label: 'Chapter 1', href: 'chapter.xhtml#chapter-1' }],
			},
			verified: {
				findings: [],
				regions: [
					{
						id: prose.id,
						outputs: [
							{
								location: 'chapter.xhtml#prose',
								outputRange: { start: 0, end: prose.referenceText?.length ?? 0 },
							},
						],
					},
					{ id: figure.id, outputs: [{ location: 'chapter.xhtml#figure' }] },
					{ id: table.id, outputs: [{ location: 'chapter.xhtml#table' }] },
					{ id: fallbackCode.id, outputs: [{ location: 'chapter.xhtml#code' }] },
				],
				kindResults: [],
			},
			trace: [
				{
					chapterId: 'chapter-001',
					chapterFilename: 'chapter.xhtml',
					chapterTitle: 'Chapter 1',
					blockIndex: 0,
					packagedLocation: 'OEBPS/chapter.xhtml#chapter-1',
					packagedLocations: ['OEBPS/chapter.xhtml#chapter-1'],
					kind: 'heading',
					sourcePages: [1],
					stitched: false,
					textPreview: 'Chapter 1',
				},
			],
		} as unknown as PackagedEpubVerificationResult;
		const workspacePages = [
			{
				frontmatter: {
					page: prose.page,
					status: 'clean' as const,
					confidence: 1,
					flaggedBlocks: 1,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks: [
					{
						id: 'flagged-prose',
						kind: 'paragraph' as const,
						text: 'wrong output',
						bbox: prose.bbox,
						confidence: {
							composite: 0,
							ocr: 0,
							dictionary: 0,
							garble: 1,
							flagged: true,
							reasons: ['test'],
						},
					},
				],
			},
		] as PageDocument[];

		const evaluation = evaluatePackagedFidelity(book, verification, workspacePages);
		expect(evaluation.figures.overall).toEqual({
			expected: 1,
			intact: 1,
			missing: 0,
			preservationRate: 1,
		});
		expect(evaluation.contentErrors.overall).toMatchObject({
			mismatchedRegions: 5,
			flaggedErrors: 1,
			missedErrors: 4,
		});
		expect(evaluation.contentErrors.bySample.difficult.missedErrors).toBe(3);
		expect(evaluation.structure.findingCountsBySample.random.missing).toBe(0);
		expect(evaluation.tableCells.overall).toEqual({
			total: 3,
			matched: 1,
			missing: 1,
			changed: 1,
			extra: 1,
			verifiedImageFallbacks: 0,
			matchRate: 1 / 3,
			preservationRate: 1 / 3,
		});
		expect(evaluation.imageFallbacks).toEqual({
			overall: 1,
			bySample: { random: 1, difficult: 0 },
		});
		expect(
			sourceInventoryFromFidelityBook(book).regions.find(region => region.id === table.id),
		).toMatchObject({
			kind: 'table',
			tableSpans: [
				{ row: 0, col: 0, rowSpan: 1, colSpan: 1 },
				{ row: 0, col: 1, rowSpan: 1, colSpan: 1 },
			],
		});
	}, 30_000);

	it('accepts a frozen eight-book split with required languages, page samples, categories, and holdouts', () => {
		const manifest = parseFidelityBenchmarkManifest({
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		});

		expect(manifest.books).toHaveLength(8);
		expect(manifest.books.filter(book => book.role === 'holdout')).toHaveLength(3);
	});

	it('identifies exact runtime fields that differ from the frozen lock', () => {
		expect(
			fidelityRuntimeMismatchFields(TEST_RUNTIME_LOCK, {
				...TEST_RUNTIME_LOCK,
				mineruVersion: 'MinerU version: 4.3.0',
				nodeVersion: 'v27.0.0',
				glmPythonVersion: '3.13.0',
				mlxVlmVersion: '0.9.0',
			}),
		).toEqual(['nodeVersion', 'mineruVersion', 'glmPythonVersion', 'mlxVlmVersion']);
	});

	it('rejects random page audits that do not match the frozen seed selection', () => {
		const input = {
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		} as { books: Array<Record<string, unknown>>; [key: string]: unknown };
		const firstBook = input.books[0];
		if (!firstBook) throw new Error('test manifest missing book');
		input.randomSeed = 'different-seed';

		expect(() => parseFidelityBenchmarkManifest(input)).toThrow(
			'Random pages must equal the ten deterministic selections from reviewed body-page candidates',
		);
	});

	it('rejects a corpus PDF inside the checkout before reading or reporting it', () => {
		const privateDirectory = mkdtempSync(join(tmpdir(), 'pdf2epub-fidelity-test-'));
		const manifestPath = join(privateDirectory, 'manifest.json');
		const reportPath = join(privateDirectory, 'report.json');
		const input = {
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		} as { books: Array<Record<string, unknown>>; [key: string]: unknown };
		const firstBook = input.books[0];
		if (!firstBook) throw new Error('test manifest missing first book');
		firstBook.pdfPath = join(REPOSITORY_ROOT, 'package.json');
		writeFileSync(manifestPath, JSON.stringify(input));
		try {
			const result = spawnSync(
				process.execPath,
				[
					join(REPOSITORY_ROOT, 'scripts/fidelity-benchmark.ts'),
					'--manifest',
					manifestPath,
					'--report',
					reportPath,
				],
				{ cwd: REPOSITORY_ROOT, encoding: 'utf8' },
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain('must be outside the repository checkout');
			expect(result.stderr).not.toContain('package.json');
			expect(result.stdout).not.toContain('package.json');
			expect(existsSync(reportPath)).toBe(false);
		} finally {
			rmSync(privateDirectory, { recursive: true, force: true });
		}
	});

	it('rejects a temporary directory configured inside the checkout before conversion', () => {
		const privateDirectory = mkdtempSync(join(tmpdir(), 'pdf2epub-fidelity-temp-test-'));
		const manifestPath = join(privateDirectory, 'manifest.json');
		const reportPath = join(privateDirectory, 'report.json');
		const input = {
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		} as { books: Array<Record<string, unknown>>; [key: string]: unknown };
		const pdfBytes = Buffer.from('%PDF-1.4\n% synthetic fixture\n');
		for (const [index, book] of input.books.entries()) {
			const pdfPath = join(privateDirectory, `book-${index + 1}.pdf`);
			writeFileSync(pdfPath, pdfBytes);
			book.pdfPath = pdfPath;
			book.pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
		}
		writeFileSync(manifestPath, JSON.stringify(input));
		try {
			const result = spawnSync(
				process.execPath,
				[
					join(REPOSITORY_ROOT, 'scripts/fidelity-benchmark.ts'),
					'--manifest',
					manifestPath,
					'--report',
					reportPath,
				],
				{
					cwd: REPOSITORY_ROOT,
					encoding: 'utf8',
					env: {
						...process.env,
						TMPDIR: REPOSITORY_ROOT,
						TMP: REPOSITORY_ROOT,
						TEMP: REPOSITORY_ROOT,
					},
				},
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(
				'temporary workspace root must be outside the repository checkout',
			);
			expect(existsSync(reportPath)).toBe(false);
		} finally {
			rmSync(privateDirectory, { recursive: true, force: true });
		}
	});

	it('requires explicit automated-processing permission without echoing private reference text', () => {
		const input = {
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		} as { books: Array<Record<string, unknown>>; [key: string]: unknown };
		const firstBook = input.books[0];
		if (!firstBook) throw new Error('test manifest missing book');
		firstBook.annotations = [
			...(firstBook.annotations as Array<Record<string, unknown>>),
			{ id: 'private', page: 1, referenceText: 'secret reference text' },
		];
		firstBook.authorization = {
			basis: 'open-license',
			evidenceUrl: 'https://example.test/license',
			automatedProcessingAllowed: false,
		};

		let error = '';
		try {
			parseFidelityBenchmarkManifest(input);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
		expect(error).toContain('automatedProcessingAllowed');
		expect(error).not.toContain('secret reference text');
	});

	it('rejects mixed sample assignment for one page and duplicate annotation order', () => {
		const input = {
			version: 2,
			splitId: 'heldout-v1',
			frozenAt: '2026-12-30T12:00:00.000Z',
			randomSeed: 'seed-10',
			runtimeLock: TEST_RUNTIME_LOCK,
			books: Array.from({ length: 8 }, (_, index) => makeBook(index)),
		} as { books: Array<Record<string, unknown>>; [key: string]: unknown };
		const firstBook = input.books[0];
		if (!firstBook) throw new Error('test manifest missing book');
		const annotations = firstBook.annotations as Array<Record<string, unknown>>;
		const first = annotations[0];
		const second = annotations[1];
		if (!first || !second) throw new Error('test book missing sampled pages');
		second.page = first.page;
		second.sample = first.sample === 'random' ? 'difficult' : 'random';
		second.order = first.order;

		expect(() => parseFidelityBenchmarkManifest(input)).toThrow('sampled page cannot be both');
		expect(() => parseFidelityBenchmarkManifest(input)).toThrow('order values must be unique');
	});
});
