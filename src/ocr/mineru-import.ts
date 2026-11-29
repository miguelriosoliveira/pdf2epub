import { extname } from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import { sanitizeHtmlTable } from '../markdown/html-table.ts';
import {
	BOOK_COVER_ASSET_PATH,
	BOOK_COVER_MARKDOWN,
	figureAssetPath,
} from '../nlp/figure-detector.ts';
import type { BlockKind, NormalizedBBox, PageDocument, TextBlock } from '../types/domain.ts';

const coordinate = z.number().min(0).max(1);
const boxSchema = z
	.tuple([coordinate, coordinate, coordinate, coordinate])
	.refine(([x0, y0, x1, y1]) => x0 <= x1 && y0 <= y1, 'Invalid bounding box');
type Corners = z.infer<typeof boxSchema>;

interface MineruBlock {
	type: string;
	content: string | MineruBlock[];
	bbox?: Corners | undefined;
	image_path?: string | undefined;
	level?: number | undefined;
}

const blockSchema: z.ZodType<MineruBlock> = z.object({
	type: z.string(),
	content: z.union([z.string(), z.array(z.lazy(() => blockSchema))]).default(''),
	bbox: boxSchema.optional(),
	image_path: z.string().optional(),
	level: z.number().int().optional(),
});

const documentSchema = z.object({
	schema: z.literal('docvortex.middle'),
	schema_version: z.literal('2.0'),
	pages: z.array(
		z.object({
			page_idx: z.number().int().nonnegative(),
			blocks: z.array(blockSchema),
		}),
	),
});

export type MineruAsset =
	| { path: string; data: Uint8Array }
	| { path: string; page: number; crop?: NormalizedBBox };

const PAGE_BOUNDS: NormalizedBBox = { x: 0, y: 0, width: 1, height: 1 };

function toNormalizedBBox(box: Corners): NormalizedBBox {
	const [x, y, right, bottom] = box;
	return { x, y, width: right - x, height: bottom - y };
}

function inlineEquation(tex: string): string {
	const simple = tex
		.replace(/\\(?:left|right)\s*/g, '')
		.replace(/\\(?:mathrm|mathbf|text)\s*\{([^{}]*)\}/g, '$1')
		.replace(/\\(?:log|min|max)\b/g, value => value.slice(1))
		.replace(
			/\\(?:theta|Theta|Omega|omega|times|to|leq|geq|ldots)\b\s*/g,
			value =>
				({
					theta: 'θ',
					Theta: 'Θ',
					Omega: 'Ω',
					omega: 'ω',
					times: '×',
					to: '→',
					leq: '≤',
					geq: '≥',
					ldots: '…',
				})[value.trim().slice(1)] ?? value,
		);
	return /\\/.test(simple) ? `$${tex}$` : simple;
}

function blockText(block: MineruBlock): string {
	if (typeof block.content === 'string') {
		return block.type === 'equation_inline' ? inlineEquation(block.content) : block.content;
	}
	const separator = ['index', 'list'].includes(block.type) ? '\n' : '';
	return block.content.map(blockText).join(separator);
}

function assignHeadingLevels(blocks: TextBlock[]): void {
	const number = blocks[0];
	const title = blocks[1];
	const centeredNearTop = ({ x, y, width }: NormalizedBBox) =>
		Math.abs(x + width / 2 - 0.5) < 0.1 && y < 0.35;
	if (
		number?.kind === 'heading' &&
		/^\d{1,3}$/.test(number.text) &&
		title?.kind === 'heading' &&
		/\p{L}/u.test(title.text) &&
		centeredNearTop(number.bbox) &&
		centeredNearTop(title.bbox) &&
		title.bbox.y >= number.bbox.y + number.bbox.height
	) {
		title.headingLevel = 1;
		title.text = `${number.text}: ${title.text}`;
		blocks.shift();
	}
}

function isDiagramTable(table: string): boolean {
	const cells = [...table.matchAll(/<td>([^<>]*)<\/td>/g)].map(match => match[1]?.trim());
	return (
		cells.length >= 8 &&
		cells.some(cell => /^=\s*-?\d+$/.test(cell ?? '')) &&
		cells.every(cell => /^(?:[01]|=\s*-?\d+)$/.test(cell ?? ''))
	);
}

export async function importMineruArchive(
	data: Uint8Array,
	expectedPages: readonly number[],
): Promise<{ documents: PageDocument[]; assets: MineruAsset[] }> {
	const archive = await JSZip.loadAsync(data);
	const manifest = archive.file('middle_json.json');
	if (!manifest) throw new Error('MinerU archive is missing middle_json.json.');
	const raw: unknown = JSON.parse(await manifest.async('string'));
	const { pages } = documentSchema.parse(raw);
	const byPage = new Map(pages.map(page => [page.page_idx + 1, page.blocks]));
	if (pages.length !== expectedPages.length || expectedPages.some(page => !byPage.has(page))) {
		throw new Error('MinerU returned a different page selection than requested.');
	}

	const assets: MineruAsset[] = [];
	const documents: PageDocument[] = [];
	for (const page of expectedPages) {
		const blocks: TextBlock[] = [];
		const frontmatter: PageDocument['frontmatter'] = {
			page,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		};
		let figureIndex = 0;
		const addBlock = (kind: BlockKind, text: string, bbox: NormalizedBBox) => {
			const content =
				kind === 'code' ? text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd() : text.trim();
			if (!content) return;
			blocks.push({
				kind,
				text: content,
				bbox,
				id: `p${page}-b${blocks.length + 1}`,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			});
		};

		const addFigure = async (node: MineruBlock, bbox: NormalizedBBox) => {
			const source = node.image_path;
			const extension = extname(source ?? '').toLowerCase();
			const format = ['.jpg', '.jpeg'].includes(extension) ? 'jpg' : 'png';
			const file = source && /\.(?:png|jpe?g)$/i.test(source) ? archive.file(source) : null;
			const assetPath = figureAssetPath(page, figureIndex++, file ? format : 'png');
			assets.push(
				file
					? { path: assetPath, data: await file.async('uint8array') }
					: { path: assetPath, page, crop: bbox },
			);
			addBlock('paragraph', `![Figure from page ${page}](${assetPath})`, bbox);
		};

		if (page === 1) {
			assets.push({ path: BOOK_COVER_ASSET_PATH, page });
			addBlock('paragraph', BOOK_COVER_MARKDOWN, PAGE_BOUNDS);
		}

		for (const block of byPage.get(page) ?? []) {
			const bbox = block.bbox ? toNormalizedBBox(block.bbox) : PAGE_BOUNDS;
			if (block.type === 'header' || block.type === 'footer' || block.type === 'page_number') {
				const text = blockText(block).trim();
				if (!text) continue;
				if (block.type === 'header') {
					frontmatter.runningHeaders ??= [];
					frontmatter.runningHeaders.push(text);
				} else if (block.type === 'footer') {
					frontmatter.runningFooters ??= [];
					frontmatter.runningFooters.push(text);
				} else {
					frontmatter.printedPage ??= text;
				}
				continue;
			}

			if (
				block.type === 'equation' ||
				block.type === 'image' ||
				block.type === 'chart' ||
				block.type === 'table' ||
				block.type === 'code'
			) {
				const parts = Array.isArray(block.content) ? block.content : [block];
				for (const part of parts) {
					const partBox = part.bbox ? toNormalizedBBox(part.bbox) : bbox;
					if (part.type === 'table_body') {
						const table = sanitizeHtmlTable(blockText(part));
						if (table && !isDiagramTable(table)) addBlock('table', table, partBox);
						else await addFigure(part, partBox);
					} else if (
						part.type === 'image_body' ||
						part.type === 'chart_body' ||
						part.type === 'equation' ||
						part.type === 'image' ||
						part.type === 'chart' ||
						part.type === 'table'
					) {
						await addFigure(part, partBox);
					} else {
						const code = ['code_body', 'algorithm_body', 'code'].includes(part.type);
						addBlock(code ? 'code' : 'paragraph', blockText(part), partBox);
					}
				}
				continue;
			}

			const heading = ['doc_title', 'paragraph_title'].includes(block.type);
			const text = blockText(block);
			addBlock(heading ? 'heading' : 'paragraph', text, bbox);
			const added = blocks.at(-1);
			if (heading && text.trim() && added) {
				const inferred = block.type === 'doc_title' ? 1 : text.trimEnd().endsWith(':') ? 3 : 2;
				const level = block.level;
				added.headingLevel =
					level !== undefined && level >= 1 && level <= 6 && level !== 2 ? level : inferred;
			}
		}
		assignHeadingLevels(blocks);
		documents.push({ frontmatter, blocks });
	}

	return { documents, assets };
}
