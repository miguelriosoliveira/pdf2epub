import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrProvider, RenderPageImageOptions } from '../../src/ocr/provider.ts';
import { VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import { writeOcrPagesToWorkspace } from '../../src/pipeline/scan-writer.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

describe('legacy scan workspace', () => {
	it.skipIf(process.platform !== 'darwin' || !existsSync(join(process.cwd(), 'test/ctci.pdf')))(
		'reconstructs code comparisons, tables, and code blocks from the sample PDF',
		async () => {
			const pages = [51, 55, 57, 58];
			const result = await new VisionOcrProvider().recognizePages({
				pdfPath: join(process.cwd(), 'test/ctci.pdf'),
				pages,
				dpi: 220,
				language: 'en',
			});
			const documents = processOcrPagesToDocuments(result.pages, { profile: 'auto' });
			expect(documents.map(doc => doc.frontmatter.page)).toEqual(pages);
			const paint = documents
				.find(doc => doc.frontmatter.page === 51)
				?.blocks.find(block => block.text.includes('of paint'));
			if (paint?.text.includes('players of paint')) expect(paint.confidence.flagged).toBe(false);
			const comparison = documents
				.find(doc => doc.frontmatter.page === 55)
				?.blocks.find(block => block.kind === 'table');
			const code = documents
				.find(doc => doc.frontmatter.page === 58)
				?.blocks.find(block => block.kind === 'code');
			const nodeTable = documents
				.find(doc => doc.frontmatter.page === 57)
				?.blocks.find(block => block.kind === 'table');
			expect(comparison?.text).toContain('<th>Add the Runtimes:');
			expect(comparison?.text).toContain('<th>Multiply the Runtimes:');
			// Vision can insert horizontal whitespace before the opening parenthesis.
			expect(comparison?.text).toMatch(/\bprint[ \t]*\(a \+ "," \+ b\);/);
			expect(comparison?.confidence.flagged).toBe(true);
			expect(code?.text).toMatch(/\bsum\s*\+=\s*array\s*\[i\];/);
			expect(code?.text).toMatch(/\bproduct\s*\*=\s*array\s*\[i\];/);
			expect(code?.confidence.flagged).toBe(true);
			expect(nodeTable?.text).toContain('| Level | # Nodes |');
			expect(nodeTable?.confidence.flagged).toBe(true);
		},
		30_000,
	);

	it('writes the figure crop asset referenced by the page Markdown', async () => {
		const bookDir = createTempDir();
		const renderCalls: RenderPageImageOptions[] = [];
		const provider: OcrProvider = {
			engine: 'macos-vision',
			getPdfPageCount: async () => 51,
			recognizePages: async () => ({ totalPages: 51, pages: [] }),
			renderPageImage: async options => {
				renderCalls.push(options);
				mkdirSync(dirname(options.outputPath), { recursive: true });
				writeFileSync(options.outputPath, 'test image');
				return options.outputPath;
			},
		};
		const coverPage: OcrPageResult = {
			page: 1,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'OCR cover title should not be retained',
					confidence: 1,
					bbox: { x: 0.1, y: 0.2, width: 0.6, height: 0.03 },
				},
			],
		};
		const page: OcrPageResult = {
			page: 51,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'No matter how big the constant is and how slow the linear increase is.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.07, width: 0.8, height: 0.016 },
				},
				{
					text: '0(1)',
					confidence: 1,
					bbox: { x: 0.417, y: 0.147, width: 0.045, height: 0.022 },
				},
				{
					text: 'o(5)',
					confidence: 1,
					bbox: { x: 0.424, y: 0.214, width: 0.043, height: 0.022 },
				},
				{
					text: 'There are many more runtimes than this.',
					confidence: 1,
					bbox: { x: 0.097, y: 0.289, width: 0.819, height: 0.017 },
				},
			],
		};

		await writeOcrPagesToWorkspace({
			bookDir,
			pdfPath: '/source/interview-book.pdf',
			pages: [coverPage, page],
			provider,
			dpi: 220,
		});

		const coverMarkdown = readFileSync(join(bookDir, 'pages', 'page-0001.md'), 'utf8');
		const markdown = readFileSync(join(bookDir, 'pages', 'page-0051.md'), 'utf8');
		const coverPath = join(bookDir, 'pages', 'figures', 'book-cover.png');
		const figurePath = join(bookDir, 'pages', 'figures', 'page-0051-figure-01.png');
		expect(coverMarkdown).toContain('![Book cover](figures/book-cover.png)');
		expect(coverMarkdown).not.toContain('OCR cover title');
		expect(markdown).toContain('![Figure from page 51](figures/page-0051-figure-01.png)');
		expect(existsSync(coverPath)).toBe(true);
		expect(existsSync(figurePath)).toBe(true);
		expect(renderCalls).toHaveLength(2);
		const coverRender = renderCalls.find(call => call.page === 1);
		expect(coverRender?.pdfPath).toBe('/source/interview-book.pdf');
		expect(coverRender?.crop).toBeUndefined();
		const figureRender = renderCalls.find(call => call.page === 51);
		expect(figureRender?.crop?.x).toBeLessThan(0.39);
		expect(figureRender?.trimWhitespace).toBe(true);
	});
});
