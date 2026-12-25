import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import JSZip from 'jszip';
import { refreshWorkspaceEvidenceFromSource } from '../coverage/evidence.ts';
import {
	inspectWorkspaceCoverage,
	type WorkspaceCoverageInspection,
} from '../coverage/provenance.ts';
import { decideEpubPublication } from '../coverage/publication.ts';
import {
	CoveragePolicyError,
	type CoverageReport,
	type DraftNoticeEntry,
	renderDraftNoticeXhtml,
	writeCoverageReport,
} from '../coverage/report.ts';
import { createBookMarkdown, renderMathBlock } from '../markdown/book-markdown.ts';
import { escapeXml, parseCodeComparisonTable, sanitizeHtmlTable } from '../markdown/html-table.ts';
import { MATH_FRACTION_CSS, renderEscapedPowers, renderPowers } from '../markdown/math.ts';
import { loadAllPageDocuments, readBookManifest } from '../markdown/page-serializer.ts';
import { indentCodeContinuation, unclosedBraceDepth } from '../nlp/code-structure.ts';
import {
	BOOK_COVER_ASSET_PATH,
	figureAssetPathFromMarkdown,
	isBookCoverMarkdown,
} from '../nlp/figure-detector.ts';
import { isTocEntryLine, parseTocEntryLine } from '../nlp/layout-reconstructor.ts';
import type { BookManifest, PageDocument } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';

const bookMarkdown = createBookMarkdown();

export interface EpubParagraphItem {
	kind: 'heading' | 'paragraph' | 'code' | 'table' | 'figure';
	text: string;
	headingLevel?: number | undefined;
	firstLine?: number;
	sourcePages: number[];
	/** Contributing workspace block locations (e.g. `pages/page-0001.md#block-2`) for exact notice/trace alignment. */
	sourceLocations?: string[];
}

export interface EpubChapter {
	id: string;
	filename: string;
	title: string;
	items: EpubParagraphItem[];
}

export interface BuildEpubOptions {
	bookDir: string;
	outputPath: string;
	allowUnreviewed?: boolean;
	/** Explicitly request an incomplete draft with accessible generated notices at unresolved locations. */
	draft?: boolean;
	/** Whether image-fallback generation is available for this run (missing fallback is never an exemption). */
	fallbackAvailable?: boolean;
	/** Write local derived `coverage/report.json` on coverage-enabled workspaces (default true). */
	writeReport?: boolean;
	/** Optional CSS override for OEBPS/styles.css; stylesheet-only rebuilds do not rerun OCR. */
	stylesheet?: string | undefined;
}

export interface BuildEpubResult {
	outputPath: string;
	chapterCount: number;
	pageCount: number;
	stitchedCrossPageParagraphs: number;
	coverage: WorkspaceCoverageInspection;
	report: CoverageReport;
	isDraft: boolean;
	reportPath?: string;
}

export function stitchPagesAndGroupChapters(
	pages: readonly PageDocument[],
	fallbackTitle = 'Book',
): {
	chapters: EpubChapter[];
	stitchedCount: number;
} {
	const sortedPages = [...pages].sort((a, b) => a.frontmatter.page - b.frontmatter.page);
	const mergedItems: EpubParagraphItem[] = [];
	let stitchedCount = 0;

	for (let pIdx = 0; pIdx < sortedPages.length; pIdx++) {
		const pageDoc = sortedPages[pIdx];
		if (!pageDoc) {
			continue;
		}
		const prevPageDoc = sortedPages[pIdx - 1];

		for (let bIdx = 0; bIdx < pageDoc.blocks.length; bIdx++) {
			const block = pageDoc.blocks[bIdx];
			if (!block?.text.trim()) {
				continue;
			}
			if (pageDoc.frontmatter.page === 1 && isBookCoverMarkdown(block.text)) {
				continue;
			}

			const isFirstBlockOnPage = bIdx === 0;
			const prevItem = mergedItems.at(-1);
			const figureAssetPath = figureAssetPathFromMarkdown(block.text);
			const itemKind = figureAssetPath ? 'figure' : block.kind;

			const startsLikeContinuation = /^[a-z,;—–-]/.test(block.text.trim());
			const prevEndsWithHyphen = prevItem ? /[-‐‑]$/.test(prevItem.text.trim()) : false;
			const isToc =
				isTocEntryLine(block.text) || (prevItem ? isTocEntryLine(prevItem.text) : false);
			const shouldStitchWithPrevious =
				!isToc &&
				prevPageDoc?.frontmatter.page === pageDoc.frontmatter.page - 1 &&
				isFirstBlockOnPage &&
				itemKind === 'paragraph' &&
				prevItem?.kind === 'paragraph' &&
				(pageDoc.frontmatter.continuesFromPrev ||
					prevEndsWithHyphen ||
					(Boolean(prevPageDoc?.frontmatter.continuesToNext) && startsLikeContinuation));
			const shouldStitchCode =
				isFirstBlockOnPage &&
				itemKind === 'code' &&
				prevItem?.kind === 'code' &&
				prevPageDoc?.frontmatter.page === pageDoc.frontmatter.page - 1 &&
				prevPageDoc.frontmatter.codeContinuesToNext === true &&
				pageDoc.frontmatter.codeContinuesFromPrev === true;

			const blockSourceLocation = `pages/page-${String(pageDoc.frontmatter.page).padStart(4, '0')}.md#block-${bIdx + 1}`;
			if (shouldStitchCode && prevItem) {
				const continuation = pageDoc.frontmatter.codeContinuationUsesSourceIndentation
					? block.text
					: indentCodeContinuation(block.text, unclosedBraceDepth(prevItem.text));
				prevItem.text = `${prevItem.text}\n${continuation}`;
				prevItem.sourcePages.push(pageDoc.frontmatter.page);
				prevItem.sourceLocations = [...(prevItem.sourceLocations ?? []), blockSourceLocation];
				stitchedCount += 1;
			} else if (shouldStitchWithPrevious && prevItem) {
				const endsWithHyphen = /[-‐‑]$/.test(prevItem.text.trim());
				if (endsWithHyphen && /^[a-z]/.test(block.text.trim())) {
					prevItem.text = `${prevItem.text.trim().replace(/[-‐‑]$/, '')}${block.text.trim()}`;
				} else {
					prevItem.text = `${prevItem.text.trim()} ${block.text.trim()}`;
				}
				if (!prevItem.sourcePages.includes(pageDoc.frontmatter.page)) {
					prevItem.sourcePages.push(pageDoc.frontmatter.page);
				}
				prevItem.sourceLocations = [...(prevItem.sourceLocations ?? []), blockSourceLocation];
				stitchedCount += 1;
			} else {
				mergedItems.push({
					kind: itemKind,
					text: block.kind === 'code' ? block.text.trimEnd() : block.text.trim(),
					...(itemKind === 'heading' ? { headingLevel: block.headingLevel ?? 1 } : {}),
					...(isFirstBlockOnPage && itemKind === 'code' && pageDoc.frontmatter.leadingCodeLine
						? { firstLine: pageDoc.frontmatter.leadingCodeLine }
						: {}),
					sourcePages: [pageDoc.frontmatter.page],
					sourceLocations: [blockSourceLocation],
				});
			}
		}
	}

	const chapters: EpubChapter[] = [];
	let currentItems: EpubParagraphItem[] = [];
	let currentTitle = fallbackTitle;

	const flushChapter = () => {
		if (currentItems.length === 0) {
			return;
		}
		const index = chapters.length + 1;
		chapters.push({
			id: `chapter-${String(index).padStart(3, '0')}`,
			filename: `chapter-${String(index).padStart(3, '0')}.xhtml`,
			title: currentTitle,
			items: currentItems,
		});
		currentItems = [];
	};

	for (const item of mergedItems) {
		if (item.kind === 'heading' && item.headingLevel === 1) {
			if (currentItems.length > 0) {
				flushChapter();
			}
			currentTitle = item.text;
			currentItems.push(item);
		} else {
			currentItems.push(item);
		}
	}
	flushChapter();

	if (chapters.length === 0) {
		chapters.push({
			id: 'chapter-001',
			filename: 'chapter-001.xhtml',
			title: fallbackTitle,
			items: [],
		});
	}

	return { chapters, stitchedCount };
}

function renderFigureXhtml(markdown: string): string {
	const path = figureAssetPathFromMarkdown(markdown);
	if (!path) {
		return `\t\t<p>${escapeXml(markdown)}</p>`;
	}
	const alt = markdown.slice(2, markdown.indexOf(']'));
	return `\t\t<figure><img src="${escapeXml(path)}" alt="${escapeXml(alt)}" /></figure>`;
}

function renderParagraphOrTocXhtml(text: string): string {
	const lines = text
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);

	if (lines.length > 0 && lines.every(l => parseTocEntryLine(l) !== undefined)) {
		return lines
			.map(line => {
				const entry = parseTocEntryLine(line);
				const label = entry?.label.trim() ?? line;
				const pageNum = entry?.page.trim() ?? '';
				return `\t\t<p class="toc-row"><span class="toc-label">${escapeXml(label)}</span><span class="toc-leader" aria-hidden="true"></span><span class="toc-page">${escapeXml(pageNum)}</span></p>`;
			})
			.join('\n');
	}

	return bookMarkdown.render(text).trimEnd();
}

function renderNumberedCode(escapedCode: string, firstLine = 1): string {
	const start = firstLine > 1 ? ` style="counter-reset: code-line ${firstLine - 1}"` : '';
	const lines = escapedCode
		.split(/\r?\n/)
		.map(line => `<span class="code-line">${line}</span>`)
		.join('\n');
	return `<pre class="numbered-code"${start}><code>${lines}</code></pre>`;
}

function renderListing(text: string, firstLine?: number): string {
	const math = renderMathBlock(text);
	if (math) return math;
	// OCR also uses fences to preserve columns in arithmetic and derivations.
	const sum = /^ *\d+(\n[+-] +\d+)+\n= +\d+$/.test(text);
	const derivation = text.split('\n').every(line => /^O\([^;{}]+\)$/.test(line));
	const series = /^\([^)]+\)(?: \+ (?:\([^)]+\)|\.\.\.|…)){2,}$/.test(text);
	if (!firstLine && (sum || derivation || series))
		return `<pre><code>${escapeXml(text)}</code></pre>`;
	return renderNumberedCode(escapeXml(text), firstLine);
}

function renderTableXhtml(markdown: string): string {
	const htmlTable = sanitizeHtmlTable(markdown, renderEscapedPowers);
	const comparisonTable = parseCodeComparisonTable(htmlTable ?? '');
	if (comparisonTable) {
		const { leftHeading, rightHeading, leftCode, rightCode } = comparisonTable;
		return [
			'\t\t<table>',
			`\t\t<thead><tr><th>${leftHeading}</th><th>${rightHeading}</th></tr></thead>`,
			'\t\t<tbody><tr>',
			`\t\t<td>${renderNumberedCode(leftCode)}</td>`,
			`\t\t<td>${renderNumberedCode(rightCode)}</td>`,
			'\t\t</tr></tbody>',
			'\t\t</table>',
		].join('\n');
	}

	if (htmlTable) return `\t\t${htmlTable}`;

	const rows = markdown
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.startsWith('|') && line.endsWith('|'))
		.map(line =>
			line
				.slice(1, -1)
				.split('|')
				.map(cell => cell.trim()),
		);
	if (rows.length < 2) {
		return `\t\t<p>${escapeXml(markdown)}</p>`;
	}

	const splitHtmlBreaks = (cell: string): string[] => {
		const parts: string[] = [];
		let start = 0;
		let cursor = 0;
		while (cursor < cell.length) {
			if (cell.slice(cursor, cursor + 3).toLowerCase() !== '<br') {
				cursor += 1;
				continue;
			}
			let end = cursor + 3;
			while (end < cell.length && (cell[end] ?? '').trim() === '') end += 1;
			if (cell[end] === '/') end += 1;
			while (end < cell.length && (cell[end] ?? '').trim() === '') end += 1;
			if (cell[end] !== '>') {
				cursor += 1;
				continue;
			}
			parts.push(cell.slice(start, cursor));
			start = end + 1;
			cursor = start;
		}
		parts.push(cell.slice(start));
		return parts;
	};
	const renderCell = (cell: string) =>
		splitHtmlBreaks(cell)
			.map(value => {
				const code = /^`([^`]*)`$/.exec(value);
				return code?.[1] !== undefined ? `<code>${escapeXml(code[1])}</code>` : renderPowers(value);
			})
			.join('<br />');
	const headerCells = rows[0] ?? [];
	const bodyRows = rows.slice(2);
	return [
		'\t\t<table>',
		`\t\t\t<thead><tr>${headerCells.map(cell => `<th>${renderCell(cell)}</th>`).join('')}</tr></thead>`,
		'\t\t\t<tbody>',
		...bodyRows.map(
			row => `\t\t\t\t<tr>${row.map(cell => `<td>${renderCell(cell)}</td>`).join('')}</tr>`,
		),
		'\t\t\t</tbody>',
		'\t\t</table>',
	].join('\n');
}

function assignDraftNoticesToChapters(
	chapters: readonly EpubChapter[],
	notices: readonly DraftNoticeEntry[],
): Map<string, Map<number, DraftNoticeEntry[]>> {
	// Map: chapterId -> Map<itemIndex (-1 = prepend to chapter, chapter.items.length = append), DraftNoticeEntry[]>
	const result = new Map<string, Map<number, DraftNoticeEntry[]>>();
	if (notices.length === 0 || chapters.length === 0) return result;

	const addNotice = (chapterId: string, itemIdx: number, notice: DraftNoticeEntry) => {
		let perChapter = result.get(chapterId);
		if (!perChapter) {
			perChapter = new Map<number, DraftNoticeEntry[]>();
			result.set(chapterId, perChapter);
		}
		const list = perChapter.get(itemIdx) ?? [];
		list.push(notice);
		perChapter.set(itemIdx, list);
	};

	for (const notice of notices) {
		// 1) Exact block-level match via `outputLocation` against contributing `sourceLocations`
		let placed = false;
		if (notice.outputLocation) {
			for (const chapter of chapters) {
				for (let i = 0; i < chapter.items.length; i++) {
					if (chapter.items[i]?.sourceLocations?.includes(notice.outputLocation)) {
						addNotice(chapter.id, i, notice);
						placed = true;
						break;
					}
				}
				if (placed) break;
			}
		}
		if (placed) continue;

		// 2) Scan items across all chapters in reading order: prefer the last item containing
		//    `notice.page`, else the last item whose pages are `<= notice.page` (so a mid-chapter
		//    missing page lands directly between its preceding and following pages).
		let exactTarget: { chapterId: string; itemIdx: number } | undefined;
		let precedingTarget: { chapterId: string; itemIdx: number } | undefined;

		for (const chapter of chapters) {
			for (let i = 0; i < chapter.items.length; i++) {
				const item = chapter.items[i];
				if (!item || item.sourcePages.length === 0) continue;
				if (item.sourcePages.includes(notice.page)) {
					exactTarget = { chapterId: chapter.id, itemIdx: i };
				}
				const maxPage = Math.max(...item.sourcePages);
				if (maxPage <= notice.page) {
					precedingTarget = { chapterId: chapter.id, itemIdx: i };
				}
			}
		}

		if (exactTarget) {
			addNotice(exactTarget.chapterId, exactTarget.itemIdx, notice);
		} else if (precedingTarget) {
			addNotice(precedingTarget.chapterId, precedingTarget.itemIdx, notice);
		} else if (chapters[0]) {
			addNotice(chapters[0].id, -1, notice);
		}
	}

	return result;
}

function renderChapterXhtml(
	chapter: EpubChapter,
	language: string,
	noticesByItemIndex?: ReadonlyMap<number, DraftNoticeEntry[]>,
): string {
	const parts: string[] = [];
	const leadingNotices = noticesByItemIndex?.get(-1);
	if (leadingNotices) {
		for (const notice of leadingNotices) {
			parts.push(renderDraftNoticeXhtml(notice));
		}
	}

	for (let i = 0; i < chapter.items.length; i++) {
		const item = chapter.items[i];
		if (!item) continue;
		if (item.kind === 'heading') {
			const level = item.headingLevel ?? 1;
			parts.push(`\t\t<h${level}>${bookMarkdown.renderInline(item.text)}</h${level}>`);
		} else if (item.kind === 'figure') {
			parts.push(renderFigureXhtml(item.text));
		} else if (item.kind === 'code') {
			parts.push(`\t\t${renderListing(item.text, item.firstLine)}`);
		} else if (item.kind === 'table') {
			parts.push(renderTableXhtml(item.text));
		} else {
			parts.push(renderParagraphOrTocXhtml(item.text));
		}

		const itemNotices = noticesByItemIndex?.get(i);
		if (itemNotices) {
			for (const notice of itemNotices) {
				parts.push(renderDraftNoticeXhtml(notice));
			}
		}
	}

	const trailingNotices = noticesByItemIndex?.get(chapter.items.length);
	if (trailingNotices) {
		for (const notice of trailingNotices) {
			parts.push(renderDraftNoticeXhtml(notice));
		}
	}

	const bodyHtml = parts.join('\n');

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE html>',
		`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}">`,
		'<head>',
		`\t<meta charset="UTF-8" />`,
		`\t<title>${escapeXml(chapter.title)}</title>`,
		`\t<link rel="stylesheet" type="text/css" href="styles.css" />`,
		'</head>',
		'<body>',
		`\t<section epub:type="chapter">`,
		bodyHtml,
		'\t</section>',
		'</body>',
		'</html>',
		'',
	].join('\n');
}

function renderCoverXhtml(language: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE html>',
		`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}">`,
		'<head>',
		'\t<meta charset="UTF-8" />',
		'\t<title>Cover</title>',
		'\t<link rel="stylesheet" type="text/css" href="styles.css" />',
		'</head>',
		'<body class="cover-page">',
		'\t<section epub:type="cover">',
		'\t\t<img src="images/cover.png" alt="Book cover" />',
		'\t</section>',
		'</body>',
		'</html>',
		'',
	].join('\n');
}

function renderNavXhtml(title: string, chapters: readonly EpubChapter[], language: string): string {
	const links = chapters
		.map(ch => `\t\t\t\t<li><a href="${escapeXml(ch.filename)}">${escapeXml(ch.title)}</a></li>`)
		.join('\n');

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE html>',
		`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}">`,
		'<head>',
		'\t<meta charset="UTF-8" />',
		`\t<title>${escapeXml(title)} - Table of Contents</title>`,
		'\t<link rel="stylesheet" type="text/css" href="styles.css" />',
		'</head>',
		'<body>',
		'\t<nav epub:type="toc" id="toc">',
		`\t\t<h1>${escapeXml(title)}</h1>`,
		'\t\t<ol>',
		links,
		'\t\t</ol>',
		'\t</nav>',
		'</body>',
		'</html>',
		'',
	].join('\n');
}

function renderContentOpf(
	manifest: BookManifest,
	chapters: readonly EpubChapter[],
	figurePaths: readonly string[],
	hasBookCover: boolean,
): string {
	const bookUuid = `urn:uuid:${randomUUID()}`;
	const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

	const manifestItems = [
		'\t\t<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />',
		'\t\t<item id="css" href="styles.css" media-type="text/css" />',
		...(hasBookCover
			? [
					'\t\t<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml" />',
					'\t\t<item id="cover-image" href="images/cover.png" media-type="image/png" properties="cover-image" />',
				]
			: []),
		...chapters.map(
			ch =>
				`\t\t<item id="${escapeXml(ch.id)}" href="${escapeXml(ch.filename)}" media-type="application/xhtml+xml" />`,
		),
		...figurePaths.map(
			(path, index) =>
				`\t\t<item id="figure-${String(index + 1).padStart(3, '0')}" href="${escapeXml(path)}" media-type="${path.endsWith('.jpg') ? 'image/jpeg' : 'image/png'}" />`,
		),
	].join('\n');

	const spineItems = [
		...(hasBookCover ? ['\t\t<itemref idref="cover" />'] : []),
		...chapters.map(ch => `\t\t<itemref idref="${escapeXml(ch.id)}" />`),
	].join('\n');

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">',
		'\t<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
		`\t\t<dc:identifier id="book-id">${escapeXml(bookUuid)}</dc:identifier>`,
		`\t\t<dc:title>${escapeXml(manifest.title)}</dc:title>`,
		`\t\t<dc:creator>${escapeXml(manifest.author)}</dc:creator>`,
		`\t\t<dc:language>${escapeXml(manifest.language)}</dc:language>`,
		`\t\t<meta property="dcterms:modified">${modifiedIso}</meta>`,
		'\t</metadata>',
		'\t<manifest>',
		manifestItems,
		'\t</manifest>',
		'\t<spine>',
		spineItems,
		'\t</spine>',
		'</package>',
		'',
	].join('\n');
}

const CONTAINER_XML = [
	'<?xml version="1.0" encoding="UTF-8"?>',
	'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
	'\t<rootfiles>',
	'\t\t<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />',
	'\t</rootfiles>',
	'</container>',
	'',
].join('\n');

const DEFAULT_STYLES_CSS = [
	'body {',
	'\tfont-family: Georgia, "Times New Roman", serif;',
	'\tline-height: 1.6;',
	'\tmargin: 1.5em;',
	'}',
	'h1 {',
	'\tfont-size: 1.5em;',
	'\tmargin-top: 1.5em;',
	'\tmargin-bottom: 0.75em;',
	'\tline-height: 1.25;',
	'}',
	'p {',
	'\tmargin: 0 0 0.85em 0;',
	'\ttext-align: justify;',
	'}',
	'blockquote {',
	'\tmargin: 1em 0 1em 0.25em;',
	'\tpadding-left: 0.9em;',
	'\tborder-left: 0.18em solid currentColor;',
	'}',
	'.formula { text-align: center; }',
	MATH_FRACTION_CSS,
	'code { font-family: monospace; }',
	'pre { overflow-x: auto; }',
	'pre.numbered-code {',
	'\tcounter-reset: code-line;',
	'}',
	'.numbered-code .code-line::before {',
	'\tcounter-increment: code-line;',
	'\tcontent: counter(code-line);',
	'\tdisplay: inline-block;',
	'\tmin-width: 3ch;',
	'\tmargin-right: 1ch;',
	'\ttext-align: right;',
	'\tcolor: #777;',
	'\tuser-select: none;',
	'}',
	'p.toc-row {',
	'\tdisplay: flex;',
	'\talign-items: baseline;',
	'\tgap: 0.4em;',
	'\tmargin: 0 0 0.35em 0;',
	'\ttext-align: left;',
	'}',
	'.toc-label {',
	'\tflex: 0 1 auto;',
	'}',
	'.toc-leader {',
	'\tflex: 1 1 1.5em;',
	'\tborder-bottom: 1px dotted currentColor;',
	'\topacity: 0.65;',
	'\ttransform: translateY(-0.2em);',
	'}',
	'.toc-page {',
	'\tflex: 0 0 auto;',
	'\tfont-variant-numeric: tabular-nums;',
	'}',
	'figure {',
	'\tmargin: 1.25em auto;',
	'\ttext-align: center;',
	'}',
	'figure img {',
	'\tdisplay: block;',
	'\tmargin-left: auto;',
	'\tmargin-right: auto;',
	'\tmax-width: 100%;',
	'\theight: auto;',
	'}',
	'table { border-collapse: collapse; }',
	'th, td { padding: 0.25em 0.5em; border: 1px solid currentColor; vertical-align: top; }',
	'td pre { overflow-x: auto; }',
	'.cover-page {',
	'\tmargin: 0;',
	'\tpadding: 0;',
	'}',
	'.cover-page img {',
	'\tmax-width: 100%;',
	'\tmax-height: 100vh;',
	'\twidth: auto;',
	'\tdisplay: block;',
	'\tmargin: 0 auto;',
	'}',
	'.coverage-notice {',
	'\tborder-left: 3px solid currentColor;',
	'\tpadding: 0.5em 0.75em;',
	'\tmargin: 1em 0;',
	'\tfont-size: 0.92em;',
	'}',
	'',
].join('\n');

export async function buildEpubFromWorkspace(options: BuildEpubOptions): Promise<BuildEpubResult> {
	const initialCoverage = inspectWorkspaceCoverage(options.bookDir);
	const needsCanonicalInventoryMigration =
		initialCoverage.status === 'damaged' &&
		initialCoverage.details.startsWith('Canonical source inventory is ');
	if (initialCoverage.status === 'current' || needsCanonicalInventoryMigration) {
		const refreshed = await refreshWorkspaceEvidenceFromSource(options.bookDir, {
			preferPersistedInventory: true,
			deferMissingSourceToPublicationPolicy: true,
		});
		if (!refreshed.ok) {
			throw new Error(`Could not refresh current coverage evidence: ${refreshed.details}`);
		}
	}
	const manifest = readBookManifest(options.bookDir);
	const pages = loadAllPageDocuments(options.bookDir);

	if (pages.length === 0) {
		throw new Error(`No page Markdown files found in ${options.bookDir}/pages`);
	}

	const { chapters, stitchedCount } = stitchPagesAndGroupChapters(pages, manifest.title);
	const coverage = inspectWorkspaceCoverage(options.bookDir);

	const hasBookCover =
		pages
			.find(page => page.frontmatter.page === 1)
			?.blocks.some(block => isBookCoverMarkdown(block.text)) ?? false;
	const figurePaths = [
		...new Set(
			chapters.flatMap(chapter =>
				chapter.items.flatMap(item => {
					if (item.kind !== 'figure') {
						return [];
					}
					const assetPath = figureAssetPathFromMarkdown(item.text);
					return assetPath ? [assetPath] : [];
				}),
			),
		),
	];

	const renderArchive = async (draftNotices: readonly DraftNoticeEntry[]) => {
		const noticesByChapter = assignDraftNoticesToChapters(chapters, draftNotices);
		const zip = new JSZip();
		const expectedAssets = new Map<string, Uint8Array>();
		zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
		zip.file('META-INF/container.xml', CONTAINER_XML, { compression: 'DEFLATE' });
		zip.file('OEBPS/styles.css', options.stylesheet ?? DEFAULT_STYLES_CSS, {
			compression: 'DEFLATE',
		});
		zip.file('OEBPS/nav.xhtml', renderNavXhtml(manifest.title, chapters, manifest.language), {
			compression: 'DEFLATE',
		});
		zip.file('OEBPS/content.opf', renderContentOpf(manifest, chapters, figurePaths, hasBookCover), {
			compression: 'DEFLATE',
		});

		if (hasBookCover) {
			zip.file('OEBPS/cover.xhtml', renderCoverXhtml(manifest.language), {
				compression: 'DEFLATE',
			});
			const coverDiskPath = resolveWorkspacePath(options.bookDir, 'pages', BOOK_COVER_ASSET_PATH);
			if (existsSync(coverDiskPath)) {
				const coverBytes = readFileSync(coverDiskPath);
				expectedAssets.set('OEBPS/images/cover.png', coverBytes);
				zip.file('OEBPS/images/cover.png', coverBytes, { compression: 'STORE' });
			} else if (coverage.status === 'legacy') {
				readFileSync(coverDiskPath);
			}
		}
		for (const figurePath of figurePaths) {
			const figDiskPath = resolveWorkspacePath(options.bookDir, 'pages', figurePath);
			if (existsSync(figDiskPath)) {
				const figBytes = readFileSync(figDiskPath);
				expectedAssets.set(`OEBPS/${figurePath}`, figBytes);
				zip.file(`OEBPS/${figurePath}`, figBytes, { compression: 'STORE' });
			} else if (coverage.status === 'legacy') {
				readFileSync(figDiskPath);
			}
		}

		for (const chapter of chapters) {
			zip.file(
				`OEBPS/${chapter.filename}`,
				renderChapterXhtml(chapter, manifest.language, noticesByChapter.get(chapter.id)),
				{ compression: 'DEFLATE' },
			);
		}

		return {
			buffer: await zip.generateAsync({
				type: 'nodebuffer',
				mimeType: 'application/epub+zip',
			}),
			expectedAssets,
		};
	};

	let archive = await renderArchive([]);
	let { evaluation } = await decideEpubPublication({
		epub: archive.buffer,
		inspection: coverage,
		pages,
		chapterCount: chapters.length,
		expectedAssets: archive.expectedAssets,
		allowUnreviewed: Boolean(options.allowUnreviewed),
		draft: Boolean(options.draft),
		...(options.fallbackAvailable !== undefined
			? { fallbackAvailable: options.fallbackAvailable }
			: {}),
		workspacePages: pages,
		fallbackTitle: manifest.title,
	});

	if (evaluation.allowed && evaluation.isDraft && evaluation.draftNotices.length > 0) {
		archive = await renderArchive(evaluation.draftNotices);
		({ evaluation } = await decideEpubPublication({
			epub: archive.buffer,
			inspection: coverage,
			pages,
			chapterCount: chapters.length,
			expectedAssets: archive.expectedAssets,
			allowUnreviewed: Boolean(options.allowUnreviewed),
			draft: true,
			...(options.fallbackAvailable !== undefined
				? { fallbackAvailable: options.fallbackAvailable }
				: {}),
			workspacePages: pages,
			fallbackTitle: manifest.title,
		}));
	}

	let reportPath: string | undefined;
	if (coverage.status !== 'legacy' && options.writeReport !== false) {
		reportPath = writeCoverageReport(options.bookDir, evaluation.report);
	}
	if (!evaluation.allowed) {
		throw new CoveragePolicyError(evaluation);
	}

	const requestedOutput = resolve(options.outputPath);
	const resolvedOutput = resolveWorkspacePath(dirname(requestedOutput), basename(requestedOutput));
	mkdirSync(dirname(resolvedOutput), { recursive: true });
	writeFileSync(resolvedOutput, archive.buffer);

	return {
		outputPath: resolvedOutput,
		chapterCount: chapters.length,
		pageCount: pages.length,
		stitchedCrossPageParagraphs: stitchedCount,
		coverage,
		report: evaluation.report,
		isDraft: evaluation.isDraft,
		...(reportPath ? { reportPath } : {}),
	};
}
