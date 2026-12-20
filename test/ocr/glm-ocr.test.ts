import { expect, it } from 'vitest';
import { applyGlmReading, selectGlmCrops } from '../../src/ocr/glm-ocr.ts';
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

it('recognizes bounded Big O forms without crossing syntax outside the expression', () => {
	const paragraphs = [
		'0(2 ^ n), 0(n + 1), and 0(log n).',
		'0(2 + n), 0(), and 0x(1) stay unchanged.',
		'0(n); the close is followed by an unrelated ).',
	];
	const blocks = paragraphs.map(text => ({ ...code(text), kind: 'paragraph' as const }));
	const selections = selectGlmCrops(
		[
			{
				frontmatter: {
					page: 1,
					status: 'clean',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks,
			},
		],
		new Map(),
	);
	expect(selections.map(selection => selection.block)).toEqual([blocks[0], blocks[2]]);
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

it('unwraps complete backtick fences before comparing code readings', () => {
	const longerCloser = code('const value = 1;');
	applyGlmReading(longerCloser, '```ts\nconst value = 1;\n````');
	expect(longerCloser.text).toBe('const value = 1;');
	expect(longerCloser.confidence.flagged).toBe(false);

	const shorterCloser = code('const value = 1;');
	applyGlmReading(shorterCloser, '````ts\nconst value = 1;\n```');
	expect(shorterCloser.confidence.reasons).toEqual(['glm-ocr:disagreement']);

	const spacedCloser = code('const value = 1;');
	applyGlmReading(spacedCloser, '```ts\nconst value = 1;\n  ``` \t');
	expect(spacedCloser.confidence.flagged).toBe(false);
});

it('accepts alignment of comment stars but keeps executable indentation significant', () => {
	const block = code("  /* Details\n  * Part 1's result. */\n  use(x);");
	applyGlmReading(block, '  /* Details\n   * Part 1’s result. */\n  use(x);');
	expect(block.text).toBe("  /* Details\n   * Part 1's result. */\n  use(x);");
	expect(block.confidence.flagged).toBe(false);
	applyGlmReading(block, block.text.replace('  use', '   use'));
	expect(block.confidence.flagged).toBe(true);
});

it('requires a matching second reading to repair factorial costs and misread array indices', () => {
	const paragraph = (text: string): TextBlock => ({ ...code(text), kind: 'paragraph' });
	const blocks = [
		paragraph('Time: 0(M! * N).'),
		paragraph('Check grid [θ][j-1], then grid $[\\emptyset][1]$.'),
		paragraph('Keep θ and the empty set $\\emptyset$.'),
		code('if (a[θ][2]) return;'),
	];
	const selections = selectGlmCrops(
		[
			{
				frontmatter: {
					page: 1,
					status: 'clean',
					confidence: 1,
					flaggedBlocks: 0,
					continuesFromPrev: false,
					continuesToNext: false,
				},
				blocks,
			},
		],
		new Map(),
	);
	expect(selections.map(s => s.block)).toEqual(blocks.slice(0, 2));
	for (const { block } of selections) {
		const expected = block.text.startsWith('Time')
			? 'Time: O(M! * N).'
			: 'Check grid[0][j-1], then grid[0][1].';
		const original = block.text;
		const different = { ...block };
		applyGlmReading(different, `${expected} More.`);
		expect(different.text).toBe(original);
		expect(different.confidence.flagged).toBe(true);
		applyGlmReading(block, expected);
		expect(block.text).toBe(expected);
		expect(block.confidence.flagged).toBe(false);
	}
});
