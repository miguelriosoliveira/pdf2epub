import type { CoverageRegion } from '../../../src/coverage/model.ts';
import type { NormalizedBBox } from '../../../src/types/domain.ts';

// Hand-authored from the visible pages, independent of PDF commands, OCR and
// conversion. Coordinates below are top-left rectangles in a 320 x 400 page.
function box(x: number, y: number, width: number, height: number): NormalizedBBox {
	return { x: x / 320, y: y / 400, width: width / 320, height: height / 400 };
}

export type Book = 'notes' | 'signals';
export type Source = {
	book: Book;
	page: number;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	lines: string[];
	marks?: { kind: 'underline' | 'rule' | 'arrow'; bbox: NormalizedBBox }[];
	exclude?: string;
};

// Table lines preserve the blank cell after Low. Diagram labels belong to the
// illustration, not to the reading flow. The invisible "WRONG" line is absent.
export function reference() {
	return {
		title: {
			book: 'notes',
			page: 1,
			kind: 'heading',
			bbox: box(19, 27, 108, 17),
			lines: ['Field notes'],
		},
		left: {
			book: 'notes',
			page: 1,
			kind: 'prose',
			bbox: box(19, 71, 111, 26),
			lines: ['Open the gate.[1]', 'Pause. Read twice.'],
		},
		right: {
			book: 'notes',
			page: 1,
			kind: 'prose',
			bbox: box(173, 71, 99, 26),
			lines: ['Close the gate.', 'Check the latch.'],
		},
		first: {
			book: 'notes',
			page: 1,
			kind: 'prose',
			bbox: box(19, 141, 81, 12),
			lines: ['Listen again.'],
		},
		second: {
			book: 'notes',
			page: 1,
			kind: 'prose',
			bbox: box(19, 171, 81, 12),
			lines: ['Listen again.'],
		},
		note: {
			book: 'notes',
			page: 1,
			kind: 'footnote',
			bbox: box(19, 319, 182, 22),
			lines: ['[1] Only at slack tide.'],
			marks: [{ kind: 'rule', bbox: box(19, 319, 182, 2) }],
		},
		footer: {
			book: 'notes',
			page: 1,
			kind: 'prose',
			bbox: box(19, 373, 147, 12),
			lines: ['Permit valid until dusk.'],
		},
		grid: {
			book: 'notes',
			page: 2,
			kind: 'table',
			bbox: box(39, 69, 242, 92),
			lines: ['Tide|Limit', 'Low|', 'High|4'],
			marks: [{ kind: 'underline', bbox: box(168, 151, 10, 2) }],
		},
		formula: {
			book: 'notes',
			page: 2,
			kind: 'equation',
			bbox: box(111, 267, 90, 17),
			lines: ['v = d / t'],
		},
		start: {
			book: 'notes',
			page: 3,
			kind: 'code',
			bbox: box(31, 335, 111, 26),
			lines: ['def count(levels):', '    n = 0'],
		},
		middle: {
			book: 'notes',
			page: 4,
			kind: 'code',
			// The four leading spaces are significant text, but not visible ink.
			bbox: box(55, 38, 121, 39),
			lines: ['    for level in levels:', '        n += level', '        log(n)'],
		},
		end: {
			book: 'notes',
			page: 5,
			kind: 'code',
			bbox: box(55, 38, 50, 10),
			lines: ['    return n'],
		},
		dust: {
			book: 'signals',
			page: 1,
			kind: 'noise',
			bbox: box(12, 48, 1, 1),
			lines: [],
			exclude: 'Isolated scanner speck',
		},
		dustRight: {
			book: 'signals',
			page: 1,
			kind: 'noise',
			bbox: box(287, 210, 2, 1),
			lines: [],
			exclude: 'Isolated scanner speck',
		},
		dustLow: {
			book: 'signals',
			page: 1,
			kind: 'noise',
			bbox: box(43, 336, 1, 2),
			lines: [],
			exclude: 'Isolated scanner speck',
		},
		word: { book: 'signals', page: 2, kind: 'prose', bbox: box(114, 186, 92, 28), lines: ['WAIT'] },
		path: {
			book: 'signals',
			page: 3,
			kind: 'heading',
			bbox: box(19, 27, 108, 17),
			lines: ['Signal path'],
		},
		diagram: {
			book: 'signals',
			page: 3,
			kind: 'figure',
			bbox: box(40, 170, 240, 60),
			lines: ['A', 'B'],
			marks: [{ kind: 'arrow', bbox: box(100, 190, 120, 20) }],
		},
		caption: {
			book: 'signals',
			page: 4,
			kind: 'caption',
			bbox: box(19, 31, 165, 12),
			lines: ['Figure 1. Send from A to B.'],
		},
	} satisfies Record<string, Source>;
}

export type RegionId = keyof ReturnType<typeof reference>;
type Relation = 'precedes' | 'footnote' | 'continues' | 'caption';

export const relationships = [
	['title', 'precedes', 'left'],
	['left', 'precedes', 'right'],
	['right', 'precedes', 'first'],
	['first', 'precedes', 'second'],
	['second', 'precedes', 'footer'],
	['left', 'footnote', 'note'],
	['note', 'precedes', 'footer'],
	['grid', 'precedes', 'formula'],
	['start', 'continues', 'middle'],
	['middle', 'continues', 'end'],
	['path', 'precedes', 'diagram'],
	['diagram', 'caption', 'caption'],
] as const satisfies readonly [RegionId, Relation, RegionId][];

/** Independent reference for the repeated notes workload, including its section headings. */
export function notesBenchmarkReference(pageCount: number): Record<string, Source> {
	if (!Number.isInteger(pageCount) || pageCount < 1) {
		throw new Error('pageCount must be a positive integer');
	}
	const templates = Object.entries(reference()).filter(([, source]) => source.book === 'notes');
	const result: Record<string, Source> = {};
	for (let page = 1; page <= pageCount; page++) {
		const templatePage = ((page - 1) % 5) + 1;
		result[`p${page}-section`] = {
			book: 'notes',
			page,
			kind: 'heading',
			bbox: box(19, 8, 90, 16),
			lines: [`Section ${String(page).padStart(3, '0')}`],
		};
		for (const [id, source] of templates) {
			if (source.page === templatePage) {
				result[`p${page}-${id}`] = { ...structuredClone(source), page };
			}
		}
	}
	return result;
}

export function notesBenchmarkRelationships(pageCount: number): Array<{
	from: string;
	to: string;
	relation: Relation;
}> {
	const refs = notesBenchmarkReference(pageCount);
	const templates = reference();
	const result: Array<{ from: string; to: string; relation: Relation }> = [];
	for (let cycle = 0; cycle * 5 < pageCount; cycle++) {
		for (const [from, relation, to] of relationships) {
			const start = templates[from];
			const end = templates[to];
			if (start.book !== 'notes' || end.book !== 'notes') continue;
			const source = `p${cycle * 5 + start.page}-${from}`;
			const target = `p${cycle * 5 + end.page}-${to}`;
			if (refs[source] && refs[target]) result.push({ from: source, to: target, relation });
		}
	}
	return result;
}
