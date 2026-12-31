import { describe, expect, it } from 'vitest';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';

describe('OCR asymptotic notation', () => {
	it('flags ambiguous logarithm-like notation without silently changing it', () => {
		const page: OcrPageResult = {
			page: 10,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'The runtime is O(1og m) or O(m 10g m).',
					confidence: 1,
					bbox: { x: 0.1, y: 0.2, width: 0.7, height: 0.02 },
				},
				{
					text: 'The experiment used 10g of salt.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.4, width: 0.7, height: 0.02 },
				},
			],
		};
		const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
		const math = document?.blocks.find(block => block.text.startsWith('The runtime'));
		expect(math?.text).toBe('The runtime is O(1og m) or O(m 10g m).');
		expect(math?.confidence.flagged).toBe(true);
		const salt = document?.blocks.find(block => block.text === 'The experiment used 10g of salt.');
		expect(salt?.confidence.flagged).toBe(false);
	});

	it('flags ambiguous theta and omega symbols without silently repairing them', () => {
		const page: OcrPageResult = {
			page: 51,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'Academics use big O, big O (theta), and big 22 (omega) to describe runtimes.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.3, width: 0.7, height: 0.02 },
				},
				{
					text: '• © (big theta): In academia, © means both 0 and S. © gives a tight bound.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.45, width: 0.7, height: 0.02 },
				},
				{
					text: '• 2 (big omega): In academia, Q is the equivalent concept but for lower bound. It is Ω(N), Q(log N), and Q(1).',
					confidence: 1,
					bbox: { x: 0.1, y: 0.6, width: 0.7, height: 0.02 },
				},
			],
		};

		const document = processOcrPagesToDocuments([page])[0];
		const text = document?.blocks.map(block => block.text).join('\n') ?? '';

		expect(text).toContain('Academics use big O, big O (theta), and big 22 (omega)');
		expect(text).toContain('• © (big theta): In academia, © means both 0 and S.');
		expect(text).toContain('• 2 (big omega): In academia, Q is the equivalent concept');
		expect(text).toContain('It is Ω(N), Q(log N), and Q(1).');
		const paragraphs = document?.blocks.filter(block => block.kind === 'paragraph') ?? [];
		expect(paragraphs).toHaveLength(3);
		for (const block of paragraphs) {
			expect(block.confidence.flagged).toBe(true);
			expect(block.confidence.reasons).toContain('math:verify');
		}
	});
});
