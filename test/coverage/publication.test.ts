import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	assertEpubPublicationResult,
	decideEpubPublication,
	type EpubPublicationResult,
	type RenderEpubPublicationArtifact,
} from '../../src/coverage/publication.ts';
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
