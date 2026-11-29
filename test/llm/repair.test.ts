import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import {
	collectFlaggedCandidates,
	estimateLlmRepairCost,
	repairFlaggedBlocks,
} from '../../src/llm/repair.ts';
import {
	readPageFile,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import type { RenderPageImageOptions } from '../../src/ocr/provider.ts';
import { TesseractOcrProvider } from '../../src/ocr/tesseract-provider.ts';
import { VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import { createTempDir } from '../support/temporary-directory.ts';

describe('cloud OCR repair', () => {
	it('accepts an LLM repair once the code and notation are well-formed', async () => {
		const bookDir = createTempDir();
		const now = new Date().toISOString();
		const confidence = (composite: number, reasons: string[]) => ({
			composite,
			ocr: 1,
			dictionary: 1,
			garble: 1,
			flagged: true,
			reasons,
		});
		writePageFile(bookDir, {
			frontmatter: {
				page: 5,
				status: 'needs-review',
				confidence: 0.6,
				flaggedBlocks: 4,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p5-prose',
					kind: 'paragraph',
					text: 'A noisy sentnce.',
					bbox: { x: 0.1, y: 0.1, width: 0.7, height: 0.03 },
					confidence: confidence(0.6, ['ocr:0.60']),
				},
				{
					id: 'p5-code',
					kind: 'code',
					text: 'if (x ‹ y) { return x; }',
					bbox: { x: 0.1, y: 0.3, width: 0.7, height: 0.03 },
					confidence: confidence(0.81, ['ocr:0.70']),
				},
				{
					id: 'p5-math',
					kind: 'paragraph',
					text: 'The runtime is O(N?).',
					bbox: { x: 0.1, y: 0.5, width: 0.7, height: 0.03 },
					confidence: confidence(0.81, ['ocr:0.70']),
				},
				{
					id: 'p5-table',
					kind: 'table',
					text: '| A | B |\n| --- | --- |\n| 1 | 2 |',
					bbox: { x: 0.1, y: 0.7, width: 0.7, height: 0.03 },
					confidence: confidence(0.81, ['table:verify']),
				},
			],
		});
		writeBookManifest(bookDir, {
			title: 'Test Book',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 5,
			scannedPages: [5],
			threshold: 0.82,
			ocrEngine: 'macos-vision',
			createdAt: now,
			updatedAt: now,
			stats: { cleanPages: 0, flaggedPages: 1, reviewedPages: 0, totalFlaggedBlocks: 4 },
		});
		const candidates = collectFlaggedCandidates([readPageFile(bookDir, 5)]);
		expect(candidates).toHaveLength(4);
		const estimate = estimateLlmRepairCost(candidates, 1);
		expect(estimate.selectedBlocks).toBe(1);
		expect(estimate.estimatedInputTokens).toBeGreaterThan(250);

		const mockRender = async (options: RenderPageImageOptions) => {
			mkdirSync(dirname(options.outputPath), { recursive: true });
			writeFileSync(options.outputPath, 'mock image');
			return options.outputPath;
		};
		vi.spyOn(VisionOcrProvider.prototype, 'renderPageImage').mockImplementation(mockRender);
		vi.spyOn(TesseractOcrProvider.prototype, 'renderPageImage').mockImplementation(mockRender);
		vi.stubEnv('OPENAI_API_KEY', 'local-test-key');
		const response = (content: string) =>
			new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce(response('A corrected sentence.'))
				.mockResolvedValueOnce(response('if (x < y) { return x; }'))
				.mockResolvedValueOnce(response('The runtime is O(N²).'))
				.mockResolvedValueOnce(response('This response is not a table.')),
		);
		try {
			const result = await repairFlaggedBlocks({
				bookDir,
				apiKey: 'local-test-key',
				model: 'gpt-test',
				maxBlocks: 4,
			});
			expect(result.repairedBlocks).toBe(3);
			expect(result.reviewRequiredBlocks).toBe(0);
			expect(result.rejectedBlocks).toBe(1);
			const page = readPageFile(bookDir, 5);
			expect(page.frontmatter.status).toBe('needs-review');
			expect(page.frontmatter.flaggedBlocks).toBe(1);
			expect(page.frontmatter.confidence).toBe(0.81);
			expect(page.blocks[0]?.text).toBe('A corrected sentence.');
			expect(page.blocks[0]?.confidence.flagged).toBe(false);
			expect(page.blocks[1]?.text).toBe('if (x < y) { return x; }');
			expect(page.blocks[1]?.confidence.flagged).toBe(false);
			expect(page.blocks[2]?.text).toBe('The runtime is O(N²).');
			expect(page.blocks[2]?.confidence.flagged).toBe(false);
			expect(page.blocks[3]?.kind).toBe('table');
			expect(page.blocks[3]?.text).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |');
			expect(page.blocks[3]?.confidence.flagged).toBe(true);
			const epubPath = join(bookDir, 'unreviewed.epub');
			await expect(buildEpubFromWorkspace({ bookDir, outputPath: epubPath })).rejects.toThrow(
				'still have status "needs-review"',
			);
			expect(existsSync(epubPath)).toBe(false);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		}
	});
});
