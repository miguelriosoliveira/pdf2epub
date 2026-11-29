import { describe, expect, it } from 'vitest';
import { serializePageDocument } from '../../src/markdown/page-serializer.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';

describe('technical code reconstruction', () => {
	it('keeps corroborated trailing braces inside a code block instead of prose', () => {
		const line = (text: string, x: number, y: number, width = 0.1) => ({
			text,
			confidence: 1,
			bbox: { x, y, width, height: 0.012 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('void run() {', 0.13, 0.1),
				line('for (int a : first) {', 0.16, 0.12),
				line('use(a);', 0.18, 0.14),
				line('4', 0.1, 0.16),
				line('5', 0.1, 0.18),
				line('The algorithm is complete.', 0.1, 0.21, 0.75),
			],
			textLayerLines: [line('4 }', 0.1, 0.16), line('5 }', 0.1, 0.18)],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const code = document?.blocks.find(block => block.kind === 'code');
		expect(code?.text).toBe('void run() {\n  for (int a : first) {\n    use(a);\n  }\n}');
		expect(code?.confidence.reasons).toContain('code:text-layer');
		expect(document?.blocks.some(block => block.text.includes('The algorithm is complete.'))).toBe(
			true,
		);
	});

	it('does not indent subsequent code because of braces inside string literals', () => {
		const line = (text: string, y: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width: 0.3, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('void run() {', 0.1),
				line('print("{");', 0.12),
				line('print("done");', 0.14),
				line('}', 0.16),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		expect(document?.blocks.find(block => block.kind === 'code')?.text).toBe(
			'void run() {\n  print("{");\n  print("done");\n}',
		);
	});

	it('does not discard a numeric literal at the start of a code line', () => {
		const line = (text: string, y: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width: 0.3, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [line('void run() {', 0.1), line('2 + 3;', 0.12), line('}', 0.14)],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		expect(document?.blocks.find(block => block.kind === 'code')?.text).toContain('2 + 3;');
	});

	it('joins adjacent OCR fragments belonging to the same code line', () => {
		const line = (text: string, x: number, y: number, width: number) => ({
			text,
			confidence: 1,
			bbox: { x, y, width, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('void check(int x) {', 0.1, 0.1, 0.3),
				line('if', 0.13, 0.12, 0.02),
				line('(x > 0) {', 0.15, 0.12, 0.2),
				line('print(x);', 0.16, 0.14, 0.2),
				line('}', 0.13, 0.16, 0.02),
				line('}', 0.1, 0.18, 0.02),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const code = document?.blocks.find(block => block.kind === 'code');
		expect(code?.text).toContain('if (x > 0) {');
		expect(code?.confidence.flagged).toBe(false);
		expect(document?.blocks.some(block => block.kind === 'paragraph' && block.text === 'if')).toBe(
			false,
		);
	});

	it('uses a matching text-layer line to recover missing numbered code lines for review', () => {
		const line = (text: string, x: number, y: number) => ({
			text,
			confidence: 1,
			bbox: { x, y, width: 0.1, height: 0.012 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('void run() {', 0.13, 0.1),
				line('for (int a : first) {', 0.16, 0.12),
				line('use(a);', 0.18, 0.14),
				line('for (int b : second) {', 0.16, 0.18),
				line('use(b);', 0.18, 0.2),
				line('7', 0.1, 0.22),
				line('}', 0.13, 0.24),
			],
			textLayerLines: [
				line('3 use(a);', 0.1, 0.14),
				line('4 }', 0.1, 0.16),
				line('5 for (int b : second) {', 0.1, 0.18),
				line('7 }', 0.1, 0.22),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const code = document?.blocks.find(block => block.kind === 'code');
		expect(code?.text).toBe(
			'void run() {\n  for (int a : first) {\n    use(a);\n  }\n  for (int b : second) {\n    use(b);\n  }\n}',
		);
		expect(code?.confidence.flagged).toBe(true);
		expect(code?.confidence.reasons).toContain('code:verify');
		expect(code?.confidence.reasons).toContain('code:text-layer');

		const conflictingLayer = {
			...page,
			textLayerLines: [line('9 }', 0.1, 0.16), line('8 }', 0.1, 0.22)],
		};
		const uncorroborated = processOcrPagesToDocuments([conflictingLayer], {
			profile: 'technical',
		})[0];
		const uncorroboratedCode = uncorroborated?.blocks.find(block => block.kind === 'code');
		expect(uncorroboratedCode?.text).not.toContain('use(a);\n  }\n  for');
		expect(uncorroboratedCode?.confidence.flagged).toBe(true);
		expect(uncorroboratedCode?.confidence.reasons).not.toContain('code:text-layer');
	});

	it('does not apply mathematical spelling normalization to code identifiers', () => {
		const line = (text: string, y: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width: 0.3, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [line('void run() {', 0.1), line('o(value);', 0.12), line('}', 0.14)],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const code = document?.blocks.find(block => block.kind === 'code');
		expect(code?.text).toContain('o(value);');
		expect(code?.text).not.toContain('O(value);');
	});

	it('keeps a sparse continued code fragment with a standalone comment together', () => {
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
					line('1 void printPairs(int[] a) {', 0.89),
				],
			},
			{
				page: 11,
				widthPx: 1600,
				heightPx: 2200,
				lines: [
					line('for (int i = 0; i < a.length; i++) {', 0.075),
					line('for (int j = 0; j < a.length; j++) {', 0.09),
					line('/* constant work */', 0.105),
					line('}', 0.15),
					line('The function performs constant work.', 0.2),
				],
			},
		];
		const documents = processOcrPagesToDocuments(pages, { profile: 'auto' });
		expect(documents[0]?.frontmatter).toEqual(
			expect.objectContaining({ codeContinuesToNext: true }),
		);
		expect(documents[1]?.frontmatter).toEqual(
			expect.objectContaining({ codeContinuesFromPrev: true }),
		);
		const code = documents[1]?.blocks.find(block => block.kind === 'code');
		expect(code?.text).toContain('/* constant work */');
		expect(code?.confidence.flagged).toBe(true);
	});

	it('keeps independently titled side-by-side code examples separate, including fragmented lines', () => {
		const line = (text: string, x: number, y: number, width: number) => ({
			text,
			confidence: 1,
			bbox: { x, y, width, height: 0.012 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('Sequential work', 0.14, 0.1, 0.2),
				line('Nested work', 0.52, 0.1, 0.2),
				line('for (int a : first) {', 0.18, 0.13, 0.2),
				line('for (int a : first) {', 0.56, 0.13, 0.2),
				line('consume(a);', 0.2, 0.15, 0.12),
				line('for (int b : second) {', 0.58, 0.15, 0.2),
				line('}', 0.18, 0.17, 0.01),
				line('print(a +', 0.6, 0.17, 0.1),
				line('"," + b);', 0.7, 0.17, 0.1),
				line('for (int b : second) {', 0.18, 0.19, 0.2),
				line('}', 0.58, 0.19, 0.01),
				line('consume(b);', 0.2, 0.21, 0.12),
				line('}', 0.56, 0.21, 0.01),
				line('}', 0.18, 0.23, 0.01),
				line('These examples have different runtimes.', 0.09, 0.27, 0.75),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const markdown = document ? serializePageDocument(document) : '';
		const comparison = document?.blocks.find(block => block.kind === 'table');
		expect(comparison?.confidence.flagged).toBe(true);
		expect(comparison?.confidence.reasons).toContain('table:verify');
		expect(markdown).toContain('<th>Sequential work</th><th>Nested work</th>');
		expect(markdown).toContain('for (int a : first) {\n  consume(a);\n}\nfor (int b : second) {');
		expect(markdown).toContain(
			'for (int a : first) {\n  for (int b : second) {\n    print(a + "," + b);',
		);
		expect(markdown).toContain('These examples have different runtimes.');
	});
});
