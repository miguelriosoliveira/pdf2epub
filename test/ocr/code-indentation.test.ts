import { expect, it } from 'vitest';
import { stitchPagesAndGroupChapters } from '../../src/epub/builder.ts';
import { parsePageDocument, serializePageDocument } from '../../src/markdown/page-serializer.ts';
import { linkCodeContinuations } from '../../src/nlp/code-structure.ts';
import {
	applyCodeIndentation,
	selectCodeIndentationProbes,
} from '../../src/ocr/code-indentation.ts';
import type { PageDocument } from '../../src/types/domain.ts';

const intro = 'This method returns the result.';
const declaration = 'int calculate(int value) {';
const continuation = [
	'if (value > 0) {',
	'        return value;',
	'    }',
	'    return 0;',
	'}',
].join('\n');

function codePage(page: number, text: string, y: number): PageDocument {
	return {
		frontmatter: {
			page,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks: [
			{
				id: `p${page}-b1`,
				kind: 'code',
				bbox: { x: 0.1, y, width: 0.62, height: 0.08 },
				text,
				confidence: { flagged: false, reasons: [], composite: 1, ocr: 1, dictionary: 1, garble: 1 },
			},
		],
	};
}

function pages() {
	return [codePage(30, `${intro}\n1 ${declaration}`, 0.84), codePage(31, continuation, 0.08)];
}

function numbered(page: number, firstLine: number, source: string) {
	return {
		id: `p${page}-b1`,
		page,
		kind: 'code-indentation' as const,
		firstLine,
		lastLine: firstLine + source.split('\n').length - 1,
		rows: source.split('\n').flatMap((line, index) =>
			line.trim()
				? [
						{
							index,
							x: 0.04 + (line.length - line.trimStart().length) * 0.006,
							width: line.trim().length * 0.009,
							layer: line.replace(/\s/g, ''),
						},
					]
				: [],
		),
	};
}

it('drops a spurious last brace only when the printed rows, numbering and next close agree', () => {
	const source = `${declaration}\n    if (value > 0) {\n        return value;\n    }`;
	const next = '    return -1;\n}\n\nint two() { return 2; }';
	const first = codePage(12, `${source}\n}`, 0.84);
	const second = codePage(13, next.trimStart(), 0.08);
	const block = first.blocks[0];
	if (!block) throw new Error('Expected code');
	block.confidence.flagged = true;
	block.glmOcrSuggestion = block.text;
	const before = numbered(12, 1, source);
	const after = numbered(13, 5, next);
	const pair = [first, second];
	expect(selectCodeIndentationProbes(pair)).toMatchObject([
		{ id: before.id, verifySource: true },
		{ id: after.id, readNumbers: true },
	]);
	for (const findings of [
		[before, { ...after, firstLine: 6 }],
		[numbered(12, 1, block.text), after],
		[before, { ...after, rows: after.rows.slice(1) }],
		[{ ...before, rows: before.rows.map(row => ({ ...row, layer: '' })) }, after],
	]) {
		applyCodeIndentation(pair, findings);
		expect(block.text).toBe(`${source}\n}`);
	}
	applyCodeIndentation([first, codePage(13, next.replace('}', ';'), 0.08)], [before, after]);
	expect(block.text).toBe(`${source}\n}`);
	applyCodeIndentation(pair, [before, after]);
	linkCodeContinuations(pair);
	expect(block.text).toBe(source);
	expect(block.confidence.flagged).toBe(true);
	expect(stitchPagesAndGroupChapters(pair).chapters[0]?.items).toMatchObject([
		{ text: `${source}\n${next}`, sourcePages: [12, 13] },
	]);
});

it('moves a displaced close back to its measured row and keeps the numbered blank at a second break', () => {
	const start = 'void run() {\n    if (ready) {\n        prepare();';
	const middle = '        execute();\n    }\n}\n\nclass Result {\n    int value;\n    int count;';
	const end = '    int first() { return value; }\n    int size() { return count; }\n}';
	const first = codePage(20, start, 0.84);
	const second = codePage(
		21,
		`${middle.replace('        execute();\n    }\n', 'execute();\n')}\n}`,
		0.08,
	);
	const third = codePage(22, end.trimStart(), 0.08);
	const block = second.blocks[0];
	if (!block) throw new Error('Expected code');
	block.bbox.height = 0.81;
	block.confidence.flagged = true;
	const docs = [first, second, third];
	const findings = [numbered(20, 1, start), numbered(21, 4, `${middle}\n`), numbered(22, 12, end)];
	const original = block.text;
	block.glmOcrSuggestion = middle.replace('value', 'unrelated');
	applyCodeIndentation(docs, findings);
	expect(block.text).toBe(original);
	block.glmOcrSuggestion = middle;
	applyCodeIndentation(docs, findings);
	linkCodeContinuations(docs);
	const saved = docs.map(doc => parsePageDocument(serializePageDocument(doc)));
	expect(stitchPagesAndGroupChapters(saved).chapters[0]?.items).toMatchObject([
		{ text: `${start}\n${middle}\n\n${end}`, sourcePages: [20, 21, 22] },
	]);
});

it('accepts changed identifiers only with the exact compact PDF row and unchanged syntax', () => {
	const source = 'int worstCase = maxItem(leftSide, rightSide);';
	const original = 'int worstLeftover = maxItem(lastSide, rightSide);';
	const doc = codePage(17, original, 0.3);
	const block = doc.blocks[0];
	if (!block) throw new Error('Expected code');
	block.confidence.flagged = true;
	block.glmOcrSuggestion = source;
	for (const other of [`${source}x`, source.replace('leftSide', 'lastSide')]) {
		applyCodeIndentation([doc], [numbered(17, 1, other)]);
		expect(block.text).toBe(original);
	}
	block.glmOcrSuggestion = source.replace('=', '+=');
	applyCodeIndentation([doc], [numbered(17, 1, block.glmOcrSuggestion)]);
	expect(block.text).toBe(original);
	block.glmOcrSuggestion = source;
	applyCodeIndentation([doc], [numbered(17, 1, source)]);
	expect(block.text).toBe(source);
	expect(block.confidence.flagged).toBe(true);
});

it('restores a numbered class fragment with one outer close and a flattened method tail', () => {
	const fragment = '    int value;\n    int valueOf() {\n        return value;\n    }\n}';
	const first = codePage(15, fragment.replace(/^ {4}/gm, ''), 0.08);
	const full = `${declaration}\n    if (value > 0) {\n        return value;\n    }\n    return 0;\n}`;
	const second = codePage(16, full.replace('    }\n    return', '}\nreturn'), 0.4);
	expect(selectCodeIndentationProbes([first, second])).toMatchObject([
		{ id: 'p15-b1', readNumbers: true },
		{ id: 'p16-b1', readNumbers: true },
	]);
	applyCodeIndentation([first, second], [numbered(15, 9, fragment), numbered(16, 1, full)]);
	expect(first.blocks[0]?.text).toBe(fragment);
	expect(second.blocks[0]?.text).toBe(full);
});

const introRegion = { x: 0.1, y: 0.84, width: 0.25, height: 0.02 };
const start = {
	id: 'p30-b1',
	page: 30,
	kind: 'code-indentation' as const,
	introRegion,
	rows: [{ index: 1, x: 0.1, width: declaration.length * 0.009 }],
};
const finish = {
	id: 'p31-b1',
	page: 31,
	kind: 'code-indentation' as const,
	rows: [0.124, 0.148, 0.124, 0.124, 0.1].map((x, index) => ({
		index,
		x,
		width: (continuation.split('\n')[index]?.trim().length ?? 0) * 0.009,
	})),
};

it('restores source indentation across a page break and stitches the code exactly once', () => {
	const documents = pages();
	expect(selectCodeIndentationProbes(documents)).toMatchObject([
		{ id: start.id, mayLeadWithProse: true },
		{ id: finish.id, mayLeadWithProse: false },
	]);
	applyCodeIndentation(documents, [start, finish]);
	linkCodeContinuations(documents);
	const restored = `    ${continuation}`;
	expect(documents[0]?.blocks).toMatchObject([
		{ kind: 'paragraph', text: intro, bbox: introRegion },
		{ kind: 'code', text: declaration },
	]);
	expect(documents[1]?.blocks[0]?.text).toBe(restored);
	const saved = documents.map(document => parsePageDocument(serializePageDocument(document)));
	expect(saved[1]?.frontmatter.codeContinuationUsesSourceIndentation).toBe(true);
	const { chapters } = stitchPagesAndGroupChapters(saved);
	expect(chapters[0]?.items).toMatchObject([
		{ kind: 'paragraph', text: intro, sourcePages: [30] },
		{ kind: 'code', text: `${declaration}\n${restored}`, sourcePages: [30, 31] },
	]);
});

it('keeps the saved text when the source rows do not align', () => {
	const documents = pages();
	applyCodeIndentation(documents, [start, { ...finish, rows: finish.rows.slice(1) }]);
	expect(documents).toEqual(pages());
	linkCodeContinuations(documents);
	expect(documents[1]?.frontmatter).toMatchObject({ codeContinuesFromPrev: true });
	expect(documents[1]?.frontmatter.codeContinuationUsesSourceIndentation).toBeUndefined();
});

it('restores a nested fragment at the start of a range only with a measured closing staircase', () => {
	const text = '/* Check data. */\n        return value;\n    }\n}\n\nint size() { return n; }\n}';
	const fragment = codePage(8, text, 0.08);
	expect(selectCodeIndentationProbes([fragment])).toMatchObject([{ id: 'p8-b1' }]);
	const rows = [3, 3, 2, 1, 0, 1, 0].flatMap((level, index) => {
		const line = text.split('\n')[index]?.trim();
		return line ? [{ index, x: 0.04 + level * 0.024, width: line.length * 0.009 }] : [];
	});
	const finding = { ...finish, page: 8, id: 'p8-b1', rows };
	applyCodeIndentation([fragment], [{ ...finding, rows: rows.slice(1) }]);
	expect(fragment.blocks[0]?.text).toBe(text);
	applyCodeIndentation([fragment], [finding]);
	expect(fragment.blocks[0]?.text).toBe(
		'            /* Check data. */\n            return value;\n        }\n    }\n\n    int size() { return n; }\n}',
	);
	expect(fragment.frontmatter.codeContinuesFromPrev).toBeUndefined();
});

it('uses the source column and independent text layer to resolve individual GLM differences', () => {
	const signature = 'int compute(int input,';
	const lines = [
		signature,
		'    int limit) {',
		'    itemlist.clear();',
		'    itemlist.add(3);',
		'}',
	];
	const doc = codePage(9, lines.join('\n'), 0.2);
	const block = doc.blocks[0];
	if (!block) throw new Error('Expected code');
	block.confidence.flagged = true;
	block.glmOcrSuggestion = [
		signature,
		'          int limit) {',
		'    itemList.clear();',
		'    itemList.add(4);',
		'}',
	].join('\n');
	const rows = lines.map((line, index) => ({
		index,
		x: (index === 1 ? 12 : 0) * 0.01,
		width: line.trim().length * 0.01,
		layer: index === 2 ? 'itemList.clear();' : 'itemList.add(4);',
	}));
	applyCodeIndentation([doc], [{ ...finish, id: block.id, page: 9, rows }]);
	expect(block.text).toContain('\n            int limit) {');
	expect(block.text).toContain('itemList.clear();');
	expect(block.text).toContain('itemlist.add(3);');
	expect(block.confidence.flagged).toBe(true);
});

it('continues a balanced listing after a trailing comment only with matching source numbers', () => {
	const first = codePage(10, 'int value() { return 1; }\n\n/* Get the next value. */', 0.84);
	const second = codePage(11, 'int next() {\n    return value() + 1;\n}', 0.08);
	const pair = [first, second];
	linkCodeContinuations(pair);
	expect(first.frontmatter.codeContinuesToNext).toBeUndefined();
	expect(selectCodeIndentationProbes(pair)).toMatchObject([{ id: 'p11-b1' }]);
	const finding = {
		...finish,
		page: 11,
		id: 'p11-b1',
		firstLine: 4,
		rows: finish.rows.slice(0, 3),
	};
	applyCodeIndentation(pair, [finding]);
	linkCodeContinuations(pair);
	const saved = pair.map(doc => parsePageDocument(serializePageDocument(doc)));
	expect(stitchPagesAndGroupChapters(saved).stitchedCount).toBe(1);
	expect(stitchPagesAndGroupChapters(saved.slice(1)).chapters[0]?.items[0]).toMatchObject({
		firstLine: 4,
	});
});
