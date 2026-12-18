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
