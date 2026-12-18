import { expect, it } from 'vitest';
import { applyGlmReading } from '../../src/ocr/glm-ocr.ts';
import type { TextBlock } from '../../src/types/domain.ts';

function code(text: string): TextBlock {
	return {
		id: 'p1-b1',
		kind: 'code',
		text,
		bbox: { x: 0.1, y: 0.2, width: 0.6, height: 0.15 },
		confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
	};
}

it('keeps aligned numeric examples without flagging different padding after the labels', () => {
	const source = 'Input:    1 -> 2\nOutput:   2 -> 1';
	const block = code(source);
	applyGlmReading(block, 'Input: 1 -> 2\nOutput: 2 -> 1');
	expect(block.text).toBe(source);
	expect(block.confidence.flagged).toBe(false);
	applyGlmReading(block, 'Input: 1 -> 2\nOutput: 3 -> 1');
	expect(block.confidence.reasons).toEqual(['glm-ocr:disagreement']);
});

it('treats apostrophes in comments as equivalent and flags string or syntax differences', () => {
	const source = 'print("it\'s set"); /* don\'t change the value */';
	const block = code(source);
	applyGlmReading(block, 'print("it\'s set"); /* don’t change the value */');
	expect(block.text).toBe(source);
	expect(block.confidence.flagged).toBe(false);
	for (const alternative of [
		'print("it’s set"); /* don’t change the value */',
		'print("it\'s set") /* don’t change the value */',
	]) {
		applyGlmReading(block, alternative);
		expect(block.confidence.reasons).toEqual(['glm-ocr:disagreement']);
	}
});

it('accepts alignment of comment stars but keeps executable indentation significant', () => {
	const block = code("  /* Details\n  * Part 1's result. */\n  use(x);");
	applyGlmReading(block, '  /* Details\n   * Part 1’s result. */\n  use(x);');
	expect(block.text).toBe("  /* Details\n   * Part 1's result. */\n  use(x);");
	expect(block.confidence.flagged).toBe(false);
	applyGlmReading(block, block.text.replace('  use', '   use'));
	expect(block.confidence.flagged).toBe(true);
});
