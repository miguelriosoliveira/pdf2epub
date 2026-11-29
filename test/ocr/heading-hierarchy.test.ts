import { expect, it } from 'vitest';
import { applyHeadingHierarchy, selectHeadingProbes } from '../../src/ocr/heading-hierarchy.ts';
import type { PageDocument } from '../../src/types/domain.ts';

function page(pageNumber: number, headings: ReadonlyArray<[string, number, number]>): PageDocument {
	return {
		frontmatter: {
			page: pageNumber,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks: headings.map(([text, headingLevel, height], index) => ({
			id: `p${pageNumber}-b${index + 1}`,
			kind: 'heading',
			headingLevel,
			text,
			bbox: { x: 0.1, y: 0.1 + index * 0.1, width: 0.33, height },
			confidence: { flagged: false, reasons: [], composite: 1, ocr: 1, dictionary: 1, garble: 1 },
		})),
	};
}

function style(
	pageNumber: number,
	blockNumber: number,
	triangle = false,
	italic = false,
	stemHeight = 0.009,
) {
	return {
		id: `p${pageNumber}-b${blockNumber}`,
		page: pageNumber,
		kind: 'heading' as const,
		triangle,
		italic,
		stemHeight,
	};
}

function headings(document: PageDocument) {
	return document.blocks.map(({ text, headingLevel }) => [text, headingLevel]);
}

it('uses the source marker and carries heading context across consecutive pages', () => {
	const first = page(15, [
		['Chapter title', 1, 0.03],
		['Measurements', 2, 0.02],
		['Calibration', 2, 0.017],
	]);
	const second = page(16, [
		['Example results', 2, 0.017],
		['Repeat measurements', 2, 0.017],
		['▶ Reporting', 2, 0.02],
		['A first label', 2, 0.017],
		['Questions for review', 2, 0.018],
	]);
	expect(selectHeadingProbes([first, second]).map(probe => probe.id)).toEqual([
		'p15-b2',
		'p15-b3',
		'p16-b1',
		'p16-b2',
		'p16-b3',
		'p16-b4',
		'p16-b5',
	]);
	applyHeadingHierarchy(
		[second, first],
		[
			style(15, 2, true, false, 0.012),
			style(15, 3),
			style(16, 1, false, true),
			style(16, 2),
			style(16, 3, true, false, 0.012),
			style(16, 4, false, true),
			style(16, 5, false, false, 0.0114),
		],
	);
	expect(headings(first)).toEqual([
		['Chapter title', 1],
		['▶ Measurements', 2],
		['Calibration', 3],
	]);
	expect(headings(second)).toEqual([
		['Example results', 4],
		['Repeat measurements', 3],
		['▶ Reporting', 2],
		['A first label', 3],
		['Questions for review', 2],
	]);
});

it('keeps existing levels when context is missing or a new chapter starts', () => {
	const first = page(8, [['▶ Earlier section', 2, 0.02]]);
	const gap = page(10, [
		['Standalone heading', 2, 0.015],
		['▶ Later section', 2, 0.02],
		['An explicit level', 4, 0.014],
	]);
	const next = page(11, [
		['Next chapter', 1, 0.032],
		['Unmarked section', 2, 0.017],
	]);
	applyHeadingHierarchy([first, gap, next], [style(10, 1, false, true), style(11, 2)]);
	expect(headings(gap)).toEqual([
		['Standalone heading', 2],
		['▶ Later section', 2],
		['An explicit level', 4],
	]);
	expect(headings(next)).toEqual([
		['Next chapter', 1],
		['Unmarked section', 2],
	]);
});
