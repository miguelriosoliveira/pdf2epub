import { describe, expect, it } from 'vitest';
import { parsePageDocument, serializePageDocument } from '../../src/markdown/page-serializer.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';

describe('technical layout reconstruction', () => {
	it('flags possible section headings without silently converting ordinary list items', () => {
		const line = (text: string, y: number, width: number) => ({
			text,
			confidence: 1,
			bbox: { x: 0.1, y, width, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('• Complexity and Memory', 0.2, 0.25),
				line('The next paragraph explains the algorithm.', 0.24, 0.7),
				line('• Best case: This example uses one iteration.', 0.35, 0.7),
				line('Asymptotic Limits', 0.45, 0.25),
				line('A detailed explanation follows this title.', 0.469, 0.7),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const possibleHeading = document?.blocks.find(block =>
			block.text.includes('Complexity and Memory'),
		);
		const listItem = document?.blocks.find(block => block.text.includes('Best case:'));
		const mergedHeading = document?.blocks.find(block => block.text.includes('Asymptotic Limits'));
		expect(possibleHeading?.confidence.flagged).toBe(true);
		expect(possibleHeading?.confidence.reasons).toContain('layout:verify');
		expect(listItem?.confidence.reasons).not.toContain('layout:verify');
		expect(mergedHeading?.confidence.reasons).toContain('layout:verify');
	});

	it('uses a corroborated text-layer row to recover a missing table cell for review', () => {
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
				line('Level', 0.1, 0.2, 0.08),
				line('Nodes', 0.25, 0.2, 0.08),
				line('Expression', 0.5, 0.2, 0.15),
				line('2', 0.25, 0.22, 0.02),
				line('2 times previous', 0.5, 0.22, 0.2),
				line('2', 0.1, 0.24, 0.02),
				line('4', 0.25, 0.24, 0.02),
				line('4 total', 0.5, 0.24, 0.1),
				line('3', 0.1, 0.26, 0.02),
				line('8', 0.25, 0.26, 0.02),
				line('8 total', 0.5, 0.26, 0.1),
			],
			textLayerLines: [line('1 2 2 times previous', 0.1, 0.22, 0.6)],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const table = document?.blocks.find(block => block.kind === 'table');
		expect(table?.text).toContain('| 1 | 2 | 2 times previous |');
		expect(table?.confidence.flagged).toBe(true);
		expect(table?.confidence.reasons).toContain('table:text-layer');

		const conflicting = { ...page, textLayerLines: [line('1 9', 0.1, 0.22, 0.17)] };
		const unmatched = processOcrPagesToDocuments([conflicting], { profile: 'technical' })[0];
		expect(unmatched?.blocks.find(block => block.kind === 'table')?.text).not.toContain(
			'| 1 | 2 |',
		);
	});

	it('does not classify side-by-side narrative sentences as code just because they contain semicolons', () => {
		const line = (text: string, x: number, y: number) => ({
			text,
			confidence: 1,
			bbox: { x, y, width: 0.25, height: 0.014 },
		});
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line('At home', 0.1, 0.1),
				line('At work', 0.52, 0.1),
				line('She waited; the sun rose.', 0.1, 0.13),
				line('He waited; the rain fell.', 0.52, 0.13),
				line('The wind blew; she smiled.', 0.1, 0.15),
				line('The rain stopped; he smiled.', 0.52, 0.15),
				line('She returned; dinner was ready.', 0.1, 0.17),
				line('He returned; the day was over.', 0.52, 0.17),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'auto' })[0];
		expect(document?.blocks.some(block => block.kind === 'code' || block.kind === 'table')).toBe(
			false,
		);
	});

	it('marks ambiguous fractions and numeric pair diagrams for review', () => {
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
				line('After a step there are ½ elements remaining.', 0.1),
				line('The pairs are (0, 1) (0, 2) (8, 5).', 0.2),
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		expect(
			document?.blocks.filter(block => block.confidence.reasons.includes('math:verify')),
		).toHaveLength(2);
	});

	it('keeps code snippets and side-by-side code comparisons structured', () => {
		const page: OcrPageResult = {
			page: 53,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'int pairSumSequence(int n) { /* Ex 2.*/',
					confidence: 1,
					bbox: { x: 0.122, y: 0.107, width: 0.373, height: 0.013 },
				},
				{ text: '2', confidence: 1, bbox: { x: 0.09, y: 0.124, width: 0.011, height: 0.009 } },
				{
					text: 'int sum = 0;',
					confidence: 1,
					bbox: { x: 0.146, y: 0.124, width: 0.116, height: 0.01 },
				},
				{ text: '3', confidence: 1, bbox: { x: 0.09, y: 0.138, width: 0.011, height: 0.009 } },
				{
					text: 'for (int i = 0; i < n; i++) {',
					confidence: 1,
					bbox: { x: 0.141, y: 0.136, width: 0.281, height: 0.012 },
				},
				{
					text: 'sum += pairSum(i, i + 1);',
					confidence: 1,
					bbox: { x: 0.171, y: 0.15, width: 0.236, height: 0.015 },
				},
				{ text: '}', confidence: 1, bbox: { x: 0.146, y: 0.166, width: 0.013, height: 0.013 } },
				{
					text: 'return sum;',
					confidence: 1,
					bbox: { x: 0.147, y: 0.181, width: 0.105, height: 0.012 },
				},
				{ text: '7 }', confidence: 1, bbox: { x: 0.09, y: 0.196, width: 0.045, height: 0.012 } },
				{ text: '8', confidence: 1, bbox: { x: 0.09, y: 0.211, width: 0.011, height: 0.01 } },
				{
					text: 'int pairSum(int a, int b) {',
					confidence: 1,
					bbox: { x: 0.124, y: 0.225, width: 0.255, height: 0.012 },
				},
				{
					text: '10 return a + b;',
					confidence: 1,
					bbox: { x: 0.146, y: 0.24, width: 0.124, height: 0.012 },
				},
				{ text: '11 }', confidence: 1, bbox: { x: 0.09, y: 0.254, width: 0.045, height: 0.012 } },
				{
					text: 'Consider the below code:',
					confidence: 1,
					bbox: { x: 0.09, y: 0.493, width: 0.199, height: 0.012 },
				},
				{
					text: 'Min and Max 1',
					confidence: 1,
					bbox: { x: 0.171, y: 0.522, width: 0.122, height: 0.013 },
				},
				{
					text: 'Min and Max 2',
					confidence: 1,
					bbox: { x: 0.501, y: 0.522, width: 0.124, height: 0.012 },
				},
				{
					text: 'int min = Integer.MAX_VALUE;',
					confidence: 1,
					bbox: { x: 0.197, y: 0.542, width: 0.274, height: 0.013 },
				},
				{
					text: '1 int min = Integer.MAX_VALUE;',
					confidence: 1,
					bbox: { x: 0.503, y: 0.542, width: 0.3, height: 0.013 },
				},
				{
					text: 'int max = Integer.MIN_VALUE;',
					confidence: 1,
					bbox: { x: 0.208, y: 0.557, width: 0.266, height: 0.013 },
				},
				{
					text: '2 int max = Integer.MIN_VALUE;',
					confidence: 1,
					bbox: { x: 0.537, y: 0.557, width: 0.266, height: 0.015 },
				},
				{
					text: 'for (int x : array) {',
					confidence: 1,
					bbox: { x: 0.208, y: 0.571, width: 0.199, height: 0.013 },
				},
				{
					text: '3 for (int x : array) {',
					confidence: 1,
					bbox: { x: 0.503, y: 0.571, width: 0.238, height: 0.013 },
				},
				{
					text: 'if (x < min) min = x;',
					confidence: 1,
					bbox: { x: 0.229, y: 0.586, width: 0.199, height: 0.013 },
				},
				{
					text: '4 if (x < min) min = x;',
					confidence: 1,
					bbox: { x: 0.503, y: 0.587, width: 0.203, height: 0.013 },
				},
				{
					text: 'if (x > max) max = x;',
					confidence: 1,
					bbox: { x: 0.229, y: 0.6, width: 0.199, height: 0.013 },
				},
				{ text: '}', confidence: 1, bbox: { x: 0.537, y: 0.615, width: 0.013, height: 0.013 } },
				{
					text: 'for (int x : array) {',
					confidence: 1,
					bbox: { x: 0.537, y: 0.615, width: 0.201, height: 0.013 },
				},
				{
					text: 'if (x > max) max = x;',
					confidence: 1,
					bbox: { x: 0.561, y: 0.631, width: 0.199, height: 0.013 },
				},
				{ text: '}', confidence: 1, bbox: { x: 0.533, y: 0.645, width: 0.017, height: 0.013 } },
				{
					text: 'Which one is faster?',
					confidence: 1,
					bbox: { x: 0.086, y: 0.669, width: 0.3, height: 0.015 },
				},
			],
		};

		const document = processOcrPagesToDocuments([page])[0];
		const markdown = document ? serializePageDocument(document) : '';
		const parsed = parsePageDocument(markdown);

		expect(markdown).toContain('```');
		expect(markdown).toContain('int pairSumSequence(int n)');
		expect(markdown).toContain('return a + b;\n}');
		expect(markdown).not.toContain('11 }');
		expect(markdown).toContain('<table>');
		expect(markdown).toContain('<td><pre><code>');
		expect(markdown).not.toContain('\n\n8\n\n');
		expect(parsed.blocks.some(block => block.kind === 'code')).toBe(true);
		expect(parsed.blocks.some(block => block.kind === 'table')).toBe(true);

		const narrative = processOcrPagesToDocuments([page], { profile: 'narrative' })[0];
		expect(narrative?.blocks.some(block => block.kind === 'code')).toBe(false);
		expect(narrative?.blocks.some(block => block.text.startsWith('![Figure'))).toBe(false);
		const technical = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		expect(technical?.blocks.some(block => block.kind === 'code')).toBe(true);
		expect(markdown).toContain('  int sum = 0;');
		expect(markdown).toContain('    sum += pairSum(i, i + 1);');
		expect(markdown).toContain('<pre><code>');
		expect(markdown).toContain('<th>Min and Max 1</th><th>Min and Max 2</th>');
		expect(markdown).not.toContain('<br>');
	});

	it('preserves a recursion tree as a figure and its neighboring grid as a table', () => {
		const page: OcrPageResult = {
			page: 57,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'if (n <= 1) {',
					confidence: 1,
					bbox: { x: 0.148, y: 0.074, width: 0.126, height: 0.013 },
				},
				{
					text: 'return 1;',
					confidence: 1,
					bbox: { x: 0.173, y: 0.088, width: 0.086, height: 0.014 },
				},
				{
					text: 'return f(n - 1) + f(n - 1);',
					confidence: 1,
					bbox: { x: 0.15, y: 0.118, width: 0.255, height: 0.013 },
				},
				{ text: '}', confidence: 1, bbox: { x: 0.126, y: 0.132, width: 0.011, height: 0.012 } },
				{
					text: 'Suppose we call f (4). This calls f (3) twice and then f (2).',
					confidence: 1,
					bbox: { x: 0.09, y: 0.192, width: 0.73, height: 0.019 },
				},
				{ text: 'f (4)', confidence: 1, bbox: { x: 0.473, y: 0.216, width: 0.047, height: 0.016 } },
				{ text: 'f (3)', confidence: 1, bbox: { x: 0.287, y: 0.243, width: 0.045, height: 0.013 } },
				{ text: 'f (3)', confidence: 1, bbox: { x: 0.66, y: 0.244, width: 0.043, height: 0.013 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.165, y: 0.294, width: 0.034, height: 0.012 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.242, y: 0.294, width: 0.036, height: 0.012 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.426, y: 0.295, width: 0.047, height: 0.013 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.516, y: 0.292, width: 0.051, height: 0.016 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.61, y: 0.291, width: 0.047, height: 0.016 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.708, y: 0.292, width: 0.045, height: 0.016 } },
				{ text: 'f (1)', confidence: 1, bbox: { x: 0.782, y: 0.292, width: 0.047, height: 0.016 } },
				{
					text: 'How many calls are in this tree? (Don’t count!)',
					confidence: 1,
					bbox: { x: 0.092, y: 0.331, width: 0.351, height: 0.013 },
				},
				{
					text: 'The number of nodes on each level is:',
					confidence: 1,
					bbox: { x: 0.092, y: 0.374, width: 0.593, height: 0.013 },
				},
				{ text: 'Level', confidence: 1, bbox: { x: 0.218, y: 0.4, width: 0.034, height: 0.012 } },
				{ text: '# Nodes', confidence: 1, bbox: { x: 0.268, y: 0.4, width: 0.069, height: 0.012 } },
				{
					text: 'Also expressed as...',
					confidence: 1,
					bbox: { x: 0.358, y: 0.4, width: 0.152, height: 0.013 },
				},
				{ text: 'Or...', confidence: 1, bbox: { x: 0.694, y: 0.4, width: 0.036, height: 0.013 } },
				{ text: '2^0', confidence: 1, bbox: { x: 0.694, y: 0.419, width: 0.024, height: 0.013 } },
				{ text: '2', confidence: 1, bbox: { x: 0.27, y: 0.44, width: 0.013, height: 0.01 } },
				{
					text: '2 * previous level = 2',
					confidence: 1,
					bbox: { x: 0.358, y: 0.44, width: 0.163, height: 0.012 },
				},
				{ text: '2^1', confidence: 1, bbox: { x: 0.694, y: 0.439, width: 0.026, height: 0.015 } },
				{ text: '2', confidence: 1, bbox: { x: 0.21, y: 0.461, width: 0.013, height: 0.012 } },
				{ text: '4', confidence: 1, bbox: { x: 0.268, y: 0.462, width: 0.015, height: 0.012 } },
				{
					text: '2 * previous level = 2 * 2^1 = 2^2',
					confidence: 1,
					bbox: { x: 0.355, y: 0.459, width: 0.266, height: 0.018 },
				},
				{ text: '2^2', confidence: 1, bbox: { x: 0.694, y: 0.459, width: 0.026, height: 0.015 } },
				{ text: '8', confidence: 1, bbox: { x: 0.27, y: 0.483, width: 0.013, height: 0.01 } },
				{
					text: '2 * previous level = 2 * 2^2 = 2^3',
					confidence: 1,
					bbox: { x: 0.355, y: 0.48, width: 0.266, height: 0.018 },
				},
				{ text: '2^3', confidence: 1, bbox: { x: 0.694, y: 0.481, width: 0.024, height: 0.015 } },
				{ text: '16', confidence: 1, bbox: { x: 0.268, y: 0.503, width: 0.024, height: 0.013 } },
				{
					text: '2 * previous level = 2 * 2^3 = 2^4',
					confidence: 1,
					bbox: { x: 0.355, y: 0.5, width: 0.266, height: 0.017 },
				},
				{ text: '2^4', confidence: 1, bbox: { x: 0.694, y: 0.503, width: 0.024, height: 0.013 } },
			],
		};

		const document = processOcrPagesToDocuments([page])[0];
		const markdown = document ? serializePageDocument(document) : '';

		expect(markdown).toContain('![Figure from page 57](figures/page-0057-figure-01.png)');
		expect(markdown).toContain('| Level | # Nodes | Also expressed as... | Or... |');
		expect(markdown).toContain('| 4 | 2 * previous level = 2 * 2^1 = 2^2 |');
		expect(markdown).toContain('Suppose we call f (4). This calls f (3) twice');
		expect(markdown).not.toContain('\n\nf (3)\n\n');
		expect(markdown).not.toContain('\n\n+(2)\n\n');
		expect(markdown).not.toContain('\n\n(2)\n\n');
		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks.some(block => block.kind === 'table')).toBe(true);
	});
});
