import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import type {
	CoverageDisposition,
	CoverageManifest,
	CoveragePage,
	CoverageRegion,
} from '../../src/coverage/model.ts';
import { parsePackagedEpub } from '../../src/coverage/packaging.ts';
import {
	computePageContentDigest,
	inspectWorkspaceCoverage,
} from '../../src/coverage/provenance.ts';
import {
	CoveragePolicyError,
	computeSelectableProseReport,
	evaluatePublicationPolicy,
	formatCoverageCliSummary,
	writeCoverageReport,
} from '../../src/coverage/report.ts';
import {
	fingerprint,
	initializeCoverage,
	manifestFingerprint,
	writeCoveragePage,
	writeSourceInventory,
} from '../../src/coverage/store.ts';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import { writeBookManifest, writePageFile } from '../../src/markdown/page-serializer.ts';
import type { PageDocument, TextBlock } from '../../src/types/domain.ts';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeBlock(
	id: string,
	kind: TextBlock['kind'],
	text: string,
	opts?: { headingLevel?: number; flagged?: boolean; reasons?: string[] },
): TextBlock {
	return {
		id,
		kind,
		...(opts?.headingLevel !== undefined ? { headingLevel: opts.headingLevel } : {}),
		text,
		bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
		confidence: {
			composite: opts?.flagged ? 0.55 : 0.99,
			ocr: opts?.flagged ? 0.55 : 0.99,
			dictionary: 0.99,
			garble: 0.99,
			flagged: opts?.flagged ?? false,
			reasons: opts?.reasons ?? [],
		},
	};
}

function makePage(
	page: number,
	blocks: TextBlock[],
	status: PageDocument['frontmatter']['status'] = 'reviewed',
): PageDocument {
	return {
		frontmatter: {
			page,
			status,
			confidence: 0.99,
			flaggedBlocks: blocks.filter(b => b.confidence.flagged).length,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks,
	};
}

function makeRegion(
	id: string,
	kind: CoverageRegion['kind'],
	disposition: CoverageDisposition,
	opts?: {
		order?: number;
		text?: string;
		outputLocation?: string;
		withRecovery?: boolean;
		noOutputs?: boolean;
	},
): CoverageRegion {
	const text = opts?.text ?? 'Sample region text';
	const needsOutput = disposition.state === 'verified' || disposition.state === 'preserved';
	const outputs =
		opts?.noOutputs && !needsOutput
			? []
			: [
					{
						location: opts?.outputLocation ?? 'pages/page-0001.md#block-1',
						...(text.length > 0 ? { sourceRange: { start: 0, end: text.length } } : {}),
						...(text.length > 0 ? { outputRange: { start: 0, end: text.length } } : {}),
					},
				];
	return {
		id,
		bbox: { x: 0.1, y: 0.1 + (opts?.order ?? 0) * 0.05, width: 0.8, height: 0.04 },
		order: opts?.order ?? 0,
		kind,
		relationships: [],
		outputs,
		observations: [
			{
				source: 'mineru',
				version: 'mineru-standard-2.0',
				bbox: { x: 0.1, y: 0.1 + (opts?.order ?? 0) * 0.05, width: 0.8, height: 0.04 },
				text,
			},
		],
		recovery: opts?.withRecovery
			? [
					{
						checkpoint: 'extraction',
						strategy: 'higher-resolution-crop',
						reason: 'missing-line',
						observations: [],
						outcome: 'recovered',
						nextAction: 'verified',
					},
				]
			: [],
		disposition,
	};
}

function setupCoverageWorkspace(options: {
	pages: PageDocument[];
	coveragePages: Array<{
		page: number;
		printedLabel?: string;
		regions: CoverageRegion[];
		outputFindings?: CoveragePage['outputFindings'];
	}>;
	legacy?: boolean;
	engine?: CoverageManifest['engine'];
	selectedPages?: number[];
}): { bookDir: string; manifest?: CoverageManifest; cleanup: () => void } {
	const bookDir = mkdtempSync(join(tmpdir(), 'pdf2epub-policy-'));
	mkdirSync(join(bookDir, 'pages'), { recursive: true });
	const pageNums = options.pages.map(p => p.frontmatter.page).sort((a, b) => a - b);

	writeBookManifest(bookDir, {
		title: 'Policy Test Book',
		author: 'Test Author',
		language: 'en',
		sourcePdf: '/tmp/nonexistent-source.pdf',
		totalPages: pageNums.length,
		scannedPages: pageNums,
		threshold: 0.8,
		ocrEngine: 'mineru',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z',
		stats: {
			cleanPages: 0,
			flaggedPages: options.pages.filter(p => p.frontmatter.status === 'needs-review').length,
			reviewedPages: options.pages.filter(p => p.frontmatter.status === 'reviewed').length,
			totalFlaggedBlocks: 0,
		},
	});

	for (const doc of options.pages) {
		writePageFile(bookDir, doc);
	}

	if (options.legacy) {
		return { bookDir, cleanup: () => rmSync(bookDir, { recursive: true, force: true }) };
	}

	const manifest: CoverageManifest = {
		version: 1,
		pdfSha256: fingerprint('test-pdf-bytes'),
		selectedPages: options.selectedPages ?? pageNums,
		engine: options.engine ?? 'mineru',
		engineVersion: options.engine ? `${options.engine}-1.0` : 'mineru-standard-2.0',
		configSha256: fingerprint('test-config'),
		verifierVersion: '0.1.0',
	};
	initializeCoverage(bookDir, manifest);
	const manifestSha = manifestFingerprint(manifest);

	for (const cov of options.coveragePages) {
		const contentSha = computePageContentDigest(bookDir, cov.page);
		const pageRecord: CoveragePage = {
			version: 1,
			manifestSha256: manifestSha,
			page: cov.page,
			...(cov.printedLabel ? { printedLabel: cov.printedLabel } : {}),
			checkpoint: 'transformation',
			contributors: [{ page: cov.page, contentSha256: contentSha }],
			regions: cov.regions,
			outputFindings: cov.outputFindings ?? [],
		};
		writeCoveragePage(bookDir, manifest, pageRecord);
	}
	writeSourceInventory(bookDir, manifest, {
		selectedPages: manifest.selectedPages,
		regions: options.coveragePages.flatMap(cov =>
			cov.regions.map(region => ({
				id: region.id,
				page: cov.page,
				order: region.order,
				kind: region.kind,
				bbox: region.bbox,
				lines: region.observations.map(observation => ({
					bbox: observation.bbox,
					nativeText: observation.text,
				})),
				relationships: region.relationships.map(relationship => ({
					relation: relationship.relation.includes('continues')
						? ('continues' as const)
						: relationship.relation.includes('caption')
							? ('caption' as const)
							: relationship.relation.includes('footnote')
								? ('footnote' as const)
								: ('precedes' as const),
					targetPage: relationship.page,
					targetRegionId: relationship.regionId,
				})),
				...(region.disposition.state === 'excluded'
					? { excluded: { reason: region.disposition.reason } }
					: {}),
			})),
		),
	});

	return {
		bookDir,
		manifest,
		cleanup: () => rmSync(bookDir, { recursive: true, force: true }),
	};
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('evaluatePublicationPolicy — every disposition, unmatched output, and missing evidence', () => {
	const publishableDispositions: CoverageDisposition[] = [
		{ state: 'verified', evidence: 'independent-line-match' },
		{ state: 'preserved', evidence: 'verified-figure-crop' },
		{ state: 'excluded', reason: 'running header' },
		{ state: 'user-modified', acknowledged: true, reason: 'reader intentionally removed note' },
	];

	for (const disp of publishableDispositions) {
		it(`allows normal export for publishable disposition "${disp.state}"`, () => {
			const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Hello world.')])];
			const ws = setupCoverageWorkspace({
				pages,
				coveragePages: [
					{
						page: 1,
						regions: [
							makeRegion('r1', disp.state === 'preserved' ? 'figure' : 'prose', disp, {
								text: 'Hello world.',
							}),
						],
					},
				],
			});
			try {
				const inspection = inspectWorkspaceCoverage(ws.bookDir);
				const evalRes = evaluatePublicationPolicy({ inspection, pages, chapterCount: 1 });
				expect(evalRes.decision).toBe('publishable');
				expect(evalRes.allowed).toBe(true);
				expect(evalRes.complete).toBe(true);
				expect(evalRes.isDraft).toBe(false);
				expect(evalRes.draftNotices).toEqual([]);
				expect(evalRes.report.summary.dispositionCounts[disp.state]).toBe(1);
			} finally {
				ws.cleanup();
			}
		});
	}

	const blockingDispositions: CoverageDisposition[] = [
		{ state: 'uncertain', reason: 'low-contrast scan' },
		{ state: 'missing', reason: 'paragraph dropped during OCR' },
		{ state: 'conflicting', reason: 'text-layer disagrees with visible ink' },
		{ state: 'unverified' },
	];

	for (const disp of blockingDispositions) {
		it(`blocks normal export for unresolved disposition "${disp.state}" even when review flags are cleared`, () => {
			// Page has status 'reviewed' and flagged: false — clearing review flags MUST NOT suffice!
			const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Hello world.')], 'reviewed')];
			const ws = setupCoverageWorkspace({
				pages,
				coveragePages: [
					{
						page: 1,
						regions: [makeRegion('r1', 'prose', disp, { text: 'Hello world.', noOutputs: true })],
					},
				],
			});
			try {
				const inspection = inspectWorkspaceCoverage(ws.bookDir);
				const evalRes = evaluatePublicationPolicy({
					inspection,
					pages,
					chapterCount: 1,
					allowUnreviewed: true,
				});
				expect(evalRes.decision).toBe('draft-only');
				expect(evalRes.allowed).toBe(false);
				expect(evalRes.complete).toBe(false);
				expect(evalRes.report.summary.dispositionCounts[disp.state]).toBe(1);
				expect(evalRes.report.sections.unresolvedFindings).toHaveLength(1);
				expect(evalRes.draftNotices).toHaveLength(1);
				expect(evalRes.draftNotices[0]?.page).toBe(1);
			} finally {
				ws.cleanup();
			}
		});
	}

	it('blocks normal export on unmatched output finding even when all source regions are verified', () => {
		const pages = [
			makePage(1, [
				makeBlock('p1-b1', 'paragraph', 'Verified text.'),
				makeBlock('p1-b2', 'paragraph', 'Hallucinated extra line.'),
			]),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched' },
							{ text: 'Verified text.' },
						),
					],
					outputFindings: [
						{
							location: 'pages/page-0001.md#block-2',
							candidatePage: 1,
							checkpoint: 'transformation',
							reason: 'unsupported: hallucinated block',
						},
					],
				},
			],
		});
		try {
			const inspection = inspectWorkspaceCoverage(ws.bookDir);
			const evalRes = evaluatePublicationPolicy({ inspection, pages, chapterCount: 1 });
			expect(evalRes.allowed).toBe(false);
			expect(evalRes.decision).toBe('draft-only');
			expect(evalRes.report.summary.unresolvedOutputFindings).toBe(1);
			expect(evalRes.report.sections.unresolvedFindings[0]?.category).toBe('unresolved-output');
			expect(evalRes.draftNotices[0]?.outputLocation).toBe('pages/page-0001.md#block-2');
		} finally {
			ws.cleanup();
		}
	});

	it('blocks normal export on damaged or stale coverage evidence and never trusts derived coverage/report.json', async () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Original text.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched' },
							{ text: 'Original text.' },
						),
					],
				},
			],
		});
		try {
			// Write a fake "publishable" report.json, then make the page stale by editing Markdown
			const initialEval = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				chapterCount: 1,
			});
			writeCoverageReport(ws.bookDir, initialEval.report);

			writePageFile(
				ws.bookDir,
				makePage(1, [makeBlock('p1-b1', 'paragraph', 'Silently edited text.')]),
			);
			const epubPath = join(ws.bookDir, 'stale.epub');
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: epubPath }),
			).rejects.toThrow(CoveragePolicyError);
			expect(existsSync(epubPath)).toBe(false);

			// Delete coverage/manifest.json while .coverage-enabled remains -> damaged (NOT legacy!)
			rmSync(join(ws.bookDir, 'coverage', 'manifest.json'));
			const damagedInspection = inspectWorkspaceCoverage(ws.bookDir);
			expect(damagedInspection.status).toBe('damaged');
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: epubPath }),
			).rejects.toThrow(CoveragePolicyError);
			expect(existsSync(epubPath)).toBe(false);
		} finally {
			ws.cleanup();
		}
	});

	it('blocks normal export on a fallback-disabled run (missing fallback is never an exemption)', async () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Hard-to-read text.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'missing', reason: 'OCR failed after 3 local retries' },
							{ noOutputs: true },
						),
					],
				},
			],
		});
		try {
			const epubPath = join(ws.bookDir, 'no-fallback.epub');
			await expect(
				buildEpubFromWorkspace({
					bookDir: ws.bookDir,
					outputPath: epubPath,
					fallbackAvailable: false,
				}),
			).rejects.toThrow(/fallback disabled/i);
			expect(existsSync(epubPath)).toBe(false);

			// Explicit draft IS allowed and records the fallback-disabled reason inside the packaged notice
			const draftPath = join(ws.bookDir, 'no-fallback-draft.epub');
			const draftRes = await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: draftPath,
				draft: true,
				fallbackAvailable: false,
			});
			expect(draftRes.isDraft).toBe(true);
			expect(
				draftRes.report.draftNotices.some(notice => /image fallback disabled/i.test(notice.reason)),
			).toBe(true);
		} finally {
			ws.cleanup();
		}
	});
});

describe('computeSelectableProseReport — 80% & 95% boundaries, visual exclusion, rasterized prose, zero prose, and unknown', () => {
	function runRatioTest(selectableLen: number, rasterizedLen: number) {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'a'.repeat(selectableLen))])];
		const regions: CoverageRegion[] = [
			makeRegion(
				'fig-1',
				'figure',
				{ state: 'preserved', evidence: 'diagram-crop' },
				{
					order: 0,
					text: 'X'.repeat(500), // Visual matter MUST be excluded from ordinary prose denominator!
				},
			),
			makeRegion(
				'hdr-1',
				'running-matter',
				{ state: 'excluded', reason: 'running header' },
				{
					order: 1,
					text: 'Y'.repeat(500),
				},
			),
		];
		if (selectableLen > 0) {
			regions.push(
				makeRegion(
					'prose-ok',
					'prose',
					{ state: 'verified', evidence: 'matched' },
					{
						order: 2,
						text: 'a'.repeat(selectableLen),
					},
				),
			);
		}
		if (rasterizedLen > 0) {
			regions.push(
				makeRegion(
					'prose-img',
					'prose',
					{ state: 'preserved', evidence: 'image-fallback' },
					{
						order: 3,
						text: 'b'.repeat(rasterizedLen),
					},
				),
			);
		}
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [{ page: 1, regions }],
		});
		try {
			return computeSelectableProseReport(inspectWorkspaceCoverage(ws.bookDir), pages);
		} finally {
			ws.cleanup();
		}
	}

	it('enforces exact 95% and 80% band boundaries while excluding visual matter and counting rasterized prose as nonselectable', () => {
		const at95 = runRatioTest(950, 50);
		expect(at95.status).toBe('measured');
		expect(at95.band).toBe('normal');
		expect(at95.ratio).toBeCloseTo(0.95, 5);
		expect(at95.excludedVisualRegions).toBe(1);
		expect(at95.rasterizedProseRegions).toBe(1);

		const below95 = runRatioTest(949, 51);
		expect(below95.band).toBe('reduced-reflow-warning');

		const at80 = runRatioTest(800, 200);
		expect(at80.band).toBe('reduced-reflow-warning');
		expect(at80.ratio).toBeCloseTo(0.8, 5);

		const below80 = runRatioTest(799, 201);
		expect(below80.band).toBe('limited');
	});

	it('distinguishes not-applicable (0 ordinary prose) from unknown (legacy/damaged/unverified)', () => {
		// 1) Zero ordinary prose (diagram-only book with current evidence) -> not-applicable
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', '![Diagram](figures/p1.png)')])];
		const diagramWs = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'fig-1',
							'figure',
							{ state: 'preserved', evidence: 'diagram' },
							{
								text: 'Diagram',
							},
						),
					],
				},
			],
		});
		try {
			const res = computeSelectableProseReport(inspectWorkspaceCoverage(diagramWs.bookDir), pages);
			expect(res.status).toBe('not-applicable');
			expect(res.band).toBe('not-applicable');
			expect(res.ratio).toBeNull();
		} finally {
			diagramWs.cleanup();
		}

		// 2) Legacy workspace -> unknown (NOT not-applicable!)
		const legacyWs = setupCoverageWorkspace({ pages, coveragePages: [], legacy: true });
		try {
			const res = computeSelectableProseReport(inspectWorkspaceCoverage(legacyWs.bookDir), pages);
			expect(res.status).toBe('unknown');
			expect(res.band).toBe('unknown');
			expect(res.ratio).toBeNull();
		} finally {
			legacyWs.cleanup();
		}
	});
});

describe('buildEpubFromWorkspace & report — legacy export, complete books, packaged draft notices, and CLI summary', () => {
	it('blocks a normal build when the finished EPUB diverges from publishable source evidence', async () => {
		const pages = [
			makePage(1, [makeBlock('p1-b1', 'paragraph', 'Packaged text diverged from source.')]),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched' },
							{
								text: 'Expected source text.',
							},
						),
					],
				},
			],
		});
		try {
			const outputPath = join(ws.bookDir, 'diverged.epub');
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath }),
			).rejects.toMatchObject({
				name: 'CoveragePolicyError',
				evaluation: {
					report: {
						blockingReasons: expect.arrayContaining([
							expect.stringMatching(/packaging coverage finding/i),
						]),
					},
				},
			});
			expect(existsSync(outputPath)).toBe(false);
		} finally {
			ws.cleanup();
		}
	});
	it('exports legacy workspaces as clearly unverified without failure notices or coverage/report.json', async () => {
		const pages = [
			makePage(1, [
				makeBlock('p1-h1', 'heading', 'Legacy Book', { headingLevel: 1 }),
				makeBlock('p1-p1', 'paragraph', 'Plain legacy content.'),
			]),
		];
		const ws = setupCoverageWorkspace({ pages, coveragePages: [], legacy: true });
		try {
			const epubPath = join(ws.bookDir, 'legacy.epub');
			const built = await buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: epubPath });
			expect(built.coverage.status).toBe('legacy');
			expect(built.report.unverifiedLegacy).toBe(true);
			expect(built.report.publicationDecision).toBe('legacy-unverified');
			expect(built.isDraft).toBe(false);
			expect(existsSync(join(ws.bookDir, 'coverage', 'report.json'))).toBe(false);

			const zip = await JSZip.loadAsync(readFileSync(epubPath));
			const ch = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
			expect(ch).not.toContain('coverage-notice');
		} finally {
			ws.cleanup();
		}
	});

	it('inserts accessible generated notices in explicit incomplete drafts and NEVER in complete books', async () => {
		const pages = [
			makePage(1, [
				makeBlock('p1-h1', 'heading', 'Chapter 1', { headingLevel: 1 }),
				makeBlock('p1-p1', 'paragraph', 'First paragraph with low OCR flag.', {
					flagged: true,
					reasons: ['low-confidence'],
				}),
			]),
			makePage(2, [makeBlock('p2-p1', 'paragraph', 'Second page prose.')]),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					printedLabel: '12',
					regions: [
						makeRegion(
							'r-h1',
							'heading',
							{ state: 'verified', evidence: 'matched' },
							{
								order: 0,
								text: 'Chapter 1',
								withRecovery: true,
							},
						),
						makeRegion(
							'r-p1',
							'prose',
							{ state: 'user-modified', acknowledged: true, reason: 'fixed typo' },
							{
								order: 1,
								text: 'First paragraph with low OCR flag.',
								outputLocation: 'pages/page-0001.md#block-2',
							},
						),
					],
				},
				{
					page: 2,
					printedLabel: '13',
					regions: [
						makeRegion(
							'r-p2',
							'prose',
							{ state: 'missing', reason: 'bottom line cropped off' },
							{ order: 0, text: 'Second page prose.', noOutputs: true },
						),
					],
				},
			],
		});

		try {
			const normalPath = join(ws.bookDir, 'normal.epub');
			// 1) Normal export blocked while page 2 has a missing region
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: normalPath }),
			).rejects.toThrow(CoveragePolicyError);
			expect(existsSync(normalPath)).toBe(false);

			// Derived report.json WAS written locally and separates all categories cleanly
			const reportPath = join(ws.bookDir, 'coverage', 'report.json');
			expect(existsSync(reportPath)).toBe(true);
			const savedReport = JSON.parse(readFileSync(reportPath, 'utf8'));
			expect(savedReport.derived).toBe(true);
			expect(savedReport.sections.ocrFlags).toHaveLength(1);
			expect(savedReport.sections.verifiedRecoveries).toHaveLength(1);
			expect(savedReport.sections.acknowledgedEdits).toHaveLength(1);
			expect(savedReport.sections.unresolvedFindings).toHaveLength(1);

			// CLI summary separates OCR flags & never advertises an accuracy percentage
			const summary = formatCoverageCliSummary(savedReport);
			expect(summary).toContain('OCR flags=1 (separate from coverage)');
			expect(summary).toContain('verified recoveries=1');
			expect(summary).toContain('acknowledged edits=1');
			expect(summary).not.toMatch(/accuracy/i);

			// 2) Explicit incomplete draft succeeds, embeds accessible generated notice at affected location,
			//    and passes parsePackagedEpub with the notice recognized as `draft-notice`!
			const draftPath = join(ws.bookDir, 'draft.epub');
			const draftRes = await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: draftPath,
				draft: true,
			});
			expect(draftRes.isDraft).toBe(true);
			const draftZip = await JSZip.loadAsync(readFileSync(draftPath));
			const draftChapter = await draftZip.file('OEBPS/chapter-001.xhtml')?.async('string');
			expect(draftChapter).toContain('role="note"');
			expect(draftChapter).toContain('epub:type="notice"');
			expect(draftChapter).toContain('data-coverage-notice="true"');
			expect(draftChapter).toContain('PDF page 2 (printed 13)');
			expect(draftChapter).toContain('bottom line cropped off');
			// Private coverage/report.json MUST NOT be bundled inside the EPUB!
			expect(draftZip.file('OEBPS/coverage/report.json')).toBeNull();

			const parsedDraft = await parsePackagedEpub(draftPath);
			expect(parsedDraft.packageStatus).toBe('valid');
			expect(parsedDraft.checkpointInput?.items.some(i => i.generatedRole === 'draft-notice')).toBe(
				true,
			);

			// 3) Resolve page 2 -> complete normal export succeeds with ZERO notices!
			if (!ws.manifest) throw new Error('expected manifest');
			writeCoveragePage(ws.bookDir, ws.manifest, {
				version: 1,
				manifestSha256: manifestFingerprint(ws.manifest),
				page: 2,
				printedLabel: '13',
				checkpoint: 'transformation',
				contributors: [{ page: 2, contentSha256: computePageContentDigest(ws.bookDir, 2) }],
				regions: [
					makeRegion(
						'r-p2',
						'prose',
						{ state: 'verified', evidence: 're-verified' },
						{
							order: 0,
							text: 'Second page prose.',
							outputLocation: 'pages/page-0002.md#block-1',
						},
					),
				],
				outputFindings: [],
			});

			const completeRes = await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: normalPath,
			});
			expect(completeRes.isDraft).toBe(false);
			expect(completeRes.report.publicationDecision).toBe('publishable');
			expect(completeRes.report.draftNotices).toEqual([]);

			const completeZip = await JSZip.loadAsync(readFileSync(normalPath));
			const completeChapter = await completeZip.file('OEBPS/chapter-001.xhtml')?.async('string');
			expect(completeChapter).not.toContain('coverage-notice');
			expect(completeChapter).not.toContain('Incomplete draft notice');
		} finally {
			ws.cleanup();
		}
	});

	it('never allows draft export when the packaged archive itself is invalid', () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Hello')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched' },
							{ text: 'Hello' },
						),
					],
				},
			],
		});
		try {
			const evalRes = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				draft: true,
				packagedVerification: {
					packageStatus: 'invalid',
					canPublishDraft: false,
					packageErrors: [
						{
							code: 'CORRUPT_ARCHIVE',
							location: 'out.epub',
							message: 'Corrupt ZIP stream',
						},
					],
					assets: [],
				},
			});
			expect(evalRes.decision).toBe('blocked');
			expect(evalRes.allowed).toBe(false);
			expect(evalRes.isDraft).toBe(false);
			expect(evalRes.report.canPublishDraft).toBe(false);
		} finally {
			ws.cleanup();
		}
	});

	it('allows --draft on damaged workspaces without leaking internal coverage paths and still writes coverage/report.json', async () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'First page body.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ text: 'First page body.' },
						),
					],
				},
			],
		});
		try {
			// Delete the entire coverage/ directory while leaving .coverage-enabled intact
			rmSync(join(ws.bookDir, 'coverage'), { recursive: true, force: true });

			const draftPath = join(ws.bookDir, 'damaged-draft.epub');
			const draftRes = await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: draftPath,
				draft: true,
			});
			expect(draftRes.isDraft).toBe(true);
			expect(existsSync(draftPath)).toBe(true);

			// Derived report.json is still materialized locally even after coverage/ was deleted
			expect(existsSync(join(ws.bookDir, 'coverage', 'report.json'))).toBe(true);

			// Packaged archive passes parsePackagedEpub with ZERO private provenance leaks!
			const parsed = await parsePackagedEpub(draftPath);
			expect(parsed.packageStatus).toBe('valid');
			expect(parsed.packageErrors).toEqual([]);
			const draftZip = await JSZip.loadAsync(readFileSync(draftPath));
			const chapterXhtml = await draftZip.file('OEBPS/chapter-001.xhtml')?.async('string');
			expect(chapterXhtml).toContain('data-coverage-notice="true"');
			expect(chapterXhtml).not.toMatch(/coverage\/[^\s"']+\.json/i);
		} finally {
			ws.cleanup();
		}
	});

	it('does NOT allow --allow-unreviewed to bypass needs-review on coverage-enabled workspaces', async () => {
		const pages = [
			makePage(1, [makeBlock('p1-b1', 'paragraph', 'Flagged prose.')], 'needs-review'),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched' },
							{ text: 'Flagged prose.' },
						),
					],
				},
			],
		});
		try {
			const evalRes = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				allowUnreviewed: true,
			});
			expect(evalRes.allowed).toBe(false);
			expect(evalRes.decision).toBe('draft-only');
			expect(evalRes.blockingReasons.some(r => r.includes('needs-review'))).toBe(true);

			// CLI summary must surface the blocking reason explicitly
			const summary = formatCoverageCliSummary(evalRes.report);
			expect(summary).toContain('Blocking reasons:');
			expect(summary).toContain('needs-review');

			await expect(
				buildEpubFromWorkspace({
					bookDir: ws.bookDir,
					outputPath: join(ws.bookDir, 'blocked.epub'),
					allowUnreviewed: true,
				}),
			).rejects.toThrow(CoveragePolicyError);
		} finally {
			ws.cleanup();
		}
	});

	it('counts packagedVerification.verified findings into summary counts and CLI output', () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Good prose.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					printedLabel: '7',
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'matched at markdown' },
							{ text: 'Good prose.' },
						),
					],
				},
			],
		});
		try {
			const evalRes = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				packagedVerification: {
					packageStatus: 'valid',
					canPublishDraft: true,
					packageErrors: [],
					assets: [],
					verified: {
						checkpoint: 'packaging',
						regions: [],
						findings: [
							{
								checkpoint: 'packaging',
								category: 'missing',
								page: 1,
								regionId: 'r1',
								reason: 'Paragraph dropped during XHTML rendering',
							},
							{
								checkpoint: 'packaging',
								category: 'unsupported',
								page: 1,
								regionId: null,
								outputLocation: 'OEBPS/chapter-001.xhtml#p-2',
								reason: 'Extraneous paragraph found in packaged XHTML',
							},
						],
						outputFindings: [],
						generatedLocations: [],
						kindResults: [],
						preservedEvidence: [],
					},
				},
			});
			expect(evalRes.allowed).toBe(false);
			expect(evalRes.report.summary.unresolvedRegions).toBe(1);
			expect(evalRes.report.summary.accountedForRegions).toBe(0);
			expect(evalRes.report.summary.dispositionCounts.verified).toBe(0);
			expect(evalRes.report.summary.dispositionCounts.missing).toBe(1);
			expect(evalRes.report.summary.unresolvedOutputFindings).toBe(1);
			expect(evalRes.report.sections.unresolvedFindings).toHaveLength(2);
			expect(evalRes.report.sections.unresolvedFindings[0]?.printedLabel).toBe('7');
			expect(evalRes.report.sections.unresolvedFindings[0]?.sourceLocation).toContain(
				'pdf:page-1@',
			);
			expect(evalRes.report.selectableProse.band).toBe('unknown');

			const summary = formatCoverageCliSummary(evalRes.report);
			expect(summary).toContain(
				'Accounted-for regions: 0/1 (verified=0, preserved=0, excluded=0, user-modified=0)',
			);
			expect(summary).toContain('Unresolved findings: 1 region(s), 1 unmatched output(s)');
			expect(summary).toContain('Blocking reasons:');
		} finally {
			ws.cleanup();
		}
	});

	it('places mid-chapter missing-page and block-level draft notices at the exact affected location', async () => {
		const pages = [
			makePage(1, [
				makeBlock('p1-h1', 'heading', '# Chapter One'),
				makeBlock('p1-b1', 'paragraph', 'Paragraph from page one.'),
			]),
			makePage(2, [
				makeBlock('p2-b1', 'paragraph', 'First paragraph on page two.'),
				makeBlock('p2-b2', 'paragraph', 'Second paragraph on page two.'),
			]),
			makePage(3, []),
			makePage(4, [makeBlock('p4-b1', 'paragraph', 'Paragraph from page four.')]),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1-h',
							'heading',
							{ state: 'verified', evidence: 'ok' },
							{ order: 0, text: 'Chapter One', outputLocation: 'pages/page-0001.md#block-1' },
						),
						makeRegion(
							'r1-p',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{
								order: 1,
								text: 'Paragraph from page one.',
								outputLocation: 'pages/page-0001.md#block-2',
							},
						),
					],
				},
				{
					page: 2,
					regions: [
						makeRegion(
							'r2-p1',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{
								order: 0,
								text: 'First paragraph on page two.',
								outputLocation: 'pages/page-0002.md#block-1',
							},
						),
						makeRegion(
							'r2-p2',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{
								order: 1,
								text: 'Second paragraph on page two.',
								outputLocation: 'pages/page-0002.md#block-2',
							},
						),
					],
					outputFindings: [
						{
							location: 'pages/page-0002.md#block-1',
							candidatePage: 2,
							checkpoint: 'transformation',
							reason: 'unexpected insertion after block 1',
						},
					],
				},
				{
					page: 3,
					regions: [
						makeRegion(
							'r3-p',
							'prose',
							{ state: 'missing', reason: 'entire page 3 omitted' },
							{ order: 0, text: 'Missing page three.', noOutputs: true },
						),
					],
				},
				{
					page: 4,
					regions: [
						makeRegion(
							'r4-p',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{
								order: 0,
								text: 'Paragraph from page four.',
								outputLocation: 'pages/page-0004.md#block-1',
							},
						),
					],
				},
			],
		});
		try {
			const draftPath = join(ws.bookDir, 'mid-chapter-draft.epub');
			await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: draftPath,
				draft: true,
			});
			const zip = await JSZip.loadAsync(readFileSync(draftPath));
			const chapterXhtml = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
			if (!chapterXhtml) throw new Error('expected chapter-001.xhtml');

			const idxBlock1 = chapterXhtml.indexOf('First paragraph on page two.');
			const idxBlock1Notice = chapterXhtml.indexOf('unexpected insertion after block 1');
			const idxBlock2 = chapterXhtml.indexOf('Second paragraph on page two.');
			const idxPage3Notice = chapterXhtml.indexOf('entire page 3 omitted');
			const idxPage4 = chapterXhtml.indexOf('Paragraph from page four.');

			// Block-level outputFinding on block-1 lands between block-1 and block-2
			expect(idxBlock1).toBeGreaterThan(-1);
			expect(idxBlock1Notice).toBeGreaterThan(idxBlock1);
			expect(idxBlock2).toBeGreaterThan(idxBlock1Notice);
			// Missing mid-chapter page 3 lands between page 2 and page 4 (NOT at end of chapter!)
			expect(idxPage3Notice).toBeGreaterThan(idxBlock2);
			expect(idxPage4).toBeGreaterThan(idxPage3Notice);
		} finally {
			ws.cleanup();
		}
	});

	it('handles selectable prose edge cases (unknown regions, uncovered pages, exact rounding boundaries, excluded figures)', () => {
		// 1) `kind: 'unknown'` region -> unknown band
		const unknownRegionPage = makePage(1, [makeBlock('p1-b1', 'paragraph', 'Some content.')]);
		const wsUnknown = setupCoverageWorkspace({
			pages: [unknownRegionPage],
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r-unk',
							'unknown',
							{ state: 'verified', evidence: 'ok' },
							{ text: 'Some content.' },
						),
					],
				},
			],
		});
		try {
			const rep = computeSelectableProseReport(inspectWorkspaceCoverage(wsUnknown.bookDir), [
				unknownRegionPage,
			]);
			expect(rep.band).toBe('unknown');
		} finally {
			wsUnknown.cleanup();
		}

		// 2) Workspace page without a matching coverage page on a `current` inspection -> unknown band + blocked
		const p1 = makePage(1, [makeBlock('p1-b1', 'paragraph', 'Page 1 prose.')]);
		const p2 = makePage(2, [makeBlock('p2-b1', 'paragraph', 'Page 2 uncovered prose.')]);
		const wsUncovered = setupCoverageWorkspace({
			pages: [p1],
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ text: 'Page 1 prose.' },
						),
					],
				},
			],
		});
		try {
			const insp = inspectWorkspaceCoverage(wsUncovered.bookDir);
			expect(insp.status).toBe('current');
			const rep = computeSelectableProseReport(insp, [p1, p2]);
			expect(rep.band).toBe('unknown');
			const evalUncovered = evaluatePublicationPolicy({ inspection: insp, pages: [p1, p2] });
			expect(evalUncovered.allowed).toBe(false);
			expect(
				evalUncovered.blockingReasons.some(r => r.includes('2') && r.includes('missing coverage')),
			).toBe(true);
		} finally {
			wsUncovered.cleanup();
		}

		// 3) Near-threshold rounding: 9499/10000 must stay reduced-reflow-warning and NOT round up to 95.0%;
		//    7999/10000 must stay limited and NOT round up to 80.0%
		const checkRatio = (sel: number, raster: number) => {
			const page = makePage(1, [makeBlock('p1-b1', 'paragraph', 'x'.repeat(10))]);
			const ws = setupCoverageWorkspace({
				pages: [page],
				coveragePages: [
					{
						page: 1,
						regions: [
							makeRegion(
								'r-sel',
								'prose',
								{ state: 'verified', evidence: 'ok' },
								{ order: 0, text: 'a'.repeat(sel), outputLocation: 'pages/page-0001.md#block-1' },
							),
							makeRegion(
								'r-ras',
								'prose',
								{ state: 'preserved', evidence: 'rasterized crop figures/ras.png' },
								{ order: 1, text: 'b'.repeat(raster), outputLocation: 'figures/ras.png' },
							),
						],
					},
				],
			});
			try {
				return computeSelectableProseReport(inspectWorkspaceCoverage(ws.bookDir), [page]);
			} finally {
				ws.cleanup();
			}
		};

		const near95 = checkRatio(9499, 501);
		expect(near95.band).toBe('reduced-reflow-warning');
		expect(near95.percentage).toBe(94.9);

		const near80 = checkRatio(7999, 2001);
		expect(near80.band).toBe('limited');
		expect(near80.percentage).toBe(79.9);

		// 4) Excluded and user-deleted figures are NOT listed in sections.imageRegions
		const figPage = makePage(1, [makeBlock('p1-b1', 'paragraph', 'Body text.')]);
		const wsFig = setupCoverageWorkspace({
			pages: [figPage],
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r-prose',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ order: 0, text: 'Body text.' },
						),
						makeRegion(
							'r-excl',
							'figure',
							{ state: 'excluded', reason: 'decorative border' },
							{ order: 1, noOutputs: true },
						),
						makeRegion(
							'r-del',
							'figure',
							{ state: 'user-modified', acknowledged: true, reason: 'removed by editor' },
							{ order: 2, noOutputs: true },
						),
					],
				},
			],
		});
		try {
			const evalRes = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(wsFig.bookDir),
				pages: [figPage],
			});
			expect(evalRes.report.sections.imageRegions).toEqual([]);
		} finally {
			wsFig.cleanup();
		}
	});

	it('rejects missing local figure assets with CoveragePolicyError and writes a blocked report (never stale publishable)', async () => {
		const pages = [
			makePage(1, [
				makeBlock('p1-b1', 'paragraph', 'Intro text.'),
				makeBlock('p1-fig', 'paragraph', '![Figure from page 1](figures/page-0001-figure-01.png)'),
			]),
		];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r-p',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ order: 0, text: 'Intro text.', outputLocation: 'pages/page-0001.md#block-1' },
						),
						makeRegion(
							'r-f',
							'figure',
							{ state: 'preserved', evidence: 'figure crop' },
							{ order: 1, outputLocation: 'figures/page-0001-figure-01.png' },
						),
					],
				},
			],
		});
		try {
			const outPath = join(ws.bookDir, 'missing-asset.epub');
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: outPath }),
			).rejects.toThrow(CoveragePolicyError);
			expect(existsSync(outPath)).toBe(false);

			// Even with `draft: true`, an invalid archive with missing assets MUST be blocked!
			const draftPath = join(ws.bookDir, 'missing-asset-draft.epub');
			await expect(
				buildEpubFromWorkspace({ bookDir: ws.bookDir, outputPath: draftPath, draft: true }),
			).rejects.toThrow(CoveragePolicyError);
			expect(existsSync(draftPath)).toBe(false);

			const reportPath = join(ws.bookDir, 'coverage', 'report.json');
			expect(existsSync(reportPath)).toBe(true);
			const savedReport = JSON.parse(readFileSync(reportPath, 'utf8'));
			expect(savedReport.publicationDecision).toBe('blocked');
			expect(savedReport.canPublishDraft).toBe(false);
		} finally {
			ws.cleanup();
		}
	});

	it('sanitizes workspace markdown paths, absolute coverage paths, and data-bbox patterns inside draft notices', async () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'First paragraph.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ text: 'First paragraph.' },
						),
					],
					outputFindings: [
						{
							location: 'pages/page-0001.md#block-1',
							candidatePage: 1,
							checkpoint: 'transformation',
							reason:
								'Unexpected text inside pages/page-0001.md#block-1 referencing /Users/alice/book/coverage/manifest.json, .coverage-enabled, and data-bbox="0,0,1,1"',
						},
					],
				},
			],
		});
		try {
			const draftPath = join(ws.bookDir, 'sanitized-draft.epub');
			const res = await buildEpubFromWorkspace({
				bookDir: ws.bookDir,
				outputPath: draftPath,
				draft: true,
			});
			expect(res.isDraft).toBe(true);

			const parsed = await parsePackagedEpub(draftPath);
			expect(parsed.packageStatus).toBe('valid');
			expect(parsed.packageErrors).toEqual([]);

			const zip = await JSZip.loadAsync(readFileSync(draftPath));
			const xhtml = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
			expect(xhtml).toContain('data-coverage-notice="true"');
			expect(xhtml).not.toContain('pages/page-0001.md');
			expect(xhtml).not.toContain('/Users/alice/book');
			expect(xhtml).not.toContain('.coverage-enabled');
			expect(xhtml).not.toContain('data-bbox=');
		} finally {
			ws.cleanup();
		}
	});

	it('does not claim coverage for unintegrated OCR engines', () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Unverified engine output.')])];
		const ws = setupCoverageWorkspace({
			pages,
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r1',
							'prose',
							{ state: 'verified', evidence: 'should not count' },
							{ text: 'Unverified engine output.' },
						),
					],
				},
			],
		});
		try {
			const insp = inspectWorkspaceCoverage(ws.bookDir);
			if (insp.status !== 'current') throw new Error('expected current inspection');
			const unintegratedInspection = {
				...insp,
				capabilities: {
					...insp.capabilities,
					engine: 'custom-unintegrated-ocr',
					integrated: false,
				},
			};
			const evalRes = evaluatePublicationPolicy({
				inspection: unintegratedInspection,
				pages,
			});
			expect(evalRes.allowed).toBe(false);
			expect(evalRes.report.summary.accountedForRegions).toBe(0);
			expect(evalRes.report.summary.dispositionCounts.verified).toBe(0);
			expect(evalRes.report.summary.dispositionCounts.unverified).toBe(1);
			expect(evalRes.report.summary.unresolvedRegions).toBe(1);
			expect(evalRes.report.selectableProse.band).toBe('unknown');
		} finally {
			ws.cleanup();
		}
	});

	it('counts image-fallback prose via output path/markdown and excludes user-deleted prose from denominator', () => {
		const page = makePage(1, [
			makeBlock('p1-b1', 'paragraph', 'Normal selectable paragraph.'),
			makeBlock('p1-b2', 'paragraph', '![Figure from page 1](figures/page-0001-figure-01.png)'),
		]);
		const ws = setupCoverageWorkspace({
			pages: [page],
			coveragePages: [
				{
					page: 1,
					regions: [
						makeRegion(
							'r-sel',
							'prose',
							{ state: 'verified', evidence: 'ok' },
							{ order: 0, text: 'a'.repeat(80), outputLocation: 'pages/page-0001.md#block-1' },
						),
						makeRegion(
							'r-img-md',
							'prose',
							{ state: 'verified', evidence: 'fallback image block' },
							{ order: 1, text: 'b'.repeat(20), outputLocation: 'pages/page-0001.md#block-2' },
						),
						makeRegion(
							'r-del',
							'prose',
							{ state: 'user-modified', acknowledged: true, reason: 'removed duplicate' },
							{ order: 2, text: 'c'.repeat(50), noOutputs: true },
						),
					],
				},
			],
		});
		try {
			const rep = computeSelectableProseReport(inspectWorkspaceCoverage(ws.bookDir), [page]);
			expect(rep.status).toBe('measured');
			expect(rep.ordinaryProseRegions).toBe(2); // deleted prose excluded from denominator!
			expect(rep.selectableRegions).toBe(1);
			expect(rep.rasterizedProseRegions).toBe(1);
			expect(rep.percentage).toBe(80);
			expect(rep.band).toBe('reduced-reflow-warning');
		} finally {
			ws.cleanup();
		}
	});

	it('keeps legacy workspaces consistent with canPublishDraft: false and allowUnreviewed override', () => {
		const pages = [makePage(1, [makeBlock('p1-b1', 'paragraph', 'Legacy text.')], 'needs-review')];
		const ws = setupCoverageWorkspace({ pages, coveragePages: [], legacy: true });
		try {
			const blocked = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				allowUnreviewed: false,
			});
			expect(blocked.allowed).toBe(false);
			expect(blocked.decision).toBe('blocked');
			expect(blocked.report.canPublishDraft).toBe(false);

			const allowed = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(ws.bookDir),
				pages,
				allowUnreviewed: true,
			});
			expect(allowed.allowed).toBe(true);
			expect(allowed.decision).toBe('legacy-unverified');
			expect(allowed.report.canPublishDraft).toBe(false);
		} finally {
			ws.cleanup();
		}
	});
});
