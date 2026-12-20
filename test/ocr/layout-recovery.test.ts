import { expect, it } from 'vitest';
import { applyLayoutReadings, selectLayoutProbes } from '../../src/ocr/layout-recovery.ts';
import type { NormalizedBBox, PageDocument, TextBlock } from '../../src/types/domain.ts';

const bbox = { x: 0.1, y: 0.12, width: 0.65, height: 0.18 };

function block(id: string, kind: TextBlock['kind'], text: string, bounds = bbox): TextBlock {
	return {
		id,
		kind,
		text,
		bbox: bounds,
		confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
	};
}

function page(blocks: TextBlock[]): PageDocument {
	return {
		frontmatter: {
			page: 1,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks,
	};
}

it('preserves the corroborated code and flags only the proposed missing column', () => {
	const left =
		'First method:\n    for (const item of items) {\n        visit(item);\n    }\n    done();';
	const right = 'Second method:\n````js\nif (count < 2) {\n    visit(items[0]);\n}\n````';
	const original = block('p1-b1', 'code', left);
	const prose = block('p1-b2', 'paragraph', 'Prose with multiple paragraphs.');
	const narrow = block('p1-b3', 'code', left, { ...bbox, width: 0.4 });
	const document = page([original, prose, narrow]);
	expect(selectLayoutProbes([document])).toMatchObject([{ id: original.id, kind: 'columns' }]);

	const rightRegion = { ...bbox, x: 0.5, width: 0.3 };
	const finding = {
		id: original.id,
		page: 1,
		kind: 'columns',
		left: bbox,
		right: rightRegion,
	} as const;
	const readings = new Map([
		['p1-b1-left', left.replace('visit(item)', 'visit(otherItem)')],
		['p1-b1-right', right],
	]);
	applyLayoutReadings([document], [finding], readings);
	expect(document.blocks[0]).toBe(original);

	readings.set('p1-b1-left', left);
	applyLayoutReadings([document], [finding], readings);
	expect(document.blocks[0]).toMatchObject({
		kind: 'table',
		bbox: rightRegion,
		confidence: { flagged: true, reasons: ['glm-ocr:recovered-code-column'] },
		glmOcrSuggestion: right,
	});
	expect(document.blocks[0]?.text).toContain('<th>First method:</th><th>Second method:</th>');
	expect(document.blocks[0]?.text).toContain('    visit(item);');
	expect(document.blocks[0]?.text).toContain('if (count &lt; 2)');
	expect(document.blocks.slice(1)).toEqual([prose, narrow]);
});

it('adds a separately corroborated prose line between its code and the following heading', () => {
	const wide: NormalizedBBox = { x: 0.09, y: 0.13, width: 0.8, height: 0.65 };
	const code = block('p1-b1', 'code', 'function count(items) {\n  return items.length;\n}', wide);
	const heading = block('p1-b2', 'heading', 'Another approach', { ...bbox, y: 0.8 });
	const document = page([code, heading]);
	const sentence = 'This approach uses constant additional memory.';
	const finding = {
		id: code.id,
		page: 1,
		kind: 'trailing-text',
		region: { x: 0.09, y: 0.765, width: 0.6, height: 0.02 },
	} as const;
	expect(selectLayoutProbes([document])).toMatchObject([
		{ id: code.id, kind: 'trailing-text', followingTop: 0.8 },
	]);
	const readings = new Map([
		[code.id, code.text],
		['p1-b1-tail', sentence],
	]);
	applyLayoutReadings([document], [finding], readings);
	expect(document.blocks).toEqual([code, heading]);

	readings.set(code.id, `${code.text}\n${sentence}`);
	const codeReadings = applyLayoutReadings([document], [finding], readings);
	expect(codeReadings.get(code.id)).toBe(code.text);
	applyLayoutReadings([document], [finding], readings);
	expect(document.blocks).toHaveLength(3);
	expect(document.blocks[0]).toBe(code);
	expect(document.blocks[1]).toMatchObject({
		kind: 'paragraph',
		text: sentence,
		bbox: finding.region,
		confidence: { flagged: true, reasons: ['glm-ocr:recovered-text'] },
	});
	expect(document.blocks[2]).toBe(heading);
});

it('separates a page-final paragraph only when the whole reading and the tail crop agree', () => {
	const code = block('p1-b1', 'code', 'int compute() {\n    return 42;\n}', {
		x: 0.1,
		y: 0.2,
		width: 0.8,
		height: 0.68,
	});
	const document = page([code]);
	expect(selectLayoutProbes([document])).toMatchObject([
		{ kind: 'trailing-text', lineHasText: [true, true, true] },
	]);
	const sentence = 'This is the final paragraph. It takes O(1) time.';
	const finding = { id: code.id, page: 1, kind: 'trailing-text', region: bbox } as const;
	const readings = new Map([
		[code.id, `\`\`\`java\n${code.text}\n\n${sentence}\n\`\`\``],
		[`${code.id}-tail`, sentence.replace('O(1)', 'O(n)')],
	]);
	applyLayoutReadings([document], [finding], readings);
	expect(document.blocks).toEqual([code]);
	readings.set(`${code.id}-tail`, sentence.replace('. It', '.\nIt'));
	const result = applyLayoutReadings([document], [finding], readings);
	expect(result.get(code.id)).toBe(code.text);
	expect(document.blocks[1]).toMatchObject({
		kind: 'paragraph',
		text: sentence,
		confidence: { flagged: true },
	});
});
