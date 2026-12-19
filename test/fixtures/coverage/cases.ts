import type { CoveragePage } from '../../../src/coverage/model.ts';
import { type Book, type RegionId, reference, relationships, type Source } from './reference.ts';

type Checkpoint = CoveragePage['checkpoint'];
type Category =
	| 'missing'
	| 'duplicate'
	| 'clipped'
	| 'order'
	| 'unsupported'
	| 'mark'
	| 'false-exclusion'
	| 'continuity';
const all = ['extraction', 'transformation', 'packaging'] as const;

// Expected first failure, not a result computed by a detector. An invention on
// a blank page has an output location but deliberately no source region.
const failures = [
	['delete-region', 'signals', 2, 'word', 'missing', all],
	['delete-line', 'notes', 4, 'middle', 'missing', all],
	['delete-sentence', 'notes', 1, 'left', 'missing', all],
	['delete-formula', 'notes', 2, 'formula', 'missing', all],
	['delete-row', 'notes', 2, 'grid', 'missing', all],
	['delete-asset', 'signals', 3, 'diagram', 'missing', ['transformation', 'packaging']],
	['duplicate-listing', 'notes', 3, 'start', 'duplicate', all],
	['clip-diagram', 'signals', 3, 'diagram', 'clipped', all],
	['swap-columns', 'notes', 1, 'left', 'order', all],
	['invent-text', 'signals', 1, null, 'unsupported', all],
	['lose-underline', 'notes', 2, 'grid', 'mark', all],
	['exclude-footer', 'notes', 1, 'footer', 'false-exclusion', ['extraction', 'transformation']],
	['break-join', 'notes', 4, 'middle', 'continuity', ['transformation', 'packaging']],
] as const satisfies readonly [
	fault: string,
	book: Book,
	page: number,
	region: RegionId | null,
	category: Category,
	stages: readonly Checkpoint[],
][];

const artifacts = {
	extraction: 'blocks',
	transformation: 'markdown',
	packaging: 'body.xhtml',
} as const satisfies Record<Checkpoint, string>;

export const scenarios = failures.flatMap(([fault, book, page, region, category, stages]) =>
	stages.map(checkpoint => ({
		fault,
		book,
		checkpoint,
		expected:
			region === null
				? {
						page,
						region,
						category,
						output: { artifact: artifacts[checkpoint], text: 'All clear.' },
					}
				: { page, region, category },
	})),
);

// IDs are fixture handles, never embedded in the Markdown, XHTML or OCR text.
export type Block = Source & { id: string; confidence: 1; continues?: boolean };
export type Sample = {
	book: Book;
	blocks: Block[];
	exclusions: { id: string; reason: string }[];
	asset?: string;
};

// Original vector equivalent of the scanned diagram. A clipped viewBox keeps
// both labels in the XML but hides the right-hand node from the reader.
function diagram(width: number) {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 60">
<g stroke="#bebebe" stroke-width="2" fill="none">
<rect x="1" y="1" width="58" height="58"/><rect x="181" y="1" width="58" height="58"/>
<path d="M60 30 H180 M170 20 L180 30 L170 40"/></g>
<g fill="#bebebe" font-size="21"><text x="22" y="39">A</text><text x="202" y="39">B</text></g>
</svg>`;
}

export function control(book: Book): Sample {
	const sample: Sample = { book, blocks: [], exclusions: [] };
	const sources: Record<string, Source> = reference();
	for (const [id, source] of Object.entries(sources)) {
		if (source.book !== book) continue;
		if (source.exclude) {
			sample.exclusions.push({ id, reason: source.exclude });
			continue;
		}
		const block: Block = { ...source, id, confidence: 1 };
		if (relationships.some(([, relation, to]) => relation === 'continues' && to === id)) {
			block.continues = true;
		}
		if (block.kind === 'figure') sample.asset = diagram(240);
		sample.blocks.push(block);
	}
	return sample;
}

export function inject({ book, fault }: (typeof scenarios)[number]): Sample {
	const sample = control(book);
	const blocks = sample.blocks;
	function get(id: RegionId) {
		const block = blocks.find(item => item.id === id);
		if (!block) throw new Error(`Missing fixture target: ${id}`);
		return block;
	}
	function remove(id: RegionId) {
		blocks.splice(blocks.indexOf(get(id)), 1);
	}
	switch (fault) {
		case 'delete-region':
			remove('word');
			break;
		case 'delete-line':
			get('middle').lines.splice(1, 1);
			break;
		case 'delete-sentence':
			get('left').lines[1] = 'Pause.';
			break;
		case 'delete-formula':
			remove('formula');
			break;
		case 'delete-row':
			get('grid').lines.splice(1, 1);
			break;
		case 'delete-asset':
			delete sample.asset;
			break;
		case 'duplicate-listing': {
			const copies = structuredClone(blocks.filter(b => b.kind === 'code'));
			for (const copy of copies) copy.id = `${copy.id}-dup`;
			blocks.push(...copies);
			break;
		}
		case 'clip-diagram':
			get('diagram').bbox.width = 175 / 320;
			sample.asset = diagram(175);
			break;
		case 'swap-columns': {
			const left = get('left');
			const right = get('right');
			blocks.splice(blocks.indexOf(left), 2, right, left);
			break;
		}
		case 'invent-text':
			blocks.unshift({
				id: 'extra',
				book,
				page: 1,
				kind: 'prose',
				confidence: 1,
				lines: ['All clear.'],
				bbox: { x: 0.1, y: 0.1, width: 0.3, height: 0.04 },
			});
			break;
		case 'lose-underline':
			delete get('grid').marks;
			break;
		case 'exclude-footer':
			remove('footer');
			sample.exclusions.push({ id: 'footer', reason: 'running footer' });
			break;
		case 'break-join':
			delete get('middle').continues;
			break;
		default:
			fault satisfies never;
	}
	return sample;
}
