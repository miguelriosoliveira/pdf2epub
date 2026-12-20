import { expect, it } from 'vitest';
import { applyCodeLineReadings, selectCodeLineProbes } from '../../src/ocr/code-punctuation.ts';
import { selectGlmCrops } from '../../src/ocr/glm-ocr.ts';
import type { PageDocument } from '../../src/types/domain.ts';

const bbox = { x: 0.1, y: 0.1, width: 0.5, height: 0.2 };

function page(text: string): PageDocument {
	return {
		frontmatter: {
			page: 1,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks: [
			{
				id: 'p1-b1',
				kind: 'code',
				text,
				bbox,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			},
		],
	};
}

function finding(...indices: number[]) {
	return {
		id: 'p1-b1',
		page: 1,
		kind: 'code-lines' as const,
		rows: indices.map(index => ({ index, region: bbox })),
	};
}

it('changes a repeated bit only when GLM and the measured glyph count agree', () => {
	const original = 'Value: x = 1000000000, shift = 3';
	const corrected = 'Value: x = 100000000, shift = 3';
	const document = page(original);
	expect(selectCodeLineProbes([document])).toMatchObject([{ targets: [0] }]);
	for (const [digits, reading] of [
		[10, corrected],
		[9, corrected.replace('3', '4')],
		[9, corrected],
	] as const) {
		const sample = page(original);
		const probe = { ...finding(0), rows: [{ index: 0, region: bbox, binaryDigits: digits }] };
		applyCodeLineReadings([sample], [probe], new Map([['p1-b1-line-0', reading]]));
		const accepted = digits === 9 && reading === corrected;
		expect(sample.blocks[0]?.text).toBe(accepted ? corrected : original);
		expect(sample.blocks[0]?.confidence.flagged).toBe(!accepted);
	}
});

it('verifies shifts independently and retains the whole-block fallback without aligned rows', () => {
	const text = '  a >>= 1;\r\n\r\n    b>>=2;\r\n  c >>= 3;\r\n  d >>>>= 4;';
	const document = page(text);
	expect(selectCodeLineProbes([document])).toMatchObject([
		{ targets: [0, 2, 3], lineHasText: [true, false, true, true, true] },
	]);
	expect(selectGlmCrops([document], new Map())).toHaveLength(1);
	expect(selectGlmCrops([document], new Map([['p1-b1', new Set([0, 2, 3])]]))).toEqual([]);

	applyCodeLineReadings(
		[document],
		[finding(0, 2, 3)],
		new Map([
			['p1-b1-line-0', '1 a >>= 1;'],
			['p1-b1-line-2', '3 b>>>=2;'],
			['p1-b1-line-3', '4 c >>>= 9;'],
		]),
	);
	expect(document.blocks[0]).toMatchObject({
		text: '  a >>= 1;\r\n\r\n    b>>>=2;\r\n  c >>= 3;\r\n  d >>>>= 4;',
		confidence: { flagged: true, reasons: ['glm-ocr:code-punctuation'] },
	});
});

it('repairs a confirmed extra quote and flags differing spaces inside the literal', () => {
	const valid = '  print(first + "," + second);';
	const document = page(`${valid}\n    print(first + "", " + second);`);
	expect(selectCodeLineProbes([document])).toMatchObject([{ targets: [1] }]);
	applyCodeLineReadings(
		[document],
		[finding(1)],
		new Map([['p1-b1-line-1', 'print(first + “,” + second);']]),
	);
	expect(document.blocks[0]).toMatchObject({
		text: `${valid}\n    print(first + ", " + second);`,
		confidence: { flagged: true, reasons: ['glm-ocr:code-punctuation'] },
		glmOcrSuggestion: `${valid}\n    print(first + "," + second);`,
	});
});

it('uses the measured gap when GLM drops the space inside a confirmed delimiter', () => {
	const source = '    print(left + "", " + right);';
	const recognized = 'print(left + “,” + right);';
	for (const space of [true, false]) {
		const document = page(source);
		applyCodeLineReadings(
			[document],
			[
				{
					...finding(0),
					rows: [{ index: 0, region: bbox, commaSpaceAfter: space }],
				},
			],
			new Map([['p1-b1-line-0', recognized]]),
		);
		expect(document.blocks[0]).toMatchObject({
			text: `    print(left + ",${space ? ' ' : ''}" + right);`,
			confidence: { flagged: false },
		});
	}
});
