import { randomUUID } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { isValidMeasuredBBox } from '../geometry.ts';
import {
	type BookManifest,
	BookManifestSchema,
	type BookStats,
	formatBBox,
	type PageDocument,
	PageFrontmatterSchema,
	parseBBox,
	SourceImageMetadataSchema,
	type TextBlock,
	TextBlockSchema,
} from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { createBookMarkdown } from './book-markdown.ts';

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const FLAGGED_CLOSE_REGEX = /^<!--\s*\/@flagged\s*-->$/;
const SOURCE_IMAGE_CLOSE_REGEX = /^<!--\s*\/@source-image\s*-->$/;
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/m;
const pageMarkdown = createBookMarkdown();

export function pageMarkdownBody(markdown: string): string {
	return FRONTMATTER_REGEX.exec(markdown)?.[2] ?? markdown;
}

export function formatPageFilename(page: number): string {
	return `page-${String(page).padStart(4, '0')}.md`;
}

function escapeAttrValue(value: string): string {
	return value.replaceAll('"', "'").replaceAll('-->', '--');
}

function parseHeading(line: string): { marker: string; text: string } | undefined {
	let cursor = 0;
	while (cursor < line.length && line[cursor] === '#') cursor += 1;
	if (cursor < 1 || cursor > 6) return undefined;
	const markerEnd = cursor;
	while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
	if (cursor === markerEnd || cursor === line.length) return undefined;
	const text = line.slice(cursor);
	return text.includes('\r') || text.includes('\n')
		? undefined
		: { marker: line.slice(0, markerEnd), text };
}

function parseAnnotation(line: string, name: string): string | undefined {
	if (!line.startsWith('<!--')) return undefined;
	let cursor = 4;
	while (cursor < line.length && (line[cursor] ?? '').trim() === '') cursor += 1;
	if (!line.startsWith(name, cursor)) return undefined;
	cursor += name.length;
	const requiredWhitespace = cursor;
	while (cursor < line.length && (line[cursor] ?? '').trim() === '') cursor += 1;
	if (cursor === requiredWhitespace || !line.endsWith('-->')) return undefined;
	const attributes = line.slice(cursor, -3).trim();
	return attributes.includes('>') ? undefined : attributes;
}

function readAnnotationContent(
	lines: readonly string[],
	start: number,
	close: RegExp,
	allowUnclosedAtEnd = false,
): { content: string; nextIndex: number; closed: boolean } {
	const innerLines: string[] = [];
	for (let index = start; index < lines.length; index += 1) {
		const candidate = lines[index] ?? '';
		if (close.test(candidate.trim())) {
			return { content: innerLines.join('\n').trim(), nextIndex: index + 1, closed: true };
		}
		innerLines.push(candidate);
	}
	if (allowUnclosedAtEnd) {
		return { content: innerLines.join('\n').trim(), nextIndex: lines.length, closed: false };
	}
	throw new Error('Markdown annotation is missing its closing marker.');
}

function parseAttributes(attrString: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	let cursor = 0;
	while (cursor < attrString.length) {
		const keyStart = cursor;
		while (cursor < attrString.length) {
			const code = attrString.codePointAt(cursor) ?? 0;
			if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) break;
			cursor += 1;
		}
		if (cursor === keyStart || attrString[cursor] !== '=' || attrString[cursor + 1] !== '"') {
			cursor = keyStart + 1;
			continue;
		}
		const valueEnd = attrString.indexOf('"', cursor + 2);
		if (valueEnd < 0) break;
		attrs[attrString.slice(keyStart, cursor)] = attrString.slice(cursor + 2, valueEnd);
		cursor = valueEnd + 1;
	}
	return attrs;
}

function parseStrictAttributes(attrString: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const allowed = new Set(['id', 'bbox', 'kind', 'reason', 'regions', 'digest']);
	let cursor = 0;
	while (cursor < attrString.length) {
		while ((attrString[cursor] ?? '').trim() === '') cursor += 1;
		if (cursor >= attrString.length) break;
		const keyStart = cursor;
		while (/^[A-Za-z]$/.test(attrString[cursor] ?? '')) cursor += 1;
		const key = attrString.slice(keyStart, cursor);
		if (
			key.length === 0 ||
			!allowed.has(key) ||
			attrString[cursor] !== '=' ||
			attrString[cursor + 1] !== '"'
		) {
			throw new Error('Source-image annotation contains malformed attributes.');
		}
		const valueStart = cursor + 2;
		const valueEnd = attrString.indexOf('"', valueStart);
		if (valueEnd < 0 || key in attrs) {
			throw new Error('Source-image annotation contains malformed attributes.');
		}
		attrs[key] = attrString.slice(valueStart, valueEnd);
		cursor = valueEnd + 1;
		if (cursor < attrString.length && (attrString[cursor] ?? '').trim() !== '') {
			throw new Error('Source-image annotation contains malformed attributes.');
		}
	}
	return attrs;
}

function decodeSourceImageAttribute(value: string, name: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) {
		throw new Error(`Source-image annotation contains invalid ${name} metadata.`);
	}
	const decoded = Buffer.from(value, 'base64url').toString('utf8');
	if (!decoded || Buffer.from(decoded, 'utf8').toString('base64url') !== value) {
		throw new Error(`Source-image annotation contains invalid ${name} metadata.`);
	}
	return decoded;
}

function parseSingleImageMarkdown(markdown: string): { alt: string; source: string } | undefined {
	const tokens = pageMarkdown.parse(markdown, {});
	const inline = tokens[1];
	const child = inline?.children;
	if (
		tokens.length !== 3 ||
		tokens[0]?.type !== 'paragraph_open' ||
		inline?.type !== 'inline' ||
		tokens[2]?.type !== 'paragraph_close' ||
		child?.length !== 1 ||
		child[0]?.type !== 'image'
	) {
		return undefined;
	}
	const source = child[0].attrGet('src');
	return typeof source === 'string' && source ? { alt: child[0].content, source } : undefined;
}

function parseFencedCode(text: string): { marker: string; body: string } | undefined {
	let markerEnd = 0;
	while (text[markerEnd] === '`') markerEnd += 1;
	if (markerEnd < 3) return undefined;
	const marker = text.slice(0, markerEnd);
	const openingNewline = text.indexOf('\n', markerEnd);
	if (openingNewline < 0) return undefined;
	const openingInfo = text.slice(markerEnd, openingNewline);
	if (openingInfo.includes('\r') && !openingInfo.endsWith('\r')) return undefined;
	if (openingInfo.endsWith('\r') && openingInfo.slice(0, -1).includes('\r')) return undefined;
	if (!text.endsWith(marker)) return undefined;
	const closingStart = text.length - marker.length;
	const lineBreak = closingStart - 1;
	if (lineBreak < openingNewline || text[lineBreak] !== '\n') return undefined;
	const bodyEnd = lineBreak > 0 && text[lineBreak - 1] === '\r' ? lineBreak - 1 : lineBreak;
	return { marker, body: text.slice(openingNewline + 1, bodyEnd) };
}

function renderBlockMarkdown(block: TextBlock): string {
	const trimmed = block.text.trim();
	let codeFenceLength = 3;
	if (block.kind === 'code') {
		codeFenceLength = Math.max(
			3,
			...Array.from(block.text.matchAll(/^ {0,3}(`{3,})/gm), match => match[0].trim().length + 1),
		);
	}
	const fence = '`'.repeat(codeFenceLength);
	let content = trimmed;
	if (block.kind === 'heading') content = `${'#'.repeat(block.headingLevel ?? 1)} ${trimmed}`;
	else if (block.kind === 'code') content = `${fence}\n${block.text.trimEnd()}\n${fence}`;
	if (block.sourceImage) {
		if (block.kind !== 'paragraph' || !parseSingleImageMarkdown(trimmed)) {
			throw new Error('Source-image blocks must contain one valid image Markdown link.');
		}
		const header = [
			'<!-- @source-image',
			`id="${escapeAttrValue(block.id)}"`,
			`bbox="${formatBBox(block.bbox)}"`,
			`kind="${Buffer.from(block.sourceImage.kind, 'utf8').toString('base64url')}"`,
			`reason="${Buffer.from(block.sourceImage.reason, 'utf8').toString('base64url')}"`,
			...(block.sourceImage.regionIds
				? [
						`regions="${Buffer.from(JSON.stringify(block.sourceImage.regionIds), 'utf8').toString('base64url')}"`,
					]
				: []),
			...(block.sourceImage.assetSha256 ? [`digest="${block.sourceImage.assetSha256}"`] : []),
			'-->',
		].join(' ');
		return `${header}\n${content}\n<!-- /@source-image -->`;
	}
	if (!block.confidence.flagged) {
		return content;
	}

	const reasons = escapeAttrValue(block.confidence.reasons.join(';'));
	const header = [
		'<!-- @flagged',
		`id="${escapeAttrValue(block.id)}"`,
		`score="${block.confidence.composite.toFixed(2)}"`,
		`ocr="${block.confidence.ocr.toFixed(2)}"`,
		`dict="${block.confidence.dictionary.toFixed(2)}"`,
		`garble="${block.confidence.garble.toFixed(2)}"`,
		`reasons="${reasons}"`,
		`bbox="${formatBBox(block.bbox)}"`,
		...(block.glmOcrSuggestion
			? [`glm="${Buffer.from(block.glmOcrSuggestion, 'utf8').toString('base64url')}"`]
			: []),
		'-->',
	].join(' ');

	return `${header}\n${content}\n<!-- /@flagged -->`;
}

export function serializePageDocument(doc: PageDocument): string {
	const yamlFrontmatter = stringifyYaml(doc.frontmatter).trimEnd();
	const bodyBlocks = doc.blocks.map(renderBlockMarkdown).join('\n\n');
	return bodyBlocks
		? `---\n${yamlFrontmatter}\n---\n\n${bodyBlocks}\n`
		: `---\n${yamlFrontmatter}\n---\n`;
}

function parseTextContentToBlock(
	rawContent: string,
	fallbackId: string,
	attrs?: Record<string, string>,
): TextBlock {
	const trimmed = rawContent.trim();
	const codeMatch = parseFencedCode(trimmed);
	const isCode = codeMatch !== undefined;
	const isTable = !isCode && isMarkdownTable(trimmed);
	const heading = !isCode && !isTable ? parseHeading(trimmed) : undefined;
	let kind: TextBlock['kind'] = 'paragraph';
	if (isCode) kind = 'code';
	else if (isTable) kind = 'table';
	else if (heading) kind = 'heading';
	let text = trimmed;
	if (codeMatch) text = codeMatch.body;
	else if (heading) text = heading.text.trim();
	const headingInfo = heading ? { headingLevel: heading.marker.length } : {};

	if (!attrs) {
		return {
			id: fallbackId,
			kind,
			...headingInfo,
			text,
			bbox: { x: 0, y: 0, width: 1, height: 0.05 },
			confidence: {
				composite: 1,
				ocr: 1,
				dictionary: 1,
				garble: 1,
				flagged: false,
				reasons: [],
			},
		};
	}

	const score = Number.parseFloat(attrs.score ?? '0.5');
	const ocr = Number.parseFloat(attrs.ocr ?? String(score));
	const dict = Number.parseFloat(attrs.dict ?? String(score));
	const garble = Number.parseFloat(attrs.garble ?? '1');
	const reasons = (attrs.reasons ?? '')
		.split(/[;,]/)
		.map(s => s.trim())
		.filter(Boolean);
	const bbox = attrs.bbox ? parseBBox(attrs.bbox) : { x: 0, y: 0, width: 1, height: 0.05 };

	return {
		id: attrs.id || fallbackId,
		kind,
		...headingInfo,
		text,
		bbox,
		...(attrs.glm
			? { glmOcrSuggestion: Buffer.from(attrs.glm, 'base64url').toString('utf8') }
			: {}),
		confidence: {
			composite: Number.isNaN(score) ? 0.5 : score,
			ocr: Number.isNaN(ocr) ? 0.5 : ocr,
			dictionary: Number.isNaN(dict) ? 0.5 : dict,
			garble: Number.isNaN(garble) ? 1 : garble,
			flagged: true,
			reasons,
		},
	};
}

function parseSourceImageBlock(
	rawContent: string,
	fallbackId: string,
	attrs: Record<string, string>,
): TextBlock {
	if (!attrs.id || !attrs.bbox || !attrs.kind || !attrs.reason) {
		throw new Error('Source-image annotation is missing id, bounds, kind, or reason metadata.');
	}
	const image = parseSingleImageMarkdown(rawContent.trim());
	if (!image) {
		throw new Error('Source-image annotation body must contain one valid image Markdown link.');
	}
	const sourceKind = decodeSourceImageAttribute(attrs.kind, 'kind');
	const fallbackReason = decodeSourceImageAttribute(attrs.reason, 'reason');
	if (!sourceKind || !fallbackReason) {
		throw new Error('Source-image annotation contains invalid kind or reason metadata.');
	}
	let regionIds: string[] | undefined;
	if (attrs.regions) {
		const decoded: unknown = JSON.parse(
			decodeSourceImageAttribute(attrs.regions, 'covered region'),
		);
		const parsed = SourceImageMetadataSchema.shape.regionIds.safeParse(decoded);
		if (!parsed.success) {
			throw new Error('Source-image annotation contains invalid covered region metadata.');
		}
		regionIds = parsed.data;
	}
	const base = parseTextContentToBlock(rawContent, fallbackId);
	const bbox = parseBBox(attrs.bbox);
	if (!isValidMeasuredBBox(bbox)) {
		throw new Error('Source-image annotation contains invalid measured bounds.');
	}
	return TextBlockSchema.parse({
		...base,
		kind: 'paragraph',
		id: attrs.id,
		bbox,
		sourceImage: {
			kind: sourceKind,
			reason: fallbackReason,
			...(regionIds ? { regionIds } : {}),
			...(attrs.digest !== undefined ? { assetSha256: attrs.digest } : {}),
		},
	});
}

function malformedSourceImageBlock(
	rawContent: string,
	fallbackId: string,
	attrs: Record<string, string>,
	error: unknown,
): TextBlock {
	const base = parseTextContentToBlock(
		rawContent || '[Malformed source-image annotation: missing content]',
		fallbackId,
	);
	let bbox = base.bbox;
	try {
		if (attrs.bbox) bbox = parseBBox(attrs.bbox);
	} catch {
		// Keep the parser placeholder when malformed metadata also invalidates the bounds.
	}
	const detail = error instanceof Error ? error.message : String(error);
	return {
		...base,
		...(attrs.id ? { id: attrs.id } : {}),
		kind: 'paragraph',
		bbox,
		confidence: {
			composite: 0,
			ocr: 0,
			dictionary: 0,
			garble: 0,
			flagged: true,
			reasons: [`malformed-source-image:${detail}`],
		},
	};
}

function isMarkdownTable(markdown: string): boolean {
	if (/^<table>[\s\S]*<\/table>$/.test(markdown)) return true;
	const lines = markdown.split(/\r?\n/).map(line => line.trim());
	return (
		lines.length >= 2 &&
		/^\|.*\|$/.test(lines[0] ?? '') &&
		/^\|(?:\s*:?-{3,}:?\s*\|)+$/.test(lines[1] ?? '')
	);
}

export function parsePageDocument(markdown: string): PageDocument {
	const fmMatch = FRONTMATTER_REGEX.exec(markdown);
	if (!fmMatch?.[1]) {
		throw new Error('Markdown file is missing valid YAML frontmatter');
	}

	const rawYaml: unknown = parseYaml(fmMatch[1]);
	const frontmatter = PageFrontmatterSchema.parse(rawYaml);
	const body = (fmMatch[2] ?? '').trim();

	if (!body) {
		return { frontmatter, blocks: [] };
	}

	const lines = body.split(/\r?\n/);
	const blocks: TextBlock[] = [];
	const listEnds = new Map<number, number>();
	if (LIST_MARKER.test(body)) {
		for (const token of pageMarkdown.parse(body, {})) {
			if (
				token.level === 0 &&
				token.map &&
				(token.type === 'bullet_list_open' || token.type === 'ordered_list_open')
			) {
				listEnds.set(token.map[0], token.map[1]);
			}
		}
	}

	let index = 0;
	let blockCounter = 1;

	while (index < lines.length) {
		const currentLine = lines[index]?.trim() ?? '';
		if (!currentLine) {
			index += 1;
			continue;
		}

		const flaggedOpen = parseAnnotation(currentLine, '@flagged');
		if (flaggedOpen !== undefined) {
			const attrs = parseAttributes(flaggedOpen);
			const annotated = readAnnotationContent(lines, index + 1, FLAGGED_CLOSE_REGEX, true);
			index = annotated.nextIndex;
			const { content } = annotated;
			if (content) {
				blocks.push(
					parseTextContentToBlock(content, `p${frontmatter.page}-b${blockCounter}`, attrs),
				);
				blockCounter += 1;
			}
			continue;
		}

		const sourceImageOpen = parseAnnotation(currentLine, '@source-image');
		if (sourceImageOpen !== undefined) {
			let attrs = parseAttributes(sourceImageOpen);
			let metadataError: unknown;
			try {
				attrs = parseStrictAttributes(sourceImageOpen);
			} catch (error) {
				metadataError = error;
			}
			const annotated = readAnnotationContent(lines, index + 1, SOURCE_IMAGE_CLOSE_REGEX, true);
			index = annotated.nextIndex;
			const { content } = annotated;
			try {
				if (metadataError) throw metadataError;
				if (!annotated.closed) {
					throw new Error('Source-image annotation is missing its closing marker.');
				}
				blocks.push(parseSourceImageBlock(content, `p${frontmatter.page}-b${blockCounter}`, attrs));
			} catch (error) {
				blocks.push(
					malformedSourceImageBlock(content, `p${frontmatter.page}-b${blockCounter}`, attrs, error),
				);
			}
			blockCounter += 1;
			continue;
		}

		const codeFence = /^(`{3,})/.exec(currentLine);
		if (codeFence?.[1]) {
			const codeLines = [lines[index] ?? ''];
			index += 1;
			while (index < lines.length) {
				const candidate = lines[index] ?? '';
				codeLines.push(candidate);
				index += 1;
				if (candidate.trim() === codeFence[1]) {
					break;
				}
			}
			blocks.push(
				parseTextContentToBlock(codeLines.join('\n'), `p${frontmatter.page}-b${blockCounter}`),
			);
			blockCounter += 1;
			continue;
		}

		if (currentLine.startsWith('<table>')) {
			const end = lines.findIndex(
				(line, lineIndex) => lineIndex >= index && line.trimEnd().endsWith('</table>'),
			);
			if (end >= index) {
				const table = lines.slice(index, end + 1).join('\n');
				blocks.push(parseTextContentToBlock(table, `p${frontmatter.page}-b${blockCounter}`));
				index = end + 1;
				blockCounter += 1;
				continue;
			}
		}

		if (parseHeading(currentLine)) {
			blocks.push(parseTextContentToBlock(currentLine, `p${frontmatter.page}-b${blockCounter}`));
			blockCounter += 1;
			index += 1;
			continue;
		}

		const listEnd = listEnds.get(index);
		if (listEnd !== undefined) {
			const list = lines.slice(index, listEnd).join('\n');
			blocks.push(parseTextContentToBlock(list, `p${frontmatter.page}-b${blockCounter}`));
			blockCounter += 1;
			index = listEnd;
			continue;
		}

		const paraLines: string[] = [];
		while (index < lines.length) {
			const line = lines[index] ?? '';
			const trimmed = line.trim();
			if (
				!trimmed ||
				listEnds.has(index) ||
				parseAnnotation(trimmed, '@flagged') !== undefined ||
				parseAnnotation(trimmed, '@source-image') !== undefined ||
				parseHeading(trimmed)
			) {
				break;
			}
			paraLines.push(line);
			index += 1;
		}
		const content = paraLines.join('\n').trim();
		if (content) {
			blocks.push(parseTextContentToBlock(content, `p${frontmatter.page}-b${blockCounter}`));
			blockCounter += 1;
		}
	}

	return {
		frontmatter: {
			...frontmatter,
			flaggedBlocks: blocks.filter(b => b.confidence.flagged).length,
		},
		blocks,
	};
}

export function writePageFile(bookDir: string, doc: PageDocument): string {
	const pagesDir = resolveWorkspacePath(bookDir, 'pages');
	mkdirSync(pagesDir, { recursive: true });
	const filePath = resolveWorkspacePath(pagesDir, formatPageFilename(doc.frontmatter.page));
	const tempPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
	try {
		writeFileSync(tempPath, serializePageDocument(doc), 'utf8');
		renameSync(tempPath, filePath);
	} catch (error) {
		rmSync(tempPath, { force: true });
		throw error;
	}
	return filePath;
}

export function readPageFile(bookDir: string, page: number): PageDocument {
	const filePath = resolveWorkspacePath(bookDir, 'pages', formatPageFilename(page));
	const raw = readFileSync(filePath, 'utf8');
	return parsePageDocument(raw);
}

export function loadAllPageDocuments(
	bookDir: string,
	capturedMarkdown?: ReadonlyMap<string, string>,
): PageDocument[] {
	const pagesDir = resolveWorkspacePath(bookDir, 'pages');
	const files = new Set(existsSync(pagesDir) ? readdirSync(pagesDir) : []);
	for (const path of capturedMarkdown?.keys() ?? []) {
		if (dirname(path) === pagesDir) files.add(basename(path));
	}
	const pageFiles = [...files]
		.filter(f => /^page-\d+\.md$/.test(f))
		.sort((a, b) => a.localeCompare(b));

	return pageFiles.map(file => {
		const path = resolveWorkspacePath(pagesDir, file);
		const raw = capturedMarkdown?.get(path) ?? readFileSync(path, 'utf8');
		return parsePageDocument(raw);
	});
}

export function computeBookStats(docs: readonly PageDocument[]): BookStats {
	let cleanPages = 0;
	let flaggedPages = 0;
	let reviewedPages = 0;
	let totalFlaggedBlocks = 0;

	for (const doc of docs) {
		const flaggedCount = doc.blocks.filter(b => b.confidence.flagged).length;
		totalFlaggedBlocks += flaggedCount;
		if (doc.frontmatter.status === 'reviewed' || doc.frontmatter.status === 'llm-fixed') {
			reviewedPages += 1;
		} else if (doc.frontmatter.status === 'needs-review' || flaggedCount > 0) {
			flaggedPages += 1;
		} else {
			cleanPages += 1;
		}
	}

	return {
		cleanPages,
		flaggedPages,
		reviewedPages,
		totalFlaggedBlocks,
	};
}

export function writeBookManifest(bookDir: string, manifest: BookManifest): string {
	const manifestPath = resolveWorkspacePath(bookDir, 'book.json');
	mkdirSync(dirname(manifestPath), { recursive: true });
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf8');
	return manifestPath;
}

export function readBookManifest(bookDir: string): BookManifest {
	const manifestPath = resolveWorkspacePath(bookDir, 'book.json');
	const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
	return BookManifestSchema.parse(raw);
}

export function syncManifestStats(bookDir: string): BookManifest {
	const manifest = readBookManifest(bookDir);
	const docs = loadAllPageDocuments(bookDir);
	const updated: BookManifest = {
		...manifest,
		scannedPages: docs.map(d => d.frontmatter.page),
		updatedAt: new Date().toISOString(),
		stats: computeBookStats(docs),
	};
	writeBookManifest(bookDir, updated);
	return updated;
}
