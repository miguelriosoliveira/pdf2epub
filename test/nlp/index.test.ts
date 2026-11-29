import { describe, expect, it } from 'vitest';
import { stitchPagesAndGroupChapters } from '../../src/epub/builder.ts';
import { parsePageDocument, serializePageDocument } from '../../src/markdown/page-serializer.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';

describe('OCR pages to Markdown documents', () => {
	it('stores repeated running headers, footers and printed page numbers as page metadata', () => {
		const pages: OcrPageResult[] = [51, 52].map((page, index) => ({
			page,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: index === 0 ? 'VI | Big O' : 'Vl Big O',
					confidence: 1,
					bbox: { x: 0.8, y: 0.03, width: 0.1, height: 0.015 },
				},
				{
					text: 'The chapter discussion continues here.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.1, width: 0.7, height: 0.02 },
				},
				{
					text:
						index === 0
							? 'CrackingTheCodingInterview.com | 6th Edition'
							: 'CrackingTheCodinglnterview.com | 6th Edition',
					confidence: 1,
					bbox: { x: 0.5, y: 0.94, width: 0.32, height: 0.015 },
				},
				{
					text: String(39 + index),
					confidence: 1,
					bbox: { x: 0.86, y: 0.94, width: 0.03, height: 0.015 },
				},
			],
		}));

		const docs = processOcrPagesToDocuments(pages, { profile: 'narrative' });
		for (const [index, document] of docs.entries()) {
			const markdown = serializePageDocument(document);
			const parsed = parsePageDocument(markdown);
			expect(parsed.frontmatter).toEqual(
				expect.objectContaining({
					runningHeaders: [index === 0 ? 'VI | Big O' : 'Vl Big O'],
					runningFooters: [
						index === 0
							? 'CrackingTheCodingInterview.com | 6th Edition'
							: 'CrackingTheCodinglnterview.com | 6th Edition',
					],
					printedPage: String(39 + index),
				}),
			);
			expect(parsed.blocks.map(block => block.text)).toEqual([
				'The chapter discussion continues here.',
			]);
		}
		const { chapters } = stitchPagesAndGroupChapters(docs, 'Sample Book');
		expect(chapters).toHaveLength(1);
		expect(chapters[0]?.title).toBe('Sample Book');
		expect(chapters[0]?.items.map(item => item.text)).not.toContain('VI | Big O');
	});

	it('keeps a function split across consecutive pages as one code block in the EPUB', () => {
		const line = (text: string, y: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width: 0.4, height: 0.014 },
		});
		const pages: OcrPageResult[] = [
			{
				page: 10,
				widthPx: 1600,
				heightPx: 2200,
				lines: [
					line('The following function calculates a result.', 0.72),
					line('1 int factorial(int n) {', 0.89),
				],
			},
			{
				page: 11,
				widthPx: 1600,
				heightPx: 2200,
				lines: [
					line('if (n <= 1) {', 0.08),
					line('return 1;', 0.1),
					line('}', 0.12),
					line('return factorial(n - 1);', 0.14),
					line('}', 0.16),
					line('The algorithm completes.', 0.22),
				],
			},
		];
		const documents = processOcrPagesToDocuments(pages, { profile: 'technical' });
		const [first, second] = documents;
		expect(first?.blocks.at(-1)?.kind).toBe('code');
		expect(first?.blocks.at(-1)?.confidence.flagged).toBe(false);
		expect(first?.frontmatter).toEqual(expect.objectContaining({ codeContinuesToNext: true }));
		expect(second?.frontmatter).toEqual(expect.objectContaining({ codeContinuesFromPrev: true }));
		const roundTripped = documents.map(document =>
			parsePageDocument(serializePageDocument(document)),
		);
		const { chapters } = stitchPagesAndGroupChapters(roundTripped, 'Sample');
		const codeItems = chapters
			.flatMap(chapter => chapter.items)
			.filter(item => item.kind === 'code');
		expect(codeItems).toHaveLength(1);
		expect(codeItems[0]?.sourcePages).toEqual([10, 11]);
		expect(codeItems[0]?.text).toBe(
			'int factorial(int n) {\n  if (n <= 1) {\n    return 1;\n  }\n  return factorial(n - 1);\n}',
		);
		const nonconsecutive = processOcrPagesToDocuments(
			pages.map((page, index) => (index === 1 ? { ...page, page: 12 } : page)),
			{ profile: 'technical' },
		);
		expect(nonconsecutive[0]?.frontmatter.codeContinuesToNext).toBeUndefined();
		expect(nonconsecutive[1]?.frontmatter.codeContinuesFromPrev).toBeUndefined();
	});

	it('flags OCR-derived code and mathematical expressions even when OCR confidence is high', () => {
		const line = (text: string, y: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width: 0.7, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('She read the book and walked home.', 0.1),
				line('It is possible for O(N) code to run faster than O(1) code.', 0.15),
				line('The runtime of this loop is O(N?).', 0.2),
				line('void process(int[] values) {', 0.35),
				line('for (int i = 0; i ‹ values.length; i++) {', 0.37),
				line('print(values[i]);', 0.39),
				line('}', 0.41),
				line('}', 0.43),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		if (!document) throw new Error('Expected one processed page');
		const math = document?.blocks.find(block => block.text.includes('O(N?)'));
		const code = document?.blocks.find(block => block.kind === 'code');
		const prose = document?.blocks.find(block => block.text.includes('walked home'));
		const wellFormed = document?.blocks.find(block => block.text.includes('faster than O(1)'));

		expect(document?.frontmatter.status).toBe('needs-review');
		expect(wellFormed?.confidence.flagged).toBe(false);
		expect(math?.confidence.flagged).toBe(true);
		expect(math?.confidence.reasons).toContain('math:verify');
		expect(code?.confidence.flagged).toBe(true);
		expect(code?.confidence.reasons).toContain('code:verify');
		expect(prose?.confidence.flagged).toBe(false);
		const parsed = parsePageDocument(serializePageDocument(document));
		expect(parsed.blocks.find(block => block.kind === 'code')?.confidence.reasons).toContain(
			'code:verify',
		);
	});
});
