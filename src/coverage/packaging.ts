import { readFileSync } from 'node:fs';
import { posix as posixPath } from 'node:path';
import JSZip from 'jszip';
import { stitchPagesAndGroupChapters } from '../epub/builder.ts';
import { figureAssetPathFromMarkdown, isBookCoverMarkdown } from '../nlp/figure-detector.ts';
import type { PageDocument } from '../types/domain.ts';
import { decodeHtmlEntities, stripMarkupTags, stripMarkupTagsExcept } from './html-entities.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	type GeneratedRole,
	type NavigationTarget,
	type ReconciliationFinding,
	reconcileCheckpoint,
	type SourceInventoryInput,
} from './matcher.ts';
import { CoverageRegionKindSchema } from './model.ts';
import { fingerprint } from './store.ts';
import {
	type MultiCheckpointVerifiedResult,
	reconcileAndVerifyCheckpoints,
	type VerifiedCheckpointResult,
	verifyReconciledByKind,
} from './verifiers.ts';

export type PackageIntegrityErrorCode =
	| 'CORRUPT_ARCHIVE'
	| 'INVALID_MIMETYPE'
	| 'MISSING_CONTAINER'
	| 'MISSING_OPF'
	| 'INVALID_OPF'
	| 'EMPTY_SPINE'
	| 'MISSING_SPINE_RESOURCE'
	| 'MISSING_MANIFEST_RESOURCE'
	| 'MISSING_ASSET'
	| 'INVALID_XHTML'
	| 'MISSING_NAV'
	| 'BROKEN_NAV_TARGET'
	| 'LOST_CHAPTER_ANCHOR'
	| 'TRUNCATED_ASSET'
	| 'ASSET_BYTE_MISMATCH'
	| 'PRIVATE_PROVENANCE_LEAK';

export type PackageIntegrityIssue = {
	code: PackageIntegrityErrorCode;
	location: string;
	message: string;
};

export type PackagedAssetCheck = {
	archivePath: string;
	src: string;
	present: boolean;
	validBytes: boolean;
	byteLength: number;
	sha256?: string;
	error?: string;
};

export type PackagedTraceEntry = {
	chapterId: string;
	chapterFilename: string;
	chapterTitle: string;
	blockIndex: number;
	/** Primary actual packaged XHTML location, or `null` when missing/unreadable in archive. */
	packagedLocation: string | null;
	/** All actual packaged XHTML locations produced for this workspace block (handles 1-to-many splits). */
	packagedLocations: string[];
	kind: 'heading' | 'paragraph' | 'code' | 'table' | 'figure';
	sourcePages: number[];
	stitched: boolean;
	textPreview: string;
};

export type ParsedPackagedEpub = {
	packageStatus: 'valid' | 'invalid';
	/** Never true for an unreadable or structurally invalid EPUB archive. */
	canPublishDraft: boolean;
	packageErrors: PackageIntegrityIssue[];
	checkpointInput?: CheckpointInput;
	navigationTargets: NavigationTarget[];
	spineFiles: string[];
	assets: PackagedAssetCheck[];
};

export type VerifyPackagedEpubOptions = {
	/** Packaged EPUB archive bytes or path to `.epub` file on disk. */
	epub: Uint8Array | Buffer | string;
	inventory: SourceInventoryInput;
	/** Optional upstream checkpoints for earliest-failing-checkpoint attribution. */
	upstreamCheckpoints?: {
		extraction?: CheckpointInput;
		transformation?: CheckpointInput;
	};
	/** Optional expected exclusions (copied onto the packaging checkpoint input). */
	exclusions?: CheckpointInput['exclusions'];
	/** Optional expected workspace asset bytes keyed by relative href (e.g. `figures/page-0001-figure-01.png` or `OEBPS/...`). */
	expectedAssets?: ReadonlyMap<string, Uint8Array>;
	/** Optional source PageDocuments to produce a Markdown -> chapter -> packaged XHTML trace. */
	workspacePages?: readonly PageDocument[];
	/** Skip building the diagnostic trace when the caller only consumes verification results. */
	includeTrace?: boolean;
	fallbackTitle?: string;
};

export type PackagedEpubVerificationResult = {
	packageStatus: 'valid' | 'invalid';
	canPublishDraft: boolean;
	packageErrors: PackageIntegrityIssue[];
	assets: PackagedAssetCheck[];
	checkpointInput?: CheckpointInput;
	verified?: VerifiedCheckpointResult;
	multiCheckpoint?: MultiCheckpointVerifiedResult;
	trace?: PackagedTraceEntry[];
};

// ─── HTML/XML Decoding & Parsing Helpers ─────────────────────────────────────

function safeDecodeUriComponent(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

type AttributeName =
	| 'alt'
	| 'class'
	| 'data-coverage-notice'
	| 'data-pdf2epub-generated'
	| 'epub:type'
	| 'full-path'
	| 'href'
	| 'id'
	| 'idref'
	| 'media-type'
	| 'properties'
	| 'src';

// Only fixed attribute names are cached. The patterns have no mutable match position.
const attributePatterns = new Map<AttributeName, RegExp>();

function getAttr(attrs: string, name: AttributeName): string | undefined {
	if (!attrs.includes('=')) return undefined;
	let pattern = attributePatterns.get(name);
	if (!pattern) {
		pattern = new RegExp(
			String.raw`(?:^|\s)${escapeRegExp(name)}\s*=\s*(?:"([^"]*)"|'([^']*)')`,
			'i',
		);
		attributePatterns.set(name, pattern);
	}
	const m = pattern.exec(attrs);
	const raw = m?.[1] ?? m?.[2];
	return raw !== undefined ? decodeHtmlEntities(raw).trim() : undefined;
}

function resolveArchivePath(baseFile: string, href: string): string {
	const cleanHref = href.split('#')[0]?.split('?')[0] ?? '';
	const decodedHref = safeDecodeUriComponent(cleanHref);
	const baseDir = posixPath.dirname(baseFile);
	const joined =
		baseDir === '.' || baseDir === ''
			? posixPath.normalize(decodedHref)
			: posixPath.normalize(posixPath.join(baseDir, decodedHref));
	return joined.replace(/^\/+/, '');
}

function toOpfRelativeHref(opfPath: string, archivePath: string): string {
	const opfDir = posixPath.dirname(opfPath);
	const rel =
		opfDir === '.' || opfDir === ''
			? posixPath.normalize(archivePath)
			: posixPath.relative(opfDir, archivePath);
	return rel.replace(/^\.\//, '');
}

// ─── Image & Asset Byte Validation ───────────────────────────────────────────

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function validateImageBytes(
	src: string,
	bytes: Uint8Array,
): { valid: true } | { valid: false; reason: string } {
	if (bytes.byteLength === 0) {
		return { valid: false, reason: `Asset "${src}" is empty (0 bytes)` };
	}

	const cleanPath = (src.split('#')[0]?.split('?')[0] ?? src).toLowerCase();

	if (cleanPath.endsWith('.png')) {
		if (bytes.byteLength < 33) {
			return {
				valid: false,
				reason: `PNG asset "${src}" is truncated (${bytes.byteLength} bytes)`,
			};
		}
		for (let i = 0; i < PNG_SIGNATURE.length; i++) {
			if (bytes[i] !== PNG_SIGNATURE[i]) {
				return { valid: false, reason: `PNG asset "${src}" has an invalid header signature` };
			}
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let offset = 8;
		let sawIhdr = false;
		let sawIend = false;
		while (offset + 12 <= bytes.byteLength) {
			const chunkLen = view.getUint32(offset, false);
			const type = String.fromCodePoint(
				bytes[offset + 4] ?? 0,
				bytes[offset + 5] ?? 0,
				bytes[offset + 6] ?? 0,
				bytes[offset + 7] ?? 0,
			);
			const nextOffset = offset + 12 + chunkLen;
			if (nextOffset > bytes.byteLength) {
				return {
					valid: false,
					reason: `PNG asset "${src}" is truncated inside "${type}" chunk`,
				};
			}
			if (offset === 8 && type === 'IHDR') sawIhdr = true;
			if (type === 'IEND') {
				sawIend = true;
				break;
			}
			offset = nextOffset;
		}
		if (!sawIhdr) {
			return { valid: false, reason: `PNG asset "${src}" is missing IHDR chunk` };
		}
		if (!sawIend) {
			return { valid: false, reason: `PNG asset "${src}" is truncated (missing IEND chunk)` };
		}
		return { valid: true };
	}

	if (cleanPath.endsWith('.jpg') || cleanPath.endsWith('.jpeg')) {
		if (bytes.byteLength < 4) {
			return {
				valid: false,
				reason: `JPEG asset "${src}" is truncated (${bytes.byteLength} bytes)`,
			};
		}
		if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
			return { valid: false, reason: `JPEG asset "${src}" is missing SOI header (FF D8)` };
		}
		let end = bytes.byteLength - 1;
		while (end > 1 && bytes[end] === 0x00) end--;
		if (bytes[end - 1] !== 0xff || bytes[end] !== 0xd9) {
			return {
				valid: false,
				reason: `JPEG asset "${src}" is truncated (missing EOI marker FF D9)`,
			};
		}
		return { valid: true };
	}

	if (cleanPath.endsWith('.gif')) {
		if (bytes.byteLength < 14) {
			return { valid: false, reason: `GIF asset "${src}" is truncated` };
		}
		const header = String.fromCodePoint(...bytes.slice(0, 6));
		if (header !== 'GIF87a' && header !== 'GIF89a') {
			return { valid: false, reason: `GIF asset "${src}" has invalid header` };
		}
		if (bytes[bytes.byteLength - 1] !== 0x3b) {
			return { valid: false, reason: `GIF asset "${src}" is truncated (missing trailer 0x3B)` };
		}
		return { valid: true };
	}

	if (cleanPath.endsWith('.webp')) {
		if (bytes.byteLength < 12) {
			return { valid: false, reason: `WebP asset "${src}" is truncated` };
		}
		const riff = String.fromCodePoint(...bytes.slice(0, 4));
		const webp = String.fromCodePoint(...bytes.slice(8, 12));
		if (riff !== 'RIFF' || webp !== 'WEBP') {
			return { valid: false, reason: `WebP asset "${src}" has invalid RIFF/WEBP header` };
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const declaredSize = view.getUint32(4, true) + 8;
		if (bytes.byteLength < declaredSize) {
			return {
				valid: false,
				reason: `WebP asset "${src}" is truncated (${bytes.byteLength}/${declaredSize} bytes)`,
			};
		}
		return { valid: true };
	}

	if (cleanPath.endsWith('.svg')) {
		const text = new TextDecoder('utf-8').decode(bytes);
		if (!/<svg\b/i.test(text) || !/<\/svg\s*>/i.test(text)) {
			return { valid: false, reason: `SVG asset "${src}" is malformed or truncated` };
		}
		return { valid: true };
	}

	return { valid: true };
}

// ─── Private Provenance Leak Detection ───────────────────────────────────────

const PRIVATE_LEAK_PATTERNS: ReadonlyArray<{ label: string; re: RegExp; markupOnly?: boolean }> = [
	{
		label: 'private data-source/bbox/ocr attribute',
		re: /(?:^|\s)data-(?:source-)?(?:bbox|coords|region-id|ocr(?:-[a-z-]+)?)\s*=/i,
	},
	{ label: 'flagged workspace OCR comment', re: /<!--\s*\/?@flagged\b/i },
	{ label: 'coverage evidence metadata', re: /\bpdfSha256\b|\bmanifestSha256\b/ },
	{
		label: 'coverage store path',
		re: /\bcoverage\/(?:manifest|report|workspace-state|page-\d+)\.json\b/i,
	},
	{
		label: 'coverage snapshot or inventory reference',
		re: /\bcoverage\/(?:pages(?:-alt)?|source-inventory)\.json\b/i,
		markupOnly: true,
	},
];

function containsPrivateReference(content: string, pattern: RegExp, markupOnly?: boolean): boolean {
	if (!pattern.test(content)) return false;
	if (!markupOnly) return true;
	// Visible prose can name a file. Tags and comments can disclose private workspace references.
	const comments = content.match(/<!--[\s\S]*?-->/g) ?? [];
	const tags = content.match(/<[a-zA-Z](?:[^<>"']|"[^"]*"|'[^']*')*>/g) ?? [];
	return comments.some(comment => pattern.test(comment)) || tags.some(tag => pattern.test(tag));
}

function checkPrivateProvenanceLeak(archivePath: string, content: string): PackageIntegrityIssue[] {
	const issues: PackageIntegrityIssue[] = [];
	for (const { label, re, markupOnly } of PRIVATE_LEAK_PATTERNS) {
		if (containsPrivateReference(content, re, markupOnly)) {
			issues.push({
				code: 'PRIVATE_PROVENANCE_LEAK',
				location: archivePath,
				message: `Packaged EPUB file "${archivePath}" leaked private source/OCR metadata (${label})`,
			});
		}
	}
	return issues;
}

// ─── XHTML Extraction & Nav Parsing ──────────────────────────────────────────

function extractIdsFromXhtml(xhtml: string): Set<string> {
	const ids = new Set<string>();
	const noComments = xhtml.replace(/<!--[\s\S]*?-->/g, '');
	for (const tagMatch of noComments.matchAll(/<[a-zA-Z][a-zA-Z0-9:-]*\b([^>]*)>/g)) {
		const attrs = tagMatch[1] ?? '';
		for (const idMatch of attrs.matchAll(/(?:^|\s)(?:xml:)?id\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
			const id = idMatch[1] ?? idMatch[2];
			if (id) ids.add(decodeHtmlEntities(id).trim());
		}
	}
	return ids;
}

function parseNavTargets(
	navXhtml: string,
): Array<{ rawHref: string; label: string; level: number }> | null {
	const noComments = navXhtml.replace(/<!--[\s\S]*?-->/g, '');
	const navMatch =
		/<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i.exec(
			noComments,
		);
	if (!navMatch?.[1]) return null;
	const scope = navMatch[1];
	const targets: Array<{ rawHref: string; label: string; level: number }> = [];

	const tokenRe = /<ol\b[^>]*>|<\/ol\s*>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
	let depth = 0;
	for (const m of scope.matchAll(tokenRe)) {
		const full = m[0];
		if (/^<ol\b/i.test(full)) {
			depth++;
		} else if (/^<\/ol/i.test(full)) {
			depth = Math.max(0, depth - 1);
		} else {
			const attrs = m[1] ?? '';
			const inner = m[2] ?? '';
			const href = getAttr(attrs, 'href');
			const label = decodeHtmlEntities(stripMarkupTags(inner)).replace(/\s+/g, ' ').trim();
			if (href && label) {
				targets.push({
					rawHref: href,
					label,
					level: Math.max(1, depth),
				});
			}
		}
	}
	return targets;
}

function extractInlineTextPreservingSupSub(html: string): string {
	// Reconstruct display & inline math fractions emitted by `src/markdown/math.ts` before stripping spans
	let normalized = html
		.replace(
			/<span\b[^>]*class\s*=\s*["'][^"']*\bmath-fraction\b[^"']*["'][^>]*>\s*<span\b[^>]*>([\s\S]*?)<\/span>\s*<span\b[^>]*>([\s\S]*?)<\/span>\s*<\/span>/gi,
			(_, num: string, den: string) => `(${num})/(${den})`,
		)
		.replace(
			/<span\b[^>]*class\s*=\s*["'][^"']*\bmath-fraction-inline\b[^"']*["'][^>]*>\s*<sup\b[^>]*>([\s\S]*?)<\/sup>\s*[⁄/]\s*<sub\b[^>]*>([\s\S]*?)<\/sub>\s*<\/span>/gi,
			(_, num: string, den: string) => `(${num})/(${den})`,
		)
		.replace(
			/<span\b[^>]*class\s*=\s*["'][^"']*\bmath-binomial\b[^"']*["'][^>]*>\s*<span\b[^>]*>([\s\S]*?)<\/span>\s*<span\b[^>]*>([\s\S]*?)<\/span>\s*<\/span>/gi,
			(_, top: string, bottom: string) => `${top} ${bottom}`,
		)
		// Preserve space between TOC label and page number across `.toc-leader` spans
		.replace(
			/<span\b[^>]*class\s*=\s*["'][^"']*\btoc-leader\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
			' ',
		)
		// Preserve block boundaries on both opening and closing block tags (nested lists, blockquotes, etc.)
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<(?:p|li|ul|ol|dl|div|dt|dd|blockquote|tr)\b[^>]*>/gi, '\n')
		.replace(/<\/(?:p|li|ul|ol|dl|div|dt|dd|blockquote|tr)\s*>/gi, '\n');

	// Keep <sup>/<sub> tags so prose footnote anchors & equation indices remain verifiable
	normalized = stripMarkupTagsExcept(normalized, ['sup', 'sub']);
	return decodeHtmlEntities(normalized)
		.split('\n')
		.map(l => l.replace(/\s+/g, ' ').trim())
		.filter(Boolean)
		.join('\n');
}

function extractBalancedSpanInner(
	html: string,
	contentStart: number,
): { inner: string; endIndex: number } | null {
	const spanRe = /<(\/?)span\b[^>]*?(\/?)>/gi;
	spanRe.lastIndex = contentStart;
	let depth = 1;
	while (true) {
		const m = spanRe.exec(html);
		if (!m) return null;
		const isClose = m[1] === '/';
		const isSelfClose = m[2] === '/';
		if (isClose) {
			depth--;
			if (depth === 0) {
				return { inner: html.slice(contentStart, m.index), endIndex: spanRe.lastIndex };
			}
		} else if (!isSelfClose) {
			depth++;
		}
	}
}

function extractCodeTextFromPre(preInner: string): string {
	const codeMatch = /<code\b[^>]*>([\s\S]*?)<\/code>/i.exec(preInner);
	const body = codeMatch?.[1] ?? preInner;

	const openLineRe = /<span\b[^>]*class\s*=\s*["'][^"']*\bcode-line\b[^"']*["'][^>]*>/gi;
	const lines: string[] = [];
	let pos = 0;
	while (true) {
		openLineRe.lastIndex = pos;
		const m = openLineRe.exec(body);
		if (!m) break;
		const balanced = extractBalancedSpanInner(body, openLineRe.lastIndex);
		if (!balanced) break;
		lines.push(decodeHtmlEntities(stripMarkupTags(balanced.inner)));
		pos = balanced.endIndex;
	}
	if (lines.length > 0) {
		return lines.join('\n');
	}
	return decodeHtmlEntities(stripMarkupTags(body))
		.replace(/^\r?\n/, '')
		.replace(/\r?\n$/, '');
}

function parseGeneratedRoleValue(raw: string | undefined): GeneratedRole | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (
		lower === 'navigation' ||
		lower === 'accessibility' ||
		lower === 'draft-notice' ||
		lower === 'cover' ||
		lower === 'title-page'
	) {
		return lower;
	}
	if (lower === 'notice') return 'draft-notice';
	return undefined;
}

type RawXhtmlBlock = {
	tag: string;
	attrs: string;
	inner: string;
	raw: string;
	precededByGeneratedRole?: GeneratedRole;
};

type XhtmlToken =
	| { kind: 'comment'; body: string; start: number; end: number }
	| {
			kind: 'tag';
			name: string;
			attrs: string;
			closing: boolean;
			selfClosing: boolean;
			start: number;
			end: number;
	  };

function isAsciiLetter(ch: string): boolean {
	const code = ch.codePointAt(0) ?? Number.NaN;
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function nextXhtmlToken(input: string, from: number): XhtmlToken | undefined {
	let start = input.indexOf('<', from);
	while (start !== -1) {
		const token = parseXhtmlTokenAt(input, start);
		if (token) return token;
		start = input.indexOf('<', start + 1);
	}
	return undefined;
}

function parseXhtmlTokenAt(input: string, start: number): XhtmlToken | undefined {
	if (input.startsWith('<!--', start)) {
		const close = input.indexOf('-->', start + 4);
		const end = close === -1 ? input.length : close + 3;
		return {
			kind: 'comment',
			body: input.slice(start + 4, close === -1 ? end : close),
			start,
			end,
		};
	}

	let cursor = start + 1;
	const closing = input[cursor] === '/';
	if (closing) cursor++;
	if (!isAsciiLetter(input[cursor] ?? '')) return undefined;

	const nameStart = cursor;
	while (cursor < input.length && isXhtmlTagNameCharacter(input[cursor] ?? '')) cursor++;
	const nameEnd = cursor;
	const endMarker = input.indexOf('>', cursor);
	if (endMarker === -1) return undefined;

	let attrsEnd = endMarker;
	while (attrsEnd > nameEnd && /\s/.test(input[attrsEnd - 1] ?? '')) attrsEnd--;
	const selfClosing = input[attrsEnd - 1] === '/';
	if (selfClosing) attrsEnd--;

	return {
		kind: 'tag',
		name: input.slice(nameStart, nameEnd),
		attrs: input.slice(nameEnd, attrsEnd),
		closing,
		selfClosing,
		start,
		end: endMarker + 1,
	};
}

function isXhtmlTagNameCharacter(ch: string): boolean {
	return isAsciiLetter(ch) || /\d|[:-]/.test(ch);
}

/**
 * Scan top-level content elements inside `<body>` while preserving explicit
 * `<!-- pdf2epub:generated:<role> -->` markers and reporting unclosed tags.
 */
function scanBodyBlocks(bodyHtml: string): { blocks: RawXhtmlBlock[]; unclosedTags: string[] } {
	const blocks: RawXhtmlBlock[] = [];
	const unclosedTags: string[] = [];
	let pos = 0;
	let pendingGeneratedRole: GeneratedRole | undefined;

	const findMatchingClose = (tagName: string, startAfterOpen: number): number => {
		const lower = tagName.toLowerCase();
		let depth = 1;
		let cursor = startAfterOpen;
		while (true) {
			const token = nextXhtmlToken(bodyHtml, cursor);
			if (!token) return -1;
			cursor = token.end;
			if (token.kind !== 'tag' || token.name.toLowerCase() !== lower) continue;
			if (token.closing) {
				depth--;
				if (depth === 0) return token.start;
			} else if (!token.selfClosing) {
				depth++;
			}
		}
	};

	const closeTagEnd = (closeStart: number): number => {
		const gt = bodyHtml.indexOf('>', closeStart);
		return gt === -1 ? bodyHtml.length : gt + 1;
	};

	while (pos < bodyHtml.length) {
		const token = nextXhtmlToken(bodyHtml, pos);
		if (!token) break;

		// HTML comment: capture `pdf2epub:generated:<role>` markers, ignore other comments
		if (token.kind === 'comment') {
			const genMatch = /^\s*pdf2epub:generated:([a-z-]+)\s*$/i.exec(token.body);
			if (genMatch?.[1]) {
				pendingGeneratedRole = parseGeneratedRoleValue(genMatch[1]);
			}
			pos = token.end;
			continue;
		}
		if (token.closing) {
			pos = token.end;
			continue;
		}

		const tag = token.name.toLowerCase();
		const attrs = token.attrs;
		const selfClosing = token.selfClosing || tag === 'hr' || tag === 'img' || tag === 'br';
		const afterOpen = token.end;

		if (selfClosing) {
			if (tag === 'hr' || tag === 'img') {
				blocks.push({
					tag,
					attrs,
					inner: '',
					raw: bodyHtml.slice(token.start, token.end),
					...(pendingGeneratedRole ? { precededByGeneratedRole: pendingGeneratedRole } : {}),
				});
				pendingGeneratedRole = undefined;
			}
			pos = afterOpen;
			continue;
		}

		const epubType = getAttr(attrs, 'epub:type') ?? '';
		const className = getAttr(attrs, 'class') ?? '';
		const explicitGenerated =
			parseGeneratedRoleValue(getAttr(attrs, 'data-pdf2epub-generated')) ?? pendingGeneratedRole;
		const isNoticeEl =
			/\bcoverage-notice\b/i.test(className) ||
			getAttr(attrs, 'data-coverage-notice') === 'true' ||
			/\bnotice\b/i.test(epubType);
		const isFormulaDiv = tag === 'div' && /\bformula\b/i.test(className);

		// Transparent structural wrappers: step inside unless explicitly marked generated or notice/formula
		const isTransparentWrapper =
			(tag === 'section' ||
				tag === 'main' ||
				tag === 'article' ||
				tag === 'header' ||
				tag === 'footer' ||
				tag === 'a' ||
				(tag === 'div' && !isFormulaDiv)) &&
			!explicitGenerated &&
			!isNoticeEl;

		if (isTransparentWrapper) {
			pos = afterOpen;
			continue;
		}

		const closeIdx = findMatchingClose(tag, afterOpen);
		if (closeIdx === -1) {
			unclosedTags.push(tag);
			pos = afterOpen;
			continue;
		}
		const endIdx = closeTagEnd(closeIdx);
		const inner = bodyHtml.slice(afterOpen, closeIdx);
		const raw = bodyHtml.slice(token.start, endIdx);

		if (
			/^h[1-6]$/.test(tag) ||
			tag === 'p' ||
			tag === 'pre' ||
			tag === 'table' ||
			tag === 'figure' ||
			tag === 'blockquote' ||
			tag === 'ul' ||
			tag === 'ol' ||
			tag === 'dl' ||
			tag === 'nav' ||
			tag === 'aside' ||
			explicitGenerated !== undefined ||
			isFormulaDiv ||
			isNoticeEl
		) {
			blocks.push({
				tag,
				attrs,
				inner,
				raw,
				...(pendingGeneratedRole ? { precededByGeneratedRole: pendingGeneratedRole } : {}),
			});
			pendingGeneratedRole = undefined;
		}
		pos = endIdx;
	}

	return { blocks, unclosedTags };
}

// ─── Packaged EPUB Archive Parser & Integrity Verifier ───────────────────────

function parseSourceImageAlt(alt: string) {
	const markdownAlt = /^!\[([^\]]+)]/.exec(alt)?.[1];
	const match = /^Source image fallback for ([a-z-]+) on page (\d+)$/.exec(markdownAlt ?? alt);
	const kind = CoverageRegionKindSchema.safeParse(match?.[1]);
	if (!kind.success || !match?.[2]) return undefined;
	return { kind: kind.data, page: Number.parseInt(match[2], 10) };
}

function packagedImageKind(
	sourceImage: ReturnType<typeof parseSourceImageAlt>,
	isRasterizedEquation: boolean,
): CheckpointOutputItem['kind'] {
	if (sourceImage) return sourceImage.kind;
	return isRasterizedEquation ? 'equation' : 'figure';
}

function packagedImagePage(
	sourceImage: ReturnType<typeof parseSourceImageAlt>,
	equationPageMatch: RegExpExecArray | null,
): number | undefined {
	if (sourceImage) return sourceImage.page;
	if (!equationPageMatch) return undefined;
	return Number.parseInt(equationPageMatch[1] ?? '', 10);
}

/**
 * Read a packaged EPUB archive from disk or memory, validate package structure, spine, navigation,
 * chapter anchors, private provenance absence, and referenced asset bytes, and project the
 * packaged reading order into a `CheckpointInput` for coverage reconciliation.
 */
export async function parsePackagedEpub(
	epub: Uint8Array | Buffer | string,
	options?: {
		exclusions?: CheckpointInput['exclusions'];
		expectedAssets?: ReadonlyMap<string, Uint8Array>;
	},
): Promise<ParsedPackagedEpub> {
	const packageErrors: PackageIntegrityIssue[] = [];
	const assets: PackagedAssetCheck[] = [];

	let rawBytes: Uint8Array;
	try {
		rawBytes = typeof epub === 'string' ? readFileSync(epub) : epub;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors: [
				{
					code: 'CORRUPT_ARCHIVE',
					location: typeof epub === 'string' ? epub : '<buffer>',
					message: `Unable to read EPUB file: ${msg}`,
				},
			],
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(rawBytes);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors: [
				{
					code: 'CORRUPT_ARCHIVE',
					location: typeof epub === 'string' ? epub : '<buffer>',
					message: `Corrupt or unreadable EPUB ZIP archive: ${msg}`,
				},
			],
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	const readZipString = async (
		entry: JSZip.JSZipObject,
		location: string,
	): Promise<string | null> => {
		try {
			return await entry.async('string');
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			packageErrors.push({
				code: 'CORRUPT_ARCHIVE',
				location,
				message: `Corrupt compressed stream for "${location}": ${msg}`,
			});
			return null;
		}
	};

	const readZipBytes = async (
		entry: JSZip.JSZipObject,
		location: string,
	): Promise<Uint8Array | null> => {
		try {
			return await entry.async('uint8array');
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			packageErrors.push({
				code: 'CORRUPT_ARCHIVE',
				location,
				message: `Corrupt compressed stream for "${location}": ${msg}`,
			});
			return null;
		}
	};

	// 0) Reject any accidentally bundled private coverage/workspace files in the ZIP
	for (const [archiveMemberPath, entry] of Object.entries(zip.files)) {
		if (entry.dir) continue;
		if (
			/(?:^|\/)coverage\//i.test(archiveMemberPath) ||
			/(?:^|\/)\.coverage-enabled$/i.test(archiveMemberPath)
		) {
			packageErrors.push({
				code: 'PRIVATE_PROVENANCE_LEAK',
				location: archiveMemberPath,
				message: `EPUB archive bundled private workspace coverage artifact "${archiveMemberPath}"`,
			});
		}
	}

	const provenanceCheckedPaths = new Set<string>();
	const scanProvenanceOnce = (archivePath: string, content: string): void => {
		if (provenanceCheckedPaths.has(archivePath)) return;
		provenanceCheckedPaths.add(archivePath);
		packageErrors.push(...checkPrivateProvenanceLeak(archivePath, content));
	};

	// 1) Validate `mimetype`
	const mimeEntry = zip.file('mimetype');
	if (!mimeEntry) {
		packageErrors.push({
			code: 'INVALID_MIMETYPE',
			location: 'mimetype',
			message: 'EPUB archive is missing required "mimetype" entry',
		});
	} else {
		const mimeText = await readZipString(mimeEntry, 'mimetype');
		if (mimeText !== null && mimeText.trim() !== 'application/epub+zip') {
			packageErrors.push({
				code: 'INVALID_MIMETYPE',
				location: 'mimetype',
				message: `Invalid EPUB mimetype "${mimeText.trim()}" (expected "application/epub+zip")`,
			});
		}
	}

	// 2) Validate `META-INF/container.xml` -> OPF rootfile path
	const containerEntry = zip.file('META-INF/container.xml');
	if (!containerEntry) {
		packageErrors.push({
			code: 'MISSING_CONTAINER',
			location: 'META-INF/container.xml',
			message: 'EPUB archive is missing META-INF/container.xml',
		});
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	const containerXml = await readZipString(containerEntry, 'META-INF/container.xml');
	if (containerXml === null) {
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	const rootfileMatch = /<rootfile\b([^>]*)\/?>/i.exec(containerXml);
	const opfPath = rootfileMatch?.[1] ? getAttr(rootfileMatch[1], 'full-path') : undefined;
	if (!opfPath) {
		packageErrors.push({
			code: 'MISSING_OPF',
			location: 'META-INF/container.xml',
			message: 'META-INF/container.xml does not declare a valid OPF rootfile full-path',
		});
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	const opfEntry = zip.file(opfPath);
	if (!opfEntry) {
		packageErrors.push({
			code: 'MISSING_OPF',
			location: opfPath,
			message: `OPF package document "${opfPath}" is missing from archive`,
		});
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	const opfXml = await readZipString(opfEntry, opfPath);
	if (opfXml === null) {
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}
	scanProvenanceOnce(opfPath, opfXml);

	// 3) Parse OPF `<manifest>` and `<spine>`
	const manifestMatch = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opfXml);
	const spineMatch = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opfXml);
	if (!manifestMatch?.[1] || !spineMatch?.[1]) {
		packageErrors.push({
			code: 'INVALID_OPF',
			location: opfPath,
			message: 'OPF package document is missing <manifest> or <spine>',
		});
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors,
			navigationTargets: [],
			spineFiles: [],
			assets: [],
		};
	}

	type ManifestItem = {
		id: string;
		href: string;
		archivePath: string;
		mediaType: string;
		properties: string;
	};
	const manifestById = new Map<string, ManifestItem>();
	let navManifestItem: ManifestItem | undefined;

	for (const m of manifestMatch[1].matchAll(/<item\b([^>]*)\/?>/gi)) {
		const attrs = m[1] ?? '';
		const id = getAttr(attrs, 'id');
		const href = getAttr(attrs, 'href');
		const mediaType = getAttr(attrs, 'media-type') ?? '';
		const properties = getAttr(attrs, 'properties') ?? '';
		if (!id || !href) continue;
		const archivePath = resolveArchivePath(opfPath, href);
		const item: ManifestItem = { id, href, archivePath, mediaType, properties };
		manifestById.set(id, item);
		if (/\bnav\b/i.test(properties)) {
			navManifestItem = item;
		}
	}

	const spineItemRefs: string[] = [];
	for (const m of spineMatch[1].matchAll(/<itemref\b([^>]*)\/?>/gi)) {
		const idref = getAttr(m[1] ?? '', 'idref');
		if (idref) spineItemRefs.push(idref);
	}
	if (spineItemRefs.length === 0) {
		packageErrors.push({
			code: 'EMPTY_SPINE',
			location: opfPath,
			message: 'OPF <spine> contains no <itemref> entries',
		});
	}

	const spineFiles: string[] = [];
	const xhtmlContentByPath = new Map<string, string>();
	const xhtmlIdsByPath = new Map<string, Set<string>>();

	for (const idref of spineItemRefs) {
		const mItem = manifestById.get(idref);
		if (!mItem) {
			packageErrors.push({
				code: 'MISSING_SPINE_RESOURCE',
				location: `${opfPath}#spine:${idref}`,
				message: `Spine itemref "${idref}" is not declared in OPF manifest`,
			});
			continue;
		}
		const entry = zip.file(mItem.archivePath);
		if (!entry) {
			packageErrors.push({
				code: 'MISSING_SPINE_RESOURCE',
				location: mItem.archivePath,
				message: `Spine resource "${mItem.archivePath}" is missing from archive`,
			});
			continue;
		}
		const xhtml = await readZipString(entry, mItem.archivePath);
		if (xhtml === null) continue;
		if (!/<html\b/i.test(xhtml) || !/<body\b/i.test(xhtml) || !/<\/body\s*>/i.test(xhtml)) {
			packageErrors.push({
				code: 'INVALID_XHTML',
				location: mItem.archivePath,
				message: `Spine document "${mItem.archivePath}" is missing required <html>/<body> structure`,
			});
			continue;
		}
		scanProvenanceOnce(mItem.archivePath, xhtml);
		spineFiles.push(mItem.archivePath);
		xhtmlContentByPath.set(mItem.archivePath, xhtml);
		xhtmlIdsByPath.set(mItem.archivePath, extractIdsFromXhtml(xhtml));
	}

	// Verify all non-spine manifest entries exist in the archive
	const spineIdSet = new Set(spineItemRefs);
	const missingManifestPaths = new Set<string>();
	for (const item of manifestById.values()) {
		if (spineIdSet.has(item.id)) continue;
		if (!zip.file(item.archivePath)) {
			missingManifestPaths.add(item.archivePath);
			packageErrors.push({
				code: 'MISSING_MANIFEST_RESOURCE',
				location: item.archivePath,
				message: `Manifest resource "${item.archivePath}" (id="${item.id}") is missing from EPUB archive`,
			});
		}
	}

	// Verify referenced image assets (presence, format integrity, optional expected workspace bytes)
	const referencedAssetsChecked = new Set<string>();
	const verifyAsset = async (
		chapterArchivePath: string,
		rawSrc: string,
	): Promise<{
		present: boolean;
		validBytes: boolean;
		svgContent?: string;
		sha256?: string;
		archivePath: string;
	}> => {
		const archivePath = resolveArchivePath(chapterArchivePath, rawSrc);
		const entry = zip.file(archivePath);
		if (!entry) {
			if (!referencedAssetsChecked.has(archivePath)) {
				referencedAssetsChecked.add(archivePath);
				const error = `Referenced asset "${archivePath}" is missing from EPUB archive`;
				assets.push({
					archivePath,
					src: rawSrc,
					present: false,
					validBytes: false,
					byteLength: 0,
					error,
				});
				if (!missingManifestPaths.has(archivePath)) {
					packageErrors.push({
						code: 'MISSING_ASSET',
						location: archivePath,
						message: error,
					});
				}
			}
			return { present: false, validBytes: false, archivePath };
		}

		const bytes = await readZipBytes(entry, archivePath);
		if (bytes === null) {
			if (!referencedAssetsChecked.has(archivePath)) {
				referencedAssetsChecked.add(archivePath);
				assets.push({
					archivePath,
					src: rawSrc,
					present: true,
					validBytes: false,
					byteLength: 0,
					error: `Referenced asset "${archivePath}" failed ZIP decompression`,
				});
			}
			return { present: false, validBytes: false, archivePath };
		}

		const sha256 = fingerprint(bytes);
		const validation = validateImageBytes(archivePath, bytes);

		const expectedBytes =
			options?.expectedAssets?.get(archivePath) ??
			options?.expectedAssets?.get(toOpfRelativeHref(opfPath, archivePath)) ??
			options?.expectedAssets?.get(rawSrc) ??
			options?.expectedAssets?.get(posixPath.basename(archivePath));
		let byteMismatchReason: string | undefined;
		if (expectedBytes && fingerprint(expectedBytes) !== sha256) {
			byteMismatchReason = `Packaged asset "${archivePath}" bytes differ from expected workspace asset`;
		}

		const validBytes = validation.valid && byteMismatchReason === undefined;
		if (!referencedAssetsChecked.has(archivePath)) {
			referencedAssetsChecked.add(archivePath);
			let error: string | undefined;
			if (!validation.valid) error = validation.reason;
			else if (byteMismatchReason) error = byteMismatchReason;
			assets.push({
				archivePath,
				src: rawSrc,
				present: true,
				validBytes,
				byteLength: bytes.byteLength,
				sha256,
				...(error ? { error } : {}),
			});
			if (!validation.valid) {
				packageErrors.push({
					code: 'TRUNCATED_ASSET',
					location: archivePath,
					message: validation.reason,
				});
			} else if (byteMismatchReason) {
				packageErrors.push({
					code: 'ASSET_BYTE_MISMATCH',
					location: archivePath,
					message: byteMismatchReason,
				});
			}
		}

		const svgContent =
			validBytes && archivePath.toLowerCase().endsWith('.svg')
				? new TextDecoder('utf-8').decode(bytes)
				: undefined;

		return {
			present: validBytes,
			validBytes,
			sha256,
			...(svgContent !== undefined ? { svgContent } : {}),
			archivePath,
		};
	};

	// 4) Parse & validate `<nav epub:type="toc">` navigation document and every target file + `#anchor`
	const navigationTargets: NavigationTarget[] = [];
	if (!navManifestItem) {
		packageErrors.push({
			code: 'MISSING_NAV',
			location: opfPath,
			message: 'OPF manifest does not declare an EPUB 3 navigation document (properties="nav")',
		});
	} else {
		const navEntry = zip.file(navManifestItem.archivePath);
		if (!navEntry) {
			packageErrors.push({
				code: 'MISSING_NAV',
				location: navManifestItem.archivePath,
				message: `Navigation document "${navManifestItem.archivePath}" is missing from archive`,
			});
		} else {
			const navXhtml =
				xhtmlContentByPath.get(navManifestItem.archivePath) ??
				(await readZipString(navEntry, navManifestItem.archivePath));
			if (navXhtml !== null) {
				scanProvenanceOnce(navManifestItem.archivePath, navXhtml);
				if (
					!/<html\b/i.test(navXhtml) ||
					!/<body\b/i.test(navXhtml) ||
					!/<\/body\s*>/i.test(navXhtml)
				) {
					packageErrors.push({
						code: 'INVALID_XHTML',
						location: navManifestItem.archivePath,
						message: `Navigation document "${navManifestItem.archivePath}" is missing required <html>/<body> structure`,
					});
				}
				const parsedTargets = parseNavTargets(navXhtml);
				if (parsedTargets === null) {
					packageErrors.push({
						code: 'MISSING_NAV',
						location: navManifestItem.archivePath,
						message: `Navigation document "${navManifestItem.archivePath}" is missing required <nav epub:type="toc"> landmark`,
					});
				}
				for (const t of parsedTargets ?? []) {
					const [filePart, rawFragment] = t.rawHref.split('#');
					const fragment = rawFragment ? safeDecodeUriComponent(rawFragment) : undefined;
					const targetPath = filePart
						? resolveArchivePath(navManifestItem.archivePath, filePart)
						: navManifestItem.archivePath;
					const normalizedHref = `${toOpfRelativeHref(opfPath, targetPath)}${fragment ? `#${fragment}` : ''}`;

					navigationTargets.push({
						href: normalizedHref,
						label: t.label,
						level: t.level,
					});

					const targetEntry = zip.file(targetPath);
					if (!targetEntry) {
						packageErrors.push({
							code: 'BROKEN_NAV_TARGET',
							location: `${navManifestItem.archivePath}#${t.rawHref}`,
							message: `Navigation link "${t.label}" points to missing archive file "${targetPath}"`,
						});
						continue;
					}
					if (fragment) {
						let ids = xhtmlIdsByPath.get(targetPath);
						if (!ids) {
							const targetXhtml = await readZipString(targetEntry, targetPath);
							if (targetXhtml === null) continue;
							ids = extractIdsFromXhtml(targetXhtml);
							xhtmlIdsByPath.set(targetPath, ids);
						}
						if (!ids.has(fragment)) {
							packageErrors.push({
								code: 'LOST_CHAPTER_ANCHOR',
								location: `${targetPath}#${fragment}`,
								message: `Lost chapter anchor "#${fragment}" referenced by navigation entry "${t.label}"`,
							});
						}
					}
				}
			}
		}
	}

	// 5) Project spine XHTML documents into ordered `CheckpointOutputItem[]`
	const items: CheckpointOutputItem[] = [];
	let globalOrder = 0;

	for (const spinePath of spineFiles) {
		const xhtml = xhtmlContentByPath.get(spinePath);
		if (!xhtml) continue;
		const sectionHref = toOpfRelativeHref(opfPath, spinePath);
		const bodyMatch = /<body\b([^>]*)>([\s\S]*?)<\/body>/i.exec(xhtml);
		if (!bodyMatch?.[2]) continue;

		const bodyAttrs = bodyMatch[1] ?? '';
		const bodyGeneratedRole = parseGeneratedRoleValue(
			getAttr(bodyAttrs, 'data-pdf2epub-generated'),
		);
		const { blocks, unclosedTags } = scanBodyBlocks(bodyMatch[2]);
		for (const tag of unclosedTags) {
			packageErrors.push({
				code: 'INVALID_XHTML',
				location: spinePath,
				message: `Unclosed <${tag}> element in "${spinePath}"`,
			});
		}

		let blockIdx = 0;
		let pendingLeadingRule = false;

		for (const blk of blocks) {
			if (blk.tag === 'hr') {
				pendingLeadingRule = true;
				continue;
			}

			const epubType = getAttr(blk.attrs, 'epub:type') ?? '';
			const className = getAttr(blk.attrs, 'class') ?? '';
			const explicitGeneratedRole =
				parseGeneratedRoleValue(getAttr(blk.attrs, 'data-pdf2epub-generated')) ??
				blk.precededByGeneratedRole ??
				bodyGeneratedRole;

			// Converter-generated chrome: `<nav epub:type="toc">`, draft notices, or explicitly tagged elements
			if (blk.tag === 'nav' || /\btoc\b/i.test(epubType)) {
				items.push({
					location: `${spinePath}#nav-${blockIdx++}`,
					order: globalOrder++,
					kind: 'prose',
					generatedRole: explicitGeneratedRole ?? 'navigation',
					sectionHref,
					lines: [blk.raw],
					text: blk.raw,
				});
				pendingLeadingRule = false;
				continue;
			}
			if (
				/\bcoverage-notice\b/i.test(className) ||
				getAttr(blk.attrs, 'data-coverage-notice') === 'true' ||
				/\bnotice\b/i.test(epubType)
			) {
				const noticeText = extractInlineTextPreservingSupSub(blk.inner);
				items.push({
					location: `${spinePath}#notice-${blockIdx++}`,
					order: globalOrder++,
					kind: 'prose',
					generatedRole: explicitGeneratedRole ?? 'draft-notice',
					sectionHref,
					lines: noticeText ? noticeText.split('\n') : [],
					text: noticeText,
				});
				pendingLeadingRule = false;
				continue;
			}
			if (explicitGeneratedRole !== undefined) {
				for (const imgM of blk.raw.matchAll(/<img\b([^>]*)\/?>/gi)) {
					const src = getAttr(imgM[1] ?? '', 'src');
					if (src) await verifyAsset(spinePath, src);
				}
				const genText = extractInlineTextPreservingSupSub(blk.inner);
				items.push({
					location: `${spinePath}#generated-${blockIdx++}`,
					order: globalOrder++,
					kind: blk.tag === 'figure' || blk.tag === 'img' ? 'figure' : 'prose',
					generatedRole: explicitGeneratedRole,
					sectionHref,
					lines: genText ? genText.split('\n') : [],
					text: genText,
				});
				pendingLeadingRule = false;
				continue;
			}

			const loc = `${spinePath}#block-${blockIdx++}`;

			if (/^h([1-6])$/.test(blk.tag)) {
				const level = Number(blk.tag[1]);
				const text = extractInlineTextPreservingSupSub(blk.inner);
				items.push({
					location: loc,
					order: globalOrder++,
					kind: 'heading',
					headingLevel: level,
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: text ? text.split('\n') : [],
					text,
				});
				pendingLeadingRule = false;
				continue;
			}

			if (blk.tag === 'table') {
				for (const imgM of blk.inner.matchAll(/<img\b([^>]*)\/?>/gi)) {
					const tableImgSrc = getAttr(imgM[1] ?? '', 'src');
					if (tableImgSrc) await verifyAsset(spinePath, tableImgSrc);
				}
				items.push({
					location: loc,
					order: globalOrder++,
					kind: 'table',
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: [blk.raw],
					text: blk.raw,
				});
				pendingLeadingRule = false;
				continue;
			}

			if (blk.tag === 'pre') {
				const codeText = extractCodeTextFromPre(blk.inner);
				items.push({
					location: loc,
					order: globalOrder++,
					kind: 'code',
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: codeText.split('\n'),
					text: codeText,
				});
				pendingLeadingRule = false;
				continue;
			}

			if (blk.tag === 'figure' || blk.tag === 'img') {
				const imgMatches =
					blk.tag === 'img'
						? [blk.attrs]
						: [...blk.inner.matchAll(/<img\b([^>]*)\/?>/gi)].map(m => m[1] ?? '');
				const firstImgAttrs = imgMatches[0] ?? '';
				const src = getAttr(firstImgAttrs, 'src') ?? '';
				const alt = getAttr(firstImgAttrs, 'alt') ?? '';
				const sourceImage = parseSourceImageAlt(alt);
				const equationPageMatch = /^Equation from page (\d+)$/.exec(alt);
				const isRasterizedEquation = equationPageMatch !== null;
				const rasterizedPage = packagedImagePage(sourceImage, equationPageMatch);
				const firstChecked = src
					? await verifyAsset(spinePath, src)
					: {
							present: false,
							validBytes: false,
							sha256: undefined as string | undefined,
							svgContent: undefined as string | undefined,
						};
				let allImagesValid = firstChecked.present && firstChecked.validBytes;
				for (let imgIdx = 1; imgIdx < imgMatches.length; imgIdx++) {
					const extraSrc = getAttr(imgMatches[imgIdx] ?? '', 'src');
					if (extraSrc) {
						const extraChecked = await verifyAsset(spinePath, extraSrc);
						if (!extraChecked.present || !extraChecked.validBytes) allImagesValid = false;
					}
				}
				items.push({
					location: loc,
					order: globalOrder++,
					kind: packagedImageKind(sourceImage, isRasterizedEquation),
					...(rasterizedPage !== undefined ? { page: rasterizedPage } : {}),
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: alt ? [alt] : [],
					text: alt,
					asset: {
						src,
						present: allImagesValid,
						...(firstChecked.sha256 ? { sha256: firstChecked.sha256 } : {}),
						...(firstChecked.svgContent !== undefined
							? { svgContent: firstChecked.svgContent }
							: {}),
						...(sourceImage
							? {
									sourceKind: sourceImage.kind,
									fallbackReason: `Unresolved source ${sourceImage.kind} preserved as an image`,
								}
							: {}),
					},
				});
				if (blk.tag === 'figure') {
					const capMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i.exec(blk.inner);
					if (capMatch?.[1]) {
						const capText = extractInlineTextPreservingSupSub(capMatch[1]);
						if (capText) {
							items.push({
								location: `${spinePath}#block-${blockIdx++}`,
								order: globalOrder++,
								kind: 'caption',
								sectionHref,
								lines: capText.split('\n'),
								text: capText,
							});
						}
					}
				}
				pendingLeadingRule = false;
				continue;
			}

			if ((blk.tag === 'div' || blk.tag === 'p') && /\bformula\b/i.test(className)) {
				const eqText = extractInlineTextPreservingSupSub(blk.inner);
				items.push({
					location: loc,
					order: globalOrder++,
					kind: 'equation',
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: eqText ? eqText.split('\n') : [],
					text: eqText,
				});
				pendingLeadingRule = false;
				continue;
			}

			// Solo `<p><img .../></p>` -> figure
			const soloImg = blk.tag === 'p' ? /^\s*<img\b([^>]*)\/?>\s*$/i.exec(blk.inner) : null;
			if (soloImg?.[1]) {
				const src = getAttr(soloImg[1], 'src') ?? '';
				const alt = getAttr(soloImg[1], 'alt') ?? '';
				const sourceImage = parseSourceImageAlt(alt);
				const equationPageMatch = /^Equation from page (\d+)$/.exec(alt);
				const isRasterizedEquation = equationPageMatch !== null;
				const rasterizedPage = packagedImagePage(sourceImage, equationPageMatch);
				const checked = src
					? await verifyAsset(spinePath, src)
					: {
							present: false,
							validBytes: false,
							sha256: undefined as string | undefined,
							svgContent: undefined as string | undefined,
						};
				items.push({
					location: loc,
					order: globalOrder++,
					kind: packagedImageKind(sourceImage, isRasterizedEquation),
					...(rasterizedPage !== undefined ? { page: rasterizedPage } : {}),
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: alt ? [alt] : [],
					text: alt,
					asset: {
						src,
						present: checked.present && checked.validBytes,
						...(checked.sha256 ? { sha256: checked.sha256 } : {}),
						...(checked.svgContent !== undefined ? { svgContent: checked.svgContent } : {}),
						...(sourceImage
							? {
									sourceKind: sourceImage.kind,
									fallbackReason: `Unresolved source ${sourceImage.kind} preserved as an image`,
								}
							: {}),
					},
				});
				pendingLeadingRule = false;
				continue;
			}

			// Verify any inline <img> assets inside paragraphs/blockquotes/lists
			for (const imgM of blk.inner.matchAll(/<img\b([^>]*)\/?>/gi)) {
				const inlineSrc = getAttr(imgM[1] ?? '', 'src');
				if (inlineSrc) await verifyAsset(spinePath, inlineSrc);
			}

			const text = extractInlineTextPreservingSupSub(blk.inner);
			if (text.length > 0) {
				items.push({
					location: loc,
					order: globalOrder++,
					kind: 'prose',
					sectionHref,
					...(pendingLeadingRule ? { hasLeadingRule: true } : {}),
					lines: text.split('\n'),
					text,
				});
			}
			pendingLeadingRule = false;
		}
	}

	const packageStatus = packageErrors.length === 0 ? 'valid' : 'invalid';

	const checkpointInput: CheckpointInput = {
		items,
		...(options?.exclusions ? { exclusions: options.exclusions } : {}),
		navigationTargets,
	};

	return {
		packageStatus,
		canPublishDraft: packageStatus === 'valid',
		packageErrors,
		checkpointInput,
		navigationTargets,
		spineFiles,
		assets,
	};
}

// ─── Markdown -> Chapter -> Packaged Archive Trace ───────────────────────────

function traceNormWords(text: string): string[] {
	const decoded = decodeHtmlEntities(stripMarkupTags(text, ' ')).toLowerCase();
	const words = decoded
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (words.length > 0) return words;
	// Fallback for symbol-only math expressions (e.g. `≤`, `∑`, `=`)
	return decoded.replace(/\s+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

function traceOverlapRatio(needle: string[], haystack: string[]): number {
	if (needle.length === 0 || haystack.length === 0) return 0;
	const haySet = new Set(haystack);
	let hits = 0;
	for (const w of needle) {
		if (haySet.has(w)) hits++;
	}
	return hits / needle.length;
}

function expectedPackagedKindsForTrace(
	kind: 'heading' | 'paragraph' | 'code' | 'table' | 'figure',
): ReadonlySet<string> {
	switch (kind) {
		case 'heading':
			return new Set(['heading']);
		case 'figure':
			return new Set(['figure']);
		case 'table':
			return new Set(['table']);
		case 'code':
			return new Set(['code', 'equation']);
		case 'paragraph':
			return new Set(['prose', 'equation']);
	}
}

function tracePairScore(
	item: { kind: 'heading' | 'paragraph' | 'code' | 'table' | 'figure'; text: string },
	itemWords: string[],
	cand: CheckpointOutputItem,
): number {
	const expectedKinds = expectedPackagedKindsForTrace(item.kind);
	const packagedFallback = item.kind === 'figure' ? parseSourceImageAlt(item.text) : undefined;
	if (!expectedKinds.has(cand.kind) && packagedFallback?.kind !== cand.kind) return 0;
	if (item.kind === 'figure') return scoreFigureTracePair(item.text, cand);
	const candWords = traceNormWords(cand.text ?? cand.lines.join(' '));
	const emptyWordScore = 0.8 * Number(itemWords.length === 0) * Number(candWords.length === 0);
	const candInItem = traceOverlapRatio(candWords, itemWords);
	const itemInCand = traceOverlapRatio(itemWords, candWords);
	if (candInItem === 0 && itemInCand === 0) return emptyWordScore;
	const f1 = (2 * candInItem * itemInCand) / (candInItem + itemInCand);
	// Allow clean 1-to-many split child (entire child text lives inside the parent workspace item)
	if (candInItem >= 0.85 && candWords.length >= 2) {
		return Math.max(f1, 0.65);
	}
	// Require solid symmetric similarity so a dropped short block never steals a distant long block
	return f1 >= 0.55 ? f1 : 0;
}

function scoreFigureTracePair(text: string, candidate: CheckpointOutputItem): number {
	const start = text.indexOf('(');
	const end = start === -1 ? -1 : text.indexOf(')', start + 1);
	const srcMatch = end === -1 ? undefined : text.slice(start + 1, end);
	const candidateSource = candidate.asset?.src ?? '';
	const sourcePresent = Number(Boolean(srcMatch));
	const matchScore = Number(candidateSource.endsWith(posixPath.basename(srcMatch ?? '')));
	return (1 - sourcePresent) * 0.8 + sourcePresent * matchScore;
}

/**
 * Trace workspace Markdown `PageDocument`s through `stitchPagesAndGroupChapters` to actual
 * packaged EPUB archive locations, tracing multi-page joins (including 3-page joins) to all
 * contributing source pages without counting them multiple times.
 *
 * When `packagedItems` (from `parsePackagedEpub`) is provided, each workspace item is aligned
 * monotonically via dynamic programming against the actual non-generated XHTML blocks in the
 * packaged archive (supporting 1-to-many splits and reporting `packagedLocations: []` when
 * blocks were dropped from the archive).
 */
export function traceWorkspacePagesToPackagedChapters(
	pages: readonly PageDocument[],
	fallbackTitle = 'Book',
	packagedItems?: readonly CheckpointOutputItem[],
): PackagedTraceEntry[] {
	const { chapters } = stitchPagesAndGroupChapters(pages, fallbackTitle);
	const trace: PackagedTraceEntry[] = [];

	const packagedByChapter = new Map<string, CheckpointOutputItem[]>();
	if (packagedItems) {
		for (const pItem of packagedItems) {
			if (pItem.generatedRole) continue;
			const key = pItem.sectionHref ? posixPath.basename(pItem.sectionHref) : '';
			const list = packagedByChapter.get(key) ?? [];
			list.push(pItem);
			packagedByChapter.set(key, list);
		}
	}

	for (const chapter of chapters) {
		const m = chapter.items.length;
		const itemWordsList = chapter.items.map(it => traceNormWords(it.text));

		if (packagedItems === undefined) {
			for (let i = 0; i < m; i++) {
				const item = chapter.items[i];
				if (!item) continue;
				const uniquePages = [...new Set(item.sourcePages)].sort((a, b) => a - b);
				const loc = `OEBPS/${chapter.filename}#block-${i}`;
				trace.push({
					chapterId: chapter.id,
					chapterFilename: chapter.filename,
					chapterTitle: chapter.title,
					blockIndex: i,
					packagedLocation: loc,
					packagedLocations: [loc],
					kind: item.kind,
					sourcePages: uniquePages,
					stitched: uniquePages.length > 1,
					textPreview: item.text.replace(/\s+/g, ' ').trim().slice(0, 80),
				});
			}
			continue;
		}

		const candidates = packagedByChapter.get(chapter.filename) ?? [];
		const n = candidates.length;

		// Monotonic maximum-weight bipartite alignment (LCS-style DP): prevents a dropped short
		// block from greedily stealing a distant block and blanking intervening blocks.
		const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
		const choice: Uint8Array[] = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1)); // 1=skip i, 2=skip j, 3=match(i,j)

		for (let i = m - 1; i >= 0; i--) {
			const item = chapter.items[i];
			const iWords = itemWordsList[i] ?? [];
			const dpRow = dp[i];
			const dpNext = dp[i + 1];
			const chRow = choice[i];
			if (!item || !dpRow || !dpNext || !chRow) continue;

			for (let j = n - 1; j >= 0; j--) {
				const cand = candidates[j];
				let best = dpNext[j] ?? 0;
				let bestAction = 1; // skip workspace item i

				const skipJ = dpRow[j + 1] ?? 0;
				if (skipJ > best) {
					best = skipJ;
					bestAction = 2; // skip packaged item j
				}

				if (cand) {
					const score = tracePairScore(item, iWords, cand);
					if (score > 0) {
						const matchVal = score + (dpNext[j + 1] ?? 0);
						if (matchVal > best) {
							best = matchVal;
							bestAction = 3;
						}
					}
				}

				dpRow[j] = best;
				chRow[j] = bestAction;
			}
		}

		// Backtrack DP primary matches
		const primaryMatch = new Map<number, number>();
		let bi = 0;
		let bj = 0;
		while (bi < m && bj < n) {
			const act = choice[bi]?.[bj] ?? 1;
			if (act === 3) {
				primaryMatch.set(bi, bj);
				bi++;
				bj++;
			} else if (act === 2) {
				bj++;
			} else {
				bi++;
			}
		}

		const consumed = new Set<number>(primaryMatch.values());

		for (let i = 0; i < m; i++) {
			const item = chapter.items[i];
			if (!item) continue;
			const uniquePages = [...new Set(item.sourcePages)].sort((a, b) => a - b);
			const textPreview = item.text.replace(/\s+/g, ' ').trim().slice(0, 80);
			const packagedLocations: string[] = [];

			const matchedJ = primaryMatch.get(i);
			if (matchedJ !== undefined) {
				const primaryCand = candidates[matchedJ];
				if (primaryCand) {
					const expectedKinds = expectedPackagedKindsForTrace(item.kind);
					const itemWords = itemWordsList[i] ?? [];
					const primaryWords = traceNormWords(primaryCand.text ?? primaryCand.lines.join(' '));
					const backwardLocs: string[] = [];
					const forwardLocs: string[] = [];

					if (
						item.kind !== 'figure' &&
						itemWords.length > 0 &&
						traceOverlapRatio(itemWords, primaryWords) < 0.85
					) {
						const coveredWords = new Set(primaryWords);
						// Scan backward for earlier split siblings (e.g. shorter lead-in paragraph)
						for (let k = matchedJ - 1; k >= 0; k--) {
							if (consumed.has(k)) break;
							const prevCand = candidates[k];
							if (!prevCand || !expectedKinds.has(prevCand.kind)) break;
							const prevWords = traceNormWords(prevCand.text ?? prevCand.lines.join(' '));
							if (prevWords.length === 0 || traceOverlapRatio(prevWords, itemWords) < 0.6) break;
							const addsNew = prevWords.some(w => !coveredWords.has(w) && itemWords.includes(w));
							if (!addsNew) break;
							backwardLocs.unshift(prevCand.location);
							consumed.add(k);
							for (const w of prevWords) coveredWords.add(w);
						}
						// Scan forward for trailing split siblings
						for (let k = matchedJ + 1; k < n; k++) {
							if (consumed.has(k)) break;
							const nextCand = candidates[k];
							if (!nextCand || !expectedKinds.has(nextCand.kind)) break;
							const nextWords = traceNormWords(nextCand.text ?? nextCand.lines.join(' '));
							if (nextWords.length === 0 || traceOverlapRatio(nextWords, itemWords) < 0.6) break;
							const addsNew = nextWords.some(w => !coveredWords.has(w) && itemWords.includes(w));
							if (!addsNew) break;
							forwardLocs.push(nextCand.location);
							consumed.add(k);
							for (const w of nextWords) coveredWords.add(w);
						}
					}

					packagedLocations.push(...backwardLocs, primaryCand.location, ...forwardLocs);
				}
			}

			trace.push({
				chapterId: chapter.id,
				chapterFilename: chapter.filename,
				chapterTitle: chapter.title,
				blockIndex: i,
				packagedLocation: packagedLocations[0] ?? null,
				packagedLocations,
				kind: item.kind,
				sourcePages: uniquePages,
				stitched: uniquePages.length > 1,
				textPreview,
			});
		}
	}

	return trace;
}

// ─── End-to-End Packaged EPUB Verification ───────────────────────────────────

type PackagedFallbackHydration = {
	input: CheckpointInput;
	unverifiableFindings: ReconciliationFinding[];
};

function fallbackAssetMatches(left: string, right: string): boolean {
	const normalize = (value: string): string =>
		value
			.split('#')[0]
			?.split('?')[0]
			?.replaceAll('\\', '/')
			.replace(/^\.?\//, '') ?? '';
	const a = normalize(left);
	const b = normalize(right);
	return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function validFallbackRegionIds(
	ids: readonly string[] | undefined,
	inventory: SourceInventoryInput,
	page: number,
): string[] | undefined {
	if (!ids || ids.length === 0) return undefined;
	const validIds = new Set(
		inventory.regions
			.filter(region => region.page === page && region.excluded === undefined)
			.map(region => region.id),
	);
	const result = [...new Set(ids)].filter(id => validIds.has(id));
	return result.length === ids.length ? result : undefined;
}

function hydrateFromUpstreamFallback(
	item: CheckpointOutputItem,
	inventory: SourceInventoryInput,
	upstreamCheckpoints: VerifyPackagedEpubOptions['upstreamCheckpoints'],
): CheckpointOutputItem | undefined {
	if (!item.asset?.src || item.page === undefined || !item.asset.sourceKind) return undefined;
	const itemPage = item.page;
	const itemFallbackReason = item.asset.fallbackReason;
	if (!itemFallbackReason) return undefined;
	const candidates = [
		...(upstreamCheckpoints?.transformation?.items ?? []),
		...(upstreamCheckpoints?.extraction?.items ?? []),
	];
	const metadata = candidates.find(
		candidate =>
			candidate.page === itemPage &&
			candidate.asset?.present === true &&
			candidate.asset.sha256 !== undefined &&
			item.asset?.sha256 !== undefined &&
			candidate.asset.sha256 === item.asset.sha256 &&
			Boolean(candidate.asset.fallbackReason?.trim()) &&
			candidate.asset.src !== undefined &&
			fallbackAssetMatches(candidate.asset.src, item.asset?.src ?? '') &&
			validFallbackRegionIds(candidate.asset.fallbackRegionIds, inventory, itemPage) !== undefined,
	);
	const fallbackRegionIds =
		metadata?.asset?.fallbackRegionIds !== undefined
			? validFallbackRegionIds(metadata.asset.fallbackRegionIds, inventory, itemPage)
			: undefined;
	if (!metadata?.asset || !fallbackRegionIds) return undefined;
	return {
		...item,
		...(metadata.bbox ? { bbox: metadata.bbox } : {}),
		...(metadata.bboxMeasured !== undefined ? { bboxMeasured: metadata.bboxMeasured } : {}),
		asset: {
			...item.asset,
			sourceKind: metadata.asset.sourceKind ?? item.asset.sourceKind,
			fallbackReason: metadata.asset.fallbackReason ?? itemFallbackReason,
			fallbackRegionIds,
		},
	};
}

function hydratePackagedFallbackMetadata(
	input: CheckpointInput,
	inventory: SourceInventoryInput,
	pages: readonly PageDocument[] | undefined,
	upstreamCheckpoints: VerifyPackagedEpubOptions['upstreamCheckpoints'],
): PackagedFallbackHydration {
	const fallbackByAsset = new Map<
		string,
		{
			bbox: NonNullable<PageDocument['blocks'][number]['bbox']>;
			page: number;
			kind: NonNullable<PageDocument['blocks'][number]['sourceImage']>['kind'];
			reason: string;
			regionIds: string[];
			assetSha256?: string;
		}
	>();
	for (const page of pages ?? []) {
		for (const block of page.blocks) {
			if (!block.sourceImage) continue;
			const assetPath =
				page.frontmatter.page === 1 && isBookCoverMarkdown(block.text)
					? 'images/cover.png'
					: figureAssetPathFromMarkdown(block.text);
			if (!assetPath) continue;
			fallbackByAsset.set(assetPath, {
				bbox: block.bbox,
				page: page.frontmatter.page,
				kind: block.sourceImage.kind,
				reason: block.sourceImage.reason,
				regionIds: block.sourceImage.regionIds ?? [block.id],
				...(block.sourceImage.assetSha256 ? { assetSha256: block.sourceImage.assetSha256 } : {}),
			});
		}
	}
	const unverifiableFindings: ReconciliationFinding[] = [];
	const items = input.items.map(item => {
		const metadata = item.asset?.src ? fallbackByAsset.get(item.asset.src) : undefined;
		if (
			metadata?.assetSha256 &&
			item.asset?.sha256 === metadata.assetSha256 &&
			item.asset.fallbackReason &&
			item.asset.sourceKind === metadata.kind
		) {
			return {
				...item,
				page: metadata.page,
				kind: metadata.kind,
				bbox: { ...metadata.bbox },
				bboxMeasured: true,
				asset: {
					...item.asset,
					sourceKind: metadata.kind,
					fallbackReason: metadata.reason,
					fallbackRegionIds: [...metadata.regionIds],
				},
			};
		}
		if (!item.asset?.fallbackReason || !item.asset.sourceKind) return item;

		const upstreamHydrated = hydrateFromUpstreamFallback(item, inventory, upstreamCheckpoints);
		if (upstreamHydrated) return upstreamHydrated;

		const pageRegions =
			item.page === undefined
				? []
				: inventory.regions.filter(
						region => region.page === item.page && region.excluded === undefined,
					);
		if (pageRegions.length === 1 && pageRegions[0]?.kind === item.asset.sourceKind) {
			return {
				...item,
				asset: {
					...item.asset,
					fallbackRegionIds: [pageRegions[0].id],
				},
			};
		}

		const page = item.page ?? inventory.selectedPages[0] ?? 1;
		unverifiableFindings.push({
			checkpoint: 'packaging',
			category: 'uncertain',
			page,
			regionId: null,
			outputLocation: item.location,
			outputText: item.text ?? item.lines.join('\n'),
			reason: `Packaged source-image fallback "${item.asset.src ?? 'unreferenced'}" cannot be verified without covered region IDs; provide workspace pages or matching upstream fallback metadata`,
		});
		const {
			sourceKind: _sourceKind,
			fallbackReason: _fallbackReason,
			fallbackRegionIds: _fallbackRegionIds,
			...asset
		} = item.asset;
		return { ...item, asset };
	});
	return {
		input: {
			...input,
			items,
		},
		unverifiableFindings,
	};
}

function mergeVerifiedPackagedFallbackFindings(
	verified: VerifiedCheckpointResult,
	findings: readonly ReconciliationFinding[],
): VerifiedCheckpointResult {
	return findings.length === 0
		? verified
		: {
				...verified,
				findings: [...verified.findings, ...findings],
			};
}

function mergeMultiCheckpointPackagedFallbackFindings(
	multiCheckpoint: MultiCheckpointVerifiedResult,
	findings: readonly ReconciliationFinding[],
): MultiCheckpointVerifiedResult {
	const packaging = multiCheckpoint.byCheckpoint.packaging;
	if (!packaging || findings.length === 0) return multiCheckpoint;
	return {
		...multiCheckpoint,
		byCheckpoint: {
			...multiCheckpoint.byCheckpoint,
			packaging: mergeVerifiedPackagedFallbackFindings(packaging, findings),
		},
		earliestFindings: [
			...multiCheckpoint.earliestFindings,
			...findings.map(finding => ({
				...finding,
				earliestCheckpoint: 'packaging' as const,
			})),
		],
		earliestFailingCheckpoint: multiCheckpoint.earliestFailingCheckpoint ?? 'packaging',
	};
}

/**
 * Verify a finished packaged EPUB archive directly against contributing source regions and
 * optional upstream (`extraction`, `transformation`) checkpoints:
 * - Surfaces invalid/corrupt packages separately (`packageStatus: 'invalid'`, `canPublishDraft: false`).
 * - Reconciles the final archive's spine, navigation, chapter XHTML, and asset bytes against source regions.
 * - Attributes every finding to its earliest failing checkpoint (`extraction` -> `transformation` -> `packaging`).
 */
export async function verifyPackagedEpub(
	options: VerifyPackagedEpubOptions,
): Promise<PackagedEpubVerificationResult> {
	const parsed = await parsePackagedEpub(options.epub, {
		...(options.exclusions ? { exclusions: options.exclusions } : {}),
		...(options.expectedAssets ? { expectedAssets: options.expectedAssets } : {}),
	});

	const hydrated = parsed.checkpointInput
		? hydratePackagedFallbackMetadata(
				parsed.checkpointInput,
				options.inventory,
				options.workspacePages,
				options.upstreamCheckpoints,
			)
		: undefined;
	const checkpointInput = hydrated?.input;
	const trace =
		options.workspacePages && options.includeTrace !== false
			? traceWorkspacePagesToPackagedChapters(
					options.workspacePages,
					options.fallbackTitle,
					checkpointInput?.items ?? [],
				)
			: undefined;

	if (!checkpointInput) {
		return {
			packageStatus: 'invalid',
			canPublishDraft: false,
			packageErrors: parsed.packageErrors,
			assets: parsed.assets,
			...(trace ? { trace } : {}),
		};
	}

	const hasUpstream =
		options.upstreamCheckpoints?.extraction !== undefined ||
		options.upstreamCheckpoints?.transformation !== undefined;

	if (hasUpstream) {
		const baseMultiCheckpoint = reconcileAndVerifyCheckpoints(options.inventory, {
			...(options.upstreamCheckpoints?.extraction
				? { extraction: options.upstreamCheckpoints.extraction }
				: {}),
			...(options.upstreamCheckpoints?.transformation
				? { transformation: options.upstreamCheckpoints.transformation }
				: {}),
			packaging: checkpointInput,
		});
		const multiCheckpoint = mergeMultiCheckpointPackagedFallbackFindings(
			baseMultiCheckpoint,
			hydrated.unverifiableFindings,
		);
		return {
			packageStatus: parsed.packageStatus,
			canPublishDraft: parsed.canPublishDraft,
			packageErrors: parsed.packageErrors,
			assets: parsed.assets,
			checkpointInput,
			...(multiCheckpoint.byCheckpoint.packaging
				? { verified: multiCheckpoint.byCheckpoint.packaging }
				: {}),
			multiCheckpoint,
			...(trace ? { trace } : {}),
		};
	}

	const base = reconcileCheckpoint('packaging', options.inventory, checkpointInput);
	const baseVerified = verifyReconciledByKind({
		checkpoint: 'packaging',
		inventory: options.inventory,
		input: checkpointInput,
		reconciled: base,
	});
	const verified = mergeVerifiedPackagedFallbackFindings(
		baseVerified,
		hydrated.unverifiableFindings,
	);

	return {
		packageStatus: parsed.packageStatus,
		canPublishDraft: parsed.canPublishDraft,
		packageErrors: parsed.packageErrors,
		assets: parsed.assets,
		checkpointInput,
		verified,
		...(trace ? { trace } : {}),
	};
}
