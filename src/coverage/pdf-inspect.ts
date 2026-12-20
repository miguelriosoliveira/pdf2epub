import { inflateSync } from 'node:zlib';
import type { NormalizedBBox } from '../types/domain.ts';

export type Matrix = readonly [number, number, number, number, number, number];
export type PdfRotation = 0 | 90 | 180 | 270;

export type NativeTextRun = {
	text: string;
	bbox: NormalizedBBox;
	pointBBox: { x: number; y: number; width: number; height: number };
	fontSize: number;
	fontName: string;
	isMonospace: boolean;
	leadingSpaces: number;
	baselineY: number;
};

export type NativeStroke = {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	lineWidth: number;
	bbox: NormalizedBBox;
	orientation: 'horizontal' | 'vertical' | 'diagonal';
};

export type NativeRect = {
	bbox: NormalizedBBox;
	pointBBox: { x: number; y: number; width: number; height: number };
	stroked: boolean;
	filled: boolean;
	lineWidth: number;
};

export type EmbeddedImage = {
	name: string;
	width: number;
	height: number;
	bbox: NormalizedBBox;
	/** 8-bit grayscale pixels (0 = black, 255 = white), length === width * height. */
	pixels: Uint8Array;
	/** Decoded source plus retained grayscale output at peak. */
	peakBufferBytes: number;
};

export type UndecodedImagePlacement = {
	name: string;
	bbox: NormalizedBBox;
	reason: string;
};

export type RawPdfPage = {
	page: number;
	widthPt: number;
	heightPt: number;
	rotation: PdfRotation;
	visibleTexts: NativeTextRun[];
	invisibleTextCount: number;
	strokes: NativeStroke[];
	rectangles: NativeRect[];
	images: EmbeddedImage[];
	undecodedImages: UndecodedImagePlacement[];
};

type PdfObjectMap = Map<number, string>;

type PageRef = {
	objectId: number;
	mediaBox: readonly [number, number, number, number];
	cropBox: readonly [number, number, number, number] | undefined;
	rotate: PdfRotation;
	resources: string;
};

export type ParsedPdfDocument = {
	objects: PdfObjectMap;
	pages: PageRef[];
};

type GraphicsState = {
	ctm: Matrix;
	fontSize: number;
	fontRef: string;
	textRenderMode: number;
	leading: number;
	lineWidth: number;
	fillGray: number;
	strokeGray: number;
};

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
	return [
		a[0] * b[0] + a[2] * b[1],
		a[1] * b[0] + a[3] * b[1],
		a[0] * b[2] + a[2] * b[3],
		a[1] * b[2] + a[3] * b[3],
		a[0] * b[4] + a[2] * b[5] + a[4],
		a[1] * b[4] + a[3] * b[5] + a[5],
	];
}

function applyMatrix(m: Matrix, x: number, y: number): { x: number; y: number } {
	return {
		x: m[0] * x + m[2] * y + m[4],
		y: m[1] * x + m[3] * y + m[5],
	};
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function normalizeRotation(raw: number): PdfRotation {
	const normalized = (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
	if (normalized === 90 || normalized === 180 || normalized === 270) return normalized;
	return 0;
}

/**
 * Map a PDF user-space point (origin bottom-left of visible CropBox/MediaBox)
 * into visible-page top-left point coordinates after applying clockwise `/Rotate`
 * per ISO 32000-1.
 */
function toVisiblePoint(
	x: number,
	y: number,
	box: readonly [number, number, number, number],
	rotation: PdfRotation,
): { x: number; y: number; pageWidth: number; pageHeight: number } {
	const [bx0, by0, bx1, by1] = box;
	const w = bx1 - bx0;
	const h = by1 - by0;
	const ux = x - bx0;
	const uy = y - by0;
	switch (rotation) {
		case 0:
			return { x: ux, y: h - uy, pageWidth: w, pageHeight: h };
		case 90:
			return { x: uy, y: ux, pageWidth: h, pageHeight: w };
		case 180:
			return { x: w - ux, y: uy, pageWidth: w, pageHeight: h };
		case 270:
			return { x: h - uy, y: w - ux, pageWidth: h, pageHeight: w };
	}
}

function rotateGrayscaleClockwise(
	pixels: Uint8Array,
	width: number,
	height: number,
	rotation: 0 | 90 | 180 | 270,
): { width: number; height: number; pixels: Uint8Array } {
	if (rotation === 0) return { width, height, pixels };
	if (rotation === 180) {
		const out = new Uint8Array(width * height);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				out[(height - 1 - y) * width + (width - 1 - x)] = pixels[y * width + x] ?? 255;
			}
		}
		return { width, height, pixels: out };
	}
	const outW = height;
	const outH = width;
	const out = new Uint8Array(outW * outH);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const val = pixels[y * width + x] ?? 255;
			if (rotation === 90) {
				out[x * outW + (height - 1 - y)] = val;
			} else {
				out[(width - 1 - x) * outW + y] = val;
			}
		}
	}
	return { width: outW, height: outH, pixels: out };
}

function toNormalizedBBox(
	points: readonly { x: number; y: number }[],
	pageWidth: number,
	pageHeight: number,
): { bbox: NormalizedBBox; pointBBox: { x: number; y: number; width: number; height: number } } {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const pt of points) {
		if (pt.x < minX) minX = pt.x;
		if (pt.y < minY) minY = pt.y;
		if (pt.x > maxX) maxX = pt.x;
		if (pt.y > maxY) maxY = pt.y;
	}
	const cx0 = Math.max(0, Math.min(pageWidth, minX));
	const cy0 = Math.max(0, Math.min(pageHeight, minY));
	const cx1 = Math.max(cx0, Math.min(pageWidth, maxX));
	const cy1 = Math.max(cy0, Math.min(pageHeight, maxY));
	const pw = Math.max(1e-4, cx1 - cx0);
	const ph = Math.max(1e-4, cy1 - cy0);
	const x = clamp01(cx0 / pageWidth);
	const y = clamp01(cy0 / pageHeight);
	const width = Math.min(1 - x, Math.max(1e-6, pw / pageWidth));
	const height = Math.min(1 - y, Math.max(1e-6, ph / pageHeight));
	return {
		bbox: { x, y, width, height },
		pointBBox: { x: cx0, y: cy0, width: pw, height: ph },
	};
}

function parsePdfObjects(pdf: Buffer): { objects: PdfObjectMap; rootId: number } {
	const raw = pdf.toString('latin1');
	if (!raw.startsWith('%PDF-')) {
		throw new Error('Invalid PDF header');
	}
	const objects: PdfObjectMap = new Map();
	let searchFrom = 0;
	while (searchFrom < raw.length) {
		const header = nextPdfObjectHeader(raw, searchFrom);
		if (!header) break;
		const { id, bodyStart } = header;
		const endIdx = raw.indexOf('endobj', bodyStart);
		if (endIdx === -1) break;
		objects.set(id, raw.slice(bodyStart, endIdx).trim());
		searchFrom = endIdx + 'endobj'.length;
	}
	const rootMatch = /\/Root\s+(\d+)\s+\d+\s+R/.exec(raw);
	if (!rootMatch?.[1]) {
		throw new Error('Missing PDF /Root catalog reference');
	}
	return { objects, rootId: Number.parseInt(rootMatch[1], 10) };
}

function isPdfWhitespace(ch: string): boolean {
	return ch === '\0' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r' || ch === ' ';
}

export function nextPdfObjectHeader(
	raw: string,
	from: number,
): { id: number; bodyStart: number; end: number } | undefined {
	let cursor = from;
	while (cursor < raw.length) {
		cursor = skipToPdfDigit(raw, cursor);
		const objectStart = cursor;
		const header = parsePdfObjectHeaderAt(raw, objectStart);
		if (header) return header;
		cursor = objectStart + 1;
	}
	return undefined;
}

function parsePdfObjectHeaderAt(
	raw: string,
	objectStart: number,
): { id: number; bodyStart: number; end: number } | undefined {
	if (objectStart > 0 && !isPdfWhitespace(raw[objectStart - 1] ?? '')) return undefined;

	const idEnd = skipPdfDigits(raw, objectStart);
	const generationStart = skipPdfWhitespace(raw, idEnd);
	if (idEnd === objectStart || generationStart === idEnd) return undefined;

	const generationEnd = skipPdfDigits(raw, generationStart);
	const keywordStart = skipPdfWhitespace(raw, generationEnd);
	if (generationEnd === generationStart || keywordStart === generationEnd) return undefined;
	if (!raw.startsWith('obj', keywordStart) || /\w/.test(raw[keywordStart + 3] ?? ''))
		return undefined;

	const end = keywordStart + 3;
	return { id: Number.parseInt(raw.slice(objectStart, idEnd), 10), bodyStart: end, end };
}

function isPdfDigit(ch: string): boolean {
	return ch >= '0' && ch <= '9';
}

function skipToPdfDigit(text: string, from: number): number {
	let cursor = from;
	while (cursor < text.length && !isPdfDigit(text[cursor] ?? '')) cursor++;
	return cursor;
}

function skipPdfDigits(text: string, from: number): number {
	let cursor = from;
	while (cursor < text.length && isPdfDigit(text[cursor] ?? '')) cursor++;
	return cursor;
}

function skipPdfWhitespace(text: string, from: number): number {
	let cursor = from;
	while (cursor < text.length && isPdfWhitespace(text[cursor] ?? '')) cursor++;
	return cursor;
}

function extractPdfIndirectReferences(text: string): number[] {
	const references: number[] = [];
	let cursor = 0;
	while (cursor < text.length) {
		const objectStart = skipToPdfDigit(text, cursor);
		if (objectStart >= text.length) break;
		const objectEnd = skipPdfDigits(text, objectStart);
		const generationStart = skipPdfWhitespace(text, objectEnd);
		const generationEnd = skipPdfDigits(text, generationStart);
		const refStart = skipPdfWhitespace(text, generationEnd);
		const isReference =
			generationStart > objectEnd &&
			generationEnd > generationStart &&
			refStart > generationEnd &&
			text[refStart] === 'R';
		if (isReference) {
			references.push(Number.parseInt(text.slice(objectStart, objectEnd), 10));
			cursor = refStart + 1;
		} else {
			cursor = objectStart + 1;
		}
	}
	return references;
}

function parseNumberBox(
	dict: string,
	key: string,
): readonly [number, number, number, number] | undefined {
	const value = extractArrayBlock(dict, key);
	if (!value) return undefined;
	const nums = value.trim().split(/\s+/).map(Number);
	if (nums.length !== 4 || nums.some(n => !Number.isFinite(n))) return undefined;
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function findPdfName(text: string, key: string): number {
	const marker = `/${key}`;
	let from = 0;
	while (from < text.length) {
		const index = text.indexOf(marker, from);
		if (index === -1) return -1;
		const next = text[index + marker.length] ?? '';
		if (!next || isPdfWhitespace(next) || /[()<>[\]{}/%]/.test(next)) return index;
		from = index + marker.length;
	}
	return -1;
}

function extractArrayBlock(text: string, key: string): string | undefined {
	const marker = `/${key}`;
	const index = findPdfName(text, key);
	if (index === -1) return undefined;
	const afterKey = text.slice(index + marker.length).trimStart();
	if (!afterKey.startsWith('[')) return undefined;
	let depth = 0;
	for (let cursor = 0; cursor < afterKey.length; cursor++) {
		const ch = afterKey[cursor];
		if (ch === '%') {
			while (cursor < afterKey.length && afterKey[cursor] !== '\r' && afterKey[cursor] !== '\n')
				cursor++;
		} else if (ch === '[') depth++;
		else if (ch === ']') {
			depth--;
			if (depth === 0) return afterKey.slice(1, cursor);
		}
	}
	return undefined;
}

function extractDictionaryBlock(text: string, key: string): string | undefined {
	const marker = `/${key}`;
	const idx = findPdfName(text, key);
	if (idx === -1) return undefined;
	const afterKey = text.slice(idx + marker.length).trimStart();
	const refMatch = /^(\d+)\s+\d+\s+R/.exec(afterKey);
	if (refMatch) return refMatch[0];
	if (!afterKey.startsWith('<<')) return undefined;
	let depth = 0;
	for (let i = 0; i < afterKey.length - 1; i++) {
		if (afterKey[i] === '<' && afterKey[i + 1] === '<') {
			depth++;
			i++;
		} else if (afterKey[i] === '>' && afterKey[i + 1] === '>') {
			depth--;
			i++;
			if (depth === 0) return afterKey.slice(0, i + 1);
		}
	}
	return undefined;
}

function resolveMaybeRef(value: string | undefined, objects: PdfObjectMap): string {
	if (!value) return '';
	const ref = /^(\d+)\s+\d+\s+R$/.exec(value.trim());
	if (ref?.[1]) {
		return objects.get(Number.parseInt(ref[1], 10)) ?? '';
	}
	return value;
}

function collectPages(objects: PdfObjectMap, rootId: number): PageRef[] {
	const catalog = objects.get(rootId);
	if (!catalog) throw new Error(`Missing PDF catalog object ${rootId}`);
	const pagesRef = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog);
	if (!pagesRef?.[1]) throw new Error('Missing /Pages reference in PDF catalog');

	const pages: PageRef[] = [];
	const visited = new Set<number>();

	function walk(
		id: number,
		inheritedMediaBox: readonly [number, number, number, number] | undefined,
		inheritedCropBox: readonly [number, number, number, number] | undefined,
		inheritedRotate: 0 | 90 | 180 | 270,
		inheritedResources: string,
	): void {
		if (visited.has(id)) return;
		visited.add(id);
		const body = objects.get(id);
		if (!body) throw new Error(`Missing PDF page tree object ${id}`);

		const mediaBox = parseNumberBox(body, 'MediaBox') ?? inheritedMediaBox;
		const cropBox = parseNumberBox(body, 'CropBox') ?? inheritedCropBox;
		const rotateMatch = /\/Rotate\s+(-?\d+)/.exec(body);
		const rotate = rotateMatch?.[1]
			? normalizeRotation(Number.parseInt(rotateMatch[1], 10))
			: inheritedRotate;
		const ownResources = resolveMaybeRef(extractDictionaryBlock(body, 'Resources'), objects);
		const resources = ownResources || inheritedResources;

		const isPagesNode = /\/Type\s*\/Pages\b/.test(body);
		if (isPagesNode) {
			const kids = extractArrayBlock(body, 'Kids');
			if (!kids) return;
			for (const kidId of extractPdfIndirectReferences(kids)) {
				walk(kidId, mediaBox, cropBox, rotate, resources);
			}
			return;
		}
		if (/\/Type\s*\/Page\b/.test(body)) {
			if (!mediaBox) throw new Error(`PDF page object ${id} is missing /MediaBox`);
			pages.push({ objectId: id, mediaBox, cropBox, rotate, resources });
		}
	}

	walk(Number.parseInt(pagesRef[1], 10), undefined, undefined, 0, '');
	return pages;
}

function decodeStreamBody(objectBody: string): Buffer {
	const streamIdx = objectBody.indexOf('stream');
	if (streamIdx === -1) throw new Error('Expected stream in PDF object');
	let dataStart = streamIdx + 6;
	if (objectBody[dataStart] === '\r' && objectBody[dataStart + 1] === '\n') dataStart += 2;
	else if (objectBody[dataStart] === '\n' || objectBody[dataStart] === '\r') dataStart += 1;

	const header = objectBody.slice(0, streamIdx);
	const endStreamIdx = objectBody.lastIndexOf('endstream');
	if (endStreamIdx === -1 || endStreamIdx < dataStart) {
		throw new Error('Malformed PDF stream: missing endstream');
	}
	let dataEnd = endStreamIdx;
	if (objectBody[dataEnd - 1] === '\n') dataEnd--;
	if (objectBody[dataEnd - 1] === '\r') dataEnd--;

	const lengthMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(header);
	const explicitLen = lengthMatch?.[1] ? Number.parseInt(lengthMatch[1], 10) : undefined;
	const rawSlice =
		explicitLen !== undefined && dataStart + explicitLen <= endStreamIdx
			? objectBody.slice(dataStart, dataStart + explicitLen)
			: objectBody.slice(dataStart, dataEnd);
	const rawBuf = Buffer.from(rawSlice, 'latin1');

	if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(header)) {
		return inflateSync(rawBuf);
	}
	return rawBuf;
}

function decodePdfEscape(raw: string, index: number): { text: string; nextIndex: number } {
	const next = raw[index];
	if (next === undefined) return { text: '', nextIndex: raw.length };
	switch (next) {
		case 'n':
			return { text: '\n', nextIndex: index + 1 };
		case 'r':
			return { text: '\r', nextIndex: index + 1 };
		case 't':
			return { text: '\t', nextIndex: index + 1 };
		case 'b':
			return { text: '\b', nextIndex: index + 1 };
		case 'f':
			return { text: '\f', nextIndex: index + 1 };
		case '(':
		case ')':
		case '\\':
			return { text: next, nextIndex: index + 1 };
		case '\r':
			return { text: '', nextIndex: raw[index + 1] === '\n' ? index + 2 : index + 1 };
		case '\n':
			return { text: '', nextIndex: index + 1 };
		default: {
			if (!/[0-7]/.test(next)) return { text: next, nextIndex: index + 1 };
			let end = index + 1;
			while (end < index + 3 && /[0-7]/.test(raw[end] ?? '')) end++;
			return {
				text: String.fromCodePoint(Number.parseInt(raw.slice(index, end), 8)),
				nextIndex: end,
			};
		}
	}
}

export function decodePdfLiteralString(raw: string): string {
	let out = '';
	let cursor = 0;
	while (cursor < raw.length) {
		const ch = raw[cursor];
		if (ch !== '\\') {
			out += ch ?? '';
			cursor++;
			continue;
		}
		const decoded = decodePdfEscape(raw, cursor + 1);
		out += decoded.text;
		cursor = decoded.nextIndex;
	}
	return out;
}

export function decodePdfHexString(hex: string): string {
	const padded = hex.length % 2 === 1 ? `${hex}0` : hex;
	let decoded = '';
	for (let offset = 0; offset < padded.length; offset += 2) {
		decoded += String.fromCodePoint(Number.parseInt(padded.slice(offset, offset + 2), 16));
	}
	return decoded;
}

type Token =
	| { type: 'number'; value: number }
	| { type: 'name'; value: string }
	| { type: 'string'; value: string }
	| { type: 'array'; items: Token[] }
	| { type: 'operator'; value: string };

function isPdfNumber(raw: string): boolean {
	let value = raw;
	if (value.startsWith('+') || value.startsWith('-')) value = value.slice(1);
	if (!value) return false;
	const parts = value.split('.');
	if (parts.length > 2) return false;
	if (parts.length === 2) {
		const [integer, fraction] = parts;
		const left = integer ?? '';
		const right = fraction ?? '';
		return (left.length > 0 || right.length > 0) && /^\d*$/.test(left) && /^\d*$/.test(right);
	}
	return /^\d+$/.test(value);
}

function tokenizeContentStream(stream: string): Token[] {
	const tokens: Token[] = [];
	const len = stream.length;
	let i = 0;

	function skipWhitespaceAndComments(): void {
		while (i < len) {
			const ch = stream[i] ?? '';
			if (ch === '%') {
				while (i < len && stream[i] !== '\n' && stream[i] !== '\r') i++;
			} else if (/\s/.test(ch)) {
				i++;
			} else {
				break;
			}
		}
	}

	function readToken(): Token | undefined {
		skipWhitespaceAndComments();
		if (i >= len) return undefined;
		const ch = stream[i] ?? '';

		if (ch === '(') {
			i++;
			let depth = 1;
			let buf = '';
			while (i < len && depth > 0) {
				const c = stream[i] ?? '';
				if (c === '\\') {
					buf += c + (stream[i + 1] ?? '');
					i += 2;
					continue;
				}
				if (c === '(') depth++;
				else if (c === ')') {
					depth--;
					if (depth === 0) {
						i++;
						break;
					}
				}
				buf += c;
				i++;
			}
			return { type: 'string', value: decodePdfLiteralString(buf) };
		}

		if (ch === '<' && stream[i + 1] !== '<') {
			i++;
			let hex = '';
			while (i < len && stream[i] !== '>') {
				const c = stream[i] ?? '';
				if (!/\s/.test(c)) hex += c;
				i++;
			}
			if (stream[i] === '>') i++;
			return { type: 'string', value: decodePdfHexString(hex) };
		}

		if (ch === '[') {
			i++;
			const items: Token[] = [];
			while (i < len) {
				skipWhitespaceAndComments();
				if (stream[i] === ']') {
					i++;
					break;
				}
				const item = readToken();
				if (!item) break;
				items.push(item);
			}
			return { type: 'array', items };
		}

		if (ch === '/') {
			i++;
			let name = '';
			while (i < len && !/[\s()<>[\]{}/%]/.test(stream[i] ?? '')) {
				name += stream[i];
				i++;
			}
			return { type: 'name', value: name };
		}

		let word = '';
		while (i < len && !/[\s()<>[\]{}/%]/.test(stream[i] ?? '')) {
			word += stream[i];
			i++;
		}
		if (!word) {
			i++;
			return undefined;
		}
		if (isPdfNumber(word)) {
			return { type: 'number', value: Number.parseFloat(word) };
		}
		return { type: 'operator', value: word };
	}

	while (i < len) {
		const token = readToken();
		if (token) tokens.push(token);
	}
	return tokens;
}

function parseFontInfo(
	resources: string,
	objects: PdfObjectMap,
): Map<string, { baseFont: string; isMonospace: boolean }> {
	const fonts = new Map<string, { baseFont: string; isMonospace: boolean }>();
	const fontBlock = resolveMaybeRef(extractDictionaryBlock(resources, 'Font'), objects);
	if (!fontBlock) return fonts;
	for (const match of fontBlock.matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g)) {
		const name = match[1];
		const id = Number.parseInt(match[2] ?? '', 10);
		const body = objects.get(id) ?? '';
		const baseFont = /\/BaseFont\s*\/([^\s/><[\]]+)/.exec(body)?.[1] ?? 'Helvetica';
		const isMonospace = /courier|mono|consolas|menlo|fixed|code/i.test(baseFont);
		if (name) fonts.set(name, { baseFont, isMonospace });
	}
	return fonts;
}

type XObjectImageRef = {
	objectId: number;
	header: string;
	width: number;
	height: number;
	bpc: number;
	colorSpace: 'gray' | 'rgb' | 'unsupported';
	unsupportedReason?: string;
};

/**
 * Index image XObjects by metadata only; pixel streams are decoded lazily on
 * `Do` inside `maxBufferBytes` so unreferenced or huge streams never allocate
 * unbounded memory eagerly.
 */
function indexXObjectImages(
	resources: string,
	objects: PdfObjectMap,
): Map<string, XObjectImageRef> {
	const refs = new Map<string, XObjectImageRef>();
	const xobjBlock = resolveMaybeRef(extractDictionaryBlock(resources, 'XObject'), objects);
	if (!xobjBlock) return refs;

	for (const match of xobjBlock.matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g)) {
		const name = match[1];
		const id = Number.parseInt(match[2] ?? '', 10);
		const body = objects.get(id);
		if (!name || !body || !/\/Subtype\s*\/Image\b/.test(body)) continue;
		const header = body.slice(0, Math.max(0, body.indexOf('stream')));
		const width = Number.parseInt(/\/Width\s+(\d+)/.exec(header)?.[1] ?? '0', 10);
		const height = Number.parseInt(/\/Height\s+(\d+)/.exec(header)?.[1] ?? '0', 10);
		const bpc = Number.parseInt(/\/BitsPerComponent\s+(\d+)/.exec(header)?.[1] ?? '8', 10);

		let colorSpace: XObjectImageRef['colorSpace'] = 'unsupported';
		let unsupportedReason: string | undefined;

		if (width <= 0 || height <= 0) {
			unsupportedReason = 'Invalid image dimensions';
		} else if (
			/\/Filter\s*(?:\[\s*)?\/(DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/.test(header)
		) {
			unsupportedReason = `Compressed image filter (${/\/(DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/.exec(header)?.[1] ?? 'unknown'})`;
		} else if (bpc !== 8) {
			unsupportedReason = `Unsupported BitsPerComponent (${bpc})`;
		} else if (/\/ColorSpace\s*\/DeviceRGB\b/.test(header)) {
			colorSpace = 'rgb';
		} else if (/\/ColorSpace\s*\/DeviceGray\b/.test(header) || !/\/ColorSpace\b/.test(header)) {
			colorSpace = 'gray';
		} else {
			unsupportedReason = 'Unsupported image ColorSpace';
		}

		refs.set(name, {
			objectId: id,
			header,
			width,
			height,
			bpc,
			colorSpace,
			...(unsupportedReason ? { unsupportedReason } : {}),
		});
	}
	return refs;
}

function decodeBoundedGrayscaleImage(
	ref: XObjectImageRef,
	objects: PdfObjectMap,
	maxBufferBytes: number,
):
	| { width: number; height: number; pixels: Uint8Array; peakBufferBytes: number }
	| { error: string } {
	if (ref.unsupportedReason) return { error: ref.unsupportedReason };
	const body = objects.get(ref.objectId);
	if (!body) return { error: `Missing image object ${ref.objectId}` };
	const decoded = decodeStreamBody(body);
	const channels = ref.colorSpace === 'rgb' ? 3 : 1;
	const expectedBytes = ref.width * ref.height * channels;
	if (decoded.length < expectedBytes) {
		return { error: `Truncated image stream (${decoded.length} < ${expectedBytes} bytes)` };
	}

	const sampleAt = (sx: number, sy: number): number => {
		const idx = (sy * ref.width + sx) * channels;
		if (channels === 1) return decoded[idx] ?? 255;
		const r = decoded[idx] ?? 255;
		const g = decoded[idx + 1] ?? 255;
		const b = decoded[idx + 2] ?? 255;
		return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
	};

	const rawPixels = ref.width * ref.height;
	if (rawPixels <= maxBufferBytes) {
		const pixels = new Uint8Array(rawPixels);
		if (channels === 1) {
			pixels.set(decoded.subarray(0, rawPixels));
		} else {
			for (let y = 0; y < ref.height; y++) {
				for (let x = 0; x < ref.width; x++) {
					pixels[y * ref.width + x] = sampleAt(x, y);
				}
			}
		}
		return {
			width: ref.width,
			height: ref.height,
			pixels,
			peakBufferBytes: decoded.byteLength + pixels.byteLength,
		};
	}

	const scale = Math.sqrt(maxBufferBytes / rawPixels);
	let targetW = Math.max(1, Math.floor(ref.width * scale));
	let targetH = Math.max(1, Math.floor(ref.height * scale));
	if (targetW * targetH > maxBufferBytes) {
		if (targetW >= targetH) {
			targetW = Math.max(1, Math.floor(maxBufferBytes / targetH));
		} else {
			targetH = Math.max(1, Math.floor(maxBufferBytes / targetW));
		}
	}
	const pixels = new Uint8Array(targetW * targetH);
	for (let y = 0; y < targetH; y++) {
		const sy0 = Math.floor((y * ref.height) / targetH);
		const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * ref.height) / targetH));
		for (let x = 0; x < targetW; x++) {
			const sx0 = Math.floor((x * ref.width) / targetW);
			const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * ref.width) / targetW));
			let darkest = 255;
			for (let sy = sy0; sy < sy1; sy++) {
				for (let sx = sx0; sx < sx1; sx++) {
					const val = sampleAt(sx, sy);
					if (val < darkest) darkest = val;
				}
			}
			pixels[y * targetW + x] = darkest;
		}
	}
	return {
		width: targetW,
		height: targetH,
		pixels,
		peakBufferBytes: decoded.byteLength + pixels.byteLength,
	};
}

function estimateCharAdvance(ch: string, isMonospace: boolean): number {
	if (isMonospace) return 0.6;
	if (ch === ' ') return 0.28;
	if (/[ijlItf.,:;!|']/.test(ch)) return 0.32;
	if (/[mwMW]/.test(ch)) return 0.78;
	return 0.54;
}

function estimateTextWidth(text: string, fontSize: number, isMonospace: boolean): number {
	let width = 0;
	for (const ch of text) width += estimateCharAdvance(ch, isMonospace) * fontSize;
	return width;
}

export function openPdfDocument(pdf: Buffer): ParsedPdfDocument {
	const { objects, rootId } = parsePdfObjects(pdf);
	const pages = collectPages(objects, rootId);
	return { objects, pages };
}

export function inspectPdfPageCount(pdf: Buffer): number {
	return openPdfDocument(pdf).pages.length;
}

/**
 * Inspect a single 1-based PDF page from an already-parsed document handle.
 */
export function inspectParsedPdfPage(
	doc: ParsedPdfDocument,
	pageNumber: number,
	maxBufferBytes = 16 * 1024 * 1024,
): RawPdfPage {
	const { objects, pages } = doc;
	if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pages.length) {
		throw new Error(`Page ${pageNumber} is out of range (1..${pages.length})`);
	}
	const pageRef = pages[pageNumber - 1];
	if (!pageRef) {
		throw new Error(`Page ${pageNumber} could not be resolved`);
	}
	const rotation = pageRef.rotate;
	const pageBody = objects.get(pageRef.objectId);
	if (!pageBody) throw new Error(`Missing PDF page object ${pageRef.objectId}`);

	const visibleBox = pageRef.cropBox ?? pageRef.mediaBox;
	const boxWidth = visibleBox[2] - visibleBox[0];
	const boxHeight = visibleBox[3] - visibleBox[1];
	const pageWidth = rotation === 90 || rotation === 270 ? boxHeight : boxWidth;
	const pageHeight = rotation === 90 || rotation === 270 ? boxWidth : boxHeight;

	const fonts = parseFontInfo(pageRef.resources, objects);
	const xobjectRefs = indexXObjectImages(pageRef.resources, objects);

	const streamIds: number[] = [];
	const arrayContents = extractArrayBlock(pageBody, 'Contents');
	if (arrayContents) {
		streamIds.push(...extractPdfIndirectReferences(arrayContents));
	} else {
		const singleContent = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageBody);
		if (singleContent?.[1]) streamIds.push(Number.parseInt(singleContent[1], 10));
	}

	const streamText = streamIds
		.map(id => {
			const body = objects.get(id);
			if (!body) throw new Error(`Missing PDF content stream object ${id}`);
			return decodeStreamBody(body).toString('latin1');
		})
		.join('\n');

	const tokens = tokenizeContentStream(streamText);
	const stack: GraphicsState[] = [];
	let state: GraphicsState = {
		ctm: IDENTITY,
		fontSize: 10,
		fontRef: '',
		textRenderMode: 0,
		leading: 0,
		lineWidth: 1,
		fillGray: 0,
		strokeGray: 0,
	};

	let textMatrix: Matrix = IDENTITY;
	let textLineMatrix: Matrix = IDENTITY;

	const visibleTexts: NativeTextRun[] = [];
	let invisibleTextCount = 0;
	const strokes: NativeStroke[] = [];
	const rectangles: NativeRect[] = [];
	const images: EmbeddedImage[] = [];
	const undecodedImages: UndecodedImagePlacement[] = [];

	type PathOp =
		| { op: 'move'; x: number; y: number }
		| { op: 'line'; x: number; y: number }
		| { op: 'rect'; x: number; y: number; w: number; h: number }
		| { op: 'close' };
	let currentPath: PathOp[] = [];
	const operands: Token[] = [];

	function num(index: number, fallback = 0): number {
		const tok = operands[index];
		return tok?.type === 'number' ? tok.value : fallback;
	}

	function mapPt(ux: number, uy: number): { x: number; y: number } {
		const transformed = applyMatrix(state.ctm, ux, uy);
		const visible = toVisiblePoint(transformed.x, transformed.y, visibleBox, rotation);
		return { x: visible.x, y: visible.y };
	}

	function isTextInvisible(): boolean {
		if (state.textRenderMode === 3 || state.textRenderMode === 7) return true;
		if (state.textRenderMode === 1 || state.textRenderMode === 5) return state.strokeGray >= 0.98;
		if (state.textRenderMode === 2 || state.textRenderMode === 6) {
			return state.fillGray >= 0.98 && state.strokeGray >= 0.98;
		}
		return state.fillGray >= 0.98;
	}

	function recordText(rawText: string): void {
		if (!rawText) return;
		const fontInfo = fonts.get(state.fontRef) ?? { baseFont: 'Courier', isMonospace: true };
		const totalAdvance = estimateTextWidth(rawText, state.fontSize, fontInfo.isMonospace);
		const trimmed = rawText.trim();

		if (isTextInvisible()) {
			if (trimmed.length > 0) invisibleTextCount++;
			textMatrix = multiplyMatrix(textMatrix, [1, 0, 0, 1, totalAdvance, 0]);
			return;
		}
		if (trimmed.length === 0) {
			textMatrix = multiplyMatrix(textMatrix, [1, 0, 0, 1, totalAdvance, 0]);
			return;
		}

		const leadingSpaces = rawText.length - rawText.trimStart().length;
		const leadingAdvance = estimateTextWidth(
			rawText.slice(0, leadingSpaces),
			state.fontSize,
			fontInfo.isMonospace,
		);
		const visibleWidth = Math.max(
			state.fontSize * 0.4,
			estimateTextWidth(trimmed, state.fontSize, fontInfo.isMonospace),
		);

		const combined = multiplyMatrix(state.ctm, textMatrix);
		const scaleY = Math.hypot(combined[2], combined[3]) || 1;
		const effectiveFontSize = state.fontSize * scaleY;
		const ascent = state.fontSize * 0.82;
		const descent = state.fontSize * 0.22;
		const p0 = applyMatrix(combined, leadingAdvance, -descent);
		const p1 = applyMatrix(combined, leadingAdvance + visibleWidth, -descent);
		const p2 = applyMatrix(combined, leadingAdvance + visibleWidth, ascent);
		const p3 = applyMatrix(combined, leadingAdvance, ascent);
		const basePt = applyMatrix(combined, leadingAdvance, 0);

		const corners = [p0, p1, p2, p3].map(pt => toVisiblePoint(pt.x, pt.y, visibleBox, rotation));
		const visibleBase = toVisiblePoint(basePt.x, basePt.y, visibleBox, rotation);
		const { bbox, pointBBox } = toNormalizedBBox(corners, pageWidth, pageHeight);

		visibleTexts.push({
			text: rawText,
			bbox,
			pointBBox,
			fontSize: effectiveFontSize,
			fontName: fontInfo.baseFont,
			isMonospace: fontInfo.isMonospace,
			leadingSpaces,
			baselineY: visibleBase.y,
		});

		textMatrix = multiplyMatrix(textMatrix, [1, 0, 0, 1, totalAdvance, 0]);
	}

	function flushPath(stroked: boolean, filled: boolean): void {
		if (!stroked && !filled) {
			currentPath = [];
			return;
		}
		const strokeVisible = stroked && state.strokeGray < 0.98;
		const fillVisible = filled && state.fillGray < 0.98;
		let curX = 0;
		let curY = 0;
		let startX = 0;
		let startY = 0;

		for (const item of currentPath) {
			if (item.op === 'move') {
				curX = item.x;
				curY = item.y;
				startX = item.x;
				startY = item.y;
			} else if (item.op === 'line' || item.op === 'close') {
				const tx = item.op === 'close' ? startX : item.x;
				const ty = item.op === 'close' ? startY : item.y;
				if (strokeVisible) {
					const a = mapPt(curX, curY);
					const b = mapPt(tx, ty);
					const pad = Math.max(1, state.lineWidth);
					const { bbox } = toNormalizedBBox(
						[
							{ x: Math.min(a.x, b.x) - pad * 0.5, y: Math.min(a.y, b.y) - pad },
							{ x: Math.max(a.x, b.x) + pad * 0.5, y: Math.max(a.y, b.y) + pad },
						],
						pageWidth,
						pageHeight,
					);
					const dx = Math.abs(b.x - a.x);
					const dy = Math.abs(b.y - a.y);
					let orientation: NativeStroke['orientation'] = 'diagonal';
					if (dy <= 1.5 && dx > 1.5) orientation = 'horizontal';
					else if (dx <= 1.5 && dy > 1.5) orientation = 'vertical';
					strokes.push({
						x1: a.x,
						y1: a.y,
						x2: b.x,
						y2: b.y,
						lineWidth: state.lineWidth,
						bbox,
						orientation,
					});
				}
				curX = tx;
				curY = ty;
			} else if (item.op === 'rect') {
				if (strokeVisible || fillVisible) {
					const corners = [
						mapPt(item.x, item.y),
						mapPt(item.x + item.w, item.y),
						mapPt(item.x + item.w, item.y + item.h),
						mapPt(item.x, item.y + item.h),
					];
					const { bbox, pointBBox } = toNormalizedBBox(corners, pageWidth, pageHeight);
					rectangles.push({
						bbox,
						pointBBox,
						stroked: strokeVisible,
						filled: fillVisible,
						lineWidth: state.lineWidth,
					});
				}
			}
		}
		currentPath = [];
	}

	for (const token of tokens) {
		if (token.type !== 'operator') {
			operands.push(token);
			continue;
		}
		switch (token.value) {
			case 'q':
				stack.push({ ...state });
				break;
			case 'Q': {
				const prev = stack.pop();
				if (prev) state = prev;
				break;
			}
			case 'cm':
				if (operands.length >= 6) {
					state = {
						...state,
						ctm: multiplyMatrix(state.ctm, [
							num(0, 1),
							num(1, 0),
							num(2, 0),
							num(3, 1),
							num(4, 0),
							num(5, 0),
						]),
					};
				}
				break;
			case 'w':
				state = { ...state, lineWidth: Math.max(0.2, num(0, 1)) };
				break;
			case 'g':
				state = { ...state, fillGray: num(0, 0) };
				break;
			case 'G':
				state = { ...state, strokeGray: num(0, 0) };
				break;
			case 'rg':
				state = {
					...state,
					fillGray: 0.299 * num(0, 0) + 0.587 * num(1, 0) + 0.114 * num(2, 0),
				};
				break;
			case 'RG':
				state = {
					...state,
					strokeGray: 0.299 * num(0, 0) + 0.587 * num(1, 0) + 0.114 * num(2, 0),
				};
				break;
			case 'BT':
				textMatrix = IDENTITY;
				textLineMatrix = IDENTITY;
				break;
			case 'ET':
				break;
			case 'Tf':
				if (operands.length >= 2) {
					const fontTok = operands[0];
					state = {
						...state,
						fontRef: fontTok?.type === 'name' ? fontTok.value : '',
						fontSize: Math.abs(num(1, 10)) || 10,
					};
				}
				break;
			case 'Tr':
				state = { ...state, textRenderMode: Math.round(num(0, 0)) };
				break;
			case 'TL':
				state = { ...state, leading: num(0, 0) };
				break;
			case 'Tm':
				if (operands.length >= 6) {
					textMatrix = [num(0, 1), num(1, 0), num(2, 0), num(3, 1), num(4, 0), num(5, 0)];
					textLineMatrix = textMatrix;
				}
				break;
			case 'Td':
				textLineMatrix = multiplyMatrix(textLineMatrix, [1, 0, 0, 1, num(0, 0), num(1, 0)]);
				textMatrix = textLineMatrix;
				break;
			case 'TD': {
				const ty = num(1, 0);
				state = { ...state, leading: -ty };
				textLineMatrix = multiplyMatrix(textLineMatrix, [1, 0, 0, 1, num(0, 0), ty]);
				textMatrix = textLineMatrix;
				break;
			}
			case 'T*':
				textLineMatrix = multiplyMatrix(textLineMatrix, [1, 0, 0, 1, 0, -state.leading]);
				textMatrix = textLineMatrix;
				break;
			case 'Tj': {
				const strTok = operands[0];
				if (strTok?.type === 'string') recordText(strTok.value);
				break;
			}
			case "'": {
				textLineMatrix = multiplyMatrix(textLineMatrix, [1, 0, 0, 1, 0, -state.leading]);
				textMatrix = textLineMatrix;
				const strTok = operands[0];
				if (strTok?.type === 'string') recordText(strTok.value);
				break;
			}
			case '"': {
				textLineMatrix = multiplyMatrix(textLineMatrix, [1, 0, 0, 1, 0, -state.leading]);
				textMatrix = textLineMatrix;
				const strTok = operands[2];
				if (strTok?.type === 'string') recordText(strTok.value);
				break;
			}
			case 'TJ': {
				const arrTok = operands[0];
				if (arrTok?.type === 'array') {
					let joined = '';
					for (const item of arrTok.items) {
						if (item.type === 'string') joined += item.value;
						else if (item.type === 'number' && item.value < -180) joined += ' ';
					}
					recordText(joined);
				}
				break;
			}
			case 'm':
				currentPath.push({ op: 'move', x: num(0), y: num(1) });
				break;
			case 'l':
				currentPath.push({ op: 'line', x: num(0), y: num(1) });
				break;
			case 're':
				currentPath.push({ op: 'rect', x: num(0), y: num(1), w: num(2), h: num(3) });
				break;
			case 'h':
				currentPath.push({ op: 'close' });
				break;
			case 'S':
				flushPath(true, false);
				break;
			case 's':
				currentPath.push({ op: 'close' });
				flushPath(true, false);
				break;
			case 'f':
			case 'F':
			case 'f*':
				flushPath(false, true);
				break;
			case 'B':
			case 'B*':
				flushPath(true, true);
				break;
			case 'b':
			case 'b*':
				currentPath.push({ op: 'close' });
				flushPath(true, true);
				break;
			case 'n':
				currentPath = [];
				break;
			case 'Do': {
				const nameTok = operands[0];
				if (nameTok?.type === 'name') {
					const ref = xobjectRefs.get(nameTok.value);
					if (ref) {
						const corners = [mapPt(0, 0), mapPt(1, 0), mapPt(1, 1), mapPt(0, 1)];
						const { bbox } = toNormalizedBBox(corners, pageWidth, pageHeight);
						const decoded = decodeBoundedGrayscaleImage(ref, objects, maxBufferBytes);
						if ('error' in decoded) {
							undecodedImages.push({
								name: nameTok.value,
								bbox,
								reason: decoded.error,
							});
						} else {
							const oriented = rotateGrayscaleClockwise(
								decoded.pixels,
								decoded.width,
								decoded.height,
								rotation,
							);
							images.push({
								name: nameTok.value,
								width: oriented.width,
								height: oriented.height,
								bbox,
								pixels: oriented.pixels,
								peakBufferBytes:
									decoded.peakBufferBytes +
									(oriented.pixels === decoded.pixels ? 0 : oriented.pixels.byteLength),
							});
						}
					}
				}
				break;
			}
		}
		operands.length = 0;
	}

	return {
		page: pageNumber,
		widthPt: pageWidth,
		heightPt: pageHeight,
		rotation,
		visibleTexts,
		invisibleTextCount,
		strokes,
		rectangles,
		images,
		undecodedImages,
	};
}

/**
 * Convenience wrapper to inspect a single 1-based PDF page directly from bytes.
 */
export function inspectPdfPage(
	pdf: Buffer,
	pageNumber: number,
	maxBufferBytes = 16 * 1024 * 1024,
): RawPdfPage {
	return inspectParsedPdfPage(openPdfDocument(pdf), pageNumber, maxBufferBytes);
}
