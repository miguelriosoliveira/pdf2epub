import { describe, expect, it } from 'vitest';
import {
	analyzeGarbleHeuristics,
	buildBookVocabulary,
	extractWords,
	scoreBlockConfidence,
} from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';

describe('multi-signal NLP confidence scoring', () => {
	it('scores clean dictionary prose high and flags garbled/low-OCR blocks', () => {
		const cleanBlock = {
			id: 'p1-b1',
			kind: 'paragraph' as const,
			text: 'Binary search trees allow fast lookup, insertion, and deletion of elements in logarithmic time.',
			bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 },
			lines: [
				{
					text: 'Binary search trees allow fast lookup, insertion, and deletion of elements in logarithmic time.',
					confidence: 0.98,
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 },
				},
			],
		};

		const cleanScore = scoreBlockConfidence(cleanBlock, { threshold: 0.82 });
		expect(cleanScore.flagged).toBe(false);
		expect(cleanScore.composite).toBeGreaterThan(0.9);

		const noisyBlock = {
			id: 'p1-b2',
			kind: 'paragraph' as const,
			text: 'The mansc1pt was discovcred in the l1brary ~vault~ beneath the c4thedral | wall.',
			bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 },
			lines: [
				{
					text: 'The mansc1pt was discovcred in the l1brary ~vault~ beneath the c4thedral | wall.',
					confidence: 0.62,
					bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 },
				},
			],
		};

		const noisyScore = scoreBlockConfidence(noisyBlock, { threshold: 0.82 });
		expect(noisyScore.flagged).toBe(true);
		expect(noisyScore.composite).toBeLessThan(0.75);
		expect(noisyScore.reasons.some(r => r.startsWith('ocr:'))).toBe(true);
		expect(noisyScore.reasons.some(r => r.startsWith('oov:'))).toBe(true);
		expect(noisyScore.reasons.some(r => r.startsWith('garble:'))).toBe(true);
	});

	it('exempts recurring book-specific proper nouns via buildBookVocabulary', () => {
		const pages: OcrPageResult[] = [1, 2, 3].map(p => ({
			page: p,
			widthPx: 1000,
			heightPx: 1500,
			lines: [
				{
					text: 'Sedgewick and Knuth explain asymptotic runtime clearly.',
					confidence: 0.96,
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.02 },
				},
			],
		}));

		const vocab = buildBookVocabulary(pages, 3);
		expect(vocab.has('sedgewick')).toBe(true);
		expect(vocab.has('knuth')).toBe(true);

		const garble = analyzeGarbleHeuristics('Normal clean text without OCR artifacts.');
		expect(garble.anomalyCount).toBe(0);
		expect(garble.score).toBe(1);
	});

	it('handles punctuation trimming and long consonant runs deterministically', () => {
		expect(extractWords(`--'alpha'_`)).toEqual(['alpha']);
		expect(analyzeGarbleHeuristics('bcdfghjkl word').anomalyCount).toBe(1);
		expect(analyzeGarbleHeuristics('Readable chapter ... 123').anomalyCount).toBe(0);
	});
});
