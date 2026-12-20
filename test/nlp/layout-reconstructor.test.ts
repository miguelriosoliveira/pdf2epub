import { describe, expect, it } from 'vitest';
import {
	detectRepeatingMarginKeys,
	joinLinesWithDehyphenation,
	linkParagraphContinuations,
	parseTocEntryLine,
	processOcrPagesToDocuments,
	reconstructPageLayout,
} from '../../src/nlp/index.ts';
import type { OcrPageResult, PageDocument } from '../../src/types/domain.ts';

describe('layout reconstruction and page margins', () => {
	it('detects local running headers without stripping unique chapter headings', () => {
		const pages: OcrPageResult[] = Array.from({ length: 10 }, (_, index) => {
			const page = 51 + index;
			return {
				page,
				widthPx: 1600,
				heightPx: 2200,
				lines: [
					...(page === 53 || page === 54
						? [
								{
									text: 'Local Section',
									confidence: 1,
									bbox: { x: 0.7, y: 0.03, width: 0.2, height: 0.015 },
								},
							]
						: []),
					...(page === 53
						? [
								{
									text: 'Chapter 3: A New Topic',
									confidence: 1,
									bbox: { x: 0.1, y: 0.08, width: 0.5, height: 0.025 },
								},
							]
						: []),
					{
						text: 'Body text remains here.',
						confidence: 1,
						bbox: { x: 0.1, y: 0.2, width: 0.7, height: 0.02 },
					},
				],
			};
		});
		const docs = processOcrPagesToDocuments(pages, { profile: 'narrative' });
		const first = docs.find(doc => doc.frontmatter.page === 53);
		const second = docs.find(doc => doc.frontmatter.page === 54);
		expect(first?.frontmatter).toEqual(
			expect.objectContaining({ runningHeaders: ['Local Section'] }),
		);
		expect(second?.frontmatter).toEqual(
			expect.objectContaining({ runningHeaders: ['Local Section'] }),
		);
		expect(first?.blocks.some(block => block.text === 'Chapter 3: A New Topic')).toBe(true);
		expect(first?.blocks.some(block => block.text === 'Local Section')).toBe(false);
	});

	it('prefers a footer page number over a standalone roman header', () => {
		const page: OcrPageResult = {
			page: 51,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{ text: 'VI', confidence: 1, bbox: { x: 0.8, y: 0.03, width: 0.03, height: 0.015 } },
				{ text: 'Content.', confidence: 1, bbox: { x: 0.1, y: 0.1, width: 0.7, height: 0.02 } },
				{ text: '39', confidence: 1, bbox: { x: 0.86, y: 0.94, width: 0.03, height: 0.015 } },
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'narrative' })[0];
		expect(document?.frontmatter).toEqual(
			expect.objectContaining({
				runningHeaders: ['VI'],
				printedPage: '39',
			}),
		);
	});

	it('strips repeating headers, footers, and page numbers and de-hyphenates wrapped words', () => {
		const mockPages: OcrPageResult[] = [1, 2, 3, 4].map(pageNum => ({
			page: pageNum,
			widthPx: 1200,
			heightPx: 1800,
			lines: [
				{
					text: 'SYSTEM DESIGN FUNDAMENTALS',
					confidence: 0.99,
					bbox: { x: 0.1, y: 0.03, width: 0.5, height: 0.015 },
				},
				{
					text: `Chapter ${pageNum}`,
					confidence: 0.98,
					bbox: { x: 0.1, y: 0.12, width: 0.3, height: 0.032 },
				},
				{
					text: 'This is a clean opening paragraph with an algorithm-',
					confidence: 0.97,
					bbox: { x: 0.1, y: 0.2, width: 0.78, height: 0.018 },
				},
				{
					text: 'ic complexity discussion and self-',
					confidence: 0.96,
					bbox: { x: 0.1, y: 0.222, width: 0.78, height: 0.018 },
				},
				{
					text: 'balancing trees that continues onto the next page',
					confidence: 0.97,
					bbox: { x: 0.1, y: 0.244, width: 0.78, height: 0.018 },
				},
				{
					text: `${pageNum * 10}`,
					confidence: 0.99,
					bbox: { x: 0.48, y: 0.94, width: 0.04, height: 0.015 },
				},
			],
		}));

		const repeatingKeys = detectRepeatingMarginKeys(mockPages);
		expect(repeatingKeys.has('system design fundamentals')).toBe(true);

		const firstPage = mockPages[0];
		expect(firstPage).toBeDefined();
		if (!firstPage) return;

		const layout = reconstructPageLayout(firstPage, repeatingKeys);
		expect(layout.strippedHeadersFooters).toEqual(['SYSTEM DESIGN FUNDAMENTALS', '10']);
		expect(layout.blocks).toHaveLength(2);
		expect(layout.blocks[0]?.kind).toBe('heading');
		expect(layout.blocks[0]?.text).toBe('Chapter 1');
		expect(layout.blocks[1]?.kind).toBe('paragraph');
		expect(layout.blocks[1]?.text).toBe(
			'This is a clean opening paragraph with an algorithmic complexity discussion and self-balancing trees that continues onto the next page',
		);
		expect(layout.continuesToNext).toBe(true);
	});

	it('handles empty line join gracefully', () => {
		expect(joinLinesWithDehyphenation([])).toBe('');
	});

	it('parses TOC leaders without ambiguous label captures', () => {
		expect(parseTocEntryLine('Introduction ........ 12')).toEqual({
			label: 'Introduction',
			page: '12',
		});
		expect(parseTocEntryLine('Appendix IV ... xyz')).toBeUndefined();
		expect(parseTocEntryLine(`${'x'.repeat(2_000)} ... 3`)).toBeDefined();
	});

	it('links matching prose across consecutive page edges', () => {
		const page = (pageNumber: number, text: string, y: number): PageDocument => ({
			frontmatter: {
				page: pageNumber,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: `p${pageNumber}-b1`,
					kind: 'paragraph',
					text,
					bbox: { x: 0.1, y, width: 0.75, height: 0.03 },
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
		const previous = page(3, 'The final step uses several of the', 0.9);
		const current = page(4, 'intermediate results.', 0.1);
		const afterGap = page(6, 'a separate fragment.', 0.1);
		linkParagraphContinuations([previous, afterGap]);
		expect(previous.frontmatter.continuesToNext).toBe(false);
		expect(afterGap.frontmatter.continuesFromPrev).toBe(false);
		linkParagraphContinuations([previous, current]);
		expect(previous.frontmatter.continuesToNext).toBe(true);
		expect(current.frontmatter.continuesFromPrev).toBe(true);
	});
});
