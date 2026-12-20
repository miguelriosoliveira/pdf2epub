import { extname } from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import type { CoverageRegion } from '../coverage/model.ts';
import {
	type CapturedBlockProvenance,
	type CapturedPageProvenance,
	ENGINE_CAPABILITIES,
	isValidMeasuredBBox,
} from '../coverage/provenance.ts';
import { restoreNumberedPlaceholders, sanitizeHtmlTable } from '../markdown/html-table.ts';
import {
	BOOK_COVER_ASSET_PATH,
	BOOK_COVER_MARKDOWN,
	figureAssetPath,
	rasterizedEquationMarkdown,
} from '../nlp/figure-detector.ts';
import type { BlockKind, NormalizedBBox, PageDocument, TextBlock } from '../types/domain.ts';
import { alignTechnicalExample } from './technical-examples.ts';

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
	{ path: string; data: Uint8Array } | { path: string; page: number; crop?: NormalizedBBox };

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
		.replace(/\\ldots\b/g, '…')
		.replace(
			/\\(?:theta|Theta|Omega|omega|times|to|leq|geq)\b/g,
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
				})[value.trim().slice(1)] ?? value,
		);
	return /\\/.test(simple) ? `$${tex}$` : simple;
}

function alphanumeric(character: string): boolean {
	return /[\p{L}\p{N}]/u.test(character);
}

function readAlphanumeric(text: string, index: number): number {
	let current = index;
	while (current < text.length) {
		const character = String.fromCodePoint(text.codePointAt(current) ?? 0);
		if (!alphanumeric(character)) break;
		current += character.length;
	}
	return current;
}

function detachedSubscript(value: string): boolean {
	const end = readAlphanumeric(value, 2);
	return value.startsWith('_{') && end > 2 && end + 1 === value.length && value.endsWith('}');
}

function indexedIdentifier(value: string): boolean {
	const baseEnd = readAlphanumeric(value, 0);
	const subscriptEnd = readAlphanumeric(value, baseEnd + 2);
	return (
		baseEnd > 0 &&
		value[baseEnd] === '_' &&
		value[baseEnd + 1] === '{' &&
		subscriptEnd > baseEnd + 2 &&
		subscriptEnd + 1 === value.length &&
		value.endsWith('}')
	);
}

function trailingAlphanumeric(text: string): string | undefined {
	let start = text.length;
	while (start > 0) {
		const code = text.codePointAt(start - 1) ?? -1;
		const previous = code >= 0xdc00 && code <= 0xdfff ? start - 2 : start - 1;
		if (!alphanumeric(text.slice(previous, start))) break;
		start = previous;
	}
	return start < text.length ? text.slice(start) : undefined;
}

function collapseTrailingSpaces(text: string): string {
	let end = text.length;
	while (text[end - 1] === ' ') end -= 1;
	return end === text.length ? text : `${text.slice(0, end)} `;
}

function proseWithEquations(parts: MineruBlock[]): string {
	let text = '';
	let afterMath = false;
	for (const part of parts) {
		let value = blockText(part);
		if (afterMath) value = value.replace(/^ +(?=[.,;:!?])/, '').replace(/^ +/, ' ');
		afterMath = part.type === 'equation_inline';
		if (afterMath) {
			// MinerU may put only the index in the equation, leaving its base in prose.
			const base = detachedSubscript(value) && trailingAlphanumeric(text);
			if (base) {
				text = text.slice(0, -base.length);
				value = base + value;
			}
			if (indexedIdentifier(value)) value = `$${value}$`;
			text = collapseTrailingSpaces(text);
		}
		text += value;
	}
	return text;
}

function blockText(block: MineruBlock): string {
	if (typeof block.content === 'string') {
		return block.type === 'equation_inline' ? inlineEquation(block.content) : block.content;
	}
	if (block.type === 'text' && block.content.some(child => child.type === 'equation_inline'))
		return proseWithEquations(block.content);
	if (block.type === 'algorithm_body') {
		const children = block.content.filter(
			child => typeof child.content !== 'string' || child.content.trim(),
		);
		if (children.length > 1 && children.every(child => child.type === 'equation_inline')) {
			const expressions = children.map(blockText);
			if (expressions.every(expression => /^\$[^$\r\n]+\$$/.test(expression)))
				return expressions.join('\n');
		}
	}
	const separator = ['index', 'list'].includes(block.type) ? '\n' : '';
	return block.content.map(blockText).join(separator);
}

const ARABIC_CHAPTER_NUMBER = /^\d{1,3}$/;
const ROMAN_CHAPTER_NUMBER =
	/^(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;

function chapterNumber(text: string): string | undefined {
	const normalized = text.normalize('NFKC').trim();
	return ARABIC_CHAPTER_NUMBER.test(normalized) || ROMAN_CHAPTER_NUMBER.test(normalized)
		? normalized
		: undefined;
}

function centeredNearTop({ x, y, width }: NormalizedBBox): boolean {
	return Math.abs(x + width / 2 - 0.5) < 0.1 && y < 0.35;
}

function isChapterNumberPosition(number: NormalizedBBox, title: NormalizedBBox): boolean {
	const gap = title.y - number.y - number.height;
	return (
		centeredNearTop(number) &&
		centeredNearTop(title) &&
		Math.abs(number.x + number.width / 2 - (title.x + title.width / 2)) < 0.055 &&
		number.height >= Math.max(0.028, title.height * 1.3) &&
		gap >= 0.008 &&
		gap <= 0.12
	);
}

function combineChapterHeadings(blocks: TextBlock[]): void {
	const number = blocks[0];
	const title = blocks[1];
	const label = number && chapterNumber(number.text);
	if (
		number?.kind === 'heading' &&
		label &&
		title?.kind === 'heading' &&
		/\p{L}/u.test(title.text) &&
		centeredNearTop(number.bbox) &&
		centeredNearTop(title.bbox) &&
		title.bbox.y >= number.bbox.y + number.bbox.height &&
		(ARABIC_CHAPTER_NUMBER.test(label) || isChapterNumberPosition(number.bbox, title.bbox))
	) {
		title.headingLevel = 1;
		title.text = `${label}: ${title.text}`;
		blocks.shift();
	}
}

function comparableTitle(text: string): string {
	return text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

function matchingRunningHeader(blocks: readonly MineruBlock[] | undefined, title: string) {
	for (const block of blocks ?? []) {
		if (block.type !== 'header' || !block.bbox || block.bbox[1] > 0.075) continue;
		const text = blockText(block);
		if (comparableTitle(text) === title) return {};
		const match = /^([^|│]+)[|│](.+)$/u.exec(text.trim());
		if (!match?.[1] || !match[2] || comparableTitle(match[2]) !== title) continue;
		const label = chapterNumber(match[1]);
		if (label) return { label };
	}
	return undefined;
}

function restoreChapterNumber(
	title: TextBlock | undefined,
	page: number,
	byPage: ReadonlyMap<number, readonly MineruBlock[]>,
): MineruBlock | undefined {
	if (title?.kind !== 'heading' || !centeredNearTop(title.bbox) || !/\p{L}/u.test(title.text))
		return undefined;
	if (title.headingLevel !== 1 && title.headingLevel !== 2) return undefined;
	if (chapterNumber(title.text.split(':', 1)[0] ?? '')) return undefined;
	const headers = (byPage.get(page) ?? []).filter(
		block =>
			block.type === 'header' &&
			block.bbox &&
			isChapterNumberPosition(toNormalizedBBox(block.bbox), title.bbox),
	);
	const [header] = headers;
	if (headers.length !== 1 || !header) return undefined;

	const text = blockText(header).trim();
	let label = chapterNumber(text);
	if (!text) {
		if (title.headingLevel !== 1) return undefined;
		// Some books alternate a numbered running header with a title-only header.
		const expected = comparableTitle(title.text);
		const first = matchingRunningHeader(byPage.get(page + 1), expected);
		const second = matchingRunningHeader(byPage.get(page + 2), expected);
		if (!first || !second || (first.label && second.label && first.label !== second.label))
			return undefined;
		label = first.label ?? second.label;
	}
	if (!label) return undefined;
	title.headingLevel = 1;
	title.text = `${label}: ${title.text}`;
	return header;
}

function isDiagramTable(table: string, shading: boolean): boolean {
	const cells = [...table.matchAll(/<td>([^<>]*)<\/td>/g)].map(match => match[1]?.trim());
	// In a shaded numeric grid the background is part of the data.
	if (shading && cells.length >= 4 && cells.every(cell => /^-?\d+$/.test(cell ?? ''))) return true;
	return (
		cells.length >= 8 &&
		cells.some(cell => /^=\s*-?\d+$/.test(cell ?? '')) &&
		cells.every(cell => /^(?:[01]|=\s*-?\d+)$/.test(cell ?? ''))
	);
}

function readingOrder(blocks: MineruBlock[]): MineruBlock[] {
	// Pictures and listings can jump ahead of their explanations. Only move
	// them past blocks wholly above them and in the same column.
	const ordered = [...blocks];
	for (let index = ordered.length - 2; index >= 0; index--) {
		const image = ordered[index];
		if (!image?.bbox || (image.type !== 'image' && image.type !== 'code')) continue;
		const [left, top, right] = image.bbox;
		if (left >= 0.5 || right <= 0.5) continue;
		for (let pos = index; pos + 1 < ordered.length; pos++) {
			const next = ordered[pos + 1];
			if (!next?.bbox || next.bbox[3] > top) break;
			const centered = next.bbox[0] < 0.5 && next.bbox[2] > 0.5;
			const aligned =
				image.type === 'code' && Math.abs(left - next.bbox[0]) < 0.07 && next.bbox[2] > left;
			if (!centered && !aligned && next.type !== 'header') break;
			ordered[pos] = next;
			ordered[pos + 1] = image;
		}
	}
	return ordered.filter((block, index) => {
		const previous = ordered[index - 1];
		if (block.type !== 'text' || !block.bbox || previous?.type !== 'code' || !previous.bbox)
			return true;
		const [left, top, right, bottom] = block.bbox;
		const [x, y, end, base] = previous.bbox;
		// Some listing labels are also emitted as a second, nested text box.
		return (
			left < x ||
			top < y ||
			right > end ||
			bottom > base ||
			!blockText(previous).trimEnd().endsWith(blockText(block).trim())
		);
	});
}

function preserveMarkedExamples(blocks: MineruBlock[], markedPairs: Set<string>): MineruBlock[] {
	const result: MineruBlock[] = [];
	for (let i = 0; i < blocks.length; i++) {
		const row = blocks[i];
		if (!row) continue;
		const next = blocks[i + 1];
		const following = blocks[i + 2];
		const lead = result.at(-1);
		const underlined = lead?.type === 'text' && /\bunderlin(?:e|ed|ing)\b/i.test(blockText(lead));
		// Disconnected underline marks can occupy the blank gap after two
		// short labeled rows and have no OCR block of their own.
		if (
			row.type === 'text' &&
			next?.type === 'text' &&
			underlined &&
			row.bbox &&
			next.bbox &&
			following?.bbox &&
			[row, next].every(b => /^\w:\s*\w+$/.test(blockText(b).trim())) &&
			Math.abs(row.bbox[0] - next.bbox[0]) < 0.01 &&
			next.bbox[1] >= row.bbox[1] &&
			next.bbox[1] - row.bbox[3] < 0.01 &&
			following.bbox[1] - next.bbox[3] >= 0.02 &&
			following.bbox[1] - next.bbox[3] < 0.07
		) {
			result.push({
				type: 'image',
				content: '',
				bbox: [
					Math.min(row.bbox[0], next.bbox[0]),
					row.bbox[1],
					Math.max(row.bbox[2], next.bbox[2]),
					following.bbox[1] - 0.002,
				],
			});
			i++;
		} else if (
			row.type === 'code' &&
			row.bbox &&
			row.bbox[2] - row.bbox[0] < 0.6 &&
			(underlined || markedPairs.has(blockText(row).trim())) &&
			/^[A-Za-z]:(?: +\d+){3,} *\r?\n[A-Za-z]:(?: +\d+){3,} *$/.test(blockText(row).trim())
		) {
			// An underlined pair may be repeated without its explanatory text.
			markedPairs.add(blockText(row).trim());
			result.push({ type: 'image', content: '', bbox: row.bbox });
		} else result.push(row);
	}
	return result;
}

function unionMeasuredBBox(a: NormalizedBBox, b: NormalizedBBox): NormalizedBBox {
	const x0 = Math.min(a.x, b.x);
	const y0 = Math.min(a.y, b.y);
	const x1 = Math.max(a.x + a.width, b.x + b.width);
	const y1 = Math.max(a.y + a.height, b.y + b.height);
	return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export async function importMineruArchive(
	data: Uint8Array,
	expectedPages: readonly number[],
): Promise<{
	documents: PageDocument[];
	assets: MineruAsset[];
	provenance: CapturedPageProvenance[];
}> {
	const archive = await JSZip.loadAsync(data);
	const manifest = archive.file('middle_json.json');
	if (!manifest) throw new Error('MinerU archive is missing middle_json.json.');
	const raw: unknown = JSON.parse(await manifest.async('string'));
	const { pages } = documentSchema.parse(raw);
	const byPage = new Map(pages.map(page => [page.page_idx + 1, page.blocks]));
	if (pages.length !== expectedPages.length || expectedPages.some(page => !byPage.has(page))) {
		throw new Error('MinerU returned a different page selection than requested.');
	}

	const engineVersion = ENGINE_CAPABILITIES.mineru.defaultEngineVersion;
	const assets: MineruAsset[] = [];
	const documents: PageDocument[] = [];
	const provenance: CapturedPageProvenance[] = [];
	const markedPairs = new Set<string>();
	for (const page of expectedPages) {
		const pageBlocks = byPage.get(page) ?? [];
		const blocks: TextBlock[] = [];
		const blockProv = new Map<
			TextBlock,
			{
				kind: CoverageRegion['kind'];
				bbox: NormalizedBBox;
				bboxMeasured: boolean;
				rawText: string;
			}
		>();
		const frontmatter: PageDocument['frontmatter'] = {
			page,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		};
		let figureIndex = 0;
		const addBlock = (
			kind: BlockKind,
			text: string,
			bbox: NormalizedBBox,
			meta: {
				regionKind: CoverageRegion['kind'];
				bboxMeasured: boolean;
				rawText?: string;
			},
		) => {
			const content =
				kind === 'code' ? text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd() : text.trim();
			if (!content) return;
			const block: TextBlock = {
				kind,
				text: content,
				bbox,
				id: `p${page}-b${blocks.length + 1}`,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			};
			blocks.push(block);
			blockProv.set(block, {
				kind: meta.regionKind,
				bbox,
				bboxMeasured: meta.bboxMeasured && isValidMeasuredBBox(bbox),
				rawText: meta.rawText ?? content,
			});
		};

		const addFigure = async (
			node: MineruBlock,
			bbox: NormalizedBBox,
			bboxMeasured: boolean,
			regionKind: CoverageRegion['kind'] = 'figure',
		) => {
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
			const markdown =
				regionKind === 'equation'
					? rasterizedEquationMarkdown(page, assetPath)
					: `![Figure from page ${page}](${assetPath})`;
			addBlock('paragraph', markdown, bbox, {
				regionKind,
				bboxMeasured,
				rawText: markdown,
			});
		};

		if (page === 1) {
			assets.push({ path: BOOK_COVER_ASSET_PATH, page });
			addBlock('paragraph', BOOK_COVER_MARKDOWN, PAGE_BOUNDS, {
				regionKind: 'figure',
				bboxMeasured: true,
				rawText: BOOK_COVER_MARKDOWN,
			});
		}

		const shading = pageBlocks.some(
			block =>
				block.type === 'text' &&
				/\b(?:gr[ae]y|shaded|highlighted|colou?rs? below)\b/i.test(blockText(block)),
		);
		for (const block of preserveMarkedExamples(readingOrder(pageBlocks), markedPairs)) {
			if (block.type === 'header') continue;
			const hasBlockBox = block.bbox !== undefined;
			const bbox = block.bbox ? toNormalizedBBox(block.bbox) : PAGE_BOUNDS;
			// A few words assigned the entire page are unreliable on blank scans.
			// Preserve the source rather than deleting a possible dedication or title.
			if (
				page !== 1 &&
				pageBlocks.length === 1 &&
				block.type === 'text' &&
				block.bbox &&
				bbox.width > 0.97 &&
				bbox.height > 0.97 &&
				blockText(block).length < 256
			) {
				await addFigure(block, PAGE_BOUNDS, true, 'figure');
				continue;
			}
			if (block.type === 'footer' || block.type === 'page_number') {
				const text = blockText(block).trim();
				if (!text) continue;
				if (block.type === 'footer') {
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
					const hasPartBox = part.bbox !== undefined || hasBlockBox;
					const partBox = part.bbox ? toNormalizedBBox(part.bbox) : bbox;
					if (part.type === 'table_body') {
						const rawTable = blockText(part);
						const table = sanitizeHtmlTable(rawTable);
						if (table && !isDiagramTable(table, shading))
							addBlock('table', restoreNumberedPlaceholders(table), partBox, {
								regionKind: 'table',
								bboxMeasured: hasPartBox,
								rawText: rawTable,
							});
						else await addFigure(part, partBox, hasPartBox, 'figure');
					} else if (
						part.type === 'image_body' ||
						part.type === 'chart_body' ||
						part.type === 'equation' ||
						part.type === 'image' ||
						part.type === 'chart' ||
						part.type === 'table'
					) {
						await addFigure(
							part,
							partBox,
							hasPartBox,
							part.type === 'equation' ? 'equation' : 'figure',
						);
					} else {
						const code = ['code_body', 'algorithm_body', 'code'].includes(part.type);
						const text = blockText(part);
						// The decoder sometimes describes a faint diagram as empty code.
						if (
							code &&
							/^The image contains no discernible text\b.*\bOCR output is an empty string\.?$/i.test(
								text.trim(),
							)
						) {
							await addFigure(part, partBox, hasPartBox, 'figure');
							continue;
						}
						const isCaption = part.type.includes('caption');
						let regionKind: CoverageRegion['kind'] = 'prose';
						if (code) regionKind = 'code';
						else if (isCaption) regionKind = 'caption';
						addBlock(
							code ? 'code' : 'paragraph',
							part.type === 'code_body' ? alignTechnicalExample(text) : text,
							partBox,
							{
								regionKind,
								bboxMeasured: hasPartBox,
								rawText: text,
							},
						);
					}
				}
				continue;
			}

			const heading = ['doc_title', 'paragraph_title'].includes(block.type);
			const text = blockText(block);
			let regionKind: CoverageRegion['kind'] = 'prose';
			if (heading) regionKind = 'heading';
			else if (block.type.includes('caption')) regionKind = 'caption';
			else if (block.type.includes('footnote')) regionKind = 'footnote';
			addBlock(heading ? 'heading' : 'paragraph', text, bbox, {
				regionKind,
				bboxMeasured: hasBlockBox,
				rawText: text,
			});
			const added = blocks.at(-1);
			if (heading && text.trim() && added) {
				let inferred = 2;
				if (block.type === 'doc_title') inferred = 1;
				else if (text.trimEnd().endsWith(':')) inferred = 3;
				const level = block.level;
				added.headingLevel =
					level !== undefined && level >= 1 && level <= 6 && level !== 2 ? level : inferred;
			}
		}

		const firstBeforeCombine = blocks[0];
		const secondBeforeCombine = blocks[1];
		combineChapterHeadings(blocks);
		if (firstBeforeCombine && secondBeforeCombine && blocks[0] === secondBeforeCombine) {
			const p1 = blockProv.get(firstBeforeCombine);
			const p2 = blockProv.get(secondBeforeCombine);
			if (p1 && p2) {
				blockProv.set(secondBeforeCombine, {
					kind: 'heading',
					bbox: p1.bboxMeasured && p2.bboxMeasured ? unionMeasuredBBox(p1.bbox, p2.bbox) : p2.bbox,
					bboxMeasured: p2.bboxMeasured,
					rawText: secondBeforeCombine.text,
				});
			}
		}

		const chapterHeader = restoreChapterNumber(blocks[0], page, byPage);
		if (chapterHeader && blocks[0]) {
			const p0 = blockProv.get(blocks[0]);
			if (p0) {
				const headerBox = chapterHeader.bbox ? toNormalizedBBox(chapterHeader.bbox) : undefined;
				blockProv.set(blocks[0], {
					...p0,
					bbox:
						p0.bboxMeasured && headerBox && isValidMeasuredBBox(headerBox)
							? unionMeasuredBBox(p0.bbox, headerBox)
							: p0.bbox,
					rawText: blocks[0].text,
				});
			}
		}

		const runningHeaders = pageBlocks
			.filter(block => block.type === 'header' && block !== chapterHeader)
			.map(block => blockText(block).trim())
			.filter(Boolean);
		if (runningHeaders.length) frontmatter.runningHeaders = runningHeaders;
		documents.push({ frontmatter, blocks });

		const capturedBlocks: CapturedBlockProvenance[] = blocks.map(block => {
			const meta = blockProv.get(block);
			const bbox = meta?.bbox ?? block.bbox;
			const bboxMeasured = (meta?.bboxMeasured ?? false) && isValidMeasuredBBox(bbox);
			const rawText = meta?.rawText ?? block.text;
			let kind = meta?.kind;
			if (!kind) {
				if (block.kind === 'heading') kind = 'heading';
				else if (block.kind === 'code') kind = 'code';
				else if (block.kind === 'table') kind = 'table';
				else kind = 'prose';
			}
			return {
				blockId: block.id,
				kind,
				bbox,
				bboxMeasured,
				observations: bboxMeasured
					? [
							{
								source: 'mineru',
								version: engineVersion,
								bbox,
								bboxMeasured: true,
								text: rawText,
							},
						]
					: [],
				extractedText: block.text,
			};
		});
		provenance.push({
			page,
			...(frontmatter.printedPage ? { printedLabel: frontmatter.printedPage } : {}),
			blocks: capturedBlocks,
		});
	}

	return { documents, assets, provenance };
}
