import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as evidence from '../../src/coverage/evidence.ts';
import type { CoveragePage } from '../../src/coverage/model.ts';
import * as packaging from '../../src/coverage/packaging.ts';
import * as provenance from '../../src/coverage/provenance.ts';
import {
	assertEpubPublicationResult,
	decideEpubPublication,
	type EpubPublicationResult,
	type RenderEpubPublicationArtifact,
} from '../../src/coverage/publication.ts';
import { fingerprintPdf, manifestFingerprint } from '../../src/coverage/store.ts';
import type { VerifiedCheckpointResult } from '../../src/coverage/verifiers.ts';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import { writeBookManifest, writePageFile } from '../../src/markdown/page-serializer.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const PAGE: PageDocument = {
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
			kind: 'heading',
			text: 'Publication decision',
			headingLevel: 1,
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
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

async function createLegacyArtifact(bookDir: string): Promise<Buffer> {
	writeBookManifest(bookDir, {
		title: 'Publication decision',
		author: 'Test',
		language: 'en',
		sourcePdf: join(bookDir, 'source.pdf'),
		totalPages: 1,
		scannedPages: [1],
		threshold: 0.82,
		ocrEngine: 'macos-vision',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		stats: {
			cleanPages: 1,
			flaggedPages: 0,
			reviewedPages: 0,
			totalFlaggedBlocks: 0,
		},
	});
	writePageFile(bookDir, PAGE);
	const epubPath = join(bookDir, 'base.epub');
	await buildEpubFromWorkspace({ bookDir, outputPath: epubPath });
	return readFileSync(epubPath);
}

describe('EPUB publication boundary', () => {
	it('reports no verified pages when the package was only parsed without coverage verification', async () => {
		const bookDir = createTempDir();
		const buffer = await createLegacyArtifact(bookDir);
		const packagePageCounts: number[] = [];
		const result = await decideEpubPublication({
			bookDir,
			allowUnreviewed: false,
			draft: false,
			inventory: { selectedPages: [1, 2], regions: [] },
			onPhaseTiming: (phase, _durationMs, verifiedPageCount) => {
				if (phase === 'packagedEpubVerification') {
					packagePageCounts.push(verifiedPageCount ?? -1);
				}
			},
			renderArtifact: async () => ({
				buffer,
				expectedAssets: new Map(),
				chapterCount: 1,
				stitchedCrossPageParagraphs: 0,
			}),
		});

		expect(result).toBeDefined();
		expect(packagePageCounts).toEqual([0]);
	});

	it('skips refresh for a matching source and preserves the publication decision', async () => {
		const bookDir = createTempDir();
		const buffer = await createLegacyArtifact(bookDir);
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'unchanged source fixture');
		const manifest = {
			version: 1 as const,
			pdfSha256: await fingerprintPdf(sourcePdf),
			selectedPages: [1],
			engine: 'macos-vision' as const,
			engineVersion: 'test-engine',
			configSha256: 'a'.repeat(64),
			verifierVersion: 'test-verifier',
		};
		const inventory = { selectedPages: [1], regions: [] };
		const coveragePage: CoveragePage = {
			version: 1,
			manifestSha256: manifestFingerprint(manifest),
			page: 1,
			checkpoint: 'transformation',
			contributors: [{ page: 1, contentSha256: 'b'.repeat(64) }],
			regions: [],
			outputFindings: [],
		};
		const inspection = {
			status: 'current' as const,
			isLegacy: false,
			unverified: false,
			manifest,
			capabilities: { integrated: true, source: 'test' },
			pages: [coveragePage],
			inventory,
		} as unknown as provenance.WorkspaceCoverageInspection;
		const inspectSpy = vi.spyOn(provenance, 'inspectWorkspaceCoverage').mockReturnValue(inspection);
		const refreshSpy = vi
			.spyOn(evidence, 'refreshWorkspaceEvidenceFromSource')
			.mockResolvedValue({ ok: true, manifest, inventory, pages: [coveragePage] });
		const fastPathTimings: Array<{ phase: string; durationMs: number }> = [];

		try {
			const result = await decideEpubPublication({
				bookDir,
				allowUnreviewed: false,
				draft: false,
				onPhaseTiming: (phase, durationMs) => fastPathTimings.push({ phase, durationMs }),
				renderArtifact: async () => ({
					buffer,
					expectedAssets: new Map(),
					chapterCount: 1,
					stitchedCrossPageParagraphs: 0,
				}),
			});

			expect(result).toMatchObject({ allowed: false, decision: 'blocked', isDraft: false });
			expect(new Set(fastPathTimings.map(timing => timing.phase))).toEqual(
				new Set(['epubRender', 'packagedEpubVerification']),
			);
			expect(
				fastPathTimings.every(
					timing => Number.isFinite(timing.durationMs) && timing.durationMs >= 0,
				),
			).toBe(true);
			expect(inspectSpy).toHaveBeenCalledTimes(1);
			expect(refreshSpy).not.toHaveBeenCalled();

			inspectSpy.mockClear();
			writeFileSync(sourcePdf, 'changed source fixture');
			const fullRefreshResult = await decideEpubPublication({
				bookDir,
				allowUnreviewed: false,
				draft: false,
				renderArtifact: async () => ({
					buffer,
					expectedAssets: new Map(),
					chapterCount: 1,
					stitchedCrossPageParagraphs: 0,
				}),
			});
			expect(fullRefreshResult).toMatchObject({
				allowed: result.allowed,
				decision: result.decision,
				isDraft: result.isDraft,
				evaluation: {
					decision: result.evaluation.decision,
					report: {
						publicationDecision: result.evaluation.report.publicationDecision,
						canPublishNormal: result.evaluation.report.canPublishNormal,
						blockingReasons: result.evaluation.report.blockingReasons,
					},
				},
			});
			expect(refreshSpy).toHaveBeenCalledTimes(1);
			expect(inspectSpy).toHaveBeenCalledTimes(2);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('counts selected pages without source regions after clean coverage verification', async () => {
		const bookDir = createTempDir();
		const buffer = await createLegacyArtifact(bookDir);
		const sourcePdf = join(bookDir, 'source.pdf');
		writeFileSync(sourcePdf, 'unchanged source fixture');
		const manifest = {
			version: 1 as const,
			pdfSha256: await fingerprintPdf(sourcePdf),
			selectedPages: [1],
			engine: 'macos-vision' as const,
			engineVersion: 'test-engine',
			configSha256: 'a'.repeat(64),
			verifierVersion: 'test-verifier',
		};
		const inventory = { selectedPages: [1], regions: [] };
		const coveragePage: CoveragePage = {
			version: 1,
			manifestSha256: manifestFingerprint(manifest),
			page: 1,
			checkpoint: 'transformation',
			contributors: [{ page: 1, contentSha256: 'b'.repeat(64) }],
			regions: [],
			outputFindings: [],
		};
		const inspection = {
			status: 'current' as const,
			isLegacy: false,
			unverified: false,
			manifest,
			capabilities: { integrated: true, source: 'test' },
			pages: [coveragePage],
			inventory,
		} as unknown as provenance.WorkspaceCoverageInspection;
		const verified: VerifiedCheckpointResult = {
			checkpoint: 'packaging',
			regions: [],
			findings: [],
			outputFindings: [],
			generatedLocations: [],
			kindResults: [],
			preservedEvidence: [],
		};
		const inspectSpy = vi.spyOn(provenance, 'inspectWorkspaceCoverage').mockReturnValue(inspection);
		const verifySpy = vi.spyOn(packaging, 'verifyPackagedEpub').mockResolvedValue({
			packageStatus: 'valid',
			canPublishDraft: true,
			packageErrors: [],
			assets: [],
			verified,
		});
		const packagePageCounts: number[] = [];

		try {
			await decideEpubPublication({
				bookDir,
				allowUnreviewed: false,
				draft: false,
				onPhaseTiming: (phase, _durationMs, verifiedPageCount) => {
					if (phase === 'packagedEpubVerification') {
						packagePageCounts.push(verifiedPageCount ?? -1);
					}
				},
				renderArtifact: async () => ({
					buffer,
					expectedAssets: new Map(),
					chapterCount: 1,
					stitchedCrossPageParagraphs: 0,
				}),
			});

			expect(packagePageCounts).toEqual([1]);
			expect(inspectSpy).toHaveBeenCalledTimes(1);
			expect(verifySpy).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('owns the two-pass draft decision and returns the final verified artifact', async () => {
		const bookDir = createTempDir();
		const buffer = await createLegacyArtifact(bookDir);
		writeFileSync(join(bookDir, '.coverage-enabled'), '1\n');
		mkdirSync(join(bookDir, 'coverage'), { recursive: true });
		const renderArtifact = vi.fn(async (_input: Parameters<RenderEpubPublicationArtifact>[0]) => ({
			buffer,
			expectedAssets: new Map<string, Uint8Array>(),
			chapterCount: 1,
			stitchedCrossPageParagraphs: 0,
		}));
		const result = await decideEpubPublication({
			bookDir,
			allowUnreviewed: false,
			draft: true,
			renderArtifact,
		});

		expect(result.allowed).toBe(true);
		expect(result.decision).toBe('draft-only');
		expect(result.artifact.buffer).toEqual(buffer);
		expect(renderArtifact).toHaveBeenCalledTimes(2);
		expect(renderArtifact.mock.calls[0]?.[0].draftNotices).toEqual([]);
		expect(renderArtifact.mock.calls[1]?.[0].draftNotices.length).toBeGreaterThan(0);
		expect(renderArtifact.mock.calls[0]?.[0].pages).toBe(result.pages);
		expect(renderArtifact.mock.calls[1]?.[0].pages).toBe(result.pages);
		expect(result.pages[0]?.blocks[0]?.text).toBe('Publication decision');
	});

	it('returns a blocked decision for an invalid package without asking for a draft render', async () => {
		const bookDir = createTempDir();
		await createLegacyArtifact(bookDir);
		const renderArtifact = vi.fn(async () => ({
			buffer: Buffer.from('not an epub'),
			expectedAssets: new Map<string, Uint8Array>(),
			chapterCount: 1,
			stitchedCrossPageParagraphs: 0,
		}));

		const result = await decideEpubPublication({
			bookDir,
			allowUnreviewed: false,
			draft: true,
			renderArtifact,
		});

		expect(result.allowed).toBe(false);
		expect(result.decision).toBe('blocked');
		expect(result.evaluation.report.summary.packageErrors).toBeGreaterThan(0);
		expect(renderArtifact).toHaveBeenCalledTimes(1);
	});

	it('rejects a complete blocked result that claims a publishable evaluation', async () => {
		const bookDir = createTempDir();
		await createLegacyArtifact(bookDir);
		const result = await decideEpubPublication({
			bookDir,
			allowUnreviewed: false,
			draft: false,
			renderArtifact: async () => ({
				buffer: Buffer.from('not an epub'),
				expectedAssets: new Map(),
				chapterCount: 1,
				stitchedCrossPageParagraphs: 0,
			}),
		});
		const inconsistent = {
			...result,
			allowed: false,
			decision: 'blocked',
			evaluation: {
				...result.evaluation,
				allowed: false,
				decision: 'publishable',
				report: {
					...result.evaluation.report,
					publicationDecision: 'publishable',
				},
			},
		} as EpubPublicationResult;
		expect(() => assertEpubPublicationResult(inconsistent)).toThrow(
			/Inconsistent EPUB publication decision/,
		);
	});
});
