import type {
	BlockKind,
	NormalizedBBox,
	OcrLine,
	OcrPageResult,
	PageDocument,
} from '../types/domain.ts';

export interface RawReconstructedBlock {
	id: string;
	kind: BlockKind;
	text: string;
	bbox: NormalizedBBox;
	lines: OcrLine[];
}

export interface ReconstructedPageLayout {
	page: number;
	blocks: RawReconstructedBlock[];
	continuesFromPrev: boolean;
	continuesToNext: boolean;
	strippedHeadersFooters: string[];
	runningHeaders: string[];
	runningFooters: string[];
	printedPage: string | undefined;
}

const COMPOUND_PREFIXES = new Set([
	'self',
	'well',
	'non',
	'cross',
	'multi',
	'pre',
	'post',
	're',
	'co',
	'anti',
	'sub',
	'inter',
	'over',
	'under',
	'semi',
	'quasi',
	'all',
	'high',
	'low',
	'full',
	'half',
	'part',
	'real',
	'long',
	'short',
	'single',
	'double',
	'big',
]);

const LIST_ITEM_START_REGEX = /^(?:[•◦▪▸*-]|\d{1,2}[.)])\s+/;

const STANDALONE_PAGE_NUMBER_REGEX =
	/^(?:page\s+)?(?:\d{1,4}|[ivxlcdm]{1,8})(?:\s*(?:of|\/)\s*\d{1,4})?$/i;

const PURE_DOT_LEADER_REGEX = /^[.•·…\s_-]+$/;
const NOISY_DOT_LEADER_REGEX = /^[.•·…\s]{3,}[a-z0-9.•·…\s]{0,4}$/i;
const RIGHT_PAGE_TOKEN_REGEX = /^[:\-•·….\s]*(\d{1,4}|[ivxlcdm]{1,8})[.•·…\s]*$/i;
const EXPLICIT_HEADING_WORDS = new Set([
	'chapter',
	'part',
	'section',
	'appendix',
	'prologue',
	'epilogue',
	'preface',
	'introduction',
	'foreword',
]);

export interface TocEntry {
	label: string;
	page: string;
}

function isAsciiLetter(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWordCharacter(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	return isAsciiLetter(char) || (code >= 48 && code <= 57) || char === '_';
}

function isBoundedDecimal(value: string, maxLength: number): boolean {
	if (value.length < 1 || value.length > maxLength) return false;
	return [...value].every(char => char >= '0' && char <= '9');
}

function isRomanNumeralToken(value: string, maxLength: number): boolean {
	return (
		value.length >= 1 &&
		value.length <= maxLength &&
		[...value].every(char => 'ivxlcdm'.includes(char.toLowerCase()))
	);
}

function isTocPageToken(value: string): boolean {
	return isBoundedDecimal(value, 4) || isRomanNumeralToken(value, 8);
}

function isHeadingKeyword(text: string): boolean {
	let cursor = 0;
	while (isAsciiLetter(text[cursor] ?? '')) cursor += 1;
	return (
		cursor > 0 &&
		EXPLICIT_HEADING_WORDS.has(text.slice(0, cursor).toLowerCase()) &&
		!isAsciiWordCharacter(text[cursor] ?? '')
	);
}

function headingNumberEnd(text: string): number | undefined {
	let cursor = 0;
	while (cursor < 6 && 'ivxlcdmIVXLCDM'.includes(text[cursor] ?? '')) cursor += 1;
	if (cursor === 0) {
		while (cursor < 2 && /\d/.test(text[cursor] ?? '')) cursor += 1;
	}
	const numbering = text.slice(0, cursor);
	return isRomanNumeralToken(numbering, 6) || isBoundedDecimal(numbering, 2) ? cursor : undefined;
}

function skipWhitespace(text: string, cursor: number): number {
	while (text[cursor] !== undefined && (text[cursor] ?? '').trim() === '') cursor += 1;
	return cursor;
}

function isExplicitHeading(text: string): boolean {
	if (isHeadingKeyword(text)) return true;
	let cursor = headingNumberEnd(text);
	if (cursor === undefined) return false;
	cursor = skipWhitespace(text, cursor);
	if (!'.|•—-'.includes(text[cursor] ?? '')) return false;
	cursor += 1;
	const whitespaceEnd = skipWhitespace(text, cursor);
	return whitespaceEnd > cursor && isAsciiLetter(text[whitespaceEnd] ?? '');
}

function scanBackward(
	text: string,
	start: number,
	matches: (character: string) => boolean,
): number {
	let cursor = start;
	while (cursor > 0 && matches(text[cursor - 1] ?? '')) cursor -= 1;
	return cursor;
}

function isTocTrailer(character: string): boolean {
	return character.trim() === '' || '.•·…'.includes(character);
}

function isTocSeparator(character: string): boolean {
	return character.trim() === '' || ':-.•·…'.includes(character);
}

function findInlineDotLeader(
	text: string,
	separatorStart: number,
	pageStart: number,
	page: string,
): TocEntry | undefined {
	for (let cursor = separatorStart; cursor < pageStart; cursor += 1) {
		const leaderStart = cursor;
		while (cursor < pageStart && '.•·…'.includes(text[cursor] ?? '')) cursor += 1;
		if (cursor - leaderStart < 2) continue;
		const label = text.slice(0, leaderStart).trimEnd();
		return label ? { label, page } : undefined;
	}
	return undefined;
}

function hasRunningHeaderPageNumber(text: string): boolean {
	for (let cursor = 0; cursor < text.length; cursor += 1) {
		if (!'|•—-'.includes(text[cursor] ?? '')) continue;
		const left = text.slice(0, cursor).trim();
		const right = text.slice(cursor + 1).trim();
		if (
			(isBoundedDecimal(left, 4) && right.length > 0) ||
			(left.length > 0 && isBoundedDecimal(right, 4))
		)
			return true;
	}
	return false;
}

export function parseTocEntryLine(text: string): TocEntry | undefined {
	let pageStart = text.length;
	while (pageStart > 0 && /[A-Za-z\d]/u.test(text[pageStart - 1] ?? '')) pageStart -= 1;
	const page = text.slice(pageStart);
	if (!isTocPageToken(page)) return undefined;
	let cursor = pageStart;
	const pageWhitespace = cursor;
	while (cursor > 0 && (text[cursor - 1] ?? '').trim() === '') cursor -= 1;
	if (cursor === pageWhitespace) return undefined;
	const leaderEnd = cursor;
	while (cursor > 0 && text[cursor - 1] === '.') cursor -= 1;
	if (leaderEnd - cursor < 3) return undefined;
	const beforeLeader = cursor;
	while (cursor > 0 && (text[cursor - 1] ?? '').trim() === '') cursor -= 1;
	if (cursor === beforeLeader || cursor === 0) return undefined;
	const label = text.slice(0, cursor).trimEnd();
	return label ? { label, page } : undefined;
}

function parseInlineTocEntry(text: string): TocEntry | undefined {
	const end = scanBackward(text, text.length, isTocTrailer);
	const pageStart = scanBackward(text, end, character => /[A-Za-z\d]/u.test(character));
	const page = text.slice(pageStart, end);
	if (!isTocPageToken(page)) return undefined;
	const separatorStart = scanBackward(text, pageStart, isTocSeparator);
	return findInlineDotLeader(text, separatorStart, pageStart, page);
}

function trailingDotLeaderStart(text: string): number | undefined {
	let dots = 0;
	let index = text.length - 1;
	while (index >= 0 && isDotLeaderCharacter(text[index] ?? '')) {
		if ((text[index] ?? '').trim().length > 0) dots += 1;
		index -= 1;
	}
	return dots >= 2 ? index + 1 : undefined;
}

function isDotLeaderCharacter(char: string): boolean {
	return '.•·…'.includes(char) || char.trim().length === 0;
}

function normalizeHeaderFooterKey(text: string): string {
	return text
		.toLowerCase()
		.replace(/\d+/g, '#')
		.replace(/[^\p{L}#]+/gu, ' ')
		.trim();
}

function isTopOrBottomMargin(line: OcrLine): boolean {
	const top = line.bbox.y;
	const bottom = line.bbox.y + line.bbox.height;
	return top < 0.058 || bottom > 0.915;
}

function similarMarginKeys(left: string, right: string): boolean {
	if (left === right) {
		return true;
	}
	if (Math.min(left.length, right.length) < 8 || Math.abs(left.length - right.length) > 1) {
		return false;
	}
	let leftIndex = 0;
	let rightIndex = 0;
	let differences = 0;
	while (leftIndex < left.length && rightIndex < right.length) {
		if (left[leftIndex] === right[rightIndex]) {
			leftIndex += 1;
			rightIndex += 1;
			continue;
		}
		differences += 1;
		if (differences > 1) {
			return false;
		}
		if (left.length >= right.length) leftIndex += 1;
		if (right.length >= left.length) rightIndex += 1;
	}
	return differences + Math.abs(left.length - leftIndex - (right.length - rightIndex)) <= 1;
}

export function detectRepeatingMarginKeys(pages: readonly OcrPageResult[]): Set<string> {
	const keyPages = new Map<string, Set<number>>();
	for (const page of pages) {
		const seenOnPage = new Set<string>();
		for (const line of page.lines) {
			if (!isTopOrBottomMargin(line)) {
				continue;
			}
			const key = normalizeHeaderFooterKey(line.text);
			if (key.length >= 3 && !seenOnPage.has(key)) {
				seenOnPage.add(key);
				const occurrences = keyPages.get(key) ?? new Set<number>();
				occurrences.add(page.page);
				keyPages.set(key, occurrences);
			}
		}
	}

	const minOccurrences = Math.max(2, Math.floor(pages.length * 0.35));
	const repeating = new Set<string>();
	for (const [key, occurrences] of keyPages) {
		const matchingPages = new Set(occurrences);
		for (const [otherKey, otherPages] of keyPages) {
			if (otherKey !== key && similarMarginKeys(key, otherKey)) {
				for (const page of otherPages) matchingPages.add(page);
			}
		}
		const orderedPages = [...matchingPages].sort((a, b) => a - b);
		const repeatedNearby = orderedPages.some(
			(page, index) => index > 0 && page - (orderedPages[index - 1] ?? page) <= 2,
		);
		if (matchingPages.size >= minOccurrences || repeatedNearby) {
			repeating.add(key);
		}
	}
	return repeating;
}

export function isRunningHeaderOrFooter(
	line: OcrLine,
	repeatingMarginKeys: ReadonlySet<string>,
): boolean {
	if (!isTopOrBottomMargin(line)) {
		return false;
	}
	const trimmed = line.text.trim();
	if (STANDALONE_PAGE_NUMBER_REGEX.test(trimmed)) {
		return true;
	}
	if (hasRunningHeaderPageNumber(trimmed)) {
		return true;
	}
	const key = normalizeHeaderFooterKey(trimmed);
	return repeatingMarginKeys.has(key);
}

function computeMedian(values: readonly number[]): number {
	if (values.length === 0) {
		return 0.012;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted[mid] ?? 0.012;
}

export function mergeBBoxes(lines: readonly OcrLine[]): NormalizedBBox {
	const first = lines[0];
	if (!first) {
		return { x: 0, y: 0, width: 0, height: 0 };
	}
	let minX = first.bbox.x;
	let minY = first.bbox.y;
	let maxX = first.bbox.x + first.bbox.width;
	let maxY = first.bbox.y + first.bbox.height;

	for (const line of lines) {
		minX = Math.min(minX, line.bbox.x);
		minY = Math.min(minY, line.bbox.y);
		maxX = Math.max(maxX, line.bbox.x + line.bbox.width);
		maxY = Math.max(maxY, line.bbox.y + line.bbox.height);
	}

	return {
		x: Math.min(1, Math.max(0, minX)),
		y: Math.min(1, Math.max(0, minY)),
		width: Math.min(1, Math.max(0, maxX - minX)),
		height: Math.min(1, Math.max(0, maxY - minY)),
	};
}

function isDotLeaderSegment(line: OcrLine, medianHeight: number): boolean {
	const trimmed = line.text.trim();
	if (!trimmed) {
		return true;
	}
	if (PURE_DOT_LEADER_REGEX.test(trimmed)) {
		return true;
	}
	if (line.bbox.height <= medianHeight * 0.6 && NOISY_DOT_LEADER_REGEX.test(trimmed)) {
		return true;
	}
	return false;
}

function normalizeRomanNumeralPrefix(text: string): string {
	return text.replace(/^([IVXLCDM]+)(\.\s+)/i, (full, prefix: string, suffix: string) => {
		const normalized = prefix.replaceAll('l', 'I').toUpperCase();
		return /^[IVXLCDM]+$/.test(normalized) ? `${normalized}${suffix}` : full;
	});
}

function stripTocLabelTrailingNoise(text: string): string {
	let cursor = text.length;
	while (cursor > 0 && isDotLeaderCharacter(text[cursor - 1] ?? '')) cursor -= 1;
	return text.slice(0, cursor);
}

function cleanTocLabel(rawLabel: string): string {
	const strippedDots = stripTocLabelTrailingNoise(
		rawLabel.slice(0, trailingDotLeaderStart(rawLabel) ?? rawLabel.length),
	)
		.replace(/\s+/g, ' ')
		.trim();
	return normalizeRomanNumeralPrefix(strippedDots);
}

function areLinesOnSameHorizontalRow(
	rowLines: readonly OcrLine[],
	candidate: OcrLine,
	medianHeight: number,
): boolean {
	const textLines = rowLines.filter(l => l.bbox.height > medianHeight * 0.55);
	const referenceLines = textLines.length > 0 ? textLines : rowLines;

	const refTop = Math.min(...referenceLines.map(l => l.bbox.y));
	const refBottom = Math.max(...referenceLines.map(l => l.bbox.y + l.bbox.height));
	const refCenter = (refTop + refBottom) * 0.5;

	const candTop = candidate.bbox.y;
	const candBottom = candidate.bbox.y + candidate.bbox.height;
	const candCenter = (candTop + candBottom) * 0.5;

	const overlap = Math.min(refBottom, candBottom) - Math.max(refTop, candTop);
	const minHeight = Math.min(refBottom - refTop, candidate.bbox.height);
	if (minHeight > 0 && overlap / minHeight >= 0.35) {
		return true;
	}

	if (Math.abs(candCenter - refCenter) <= medianHeight * 0.55) {
		return true;
	}

	// Dot leaders sit along the bottom baseline of the row
	if (Math.abs(candBottom - refBottom) <= medianHeight * 0.45) {
		return true;
	}

	return false;
}

export function consolidateHorizontalRows(
	lines: readonly OcrLine[],
	medianHeight: number,
): OcrLine[] {
	if (lines.length === 0) {
		return [];
	}

	const sortedByBaseline = [...lines].sort((a, b) => {
		const aBottom = a.bbox.y + a.bbox.height;
		const bBottom = b.bbox.y + b.bbox.height;
		if (Math.abs(aBottom - bBottom) > medianHeight * 0.45) {
			return a.bbox.y - b.bbox.y;
		}
		return a.bbox.x - b.bbox.x;
	});

	const rows: OcrLine[][] = [];
	for (const line of sortedByBaseline) {
		const currentRow = rows.at(-1);
		if (!currentRow || !areLinesOnSameHorizontalRow(currentRow, line, medianHeight)) {
			rows.push([line]);
		} else {
			currentRow.push(line);
		}
	}

	const consolidated: OcrLine[] = [];

	for (const row of rows) {
		row.sort((a, b) => a.bbox.x - b.bbox.x);

		let hasDotLeader = false;
		const meaningfulSegments: OcrLine[] = [];

		for (const seg of row) {
			if (isDotLeaderSegment(seg, medianHeight)) {
				hasDotLeader = true;
				continue;
			}
			if (trailingDotLeaderStart(seg.text) !== undefined) {
				hasDotLeader = true;
			}
			meaningfulSegments.push(seg);
		}

		if (meaningfulSegments.length === 0) {
			continue;
		}

		if (meaningfulSegments.length === 1) {
			const single = meaningfulSegments[0];
			if (!single) continue;
			const inlineMatch = parseInlineTocEntry(single.text.trim());
			if (inlineMatch) {
				const label = cleanTocLabel(inlineMatch.label);
				const pageNum = inlineMatch.page;
				if (label && pageNum) {
					consolidated.push({
						text: `${label} ... ${pageNum}`,
						confidence: single.confidence,
						bbox: mergeBBoxes(row),
					});
					continue;
				}
			}

			const cleanedSingleText = hasDotLeader
				? cleanTocLabel(single.text)
				: normalizeRomanNumeralPrefix(single.text.trim());
			if (cleanedSingleText) {
				consolidated.push({
					text: cleanedSingleText,
					confidence: single.confidence,
					bbox: single.bbox,
				});
			}
			continue;
		}

		const lastSeg = meaningfulSegments.at(-1);
		const prevSeg = meaningfulSegments.at(-2);
		const rightPageMatch = RIGHT_PAGE_TOKEN_REGEX.exec(lastSeg?.text.trim() ?? '');

		const horizontalGap =
			lastSeg && prevSeg ? lastSeg.bbox.x - (prevSeg.bbox.x + prevSeg.bbox.width) : 0;
		const isRightAlignedPageNum =
			Boolean(rightPageMatch?.[1]) &&
			lastSeg !== undefined &&
			(lastSeg.bbox.x >= 0.72 || hasDotLeader || horizontalGap >= 0.08);

		if (isRightAlignedPageNum && rightPageMatch?.[1] && lastSeg) {
			const pageToken = rightPageMatch[1];
			const leftSegments = meaningfulSegments.slice(0, -1);
			const rawLabel = leftSegments.map(s => s.text.trim()).join(' ');
			const label = cleanTocLabel(rawLabel);

			if (label) {
				// Weight confidence primarily by the label segments so a leading dot before a page number (. 2) doesn't false-flag
				const labelWeight = leftSegments.reduce((acc, s) => acc + Math.max(1, s.text.length), 0);
				const labelWeightedConf =
					leftSegments.reduce((acc, s) => acc + s.confidence * Math.max(1, s.text.length), 0) /
					Math.max(1, labelWeight);
				const pageConf = Math.max(0.88, lastSeg.confidence);
				const rowConfidence = Math.min(1, labelWeightedConf * 0.9 + pageConf * 0.1);

				consolidated.push({
					text: `${label} ... ${pageToken}`,
					confidence: rowConfidence,
					bbox: mergeBBoxes(row),
				});
				continue;
			}
		}

		// Standard multi-segment horizontal line (e.g. "I." + "The Interview Process")
		const combinedText = normalizeRomanNumeralPrefix(
			meaningfulSegments
				.map(s => s.text.trim())
				.join(' ')
				.replace(/\s+/g, ' ')
				.trim(),
		);
		const totalChars = meaningfulSegments.reduce((acc, s) => acc + Math.max(1, s.text.length), 0);
		const weightedConf =
			meaningfulSegments.reduce((acc, s) => acc + s.confidence * Math.max(1, s.text.length), 0) /
			Math.max(1, totalChars);

		consolidated.push({
			text: combinedText,
			confidence: weightedConf,
			bbox: mergeBBoxes(meaningfulSegments),
		});
	}

	return consolidated;
}

export function isTocEntryLine(text: string): boolean {
	return parseTocEntryLine(text.trim()) !== undefined;
}

export function joinLinesWithDehyphenation(lines: readonly OcrLine[]): string {
	if (lines.length === 0) {
		return '';
	}
	let result = lines[0]?.text.trim() ?? '';

	for (let i = 1; i < lines.length; i++) {
		const nextText = lines[i]?.text.trim() ?? '';
		if (!nextText) {
			continue;
		}

		const hyphenMatch = trailingHyphenWord(result);
		const nextStartsLower = startsWithTwoLowercaseLetters(nextText);

		if (hyphenMatch && nextStartsLower) {
			const prefix = hyphenMatch.prefix.toLowerCase();
			if (COMPOUND_PREFIXES.has(prefix)) {
				result = `${result.slice(0, hyphenMatch.hyphenIndex)}-${nextText}`;
			} else {
				result = `${result.slice(0, hyphenMatch.hyphenIndex)}${nextText}`;
			}
		} else {
			result = `${result} ${nextText}`;
		}
	}

	return result.replace(/\s+/g, ' ').trim();
}

function trailingHyphenWord(text: string): { prefix: string; hyphenIndex: number } | null {
	let hyphenIndex = text.length - 1;
	while (hyphenIndex >= 0 && /\s/.test(text[hyphenIndex] ?? '')) hyphenIndex -= 1;
	if (!'-‐‑'.includes(text[hyphenIndex] ?? '')) return null;
	let wordStart = hyphenIndex - 1;
	while (wordStart >= 0 && isAsciiLetter(text[wordStart] ?? '')) wordStart -= 1;
	const prefix = text.slice(wordStart + 1, hyphenIndex);
	return prefix.length >= 2 ? { prefix, hyphenIndex } : null;
}

function startsWithTwoLowercaseLetters(text: string): boolean {
	const first = text.codePointAt(0) ?? 0;
	const second = text.codePointAt(1) ?? 0;
	return first >= 97 && first <= 122 && second >= 97 && second <= 122;
}

function isHeadingLine(line: OcrLine, medianHeight: number, bodyWidth = 0.8): boolean {
	const text = line.text.trim();
	if (!text || text.length > 95) {
		return false;
	}
	if (isTocEntryLine(text)) {
		return false;
	}
	if (/[,;.!?]$/.test(text) || LIST_ITEM_START_REGEX.test(text)) {
		return false;
	}
	if (isExplicitHeading(text)) {
		return true;
	}
	if (line.bbox.height >= medianHeight * 1.18 && /^[A-Z0-9]/.test(text)) {
		return true;
	}
	// Short standalone title line near top of page
	if (
		line.bbox.y < 0.28 &&
		line.bbox.width < bodyWidth * 0.55 &&
		/^[A-Z][A-Za-z0-9\s,&:'’-]{2,55}$/.test(text)
	) {
		return true;
	}
	return false;
}

function shouldStartNewBlock(
	prevLine: OcrLine,
	currLine: OcrLine,
	medianHeight: number,
	leftMargin: number,
	rightMargin: number,
): boolean {
	if (isTocEntryLine(prevLine.text) || isTocEntryLine(currLine.text)) {
		return true;
	}

	const bodyWidth = Math.max(0.2, rightMargin - leftMargin);
	if (
		isHeadingLine(prevLine, medianHeight, bodyWidth) ||
		isHeadingLine(currLine, medianHeight, bodyWidth)
	) {
		return true;
	}

	if (LIST_ITEM_START_REGEX.test(currLine.text.trim())) {
		return true;
	}

	const prevBottom = prevLine.bbox.y + prevLine.bbox.height;
	const verticalGap = currLine.bbox.y - prevBottom;
	if (verticalGap > medianHeight * 0.72) {
		return true;
	}

	const currIndent = currLine.bbox.x - leftMargin;
	const prevIndent = prevLine.bbox.x - leftMargin;
	if (
		currIndent > 0.025 &&
		currIndent - prevIndent > 0.018 &&
		/[.!?:"”’)]$/.test(prevLine.text.trim())
	) {
		return true;
	}

	const prevRight = prevLine.bbox.x + prevLine.bbox.width;
	if (rightMargin - prevRight > bodyWidth * 0.2 && /[.!?:"”’)]$/.test(prevLine.text.trim())) {
		return true;
	}

	return false;
}

export function detectContinuesFromPrev(
	firstBlock: Pick<RawReconstructedBlock, 'kind' | 'text'> | undefined,
): boolean {
	if (firstBlock?.kind !== 'paragraph') {
		return false;
	}
	const trimmed = firstBlock.text.trim();
	if (isTocEntryLine(trimmed)) {
		return false;
	}
	return /^[a-z,;—–-]/.test(trimmed);
}

export function detectContinuesToNext(
	lastBlock:
		| (Pick<RawReconstructedBlock, 'kind' | 'text' | 'bbox'> &
				Partial<Pick<RawReconstructedBlock, 'lines'>>)
		| undefined,
): boolean {
	if (lastBlock?.kind !== 'paragraph') {
		return false;
	}
	const trimmed = lastBlock.text.trim();
	if (!trimmed || isTocEntryLine(trimmed)) {
		return false;
	}
	// Short trailing signature or caption lines at the bottom of a page do not continue
	if (trimmed.length < 45 && (lastBlock.lines?.length ?? 1) === 1 && lastBlock.bbox.width < 0.45) {
		return false;
	}
	return !/[.!?:"”’)\]]$/.test(trimmed);
}

export function linkParagraphContinuations(documents: readonly PageDocument[]): void {
	for (let i = 1; i < documents.length; i += 1) {
		const current = documents[i];
		const previous = documents[i - 1];
		const first = current?.blocks[0];
		const last = previous?.blocks.at(-1);
		if (
			current &&
			previous &&
			first &&
			last &&
			current.frontmatter.page === previous.frontmatter.page + 1 &&
			first.bbox.y <= 0.2 &&
			last.bbox.y + last.bbox.height >= 0.8 &&
			detectContinuesFromPrev(first) &&
			detectContinuesToNext(last)
		) {
			previous.frontmatter.continuesToNext = true;
			current.frontmatter.continuesFromPrev = true;
		}
	}
}

export function reconstructPageLayout(
	pageResult: OcrPageResult,
	repeatingMarginKeys: ReadonlySet<string> = new Set(),
): ReconstructedPageLayout {
	const strippedHeadersFooters: string[] = [];
	const runningHeaders: string[] = [];
	const runningFooters: string[] = [];
	const pageNumberCandidates = pageResult.lines.filter(
		line =>
			isRunningHeaderOrFooter(line, repeatingMarginKeys) &&
			STANDALONE_PAGE_NUMBER_REGEX.test(line.text.trim()),
	);
	const printedPageLine =
		pageNumberCandidates.find(line => line.bbox.y + line.bbox.height > 0.915) ??
		pageNumberCandidates[0];
	const printedPage = printedPageLine?.text.trim();
	const rawContentLines: OcrLine[] = [];

	for (const line of pageResult.lines) {
		if (isRunningHeaderOrFooter(line, repeatingMarginKeys)) {
			const text = line.text.trim();
			strippedHeadersFooters.push(text);
			if (line === printedPageLine) {
				continue;
			}
			if (line.bbox.y < 0.058) {
				runningHeaders.push(text);
			} else {
				runningFooters.push(text);
			}
		} else {
			rawContentLines.push(line);
		}
	}

	if (rawContentLines.length === 0) {
		return {
			page: pageResult.page,
			blocks: [],
			continuesFromPrev: false,
			continuesToNext: false,
			strippedHeadersFooters,
			runningHeaders,
			runningFooters,
			printedPage,
		};
	}

	const rawMedianHeight = computeMedian(
		rawContentLines.filter(l => l.bbox.height > 0.006).map(l => l.bbox.height),
	);
	const contentLines = consolidateHorizontalRows(rawContentLines, rawMedianHeight);

	if (contentLines.length === 0) {
		return {
			page: pageResult.page,
			blocks: [],
			continuesFromPrev: false,
			continuesToNext: false,
			strippedHeadersFooters,
			runningHeaders,
			runningFooters,
			printedPage,
		};
	}

	const medianHeight = computeMedian(contentLines.map(l => l.bbox.height));
	const leftMargin = Math.min(...contentLines.map(l => l.bbox.x));
	const rightMargin = Math.max(...contentLines.map(l => l.bbox.x + l.bbox.width));

	const lineGroups: OcrLine[][] = [];
	for (const line of contentLines) {
		const currentGroup = lineGroups.at(-1);
		const prevLine = currentGroup?.at(-1);

		if (
			!currentGroup ||
			!prevLine ||
			shouldStartNewBlock(prevLine, line, medianHeight, leftMargin, rightMargin)
		) {
			lineGroups.push([line]);
		} else {
			currentGroup.push(line);
		}
	}

	const bodyWidth = Math.max(0.2, rightMargin - leftMargin);
	const blocks: RawReconstructedBlock[] = lineGroups.map((group, idx) => {
		const firstLine = group[0];
		const kind: BlockKind =
			group.length === 1 && firstLine && isHeadingLine(firstLine, medianHeight, bodyWidth)
				? 'heading'
				: 'paragraph';

		return {
			id: `p${pageResult.page}-b${idx + 1}`,
			kind,
			text: joinLinesWithDehyphenation(group),
			bbox: mergeBBoxes(group),
			lines: group,
		};
	});

	return {
		page: pageResult.page,
		blocks,
		continuesFromPrev: detectContinuesFromPrev(blocks[0]),
		continuesToNext: detectContinuesToNext(blocks.at(-1)),
		strippedHeadersFooters,
		runningHeaders,
		runningFooters,
		printedPage,
	};
}
