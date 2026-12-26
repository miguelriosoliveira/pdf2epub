import type { NormalizedBBox } from '../types/domain.ts';
import { decodeHtmlEntities, stripHtmlMarkupTags, stripMarkupTags } from './html-entities.ts';
import {
	type AttributedFinding,
	type CheckpointInput,
	type CheckpointOutputItem,
	type CheckpointReconciliationResult,
	type CoverageCheckpoint,
	type FindingCategory,
	type MultiCheckpointReconciliationResult,
	type NavigationTarget,
	type OutputObservationInput,
	type ReconciledRegion,
	type ReconciliationFinding,
	reconcileCheckpoints,
	type SourceInventoryInput,
	type SourceRegionInput,
	type TableCellSpan,
} from './matcher.ts';
import type { CoverageRegion } from './model.ts';
import { isValidMeasuredBBox } from './provenance.ts';

export type PreservedUncertainEvidence = {
	regionId: string;
	page: number;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	sourceLines: string[];
	sourceMarkKinds: string[];
	outputLocations: string[];
	outputText: string;
	observations: OutputObservationInput[];
	missingEvidence: string[];
};

export type KindCheckFinding = ReconciliationFinding & {
	detailKind?:
		| 'missing-sentence'
		| 'missing-line'
		| 'missing-footnote-anchor'
		| 'missing-blank-row'
		| 'indentation-altered'
		| 'line-numbering-lost'
		| 'syntax-completed'
		| 'missing-table-row'
		| 'missing-table-column'
		| 'missing-table-cell'
		| 'table-span-mismatch'
		| 'empty-cell-altered'
		| 'lost-visual-mark'
		| 'equation-clipped'
		| 'omitted-equation-component'
		| 'misread-equation-glyph'
		| 'cropped-figure-label'
		| 'missing-figure-label'
		| 'missing-figure-connector'
		| 'lost-caption-link'
		| 'heading-numeral-lost'
		| 'heading-numeral-altered'
		| 'heading-hierarchy-invalid'
		| 'navigation-target-missing'
		| 'navigation-target-mismatch'
		| 'uncertain-classification';
};

export type KindVerificationResult = {
	regionId: string;
	kind: CoverageRegion['kind'];
	ok: boolean;
	findings: KindCheckFinding[];
	preservedEvidence?: PreservedUncertainEvidence;
};

export type BookKindVerificationContext = {
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	input: CheckpointInput;
	reconciled: CheckpointReconciliationResult;
	navigationTargets?: NavigationTarget[];
};

export type VerifiedCheckpointResult = CheckpointReconciliationResult & {
	kindResults: KindVerificationResult[];
	preservedEvidence: PreservedUncertainEvidence[];
};

export type MultiCheckpointVerifiedResult = {
	byCheckpoint: Partial<Record<CoverageCheckpoint, VerifiedCheckpointResult>>;
	earliestFindings: AttributedFinding[];
	earliestFailingCheckpoint: CoverageCheckpoint | null;
	preservedEvidence: PreservedUncertainEvidence[];
};

// ─── Shared Geometry & Token Helpers ─────────────────────────────────────────

function bboxArea(b: NormalizedBBox): number {
	return Math.max(0, b.width) * Math.max(0, b.height);
}

function bboxContainment(inner: NormalizedBBox, outer: NormalizedBBox): number {
	const area = bboxArea(inner);
	if (area <= 0) return 0;
	const x1 = Math.max(inner.x, outer.x);
	const y1 = Math.max(inner.y, outer.y);
	const x2 = Math.min(inner.x + inner.width, outer.x + outer.width);
	const y2 = Math.min(inner.y + inner.height, outer.y + outer.height);
	if (x2 <= x1 || y2 <= y1) return 0;
	return ((x2 - x1) * (y2 - y1)) / area;
}

function normalizeWs(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function navHrefMatchesExpected(actualHref: string, expectedHref: string): boolean {
	if (actualHref === expectedHref) return true;
	if (!expectedHref.includes('#')) {
		const actualFile = actualHref.split('#')[0] ?? actualHref;
		return actualFile === expectedHref;
	}
	return false;
}

function dehyphenate(text: string): string {
	return text.replace(/(\p{L})-[\p{Zs}\t]*\r?\n[\p{Zs}\t]*(\p{L})/gu, '$1$2');
}

function tokenizeWords(text: string): string[] {
	const normalized = dehyphenate(text).replace(/<\/?(?:sup|sub)\b[^>]*>/gi, ' ');
	const matches = normalized.match(/[\p{L}\p{N}]+/gu);
	return matches ? matches.map(m => m.toLowerCase()) : [];
}

function sourceNativeLines(source: SourceRegionInput): string[] {
	return source.lines.map(l => l.nativeText).filter((t): t is string => t !== undefined);
}

function outputItemText(item: CheckpointOutputItem): string {
	return item.text ?? item.lines.join('\n');
}

function splitSentences(text: string): string[] {
	const normalized = normalizeWs(dehyphenate(text));
	if (normalized.length === 0) return [];
	const sentences: string[] = [];
	let sentenceStart = 0;

	for (let punctuationIndex = 0; punctuationIndex < normalized.length; punctuationIndex++) {
		const punctuation = normalized[punctuationIndex];
		if (punctuation !== '.' && punctuation !== '!' && punctuation !== '?') continue;

		let cursor = punctuationIndex + 1;
		while (cursor < normalized.length) {
			const character = normalized[cursor];
			if (
				character === '"' ||
				character === "'" ||
				character === '”' ||
				character === '’' ||
				character === ')' ||
				character === ']' ||
				/[⁰¹²³⁴⁵⁶⁷⁸⁹†‡]/u.test(character ?? '')
			) {
				cursor++;
				continue;
			}
			if (character === '[') {
				const closingBracket = normalized.indexOf(']', cursor + 1);
				if (closingBracket < 0) break;
				cursor = closingBracket + 1;
				continue;
			}
			if (normalized.startsWith('<sup', cursor)) {
				const openingEnd = normalized.indexOf('>', cursor + 4);
				const closingStart = openingEnd >= 0 ? normalized.indexOf('</sup>', openingEnd + 1) : -1;
				if (closingStart < 0) break;
				cursor = closingStart + '</sup>'.length;
				continue;
			}
			break;
		}

		if (!/\s/u.test(normalized[cursor] ?? '')) continue;
		const sentence = normalized.slice(sentenceStart, punctuationIndex + 1);
		if (/[\p{L}\p{N}]/u.test(sentence)) {
			sentences.push(sentence.trim() + normalized.slice(punctuationIndex + 1, cursor));
		}
		while (cursor < normalized.length && /\s/u.test(normalized[cursor] ?? '')) cursor++;
		sentenceStart = cursor;
		punctuationIndex = cursor - 1;
	}

	const tail = normalized.slice(sentenceStart);
	if (/[\p{L}\p{N}]/u.test(tail)) sentences.push(tail.trim());
	return sentences;
}

function buildPreservedEvidence(
	source: SourceRegionInput,
	reconciled: ReconciledRegion | undefined,
	outputText: string,
	missingEvidence: string[],
): PreservedUncertainEvidence {
	return {
		regionId: source.id,
		page: source.page,
		kind: source.kind,
		bbox: source.bbox,
		sourceLines: sourceNativeLines(source),
		sourceMarkKinds: (source.marks ?? []).map(m => m.kind),
		outputLocations: (reconciled?.outputs ?? []).map(o => o.location),
		outputText,
		observations: reconciled?.observations ?? [],
		missingEvidence,
	};
}

function unionBBoxes(boxes: readonly NormalizedBBox[]): NormalizedBBox | undefined {
	if (boxes.length === 0) return undefined;
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const b of boxes) {
		minX = Math.min(minX, b.x);
		minY = Math.min(minY, b.y);
		maxX = Math.max(maxX, b.x + b.width);
		maxY = Math.max(maxY, b.y + b.height);
	}
	return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
}

/**
 * Match a needle token sequence using bounded-window LCS over unconsumed haystack tokens,
 * preferring matches at or after `preferredCursor`. Consumes the matched indices when coverage
 * meets `required`, preventing repeated vocabulary or identical-template sibling sentences from
 * masking an omitted sentence while remaining immune to isolated OCR typos.
 */
function matchLocalizedUnconsumed(
	needle: readonly string[],
	haystack: readonly string[],
	used: boolean[],
	preferredCursor: number,
	required: number,
): { matched: boolean; coverage: number; nextCursor: number } {
	if (needle.length === 0) {
		return { matched: true, coverage: 1, nextCursor: preferredCursor };
	}
	if (haystack.length === 0) {
		return { matched: false, coverage: 0, nextCursor: preferredCursor };
	}

	const windowLen = Math.max(needle.length * 2 + 4, needle.length + 8);
	// Pigeonhole prefix: any match achieving `required` coverage must include at least one of the
	// first `maxSkipped + 1` needle tokens.
	const maxSkipped = Math.min(needle.length - 1, Math.floor(needle.length * (1 - required)));
	const anchors = new Set<string>();
	for (let k = 0; k <= maxSkipped; k++) {
		const tok = needle[k];
		if (tok !== undefined) anchors.add(tok);
	}

	const evaluateStart = (start: number): { indices: number[]; coverage: number } => {
		const end = Math.min(haystack.length, start + windowLen);
		const win: Array<{ idx: number; tok: string }> = [];
		for (let j = start; j < end; j++) {
			const tok = haystack[j];
			if (!used[j] && tok !== undefined) {
				win.push({ idx: j, tok });
			}
		}
		const n = needle.length;
		const m = win.length;
		if (m === 0) return { indices: [], coverage: 0 };

		const cols = m + 1;
		const dp = new Uint16Array((n + 1) * cols);
		for (let i = 1; i <= n; i++) {
			const nTok = needle[i - 1];
			const rowOffset = i * cols;
			const prevRowOffset = (i - 1) * cols;
			for (let j = 1; j <= m; j++) {
				if (nTok === win[j - 1]?.tok) {
					dp[rowOffset + j] = (dp[prevRowOffset + j - 1] ?? 0) + 1;
				} else {
					const up = dp[prevRowOffset + j] ?? 0;
					const left = dp[rowOffset + j - 1] ?? 0;
					dp[rowOffset + j] = Math.max(up, left);
				}
			}
		}

		// Backtrack the leftmost (tightest-prefix) LCS so repeated words in a following sentence
		// within the lookahead window are never consumed prematurely!
		const indices: number[] = [];
		let i = n;
		let j = m;
		while (i > 0 && j > 0) {
			const cur = dp[i * cols + j] ?? 0;
			if ((dp[i * cols + j - 1] ?? 0) === cur) {
				j--;
			} else if ((dp[(i - 1) * cols + j] ?? 0) === cur) {
				i--;
			} else {
				const wEntry = win[j - 1];
				if (wEntry) indices.push(wEntry.idx);
				i--;
				j--;
			}
		}
		indices.reverse();
		return { indices, coverage: indices.length / n };
	};

	const searchRange = (from: number, to: number): { indices: number[]; coverage: number } => {
		let best: { indices: number[]; coverage: number } = { indices: [], coverage: 0 };
		for (let i = from; i < to; i++) {
			if (used[i]) continue;
			const tok = haystack[i];
			if (tok === undefined || !anchors.has(tok)) continue;
			const res = evaluateStart(i);
			if (res.coverage > best.coverage) {
				best = res;
				if (best.coverage >= 1) break;
			}
		}
		return best;
	};

	let best = searchRange(preferredCursor, haystack.length);
	if (best.coverage < required && preferredCursor > 0) {
		const earlier = searchRange(0, preferredCursor);
		if (earlier.coverage > best.coverage) {
			best = earlier;
		}
	}

	if (best.coverage >= required) {
		for (const idx of best.indices) {
			used[idx] = true;
		}
		const lastIdx = best.indices.at(-1);
		const nextCursor =
			lastIdx !== undefined && lastIdx + 1 > preferredCursor ? lastIdx + 1 : preferredCursor;
		return { matched: true, coverage: best.coverage, nextCursor };
	}

	return { matched: false, coverage: best.coverage, nextCursor: preferredCursor };
}

// ─── 1. Prose Verifier (Prose, Footnote, Annotation) ─────────────────────────

const SUPERSCRIPT_DIGITS: Record<string, string> = {
	'⁰': '0',
	'¹': '1',
	'²': '2',
	'³': '3',
	'⁴': '4',
	'⁵': '5',
	'⁶': '6',
	'⁷': '7',
	'⁸': '8',
	'⁹': '9',
};

function extractFootnoteAnchors(text: string): string[] {
	const anchors: string[] = [];
	// Markdown footnote anchors like [^1], [^note]
	for (const m of text.matchAll(/\[\^([^\]]+)\]/g)) {
		if (m[1]) anchors.push(m[1].trim());
	}
	// Bracketed numeric footnotes like [1], [12]
	for (const m of text.matchAll(/\[(\d{1,3})\]/g)) {
		if (m[1]) anchors.push(m[1]);
	}
	// HTML superscript anchors <sup>1</sup>, <sup>12</sup>, <sup>†</sup>
	for (const m of text.matchAll(/<sup\b[^>]*>\s*(\d{1,3}|[†‡*])\s*<\/sup>/gi)) {
		if (m[1]) anchors.push(m[1]);
	}
	// Multi-digit Unicode superscripts like ¹², ⁰, ³
	for (const m of text.matchAll(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g)) {
		if (m[0]) {
			const mapped = m[0].replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, ch => SUPERSCRIPT_DIGITS[ch] ?? ch);
			anchors.push(mapped);
		}
	}
	// Dagger / double-dagger footnote symbols
	for (const m of text.matchAll(/[†‡]/g)) {
		if (m[0]) anchors.push(m[0]);
	}
	return anchors;
}

function normalizeAnchorToken(anchor: string): string {
	return anchor
		.replace(/^\[|\]$/g, '')
		.replace(/^\^/, '')
		.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, ch => SUPERSCRIPT_DIGITS[ch] ?? ch)
		.trim();
}

function buildDehyphenatedLineSegments(nativeLines: readonly string[]): string[] {
	const segments: string[] = [];
	let prevEndedHyphen = false;
	for (let i = 0; i < nativeLines.length; i++) {
		const raw = nativeLines[i] ?? '';
		let seg = raw;
		if (prevEndedHyphen) {
			// Leading word fragment was already rejoined onto the previous line.
			seg = seg.replace(/^\s*\p{L}+/u, '');
		}
		const nextLine = nativeLines[i + 1];
		const trailingHyphen = /(\p{L})-\s*$/u.exec(raw);
		const nextFragment = nextLine ? /^\s*(\p{L}+)/u.exec(nextLine) : null;
		if (trailingHyphen && nextFragment?.[1]) {
			seg = `${seg.replace(/-\s*$/, '')}${nextFragment[1]}`;
			prevEndedHyphen = true;
		} else {
			prevEndedHyphen = false;
		}
		segments.push(seg);
	}
	return segments;
}

export function verifyProseRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	outputText: string;
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
}): KindVerificationResult {
	const { source, outputItems, outputText, checkpoint, reconciled } = options;
	const findings: KindCheckFinding[] = [];
	const loc = reconciled?.outputs[0]?.location ?? outputItems[0]?.location;

	if (source.uncertainClassification || source.kind === 'unknown') {
		const preservedEvidence = buildPreservedEvidence(source, reconciled, outputText, [
			'Region kind classification is uncertain',
		]);
		findings.push({
			checkpoint,
			category: 'uncertain',
			detailKind: 'uncertain-classification',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Uncertain classification for region ${source.id}; evidence preserved for review`,
		});
		return { regionId: source.id, kind: source.kind, ok: false, findings, preservedEvidence };
	}

	const nativeLines = sourceNativeLines(source);
	const expectedText = nativeLines.length > 0 ? nativeLines.join('\n') : undefined;
	const outWords = tokenizeWords(outputText);

	// A) Sentence-level omission check inside an apparently complete box (accepting ordinary wrapping & soft hyphens!).
	if (expectedText !== undefined) {
		const srcSentences = splitSentences(expectedText);
		const sentenceUsed = new Array<boolean>(outWords.length).fill(false);
		let sentenceCursor = 0;
		for (let i = 0; i < srcSentences.length; i++) {
			const sentence = srcSentences[i];
			if (!sentence) continue;
			const sentWords = tokenizeWords(sentence);
			if (sentWords.length === 0) continue;
			// Even a 1-word sentence like "Pause." or "Wait." must survive!
			const required = sentWords.length <= 2 ? 1.0 : 0.7;
			const match = matchLocalizedUnconsumed(
				sentWords,
				outWords,
				sentenceUsed,
				sentenceCursor,
				required,
			);
			sentenceCursor = match.nextCursor;
			if (!match.matched) {
				findings.push({
					checkpoint,
					category: 'missing',
					detailKind: 'missing-sentence',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Missing sentence #${i + 1} ("${sentence.slice(0, 60)}") inside ${source.kind} region`,
				});
			}
		}

		// B) Line-level check when source lines exist inside an apparently complete box:
		//    Rejoin soft hyphens across line breaks first so narrow-column wrapping never false-positives.
		if (nativeLines.length >= 2) {
			const lineSegments = buildDehyphenatedLineSegments(nativeLines);
			const lineUsed = new Array<boolean>(outWords.length).fill(false);
			let lineCursor = 0;
			for (let lIdx = 0; lIdx < lineSegments.length; lIdx++) {
				const seg = lineSegments[lIdx];
				if (!seg) continue;
				const lineWords = tokenizeWords(seg);
				if (lineWords.length < 3) continue;
				const match = matchLocalizedUnconsumed(lineWords, outWords, lineUsed, lineCursor, 0.6);
				lineCursor = match.nextCursor;
				if (!match.matched) {
					const alreadyReported = findings.some(f => f.detailKind === 'missing-sentence');
					if (!alreadyReported) {
						const rawLine = nativeLines[lIdx] ?? seg;
						findings.push({
							checkpoint,
							category: 'missing',
							detailKind: 'missing-line',
							page: source.page,
							regionId: source.id,
							...(loc ? { outputLocation: loc } : {}),
							reason: `Missing source line #${lIdx + 1} ("${rawLine.slice(0, 60)}") inside ${source.kind} box`,
						});
					}
				}
			}
		}

		// C) Footnote anchor preservation (e.g. `[1]`, `[^1]`, `<sup>12</sup>`, `¹²`, `†`)
		const srcAnchors = extractFootnoteAnchors(expectedText).map(normalizeAnchorToken);
		if (srcAnchors.length > 0) {
			const outAnchors = new Set(extractFootnoteAnchors(outputText).map(normalizeAnchorToken));
			for (const anchor of srcAnchors) {
				if (!outAnchors.has(anchor)) {
					findings.push({
						checkpoint,
						category: 'missing',
						detailKind: 'missing-footnote-anchor',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Missing footnote anchor [${anchor}] in ${source.kind} region`,
					});
				}
			}
		}
	}

	// D) Detector box enclosing more visible source lines than extraction returned:
	//    Applies to pixel-only AND partial-native regions (`nativeLines.length < expectedLines`)
	//    without false-positiving on legally reflowed fully-native prose.
	const expectedLines = source.expectedLineCount ?? source.lines.length;
	if (checkpoint === 'extraction' && expectedLines >= 2 && nativeLines.length < expectedLines) {
		const outNonEmptyLines = outputText
			.split('\n')
			.map(l => l.trim())
			.filter(l => l.length > 0);
		if (
			outNonEmptyLines.length < expectedLines &&
			!findings.some(f => f.detailKind === 'missing-line')
		) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'missing-line',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Detector box enclosed ${expectedLines} visible source line(s), but extraction returned only ${outNonEmptyLines.length}`,
			});
		}
	}

	// E) Footnote leading separator rule mark preservation
	if (source.kind === 'footnote' && source.marks?.some(m => m.kind === 'rule')) {
		const hasRule = outputItems.some(
			it =>
				it.hasLeadingRule === true ||
				it.marks?.some(m => m.kind === 'rule') === true ||
				/<hr\b/i.test(outputItemText(it)),
		);
		if (!hasRule) {
			findings.push({
				checkpoint,
				category: 'mark',
				detailKind: 'lost-visual-mark',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: 'Footnote separator rule mark was lost',
			});
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── 2. Code Verifier ────────────────────────────────────────────────────────

function stripLineNumberPrefix(line: string, hasNumbers: boolean): string {
	if (!hasNumbers) return line;
	const m = /^\s*\d{1,5}(?:\s{2}|:\s|\|\s?)/.exec(line);
	return m ? line.slice(m[0].length) : line;
}

function leadingIndentSpaces(line: string, explicitSpaces?: number, hasNumbers = false): number {
	if (explicitSpaces !== undefined) return explicitSpaces;
	const target = stripLineNumberPrefix(line, hasNumbers);
	let spaces = 0;
	for (const ch of target) {
		if (ch === ' ') spaces += 1;
		else if (ch === '\t') spaces += 4;
		else break;
	}
	return spaces;
}

function countInteriorBlankLines(lines: readonly string[]): number {
	let firstNonEmpty = -1;
	let lastNonEmpty = -1;
	for (let i = 0; i < lines.length; i++) {
		if ((lines[i] ?? '').trim().length > 0) {
			if (firstNonEmpty === -1) firstNonEmpty = i;
			lastNonEmpty = i;
		}
	}
	if (firstNonEmpty === -1 || lastNonEmpty <= firstNonEmpty) return 0;
	let blanks = 0;
	for (let i = firstNonEmpty + 1; i < lastNonEmpty; i++) {
		if ((lines[i] ?? '').trim().length === 0) blanks++;
	}
	return blanks;
}

function extractLineNumberPrefix(line: string): number | null {
	const m = /^\s*(\d{1,5})(?:\s{2,}|:\s+|\|\s*)/.exec(line);
	if (!m?.[1]) return null;
	const n = Number(m[1]);
	return Number.isFinite(n) ? n : null;
}

function hasSequentialLineNumbers(lines: readonly string[]): number[] | null {
	const entries: Array<{ rawIdx: number; num: number }> = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? '';
		if (line.trim().length === 0) continue;
		const n = extractLineNumberPrefix(line);
		if (n === null) return null;
		entries.push({ rawIdx: i, num: n });
	}
	if (entries.length < 2) return null;
	for (let i = 1; i < entries.length; i++) {
		const prev = entries[i - 1];
		const cur = entries[i];
		if (!prev || !cur) return null;
		const lineGap = cur.rawIdx - prev.rawIdx;
		// Accept both numbering non-empty lines sequentially (+1) and counting blank lines (+lineGap).
		if (cur.num !== prev.num + 1 && cur.num !== prev.num + lineGap) return null;
	}
	return entries.map(e => e.num);
}

function countDelimiterBalance(text: string): Record<'{' | '}' | '(' | ')' | '[' | ']', number> {
	const counts = { '{': 0, '}': 0, '(': 0, ')': 0, '[': 0, ']': 0 };
	for (const ch of text) {
		if (ch === '{' || ch === '}' || ch === '(' || ch === ')' || ch === '[' || ch === ']') {
			counts[ch]++;
		}
	}
	return counts;
}

export function verifyCodeRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	outputText: string;
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
}): KindVerificationResult {
	const { source, outputItems, outputText, checkpoint, reconciled } = options;
	const findings: KindCheckFinding[] = [];
	const loc = reconciled?.outputs[0]?.location ?? outputItems[0]?.location;

	const rawOutLines = outputText.replaceAll('\r\n', '\n').split('\n');
	const outNonEmpty = rawOutLines.filter(l => l.trim().length > 0);
	const srcNative = sourceNativeLines(source);

	if (srcNative.length === 0) {
		const expectedLines = source.expectedLineCount ?? source.lines.length;
		if (expectedLines >= 1 && outNonEmpty.length < expectedLines) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'missing-line',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Code box enclosed ${expectedLines} line(s), but output has only ${outNonEmpty.length}`,
			});
		}
		return { regionId: source.id, kind: source.kind, ok: findings.length === 0, findings };
	}

	const srcNonEmptyWithMeta = source.lines.filter(l => (l.nativeText ?? '').trim().length > 0);

	// 0) Missing physical code lines when native source lines exist
	if (outNonEmpty.length < srcNonEmptyWithMeta.length) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'missing-line',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Code region missing ${srcNonEmptyWithMeta.length - outNonEmpty.length} physical line(s) (expected ${srcNonEmptyWithMeta.length}, got ${outNonEmpty.length})`,
		});
	}

	// A) Significant blank rows preserved
	const srcBlanks = countInteriorBlankLines(srcNative);
	const outBlanks = countInteriorBlankLines(rawOutLines);
	if (srcBlanks > 0 && outBlanks < srcBlanks) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'missing-blank-row',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Significant blank row(s) lost in code region (expected ${srcBlanks}, got ${outBlanks})`,
		});
	}

	// B) Printed source line numbering preserved
	const srcLineNums = hasSequentialLineNumbers(srcNative);
	if (srcLineNums !== null) {
		const outLineNums = hasSequentialLineNumbers(rawOutLines);
		if (
			outLineNums === null ||
			outLineNums.length !== srcLineNums.length ||
			!srcLineNums.every((n, i) => outLineNums[i] === n)
		) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'line-numbering-lost',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Printed code line numbering (${srcLineNums[0]}..${srcLineNums.at(-1)}) was lost or altered`,
			});
		}
	}

	// C) Nesting / significant indentation check (works even if a line was dropped by aligning surviving lines!)
	if (outNonEmpty.length > 0 && srcNonEmptyWithMeta.length > 0) {
		const numbered = srcLineNums !== null;
		const matchedPairs: Array<{ srcIndent: number; outIndent: number }> = [];
		if (outNonEmpty.length >= srcNonEmptyWithMeta.length) {
			for (let i = 0; i < srcNonEmptyWithMeta.length; i++) {
				const sMeta = srcNonEmptyWithMeta[i];
				const oLine = outNonEmpty[i];
				if (!sMeta || oLine === undefined) continue;
				matchedPairs.push({
					srcIndent: leadingIndentSpaces(sMeta.nativeText ?? '', sMeta.leadingSpaces, numbered),
					outIndent: leadingIndentSpaces(oLine, undefined, numbered),
				});
			}
		} else {
			let sCursor = 0;
			for (const oLine of outNonEmpty) {
				const oTrimmed = stripLineNumberPrefix(oLine, numbered).trim();
				for (let j = sCursor; j < srcNonEmptyWithMeta.length; j++) {
					const sMeta = srcNonEmptyWithMeta[j];
					if (!sMeta) continue;
					const sTrimmed = stripLineNumberPrefix(sMeta.nativeText ?? '', numbered).trim();
					if (sTrimmed === oTrimmed) {
						matchedPairs.push({
							srcIndent: leadingIndentSpaces(sMeta.nativeText ?? '', sMeta.leadingSpaces, numbered),
							outIndent: leadingIndentSpaces(oLine, undefined, numbered),
						});
						sCursor = j + 1;
						break;
					}
				}
			}
		}

		if (matchedPairs.length > 0) {
			const srcIndents = matchedPairs.map(p => p.srcIndent);
			const outIndents = matchedPairs.map(p => p.outIndent);

			// Check 1: Absolute indentation completely flattened when source lines are indented
			const hadNonZeroIndent = srcIndents.some(n => n > 0);
			const allFlattened = hadNonZeroIndent && outIndents.every(n => n === 0);
			// Check 2: Relative nesting between consecutive lines inverted or collapsed
			let nestingDamaged = false;
			for (let i = 1; i < srcIndents.length; i++) {
				const sPrev = srcIndents[i - 1] ?? 0;
				const sCur = srcIndents[i] ?? 0;
				const oPrev = outIndents[i - 1] ?? 0;
				const oCur = outIndents[i] ?? 0;
				const sDiff = Math.sign(sCur - sPrev);
				const oDiff = Math.sign(oCur - oPrev);
				if (sDiff !== oDiff) {
					nestingDamaged = true;
					break;
				}
			}
			// Check 3: Single-line continuation block (like `    return n` on page 5!) lost its leading indentation!
			const singleIndentedLineFlattened =
				srcIndents.length === 1 && (srcIndents[0] ?? 0) >= 2 && (outIndents[0] ?? 0) === 0;

			if (allFlattened || nestingDamaged || singleIndentedLineFlattened) {
				findings.push({
					checkpoint,
					category: 'mark',
					detailKind: 'indentation-altered',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: 'Significant code indentation/nesting was flattened or altered',
				});
			}
		}
	}

	// D) Do NOT complete syntax based on plausibility!
	//    Detect closing delimiters or extra closing lines synthesized when printed source left them unclosed.
	const srcJoined = srcNative.join('\n');
	const srcDelims = countDelimiterBalance(srcJoined);
	const outDelims = countDelimiterBalance(outputText);
	const pairs: Array<['{' | '(' | '[', '}' | ')' | ']']> = [
		['{', '}'],
		['(', ')'],
		['[', ']'],
	];
	for (const [openCh, closeCh] of pairs) {
		const srcUnclosed = srcDelims[openCh] > srcDelims[closeCh];
		const extraClosers = outDelims[closeCh] - srcDelims[closeCh];
		if (srcUnclosed && extraClosers > 0) {
			findings.push({
				checkpoint,
				category: 'contradiction',
				detailKind: 'syntax-completed',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Code syntax appears completed beyond printed source (added ${extraClosers} '${closeCh}' delimiter(s))`,
			});
		}
	}
	// Also detect synthesized trailing semicolon or `end` line absent from printed source.
	if (outNonEmpty.length > srcNonEmptyWithMeta.length) {
		const lastOut = (outNonEmpty.at(-1) ?? '').trim();
		const lastSrc = (srcNonEmptyWithMeta.at(-1)?.nativeText ?? '').trim();
		if (
			(lastOut === '}' || lastOut === 'end' || lastOut === ');' || lastOut === '};') &&
			lastSrc !== lastOut
		) {
			if (!findings.some(f => f.detailKind === 'syntax-completed')) {
				findings.push({
					checkpoint,
					category: 'contradiction',
					detailKind: 'syntax-completed',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Code syntax appears completed beyond printed source (synthesized trailing "${lastOut}")`,
				});
			}
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── 3. Table Verifier ───────────────────────────────────────────────────────

export type CellVisualMark = {
	row: number;
	col: number;
	kind: string;
	detail?: string;
};

export type ParsedTableGrid = {
	rows: string[][];
	logicalRows: Array<Array<string | null>>;
	spans: TableCellSpan[];
	marks: Set<string>;
	cellMarks: CellVisualMark[];
	colAlignments: Array<'left' | 'center' | 'right' | 'none'>;
};

function parsePositiveIntAttr(tag: string, attr: string): number {
	const m = new RegExp(String.raw`\b${attr}\s*=\s*["']?(\d+)["']?`, 'i').exec(tag);
	const n = m?.[1] ? Number(m[1]) : 1;
	return Number.isFinite(n) && n >= 1 ? n : 1;
}

function extractAlignmentDetail(text: string): string | undefined {
	const css = /text-align[ \t]*:[ \t]*(left|right|center|justify)/i.exec(text);
	if (css?.[1]) return css[1].toLowerCase();
	const attr = /\balign[ \t]*=[ \t]*["']?(left|right|center|justify)/i.exec(text);
	if (attr?.[1]) return attr[1].toLowerCase();
	return undefined;
}

export function extractVisualMarksFromMarkup(text: string): Set<string> {
	const marks = new Set<string>();
	if (/<u\b/i.test(text) || /text-decoration\s*:\s*[^;"']*underline/i.test(text)) {
		marks.add('underline');
	}
	if (
		/<(?:s|del|strike)\b/i.test(text) ||
		/~~[^~]+~~/.test(text) ||
		/text-decoration\s*:\s*[^;"']*line-through/i.test(text)
	) {
		marks.add('strikeout');
	}
	if (/<mark\b/i.test(text) || /background(?:-color)?\s*:/i.test(text)) {
		marks.add('shading');
	}
	if (/(?:^|[;\s"'])color\s*:/i.test(text)) {
		marks.add('color');
	}
	if (
		/text-align\s*:/i.test(text) ||
		/\balign\s*=\s*["']?(?:left|right|center|justify)/i.test(text)
	) {
		marks.add('alignment');
	}
	if (/<hr\b/i.test(text) || /border-(?:top|bottom)\s*:/i.test(text)) {
		marks.add('rule');
	}
	return marks;
}

function extractCellMarks(row: number, col: number, raw: string): CellVisualMark[] {
	const kinds = extractVisualMarksFromMarkup(raw);
	const out: CellVisualMark[] = [];
	for (const kind of kinds) {
		if (kind === 'alignment') {
			const detail = extractAlignmentDetail(raw);
			out.push({ row, col, kind, ...(detail ? { detail } : {}) });
		} else {
			out.push({ row, col, kind });
		}
	}
	return out;
}

function cellMarkKey(m: CellVisualMark): string {
	return `${m.row}:${m.col}:${m.kind}${m.detail ? `:${m.detail}` : ''}`;
}

export function parseTableGrid(text: string, explicitSpans?: TableCellSpan[]): ParsedTableGrid {
	const trimmed = text.trim();
	const marks = extractVisualMarksFromMarkup(trimmed);
	const spans: TableCellSpan[] = explicitSpans ? [...explicitSpans] : [];
	const cellMarks: CellVisualMark[] = [];
	const colAlignments: Array<'left' | 'center' | 'right' | 'none'> = [];

	const tableMatch = /<table\b[^>]*>[\s\S]*?<\/table>/i.exec(trimmed);
	if (tableMatch) {
		const tableHtml = tableMatch[0];
		const rows: string[][] = [];
		const logicalRows: Array<Array<string | null>> = [];
		const occupied = new Set<string>();
		let rowIdx = 0;

		for (const trMatch of tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
			const rowBody = trMatch[1] ?? '';
			const cells: string[] = [];
			const logicalRow: Array<string | null> = [];
			let colIdx = 0;

			for (const cellMatch of rowBody.matchAll(/<t([dh])\b([^>]*)>([\s\S]*?)<\/t\1>/gi)) {
				while (occupied.has(`${rowIdx}:${colIdx}`)) {
					logicalRow[colIdx] = null;
					colIdx++;
				}
				const attrs = cellMatch[2] ?? '';
				const inner = cellMatch[3] ?? '';
				const rowSpan = parsePositiveIntAttr(attrs, 'rowspan');
				const colSpan = parsePositiveIntAttr(attrs, 'colspan');
				if ((rowSpan > 1 || colSpan > 1) && !explicitSpans) {
					spans.push({ row: rowIdx, col: colIdx, rowSpan, colSpan });
				}
				for (let dr = 0; dr < rowSpan; dr++) {
					for (let dc = 0; dc < colSpan; dc++) {
						if (dr === 0 && dc === 0) continue;
						occupied.add(`${rowIdx + dr}:${colIdx + dc}`);
					}
				}
				for (const cm of extractCellMarks(rowIdx, colIdx, `${attrs} ${inner}`)) {
					cellMarks.push(cm);
					marks.add(cm.kind);
				}
				const withScripts = inner
					.replace(/<sup\b[^>]*>/gi, '^')
					.replace(/<sub\b[^>]*>/gi, '_')
					.replace(/<\/(?:sup|sub)\s*>/gi, '');
				const plain = normalizeWs(decodeHtmlEntities(stripMarkupTags(withScripts)));
				cells.push(plain);
				logicalRow[colIdx] = plain;
				for (let dc = 1; dc < colSpan; dc++) {
					logicalRow[colIdx + dc] = null;
				}
				colIdx += colSpan;
			}
			while (occupied.has(`${rowIdx}:${colIdx}`)) {
				logicalRow[colIdx] = null;
				colIdx++;
			}
			if (cells.length > 0) {
				rows.push(cells);
				logicalRows.push(logicalRow);
				rowIdx++;
			}
		}
		return { rows, logicalRows, spans, marks, cellMarks, colAlignments };
	}

	const lines = trimmed
		.split('\n')
		.map(l => l.trim())
		.filter(l => l.length > 0);
	const rawParsedRows: string[][] = [];

	// Detect GFM separator row upfront so ragged leading/trailing outer pipes in GFM tables
	// are stripped accurately without erasing intentionally empty trailing cells like `Low|`.
	let gfmSepColCount: number | null = null;
	for (const line of lines) {
		if (!line.includes('|')) continue;
		let inner = line;
		if (line.startsWith('|') && line.endsWith('|')) inner = line.slice(1, -1);
		else if (line.startsWith('|')) inner = line.slice(1);
		else if (line.endsWith('|')) inner = line.slice(0, -1);
		const cells = inner.split('|');
		if (cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c.trim()))) {
			gfmSepColCount = cells.length;
			break;
		}
	}

	for (const line of lines) {
		let stripped = line;
		if (line.startsWith('|') && line.endsWith('|')) {
			stripped = line.slice(1, -1);
		} else if (gfmSepColCount !== null && line.startsWith('|')) {
			const withoutLeading = line.slice(1);
			if (withoutLeading.split('|').length === gfmSepColCount) {
				stripped = withoutLeading;
			}
		} else if (gfmSepColCount !== null && line.endsWith('|')) {
			const withoutTrailing = line.slice(0, -1);
			if (withoutTrailing.split('|').length === gfmSepColCount) {
				stripped = withoutTrailing;
			}
		}
		const rawCells = stripped.split('|');
		const isSep =
			line.includes('|') &&
			rawCells.length > 0 &&
			rawCells.every(c => /^:?-{2,}:?$/.test(c.trim()));
		if (isSep) {
			for (const c of rawCells) {
				const t = c.trim();
				if (/^:-+:$/.test(t)) {
					colAlignments.push('center');
					marks.add('alignment');
				} else if (/^-+:$/.test(t)) {
					colAlignments.push('right');
					marks.add('alignment');
				} else if (/^:-+$/.test(t)) {
					colAlignments.push('left');
					marks.add('alignment');
				} else {
					colAlignments.push('none');
				}
			}
			continue;
		}
		rawParsedRows.push(rawCells);
	}

	const headerColCount = rawParsedRows.reduce((max, r) => Math.max(max, r.length), 0) || null;

	// Build logicalRows & cellMarks respecting explicitSpans (both sparse & full-width pipe representations).
	const spanOccupied = new Set<string>();
	const spanByOrigin = new Map<string, TableCellSpan>();
	for (const sp of spans) {
		spanByOrigin.set(`${sp.row}:${sp.col}`, sp);
		for (let dr = 0; dr < sp.rowSpan; dr++) {
			for (let dc = 0; dc < sp.colSpan; dc++) {
				if (dr === 0 && dc === 0) continue;
				spanOccupied.add(`${sp.row + dr}:${sp.col + dc}`);
			}
		}
	}

	const rows: string[][] = [];
	const logicalRows: Array<Array<string | null>> = [];
	for (let r = 0; r < rawParsedRows.length; r++) {
		const rawRow = rawParsedRows[r] ?? [];
		const plainCells = rawRow.map(c => normalizeWs(stripMarkupTags(c)));
		rows.push(plainCells);

		const coveredColsOnRow = [...spanOccupied].filter(k => k.startsWith(`${r}:`)).length;
		const fullWidth = headerColCount ?? plainCells.length;
		const logicalRow: Array<string | null> = [];

		if (coveredColsOnRow > 0 && plainCells.length === fullWidth) {
			// Full-width pipe table (e.g. `|C` for spanned col 0): mark spanned-over cells as null.
			for (let c = 0; c < rawRow.length; c++) {
				if (spanOccupied.has(`${r}:${c}`)) {
					logicalRow[c] = null;
				} else {
					const rawCell = rawRow[c] ?? '';
					for (const cm of extractCellMarks(r, c, rawCell)) {
						cellMarks.push(cm);
						marks.add(cm.kind);
					}
					logicalRow[c] = plainCells[c] ?? '';
				}
			}
		} else {
			// Sparse pipe row (spanned-over columns omitted, like HTML <tr>): place cells into unoccupied slots.
			let colIdx = 0;
			for (let i = 0; i < rawRow.length; i++) {
				while (spanOccupied.has(`${r}:${colIdx}`)) {
					logicalRow[colIdx] = null;
					colIdx++;
				}
				const rawCell = rawRow[i] ?? '';
				for (const cm of extractCellMarks(r, colIdx, rawCell)) {
					cellMarks.push(cm);
					marks.add(cm.kind);
				}
				logicalRow[colIdx] = plainCells[i] ?? '';
				const originSpan = spanByOrigin.get(`${r}:${colIdx}`);
				const advance = originSpan ? originSpan.colSpan : 1;
				for (let dc = 1; dc < advance; dc++) {
					logicalRow[colIdx + dc] = null;
				}
				colIdx += advance;
			}
			while (spanOccupied.has(`${r}:${colIdx}`)) {
				logicalRow[colIdx] = null;
				colIdx++;
			}
		}
		logicalRows.push(logicalRow);
	}

	return { rows, logicalRows, spans, marks, cellMarks, colAlignments };
}

/**
 * Compare two grids that may share identical cell text: equal cell text alone NEVER proves
 * two differently marked grids equivalent (`docs/source-coverage.md`).
 */
export function areTablesVisuallyEquivalent(
	source: { text: string; marks?: Array<{ kind: string }>; spans?: TableCellSpan[] },
	output: { text: string; marks?: Array<{ kind: string }>; spans?: TableCellSpan[] },
): { equivalent: boolean; differences: string[] } {
	const srcGrid = parseTableGrid(source.text, source.spans);
	const outGrid = parseTableGrid(output.text, output.spans);
	for (const m of source.marks ?? []) srcGrid.marks.add(m.kind);
	for (const m of output.marks ?? []) outGrid.marks.add(m.kind);

	const differences: string[] = [];

	if (srcGrid.logicalRows.length !== outGrid.logicalRows.length) {
		differences.push(
			`Row count differs (${srcGrid.logicalRows.length} vs ${outGrid.logicalRows.length})`,
		);
	}
	const minRows = Math.min(srcGrid.logicalRows.length, outGrid.logicalRows.length);
	for (let r = 0; r < minRows; r++) {
		const sr = srcGrid.logicalRows[r] ?? [];
		const or = outGrid.logicalRows[r] ?? [];
		if (sr.length !== or.length) {
			differences.push(`Column count at row ${r + 1} differs (${sr.length} vs ${or.length})`);
		}
		const minCols = Math.min(sr.length, or.length);
		for (let c = 0; c < minCols; c++) {
			if ((sr[c] ?? null) !== (or[c] ?? null)) {
				differences.push(`Cell (${r + 1},${c + 1}) text differs ("${sr[c]}" vs "${or[c]}")`);
			}
		}
	}

	const spanKey = (s: TableCellSpan) => `${s.row}:${s.col}:${s.rowSpan}x${s.colSpan}`;
	const srcSpans = new Set(srcGrid.spans.map(spanKey));
	const outSpans = new Set(outGrid.spans.map(spanKey));
	for (const sk of srcSpans) {
		if (!outSpans.has(sk)) differences.push(`Missing cell span ${sk}`);
	}
	for (const ok of outSpans) {
		if (!srcSpans.has(ok)) differences.push(`Unexpected cell span ${ok}`);
	}

	// Compare per-cell visual marks (coordinates, kind, count, alignment detail) when markup carries them!
	const srcCellKeys = new Set(srcGrid.cellMarks.map(cellMarkKey));
	const outCellKeys = new Set(outGrid.cellMarks.map(cellMarkKey));
	for (const ck of srcCellKeys) {
		if (!outCellKeys.has(ck)) {
			differences.push(`Missing cell visual mark ${ck}`);
		}
	}
	for (const ck of outCellKeys) {
		if (!srcCellKeys.has(ck)) {
			differences.push(`Added cell visual mark ${ck}`);
		}
	}

	// Compare Markdown column alignments directionally (:--- vs ---: vs :---:)
	if (srcGrid.colAlignments.length > 0 || outGrid.colAlignments.length > 0) {
		const maxCols = Math.max(srcGrid.colAlignments.length, outGrid.colAlignments.length);
		for (let c = 0; c < maxCols; c++) {
			const sa = srcGrid.colAlignments[c] ?? 'none';
			const oa = outGrid.colAlignments[c] ?? 'none';
			if (sa !== oa) {
				differences.push(`Column ${c + 1} alignment differs (${sa} vs ${oa})`);
			}
		}
	}

	// Also compare table-level mark kinds (e.g. from region-level source.marks without inline markup)
	for (const mark of srcGrid.marks) {
		if (!outGrid.marks.has(mark)) {
			differences.push(`Missing visual mark "${mark}"`);
		}
	}
	for (const mark of outGrid.marks) {
		if (!srcGrid.marks.has(mark)) {
			differences.push(`Added visual mark "${mark}"`);
		}
	}

	return { equivalent: differences.length === 0, differences };
}

function tableRowMatchScore(
	srcRow: ReadonlyArray<string | null>,
	outRow: ReadonlyArray<string | null>,
): number {
	const cols = Math.max(srcRow.length, outRow.length);
	if (cols === 0) return 1;
	let score = 0;
	for (let c = 0; c < Math.min(srcRow.length, outRow.length); c++) {
		const s = srcRow[c];
		const o = outRow[c];
		if (s === null && o === null) score += 0.5;
		else if (s !== null && o !== null && s !== '' && s === o) score += 2;
		else if (s === '' && o === '') score += 0.5;
	}
	return score;
}

/**
 * Align surviving output rows monotonically to source rows so dropping an interior row
 * reports only `missing-table-row` without manufacturing spurious shifted-row cell mismatches.
 */
function alignTableRowsMonotonic(
	srcRows: ReadonlyArray<ReadonlyArray<string | null>>,
	outRows: ReadonlyArray<ReadonlyArray<string | null>>,
): Array<{ srcIdx: number; outIdx: number }> {
	const sLen = srcRows.length;
	const oLen = outRows.length;
	if (sLen === 0 || oLen === 0) return [];
	if (sLen === oLen) {
		return Array.from({ length: sLen }, (_, i) => ({ srcIdx: i, outIdx: i }));
	}

	const cols = oLen + 1;
	const dp = new Float64Array((sLen + 1) * cols);
	const take = new Uint8Array((sLen + 1) * cols);
	for (let i = 1; i <= sLen; i++) {
		const sRow = srcRows[i - 1] ?? [];
		for (let j = 1; j <= oLen; j++) {
			const oRow = outRows[j - 1] ?? [];
			const matchVal = (dp[(i - 1) * cols + (j - 1)] ?? 0) + tableRowMatchScore(sRow, oRow) + 0.01;
			const skipSrc = dp[(i - 1) * cols + j] ?? 0;
			const skipOut = dp[i * cols + (j - 1)] ?? 0;
			if (matchVal >= skipSrc && matchVal >= skipOut) {
				dp[i * cols + j] = matchVal;
				take[i * cols + j] = 1;
			} else if (skipSrc >= skipOut) {
				dp[i * cols + j] = skipSrc;
				take[i * cols + j] = 2;
			} else {
				dp[i * cols + j] = skipOut;
				take[i * cols + j] = 3;
			}
		}
	}

	const pairs: Array<{ srcIdx: number; outIdx: number }> = [];
	let i = sLen;
	let j = oLen;
	while (i > 0 && j > 0) {
		const choice = take[i * cols + j];
		if (choice === 1) {
			pairs.push({ srcIdx: i - 1, outIdx: j - 1 });
			i--;
			j--;
		} else if (choice === 2) {
			i--;
		} else {
			j--;
		}
	}
	pairs.reverse();
	return pairs;
}

export function verifyTableRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	outputText: string;
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
}): KindVerificationResult {
	const { source, outputItems, outputText, checkpoint, reconciled } = options;
	const findings: KindCheckFinding[] = [];
	const loc = reconciled?.outputs[0]?.location ?? outputItems[0]?.location;

	const srcNative = sourceNativeLines(source);
	const outSpans = outputItems.flatMap(it => it.tableSpans ?? []);
	const outGrid = parseTableGrid(outputText, outSpans.length > 0 ? outSpans : undefined);
	// Count inline cell marks and structured item marks separately and combine with `Math.max`
	// so carrying the same underline in BOTH `<u>` and `item.marks` never double-counts!
	const cellMarkCounts = new Map<string, number>();
	for (const cm of outGrid.cellMarks) {
		cellMarkCounts.set(cm.kind, (cellMarkCounts.get(cm.kind) ?? 0) + 1);
	}
	const itemMarkCounts = new Map<string, number>();
	for (const it of outputItems) {
		for (const m of it.marks ?? []) {
			outGrid.marks.add(m.kind);
			itemMarkCounts.set(m.kind, (itemMarkCounts.get(m.kind) ?? 0) + 1);
		}
	}
	const outMarkCounts = new Map<string, number>();
	for (const k of outGrid.marks) {
		const combined = Math.max(cellMarkCounts.get(k) ?? 0, itemMarkCounts.get(k) ?? 0);
		outMarkCounts.set(k, combined > 0 ? combined : 1);
	}

	let srcGrid: ParsedTableGrid | null = null;
	if (srcNative.length > 0) {
		srcGrid = parseTableGrid(srcNative.join('\n'), source.tableSpans);

		// A) Row count
		if (outGrid.logicalRows.length < srcGrid.logicalRows.length) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'missing-table-row',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Table missing ${srcGrid.logicalRows.length - outGrid.logicalRows.length} row(s)`,
			});
		}

		// B) Logical column count (accounting for BOTH colspan and rowspan carryover!),
		//    intentionally empty cells, AND dropped cell values across monotonically aligned rows!
		const alignedRows = alignTableRowsMonotonic(srcGrid.logicalRows, outGrid.logicalRows);
		for (const { srcIdx, outIdx } of alignedRows) {
			const sRow = srcGrid.logicalRows[srcIdx] ?? [];
			const oRow = outGrid.logicalRows[outIdx] ?? [];

			if (oRow.length < sRow.length) {
				findings.push({
					checkpoint,
					category: 'missing',
					detailKind: 'missing-table-column',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Table row ${srcIdx + 1} missing column(s) (expected ${sRow.length}, got ${oRow.length})`,
				});
			}

			const minCols = Math.min(sRow.length, oRow.length);
			for (let c = 0; c < minCols; c++) {
				const sCell = sRow[c];
				const oCell = oRow[c];
				// Skip cells covered by spans (null) — spans are checked explicitly in section C.
				if (sCell === null || oCell === null || sCell === undefined || oCell === undefined) {
					continue;
				}
				if (sCell === '' && oCell !== '') {
					findings.push({
						checkpoint,
						category: 'contradiction',
						detailKind: 'empty-cell-altered',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Intentionally empty cell at row ${srcIdx + 1}, col ${c + 1} was filled with "${oCell}"`,
					});
				} else if (sCell !== '' && oCell === '') {
					findings.push({
						checkpoint,
						category: 'missing',
						detailKind: 'missing-table-cell',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Table cell value "${sCell}" at row ${srcIdx + 1}, col ${c + 1} was dropped`,
					});
				}
			}
		}

		// C) Cell spans (`colspan` / `rowspan`)
		const outSpanSet = new Set(
			outGrid.spans.map(sp => `${sp.row}:${sp.col}:${sp.rowSpan}x${sp.colSpan}`),
		);
		for (const sp of srcGrid.spans) {
			const key = `${sp.row}:${sp.col}:${sp.rowSpan}x${sp.colSpan}`;
			if (!outSpanSet.has(key)) {
				findings.push({
					checkpoint,
					category: 'contradiction',
					detailKind: 'table-span-mismatch',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Table span mismatch at row ${sp.row + 1}, col ${sp.col + 1} (expected ${sp.rowSpan}x${sp.colSpan})`,
				});
			}
		}

		// D1) Cell-level visual marks & directional column alignments from source markup
		if (srcGrid.cellMarks.length > 0) {
			const outCellKeySet = new Set(outGrid.cellMarks.map(cellMarkKey));
			for (const sm of srcGrid.cellMarks) {
				if (!outCellKeySet.has(cellMarkKey(sm))) {
					findings.push({
						checkpoint,
						category: 'mark',
						detailKind: 'lost-visual-mark',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Table cell (${sm.row + 1},${sm.col + 1}) lost visual mark "${sm.kind}"${sm.detail ? ` (${sm.detail})` : ''}`,
					});
				}
			}
		}
		if (srcGrid.colAlignments.some(a => a !== 'none')) {
			for (let c = 0; c < srcGrid.colAlignments.length; c++) {
				const sa = srcGrid.colAlignments[c] ?? 'none';
				if (sa === 'none') continue;
				const oa =
					outGrid.colAlignments[c] ??
					outGrid.cellMarks.find(cm => cm.col === c && cm.kind === 'alignment')?.detail ??
					'none';
				if (sa !== oa) {
					findings.push({
						checkpoint,
						category: 'mark',
						detailKind: 'lost-visual-mark',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Table column ${c + 1} alignment altered (expected "${sa}", got "${oa}")`,
					});
				}
			}
		}
	}

	// D2) Meaningful region-level visual marks (`underline`, `strikeout`, `shading`, `color`, `alignment`, `rule`)
	//     Check mark multiplicity too (dropping 1 of 2 underlines is caught!).
	const expectedMarkCounts = new Map<string, number>();
	for (const mark of source.marks ?? []) {
		expectedMarkCounts.set(mark.kind, (expectedMarkCounts.get(mark.kind) ?? 0) + 1);
	}
	for (const [kind, needed] of expectedMarkCounts) {
		const presentCount = outMarkCounts.get(kind) ?? 0;
		if (presentCount < needed) {
			const alreadyReportedKind = findings.some(
				f => f.detailKind === 'lost-visual-mark' && f.reason.includes(`"${kind}"`),
			);
			if (!alreadyReportedKind) {
				findings.push({
					checkpoint,
					category: 'mark',
					detailKind: 'lost-visual-mark',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Table lost meaningful visual mark "${kind}" (expected ${needed}, got ${presentCount})`,
				});
			}
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── 4. Equation Verifier ────────────────────────────────────────────────────

type EquationSkeleton = {
	fractions: number;
	operators: string[];
	indices: string[];
	groupings: string[];
	operands: string[];
};

const LATEX_OP_CANON: Record<string, string> = {
	'\\sum': '∑',
	'\\int': '∫',
	'\\prod': '∏',
	'\\sqrt': '√',
	'\\le': '≤',
	'\\leq': '≤',
	'\\ge': '≥',
	'\\geq': '≥',
	'\\ne': '≠',
	'\\neq': '≠',
	'\\pm': '±',
	'\\times': '×',
	'\\div': '÷',
	'\\to': '→',
	'\\rightarrow': '→',
	'\\in': '∈',
	'\\forall': '∀',
	'\\exists': '∃',
};

const UNICODE_SUBSCRIPTS: Record<string, string> = {
	'₀': '0',
	'₁': '1',
	'₂': '2',
	'₃': '3',
	'₄': '4',
	'₅': '5',
	'₆': '6',
	'₇': '7',
	'₈': '8',
	'₉': '9',
	ᵢ: 'i',
	ⱼ: 'j',
	ₖ: 'k',
	ₙ: 'n',
};

function countBalancedLatexFracs(text: string): number {
	let count = 0;
	let pos = 0;
	while (pos < text.length) {
		const idx = text.indexOf('\\frac', pos);
		if (idx === -1) break;
		let i = idx + 5;
		while (i < text.length && /\s/.test(text[i] ?? '')) i++;
		const readBalanced = (): boolean => {
			if (text[i] !== '{') return false;
			let depth = 0;
			while (i < text.length) {
				if (text[i] === '{') depth++;
				else if (text[i] === '}') {
					depth--;
					if (depth === 0) {
						i++;
						return true;
					}
				}
				i++;
			}
			return false;
		};
		if (readBalanced()) {
			while (i < text.length && /\s/.test(text[i] ?? '')) i++;
			if (readBalanced()) {
				count++;
			}
		}
		// Always advance only past `\frac` so nested fractions inside numerator/denominator are also counted!
		pos = idx + 5;
	}
	return count;
}

function stripHtmlMathTags(text: string): string {
	// Strip only real HTML/MathML tags so mathematical comparisons like `a < b + c > d` or `<x, y>` survive intact.
	return stripHtmlMarkupTags(text, ' ');
}

function extractEquationSkeleton(text: string): EquationSkeleton {
	// 1) Extract HTML/MathML structural tags BEFORE stripping markup so `<`, `>`, `/` never leak into operators!
	let fractions = countBalancedLatexFracs(text);
	for (const _ of text.matchAll(/<mfrac\b/gi)) fractions++;

	const indices: string[] = [];
	for (const m of text.matchAll(/<(sub|sup)\b[^>]*>([^<]+)<\/\1>/gi)) {
		const tag = (m[1] ?? '').toLowerCase() === 'sup' ? '^' : '_';
		if (m[2]) indices.push(`${tag}${m[2].trim()}`);
	}

	const plain = stripHtmlMathTags(text);

	// Inline slash fractions like `d / t` or `a/b` (on markup-stripped text)
	const slashMatches = plain.match(/(?:[\p{L}\p{N})}])\s*\/\s*(?:[\p{L}\p{N}({])/gu);
	if (slashMatches) fractions += slashMatches.length;

	// Operators (canonicalize LaTeX commands to Unicode; exclude `/` because fractions are tracked structurally)
	const operators: string[] = [];
	const opRe =
		/\\(?:sum|int|prod|sqrt|le|leq|ge|geq|ne|neq|pm|times|div|to|rightarrow|in|forall|exists)\b|[=+\-*×÷≤≥≠±∑∫√→∈∀∃<>]/g;
	for (const m of plain.matchAll(opRe)) {
		const tok = m[0];
		if (tok) operators.push(LATEX_OP_CANON[tok] ?? tok);
	}

	// LaTeX and Unicode indices
	for (const m of plain.matchAll(/(?:[_^])(?:\{([^}]+)\}|([\p{L}\p{N}]))/gu)) {
		const val = m[1] ?? m[2];
		if (val) indices.push(`${m[0]?.[0] ?? ''}${val}`);
	}
	for (const m of plain.matchAll(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻ⁿ]+/g)) {
		if (m[0]) {
			const mapped = m[0]
				.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, ch => SUPERSCRIPT_DIGITS[ch] ?? ch)
				.replaceAll('⁺', '+')
				.replaceAll('⁻', '-')
				.replaceAll('ⁿ', 'n');
			indices.push(`^${mapped}`);
		}
	}
	for (const m of plain.matchAll(/[₀₁₂₃₄₅₆₇₈₉ᵢⱼₖₙ]+/g)) {
		if (m[0]) {
			const mapped = m[0].replace(/[₀₁₂₃₄₅₆₇₈₉ᵢⱼₖₙ]/g, ch => UNICODE_SUBSCRIPTS[ch] ?? ch);
			indices.push(`_${mapped}`);
		}
	}

	// Vertical / explicit math grouping delimiters (excluding LaTeX argument braces `{}`!)
	const groupings: string[] = [];
	for (const m of plain.matchAll(
		/\\begin\{(?:matrix|pmatrix|bmatrix|cases)\}|\\\{|\\\}|[()[\]]/g,
	)) {
		if (m[0]) groupings.push(m[0]);
	}

	// Strip \begin{env} / \end{env} environment names and LaTeX commands, and split Unicode super/subscripts
	// so `x²` and `x^2` yield identical operand lists `['x', '2']`.
	const cleanedForOperands = plain
		.replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
		.replace(/\\[a-zA-Z]+/g, ' ')
		.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, ch => ` ${SUPERSCRIPT_DIGITS[ch] ?? ch} `)
		.replace(/[₀₁₂₃₄₅₆₇₈₉ᵢⱼₖₙ]/g, ch => ` ${UNICODE_SUBSCRIPTS[ch] ?? ch} `)
		.replaceAll('ⁿ', ' n ');
	const operands = cleanedForOperands.match(/[\p{L}\p{N}]+/gu) ?? [];

	return { fractions, operators, indices, groupings, operands };
}

export function verifyEquationRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	outputText: string;
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
}): KindVerificationResult {
	const { source, outputItems, outputText, checkpoint, reconciled } = options;
	const findings: KindCheckFinding[] = [];
	const loc = reconciled?.outputs[0]?.location ?? outputItems[0]?.location;

	// A) Complete bounds check at extraction using UNION of all measured output boxes
	//    (prevents clipped superscripts/limits/fractions while tolerating split equation blocks!)
	if (checkpoint === 'extraction') {
		const measuredBoxes = outputItems
			.filter(
				(it): it is CheckpointOutputItem & { bbox: NormalizedBBox } =>
					it.bbox !== undefined && it.bboxMeasured !== false && isValidMeasuredBBox(it.bbox),
			)
			.map(it => it.bbox);
		const outBox = unionBBoxes(measuredBoxes);
		if (outBox) {
			const containment = bboxContainment(source.bbox, outBox);
			if (containment < 0.85) {
				findings.push({
					checkpoint,
					category: 'clipped',
					detailKind: 'equation-clipped',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Equation output bounds cover only ${(containment * 100).toFixed(0)}% of source equation box`,
				});
			}
		}
	}

	const srcNative = sourceNativeLines(source);
	if (srcNative.length === 0) {
		return { regionId: source.id, kind: source.kind, ok: findings.length === 0, findings };
	}

	const srcSkel = extractEquationSkeleton(srcNative.join('\n'));
	const outSkel = extractEquationSkeleton(outputText);

	// B) Fractions
	if (srcSkel.fractions > outSkel.fractions) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation lost fraction structure (expected ${srcSkel.fractions}, got ${outSkel.fractions})`,
		});
	}

	// C) Operators
	if (outSkel.operators.length < srcSkel.operators.length) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation omitted operator(s) (expected [${srcSkel.operators.join(' ')}], got [${outSkel.operators.join(' ')}])`,
		});
	} else {
		for (let i = 0; i < srcSkel.operators.length; i++) {
			if (srcSkel.operators[i] !== outSkel.operators[i]) {
				findings.push({
					checkpoint,
					category: 'contradiction',
					detailKind: 'omitted-equation-component',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Equation operator altered at position ${i + 1} (expected "${srcSkel.operators[i]}", got "${outSkel.operators[i]}")`,
				});
				break;
			}
		}
	}

	// D) Indices (subscripts `_` and superscripts `^` checked separately so `x_2` <-> `x^2` swaps are caught!)
	const srcSup = srcSkel.indices.filter(idx => idx.startsWith('^')).length;
	const outSup = outSkel.indices.filter(idx => idx.startsWith('^')).length;
	const srcSub = srcSkel.indices.filter(idx => idx.startsWith('_')).length;
	const outSub = outSkel.indices.filter(idx => idx.startsWith('_')).length;
	if (outSkel.indices.length < srcSkel.indices.length) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation omitted index/exponent component(s) (expected ${srcSkel.indices.length}, got ${outSkel.indices.length})`,
		});
	} else if (outSup !== srcSup || outSub !== srcSub) {
		findings.push({
			checkpoint,
			category: 'contradiction',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation subscript/superscript placement altered (expected ${srcSup} superscript(s)/${srcSub} subscript(s), got ${outSup}/${outSub})`,
		});
	}

	// E) Vertical grouping / delimiters
	if (outSkel.groupings.length < srcSkel.groupings.length) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation omitted grouping delimiter(s) (expected ${srcSkel.groupings.length}, got ${outSkel.groupings.length})`,
		});
	}

	// F) Distinguish omitted operand component vs single misread glyph!
	if (outSkel.operands.length < srcSkel.operands.length) {
		findings.push({
			checkpoint,
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Equation omitted operand(s) (expected ${srcSkel.operands.length}, got ${outSkel.operands.length})`,
		});
	} else if (
		findings.length === 0 &&
		outSkel.operands.length === srcSkel.operands.length &&
		srcSkel.operands.length > 0
	) {
		let mismatchedCount = 0;
		let mismatchDesc = '';
		for (let i = 0; i < srcSkel.operands.length; i++) {
			const sOp = srcSkel.operands[i];
			const oOp = outSkel.operands[i];
			if (sOp !== oOp) {
				mismatchedCount++;
				mismatchDesc = `"${sOp}" vs "${oOp}"`;
			}
		}
		if (mismatchedCount === 1) {
			// Structural skeleton (fractions, operators, indices, groupings, operand count) is intact;
			// classify explicitly as `misread-equation-glyph` rather than `omitted-equation-component`!
			findings.push({
				checkpoint,
				category: 'contradiction',
				detailKind: 'misread-equation-glyph',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Equation structural skeleton intact, but single operand glyph appears misread (${mismatchDesc})`,
			});
		} else if (mismatchedCount > 1) {
			findings.push({
				checkpoint,
				category: 'contradiction',
				detailKind: 'omitted-equation-component',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Equation operands diverge across ${mismatchedCount} positions`,
			});
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── 5. Figure Verifier ──────────────────────────────────────────────────────

type SvgViewBox = { x: number; y: number; width: number; height: number };

function parseSvgViewBox(svg: string): SvgViewBox | null {
	const m = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg);
	if (!m?.[1]) return null;
	const parts = m[1]
		.trim()
		.split(/[\s,]+/)
		.map(Number);
	if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) return null;
	return {
		x: parts[0] ?? 0,
		y: parts[1] ?? 0,
		width: parts[2] ?? 0,
		height: parts[3] ?? 0,
	};
}

function parseNumAttr(tag: string, name: string): number | undefined {
	const m = new RegExp(String.raw`\b${name}\s*=\s*["'](-?\d+(?:\.\d+)?)["']`, 'i').exec(tag);
	if (!m?.[1]) return undefined;
	const n = Number(m[1]);
	return Number.isFinite(n) ? n : undefined;
}

function isPointClipped(x: number, y: number, vb: SvgViewBox): boolean {
	return x < vb.x - 2 || x > vb.x + vb.width + 2 || y < vb.y - 2 || y > vb.y + vb.height + 2;
}

function isSvgPathClipped(d: string, vb: SvgViewBox): boolean {
	const tokens = d.match(/[a-zA-Z]|-?\d+(?:\.\d+)?/g);
	if (!tokens) return false;
	let cx = 0;
	let cy = 0;
	let sx = 0;
	let sy = 0;
	let i = 0;
	let cmd = '';

	const nextNum = (): number | null => {
		const tok = tokens[i];
		if (tok === undefined || /^[a-zA-Z]$/.test(tok)) return null;
		i++;
		const n = Number(tok);
		return Number.isFinite(n) ? n : null;
	};

	while (i < tokens.length) {
		const tok = tokens[i] ?? '';
		if (/^[a-zA-Z]$/.test(tok)) {
			cmd = tok;
			i++;
			if (cmd === 'Z' || cmd === 'z') {
				cx = sx;
				cy = sy;
				continue;
			}
		}
		if (!cmd) {
			i++;
			continue;
		}
		const upper = cmd.toUpperCase();
		const rel = cmd !== upper;
		if (upper === 'H') {
			const x = nextNum();
			if (x === null) break;
			cx = rel ? cx + x : x;
			if (cx < vb.x - 2 || cx > vb.x + vb.width + 2) return true;
		} else if (upper === 'V') {
			const y = nextNum();
			if (y === null) break;
			cy = rel ? cy + y : y;
			if (cy < vb.y - 2 || cy > vb.y + vb.height + 2) return true;
		} else if (upper === 'M' || upper === 'L' || upper === 'T') {
			const x = nextNum();
			const y = nextNum();
			if (x === null || y === null) break;
			cx = rel ? cx + x : x;
			cy = rel ? cy + y : y;
			if (upper === 'M') {
				sx = cx;
				sy = cy;
			}
			if (isPointClipped(cx, cy, vb)) return true;
			if (cmd === 'M') cmd = 'L';
			else if (cmd === 'm') cmd = 'l';
		} else if (upper === 'Q' || upper === 'S') {
			const x1 = nextNum();
			const y1 = nextNum();
			const x = nextNum();
			const y = nextNum();
			if (x1 === null || y1 === null || x === null || y === null) break;
			const ax = rel ? cx + x : x;
			const ay = rel ? cy + y : y;
			cx = ax;
			cy = ay;
			if (isPointClipped(cx, cy, vb)) return true;
		} else if (upper === 'C') {
			const x1 = nextNum();
			const y1 = nextNum();
			const x2 = nextNum();
			const y2 = nextNum();
			const x = nextNum();
			const y = nextNum();
			if (x1 === null || y1 === null || x2 === null || y2 === null || x === null || y === null) {
				break;
			}
			cx = rel ? cx + x : x;
			cy = rel ? cy + y : y;
			if (isPointClipped(cx, cy, vb)) return true;
		} else if (upper === 'A') {
			const rx = nextNum();
			const ry = nextNum();
			const rot = nextNum();
			const laf = nextNum();
			const sf = nextNum();
			const x = nextNum();
			const y = nextNum();
			if (
				rx === null ||
				ry === null ||
				rot === null ||
				laf === null ||
				sf === null ||
				x === null ||
				y === null
			) {
				break;
			}
			cx = rel ? cx + x : x;
			cy = rel ? cy + y : y;
			if (isPointClipped(cx, cy, vb)) return true;
		} else {
			i++;
		}
	}
	return false;
}

function isSvgPointsClipped(points: string, vb: SvgViewBox): boolean {
	const nums = points
		.trim()
		.split(/[\s,]+/)
		.map(Number)
		.filter(n => Number.isFinite(n));
	for (let i = 0; i + 1 < nums.length; i += 2) {
		const x = nums[i];
		const y = nums[i + 1];
		if (x !== undefined && y !== undefined && isPointClipped(x, y, vb)) {
			return true;
		}
	}
	return false;
}

function inspectSvgFigureDetails(svg: string): {
	viewBox: SvgViewBox | null;
	visibleLabels: string[];
	croppedLabels: string[];
	hasConnector: boolean;
	connectorClipped: boolean;
} {
	const viewBox = parseSvgViewBox(svg);
	const visibleLabels: string[] = [];
	const croppedLabels: string[] = [];

	for (const m of svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
		const attrs = m[1] ?? '';
		const label = normalizeWs(stripMarkupTags(m[2] ?? ''));
		if (!label) continue;
		const tx = parseNumAttr(attrs, 'x');
		const ty = parseNumAttr(attrs, 'y');
		const clipped =
			viewBox !== null &&
			((tx !== undefined && (tx < viewBox.x - 2 || tx > viewBox.x + viewBox.width + 2)) ||
				(ty !== undefined && (ty < viewBox.y - 2 || ty > viewBox.y + viewBox.height + 2)));
		if (clipped) croppedLabels.push(label);
		else visibleLabels.push(label);
	}

	// Check connector/arrow primitives (<path>, <line>, <polyline>, <polygon>) across all 4 viewBox edges
	let hasConnector = false;
	let connectorClipped = false;
	for (const m of svg.matchAll(/<(path|line|polyline|polygon)\b([^>]*)>/gi)) {
		hasConnector = true;
		const tagName = (m[1] ?? '').toLowerCase();
		const attrs = m[2] ?? '';
		if (viewBox) {
			if (tagName === 'line') {
				const x1 = parseNumAttr(attrs, 'x1');
				const x2 = parseNumAttr(attrs, 'x2');
				const y1 = parseNumAttr(attrs, 'y1');
				const y2 = parseNumAttr(attrs, 'y2');
				if (
					(x1 !== undefined && (x1 < viewBox.x - 2 || x1 > viewBox.x + viewBox.width + 2)) ||
					(x2 !== undefined && (x2 < viewBox.x - 2 || x2 > viewBox.x + viewBox.width + 2)) ||
					(y1 !== undefined && (y1 < viewBox.y - 2 || y1 > viewBox.y + viewBox.height + 2)) ||
					(y2 !== undefined && (y2 < viewBox.y - 2 || y2 > viewBox.y + viewBox.height + 2))
				) {
					connectorClipped = true;
				}
			} else if (tagName === 'path') {
				const dMatch = /\bd\s*=\s*["']([^"']+)["']/i.exec(attrs);
				if (dMatch?.[1] && isSvgPathClipped(dMatch[1], viewBox)) {
					connectorClipped = true;
				}
			} else if (tagName === 'polyline' || tagName === 'polygon') {
				const ptsMatch = /\bpoints\s*=\s*["']([^"']+)["']/i.exec(attrs);
				if (ptsMatch?.[1] && isSvgPointsClipped(ptsMatch[1], viewBox)) {
					connectorClipped = true;
				}
			}
		}
	}

	return { viewBox, visibleLabels, croppedLabels, hasConnector, connectorClipped };
}

export function verifyFigureRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
	allReconciled?: ReadonlyMap<string, ReconciledRegion>;
	selectedPages?: ReadonlySet<number>;
}): KindVerificationResult {
	const { source, outputItems, checkpoint, reconciled, allReconciled, selectedPages } = options;
	const findings: KindCheckFinding[] = [];
	const figItem = outputItems.find(it => it.kind === 'figure') ?? outputItems[0];
	const loc = reconciled?.outputs[0]?.location ?? figItem?.location;

	const expectedLabels = sourceNativeLines(source).map(normalizeWs).filter(Boolean);
	const expectsConnector =
		source.marks?.some(m => m.kind === 'arrow' || m.kind === 'connector') ?? false;

	// A) SVG label & connector inspection
	if (figItem?.asset?.svgContent) {
		const svgInfo = inspectSvgFigureDetails(figItem.asset.svgContent);
		const visibleSet = new Set(svgInfo.visibleLabels.map(l => l.toLowerCase()));
		const croppedSet = new Set(svgInfo.croppedLabels.map(l => l.toLowerCase()));

		for (const label of expectedLabels) {
			const lower = label.toLowerCase();
			if (croppedSet.has(lower)) {
				findings.push({
					checkpoint,
					category: 'clipped',
					detailKind: 'cropped-figure-label',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Figure label "${label}" is cropped outside SVG viewBox`,
				});
			} else if (!visibleSet.has(lower)) {
				findings.push({
					checkpoint,
					category: 'missing',
					detailKind: 'missing-figure-label',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Figure label "${label}" is missing from SVG output`,
				});
			}
		}

		if (expectsConnector && !svgInfo.hasConnector) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'missing-figure-connector',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: 'Figure connector/arrow is missing from SVG output',
			});
		} else if (expectsConnector && svgInfo.connectorClipped) {
			findings.push({
				checkpoint,
				category: 'clipped',
				detailKind: 'missing-figure-connector',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: 'Figure connector/arrow is clipped outside SVG viewBox',
			});
		}
	} else {
		// B) Non-SVG structured metadata check (when figureLabels / marks are supplied, or marks missing at extraction)
		if (figItem?.figureLabels !== undefined) {
			const outLabelSet = new Set(figItem.figureLabels.map(l => normalizeWs(l).toLowerCase()));
			for (const label of expectedLabels) {
				if (!outLabelSet.has(label.toLowerCase())) {
					findings.push({
						checkpoint,
						category: 'missing',
						detailKind: 'missing-figure-label',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Figure label "${label}" is missing from figure output`,
					});
				}
			}
		}
		if (expectsConnector) {
			const hasConnectorMark = outputItems.some(
				it => it.marks?.some(m => m.kind === 'arrow' || m.kind === 'connector') === true,
			);
			const shouldEnforceNonSvgMarks =
				checkpoint === 'extraction' || outputItems.some(it => it.marks !== undefined);
			if (shouldEnforceNonSvgMarks && !hasConnectorMark) {
				findings.push({
					checkpoint,
					category: 'missing',
					detailKind: 'missing-figure-connector',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: 'Figure connector/arrow mark was lost',
				});
			}
		}
	}

	// C) Caption relationships (including cross-page captions such as figure on page N -> caption on page N+1,
	//    while skipping out-of-range targets on partial page selections per docs/source-coverage.md!)
	if (allReconciled) {
		for (const rel of source.relationships) {
			if (rel.relation !== 'caption') continue;
			if (selectedPages && !selectedPages.has(rel.targetPage)) continue;
			const captionRec = allReconciled.get(rel.targetRegionId);
			if (
				!captionRec ||
				captionRec.outputs.length === 0 ||
				captionRec.disposition.state === 'missing'
			) {
				findings.push({
					checkpoint,
					category: 'continuity',
					detailKind: 'lost-caption-link',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Lost caption link to ${rel.targetRegionId} (page ${rel.targetPage})`,
				});
			}
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── 6. Heading Verifier ─────────────────────────────────────────────────────

export type HeadingNumeral = {
	raw: string;
	normalized: string;
	depth: number;
};

export function extractOpeningNumeral(headingText: string): HeadingNumeral | null {
	const trimmed = headingText.trim();
	// Chapter 3 / Part IV / Section 2.1 / Appendix B
	const labeled =
		/^(chapter|part|section|appendix)\s+(\d+(?:\.\d+)*|[ivxlcdm]+|[a-z])\b[\s.:—-]*/i.exec(trimmed);
	if (labeled?.[1] && labeled?.[2]) {
		const prefix = labeled[1].toLowerCase();
		const num = labeled[2].toLowerCase();
		const depth = num.includes('.') ? num.split('.').length : 1;
		return { raw: labeled[0].trim(), normalized: `${prefix}:${num}`, depth };
	}
	// Bare leading hierarchical numeral: `1.`, `2.1`, `3.2.1 `, `IV. `
	const bareNumeric = /^(\d+(?:\.\d+)*)(?:\.|\)|\s+[-—:]|\s+)(?=\S)/.exec(trimmed);
	if (bareNumeric?.[1]) {
		const num = bareNumeric[1];
		return { raw: num, normalized: `num:${num}`, depth: num.split('.').length };
	}
	const bareRoman = /^([IVXLCDM]+)\.\s+(?=\S)/.exec(trimmed);
	if (bareRoman?.[1]) {
		return { raw: bareRoman[1], normalized: `roman:${bareRoman[1].toLowerCase()}`, depth: 1 };
	}
	return null;
}

function parseNavTargetsFromItems(items: readonly CheckpointOutputItem[]): NavigationTarget[] {
	const targets: NavigationTarget[] = [];
	for (const item of items) {
		if (item.generatedRole !== 'navigation') continue;
		const text = outputItemText(item);
		for (const m of text.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
			const href = (m[1] ?? '').trim();
			const label = normalizeWs(stripMarkupTags(m[2] ?? ''));
			if (href && label) targets.push({ href, label });
		}
	}
	return targets;
}

export function verifyHeadingRegion(options: {
	source: SourceRegionInput;
	outputItems: CheckpointOutputItem[];
	outputText: string;
	checkpoint: CoverageCheckpoint;
	reconciled?: ReconciledRegion;
	navigationTargets?: NavigationTarget[];
	previousHeadings?: Array<{ numeral: HeadingNumeral | null; level: number | undefined }>;
}): KindVerificationResult {
	const {
		source,
		outputItems,
		outputText,
		checkpoint,
		reconciled,
		navigationTargets,
		previousHeadings,
	} = options;
	const findings: KindCheckFinding[] = [];
	const loc = reconciled?.outputs[0]?.location ?? outputItems[0]?.location;
	const primaryItem = outputItems[0];

	const srcText = sourceNativeLines(source).join(' ').trim();
	const outText = outputText.trim().replace(/^#{1,6}\s+/, '');

	// A) Opening chapter/section numerals
	const srcNumeral = srcText ? extractOpeningNumeral(srcText) : null;
	const outNumeral = outText ? extractOpeningNumeral(outText) : null;
	if (srcNumeral !== null) {
		if (outNumeral === null) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'heading-numeral-lost',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Opening heading numeral "${srcNumeral.raw}" was dropped`,
			});
		} else if (outNumeral.normalized !== srcNumeral.normalized) {
			findings.push({
				checkpoint,
				category: 'contradiction',
				detailKind: 'heading-numeral-altered',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Opening heading numeral altered (expected "${srcNumeral.raw}", got "${outNumeral.raw}")`,
			});
		}
	}

	// B) Heading hierarchy (`headingLevel`)
	const outLevel = primaryItem?.headingLevel;
	if (
		source.headingLevel !== undefined &&
		outLevel !== undefined &&
		outLevel !== source.headingLevel
	) {
		findings.push({
			checkpoint,
			category: 'contradiction',
			detailKind: 'heading-hierarchy-invalid',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Heading level mismatch (expected H${source.headingLevel}, got H${outLevel})`,
		});
	}

	// Cross-heading hierarchy consistency: a deeper numbered subsection (e.g. `1.2`, depth 2)
	// must NOT outrank its parent section (`1`, depth 1) with a smaller H-level (e.g. parent H2, child H1)!
	if (
		srcNumeral !== null &&
		outLevel !== undefined &&
		previousHeadings &&
		previousHeadings.length > 0
	) {
		for (let i = previousHeadings.length - 1; i >= 0; i--) {
			const prev = previousHeadings[i];
			if (!prev?.numeral || prev.level === undefined) continue;
			if (prev.numeral.depth < srcNumeral.depth) {
				if (outLevel <= prev.level) {
					findings.push({
						checkpoint,
						category: 'order',
						detailKind: 'heading-hierarchy-invalid',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Heading hierarchy inverted: subsection "${srcNumeral.raw}" (H${outLevel}) is not nested beneath parent "${prev.numeral.raw}" (H${prev.level})`,
					});
				}
				break;
			}
		}
	}

	// C) Expected section placement & navigation target check
	if (
		source.expectedSectionHref !== undefined &&
		primaryItem?.sectionHref !== undefined &&
		(primaryItem.sectionHref.split('#')[0] ?? primaryItem.sectionHref) !==
			(source.expectedSectionHref.split('#')[0] ?? source.expectedSectionHref)
	) {
		findings.push({
			checkpoint,
			category: 'contradiction',
			detailKind: 'navigation-target-mismatch',
			page: source.page,
			regionId: source.id,
			...(loc ? { outputLocation: loc } : {}),
			reason: `Heading "${outText || srcText}" placed in section "${primaryItem.sectionHref}" instead of "${source.expectedSectionHref}"`,
		});
	}

	if (
		navigationTargets !== undefined &&
		(source.expectInNavigation === true || source.expectedSectionHref !== undefined)
	) {
		const normOut = normalizeWs(outText).toLowerCase();
		const normSrc = normalizeWs(srcText).toLowerCase();
		const labelMatches = navigationTargets.filter(t => {
			const tNorm = normalizeWs(t.label).toLowerCase();
			return tNorm === normOut || (normSrc.length > 0 && tNorm === normSrc);
		});
		// Prefer exact expectedSectionHref match when multiple chapters share a heading label (e.g. "Summary").
		const matchedNav =
			source.expectedSectionHref !== undefined
				? (labelMatches.find(t =>
						navHrefMatchesExpected(t.href, source.expectedSectionHref ?? ''),
					) ?? labelMatches[0])
				: labelMatches[0];
		if (!matchedNav) {
			findings.push({
				checkpoint,
				category: 'missing',
				detailKind: 'navigation-target-missing',
				page: source.page,
				regionId: source.id,
				...(loc ? { outputLocation: loc } : {}),
				reason: `Heading "${outText || srcText}" is missing from expected navigation targets`,
			});
		} else {
			if (
				source.expectedSectionHref !== undefined &&
				!navHrefMatchesExpected(matchedNav.href, source.expectedSectionHref)
			) {
				findings.push({
					checkpoint,
					category: 'contradiction',
					detailKind: 'navigation-target-mismatch',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Navigation target for "${outText}" points to "${matchedNav.href}" instead of "${source.expectedSectionHref}"`,
				});
			}
			if (
				source.headingLevel !== undefined &&
				matchedNav.level !== undefined &&
				matchedNav.level !== source.headingLevel
			) {
				findings.push({
					checkpoint,
					category: 'contradiction',
					detailKind: 'heading-hierarchy-invalid',
					page: source.page,
					regionId: source.id,
					...(loc ? { outputLocation: loc } : {}),
					reason: `Navigation entry for "${outText || srcText}" has level ${matchedNav.level}, expected ${source.headingLevel}`,
				});
			}
		}
	}

	return {
		regionId: source.id,
		kind: source.kind,
		ok: findings.length === 0,
		findings,
	};
}

// ─── Unified Kind Dispatcher & Checkpoint Pipeline ───────────────────────────

function extractOutputTextForRegion(
	reconciled: ReconciledRegion,
	itemByLocation: ReadonlyMap<string, CheckpointOutputItem>,
): { items: CheckpointOutputItem[]; text: string } {
	const items: CheckpointOutputItem[] = [];
	const slices: string[] = [];

	for (const link of reconciled.outputs) {
		const item = itemByLocation.get(link.location);
		if (!item) continue;
		items.push(item);
		const full = outputItemText(item);
		if (link.outputRange) {
			let start = link.outputRange.start;
			let end = link.outputRange.end;
			const openScript = /<(?:sup|sub)\b[^>]*>$/i.exec(full.slice(0, start));
			if (openScript) start -= openScript[0].length;
			const closeScript = /^<\/(?:sup|sub)\s*>/i.exec(full.slice(end));
			if (closeScript) end += closeScript[0].length;
			slices.push(full.slice(start, end));
		} else {
			slices.push(full);
		}
	}
	return { items, text: slices.join('\n') };
}

function isValidatedSourceImagePreservation(
	source: SourceRegionInput,
	reconciled: ReconciledRegion,
	items: readonly CheckpointOutputItem[],
): boolean {
	if (reconciled.disposition.state !== 'preserved') return false;
	return items.some(
		item =>
			item.asset?.present === true &&
			Boolean(item.asset.fallbackReason?.trim()) &&
			item.asset.fallbackRegionIds?.includes(source.id) === true &&
			(item.page === undefined || item.page === source.page),
	);
}

/**
 * Run specialized per-kind structural checks across every meaningful region of a reconciled
 * checkpoint. Every region is verified independently — a large correctly matched region can
 * NEVER mask a smaller omission.
 */
export function verifyReconciledByKind(
	context: BookKindVerificationContext,
): VerifiedCheckpointResult {
	const { checkpoint, inventory, input, reconciled } = context;
	const itemByLocation = new Map(input.items.map(it => [it.location, it]));
	const reconciledById = new Map(reconciled.regions.map(r => [r.id, r]));
	const selectedPages = new Set(inventory.selectedPages);

	const hasNavItem = input.items.some(it => it.generatedRole === 'navigation');
	const parsedNav = parseNavTargetsFromItems(input.items);
	// Preserve empty `<nav>` arrays (and missing `<nav>` at transformation/packaging) so headings
	// that explicitly expect navigation cannot bypass verification when the TOC is empty or dropped.
	const navigationTargets =
		context.navigationTargets ??
		input.navigationTargets ??
		(hasNavItem || checkpoint !== 'extraction' ? parsedNav : undefined);

	const clonedRegions: ReconciledRegion[] = reconciled.regions.map(r => ({
		...r,
		relationships: r.relationships.map(rel => ({ ...rel })),
		outputs: r.outputs.map(o => ({ ...o })),
		observations: r.observations.map(o => ({ ...o })),
		findings: [...r.findings],
	}));
	const clonedById = new Map(clonedRegions.map(r => [r.id, r]));

	const allFindings: ReconciliationFinding[] = [...reconciled.findings];
	const kindResults: KindVerificationResult[] = [];
	const preservedEvidence: PreservedUncertainEvidence[] = [];

	const seenHeadings: Array<{ numeral: HeadingNumeral | null; level: number | undefined }> = [];

	const sortedMeaningful = inventory.regions
		.filter(r => r.excluded === undefined)
		.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.order - b.order));

	for (const source of sortedMeaningful) {
		const rec = clonedById.get(source.id);
		if (!rec) continue;

		// If the region is already completely missing (no matched output), preserve uncertain evidence if applicable
		// without duplicating the base missing finding.
		if (rec.outputs.length === 0) {
			if (source.uncertainClassification || source.kind === 'unknown') {
				preservedEvidence.push(
					buildPreservedEvidence(source, rec, '', [
						'Region unmatched and classification uncertain',
					]),
				);
			}
			continue;
		}

		const { items: matchedItems, text: matchedText } = extractOutputTextForRegion(
			rec,
			itemByLocation,
		);

		let result: KindVerificationResult;
		const validatedSourceImage = isValidatedSourceImagePreservation(source, rec, matchedItems);
		if (source.kind === 'figure' && validatedSourceImage) {
			const figureResult = verifyFigureRegion({
				source,
				outputItems: matchedItems,
				checkpoint,
				reconciled: rec,
				allReconciled: reconciledById,
				selectedPages,
			});
			if (source.uncertainClassification) {
				const evidence = buildPreservedEvidence(source, rec, matchedText, [
					'Region kind classification is uncertain',
				]);
				result = {
					...figureResult,
					ok: false,
					findings: [
						{
							checkpoint,
							category: 'uncertain',
							detailKind: 'uncertain-classification',
							page: source.page,
							regionId: source.id,
							...(rec.outputs[0]?.location ? { outputLocation: rec.outputs[0].location } : {}),
							reason: `Uncertain classification for region ${source.id}; evidence preserved for review`,
						},
						...figureResult.findings,
					],
					preservedEvidence: evidence,
				};
			} else {
				result = figureResult;
			}
		} else if (validatedSourceImage) {
			result = { regionId: source.id, kind: source.kind, ok: true, findings: [] };
		} else if (source.uncertainClassification || source.kind === 'unknown') {
			const loc = rec.outputs[0]?.location ?? matchedItems[0]?.location;
			const evidence = buildPreservedEvidence(source, rec, matchedText, [
				'Region kind classification is uncertain',
			]);
			result = {
				regionId: source.id,
				kind: source.kind,
				ok: false,
				findings: [
					{
						checkpoint,
						category: 'uncertain',
						detailKind: 'uncertain-classification',
						page: source.page,
						regionId: source.id,
						...(loc ? { outputLocation: loc } : {}),
						reason: `Uncertain classification for region ${source.id}; evidence preserved for review`,
					},
				],
				preservedEvidence: evidence,
			};
		} else {
			switch (source.kind) {
				case 'prose':
				case 'footnote':
				case 'annotation':
				case 'caption':
					result = verifyProseRegion({
						source,
						outputItems: matchedItems,
						outputText: matchedText,
						checkpoint,
						reconciled: rec,
					});
					break;
				case 'code':
					result = verifyCodeRegion({
						source,
						outputItems: matchedItems,
						outputText: matchedText,
						checkpoint,
						reconciled: rec,
					});
					break;
				case 'table':
					result = verifyTableRegion({
						source,
						outputItems: matchedItems,
						outputText: matchedText,
						checkpoint,
						reconciled: rec,
					});
					break;
				case 'equation':
					result = verifyEquationRegion({
						source,
						outputItems: matchedItems,
						outputText: matchedText,
						checkpoint,
						reconciled: rec,
					});
					break;
				case 'figure':
					result = verifyFigureRegion({
						source,
						outputItems: matchedItems,
						checkpoint,
						reconciled: rec,
						allReconciled: reconciledById,
						selectedPages,
					});
					break;
				case 'heading': {
					const srcHeadingText = sourceNativeLines(source).join(' ').trim();
					const outHeadingText = matchedText.trim().replace(/^#{1,6}\s+/, '');
					result = verifyHeadingRegion({
						source,
						outputItems: matchedItems,
						outputText: matchedText,
						checkpoint,
						reconciled: rec,
						...(navigationTargets !== undefined ? { navigationTargets } : {}),
						previousHeadings: seenHeadings,
					});
					// Track the source numeral (falling back to output numeral) so a dropped parent numeral
					// never disables child hierarchy-inversion checks.
					seenHeadings.push({
						numeral:
							(srcHeadingText ? extractOpeningNumeral(srcHeadingText) : null) ??
							extractOpeningNumeral(outHeadingText),
						level: matchedItems[0]?.headingLevel,
					});
					break;
				}
				default:
					result = { regionId: source.id, kind: source.kind, ok: true, findings: [] };
					break;
			}
		}

		kindResults.push(result);
		if (result.preservedEvidence) {
			preservedEvidence.push(result.preservedEvidence);
		}

		// Preserve evidence whenever a region stayed `uncertain` from base matching too!
		if (rec.disposition.state === 'uncertain' && !result.preservedEvidence) {
			preservedEvidence.push(
				buildPreservedEvidence(source, rec, matchedText, [rec.disposition.reason]),
			);
		}

		// Merge newly discovered kind-specific findings while preserving every distinct `detailKind`
		// on the same region (only deduplicating identical `(regionId, category, detailKind)`).
		for (const f of result.findings) {
			const isDuplicate = rec.findings.some(existing => {
				if (existing.regionId !== f.regionId || existing.category !== f.category) return false;
				const existingDetail = (existing as KindCheckFinding).detailKind;
				return existingDetail === f.detailKind;
			});
			if (!isDuplicate) {
				rec.findings.push(f);
				allFindings.push(f);
			}
			// Update region disposition whenever a kind check uncovers a failure on a previously passing/uncertain region!
			if (
				rec.disposition.state === 'verified' ||
				rec.disposition.state === 'preserved' ||
				(rec.disposition.state === 'uncertain' && f.category !== 'uncertain')
			) {
				if (f.category === 'missing') {
					rec.disposition = { state: 'missing', reason: f.reason };
				} else if (f.category === 'uncertain') {
					rec.disposition = { state: 'uncertain', reason: f.reason };
				} else {
					rec.disposition = { state: 'conflicting', reason: f.reason };
				}
			}
		}
	}

	return {
		...reconciled,
		regions: clonedRegions,
		findings: allFindings,
		kindResults,
		preservedEvidence,
	};
}

const CHECKPOINT_ORDER: readonly CoverageCheckpoint[] = [
	'extraction',
	'transformation',
	'packaging',
];

function verifiedFindingKey(f: ReconciliationFinding): string {
	const detail = (f as KindCheckFinding).detailKind;
	if (f.regionId !== null) {
		return detail
			? `region:${f.regionId}:${f.category}:${detail}`
			: `region:${f.regionId}:${f.category}`;
	}
	return `output:${f.page}:${f.category}:${normalizeWs(f.outputText ?? f.outputLocation ?? '')}`;
}

/**
 * Run bidirectional reconciliation (`01.06`) followed by kind-specific structural verification (`01.07`)
 * across extraction and transformation checkpoints, attributing every finding to its earliest failing checkpoint.
 */
export function reconcileAndVerifyCheckpoints(
	inventory: SourceInventoryInput,
	checkpoints: {
		extraction?: CheckpointInput;
		transformation?: CheckpointInput;
		packaging?: CheckpointInput;
	},
): MultiCheckpointVerifiedResult {
	const base: MultiCheckpointReconciliationResult = reconcileCheckpoints(inventory, checkpoints);
	const byCheckpoint: Partial<Record<CoverageCheckpoint, VerifiedCheckpointResult>> = {};
	const preservedEvidence: PreservedUncertainEvidence[] = [];

	if (checkpoints.extraction && base.byCheckpoint.extraction) {
		const verified = verifyReconciledByKind({
			checkpoint: 'extraction',
			inventory,
			input: checkpoints.extraction,
			reconciled: base.byCheckpoint.extraction,
		});
		byCheckpoint.extraction = verified;
		preservedEvidence.push(...verified.preservedEvidence);
	}

	if (checkpoints.transformation && base.byCheckpoint.transformation) {
		const verified = verifyReconciledByKind({
			checkpoint: 'transformation',
			inventory,
			input: checkpoints.transformation,
			reconciled: base.byCheckpoint.transformation,
		});
		byCheckpoint.transformation = verified;
		preservedEvidence.push(...verified.preservedEvidence);
	}

	if (checkpoints.packaging && base.byCheckpoint.packaging) {
		const verified = verifyReconciledByKind({
			checkpoint: 'packaging',
			inventory,
			input: checkpoints.packaging,
			reconciled: base.byCheckpoint.packaging,
		});
		byCheckpoint.packaging = verified;
		preservedEvidence.push(...verified.preservedEvidence);
	}

	const earliestByKey = new Map<string, AttributedFinding>();
	const priorCatsByRegion = new Map<string, Set<FindingCategory>>();
	const priorFaultTexts = new Set<string>();
	const itemsByCheckpoint: Partial<
		Record<CoverageCheckpoint, ReadonlyMap<string, CheckpointOutputItem>>
	> = {
		...(checkpoints.extraction
			? { extraction: new Map(checkpoints.extraction.items.map(it => [it.location, it])) }
			: {}),
		...(checkpoints.transformation
			? { transformation: new Map(checkpoints.transformation.items.map(it => [it.location, it])) }
			: {}),
		...(checkpoints.packaging
			? { packaging: new Map(checkpoints.packaging.items.map(it => [it.location, it])) }
			: {}),
	};
	let earliestFailingCheckpoint: CoverageCheckpoint | null = null;

	for (const cp of CHECKPOINT_ORDER) {
		const res = byCheckpoint[cp];
		if (!res) continue;
		if (res.findings.length > 0 && earliestFailingCheckpoint === null) {
			earliestFailingCheckpoint = cp;
		}
		const cpItemMap = itemsByCheckpoint[cp];
		const newCatsThisCp: Array<{ regionId: string; category: FindingCategory }> = [];
		const newTextsThisCp: string[] = [];

		for (const f of res.findings) {
			// Check whether an EARLIER checkpoint already explains this finding.
			let explainedByEarlier = false;
			if (f.regionId !== null) {
				const prevCats = priorCatsByRegion.get(f.regionId);
				if (prevCats) {
					explainedByEarlier =
						prevCats.has(f.category) || prevCats.has('missing') || prevCats.has('clipped');
				}
			} else if (
				f.category === 'unsupported' &&
				f.outputText &&
				priorFaultTexts.has(normalizeWs(f.outputText))
			) {
				explainedByEarlier = true;
			}

			if (f.regionId !== null && f.category !== 'uncertain') {
				newCatsThisCp.push({ regionId: f.regionId, category: f.category });
			}
			if (f.outputText) {
				const norm = normalizeWs(f.outputText);
				if (norm) newTextsThisCp.push(norm);
			}
			if (f.outputLocation && cpItemMap) {
				const item = cpItemMap.get(f.outputLocation);
				if (item) {
					const normItem = normalizeWs(outputItemText(item));
					if (normItem) newTextsThisCp.push(normItem);
				}
			}

			if (explainedByEarlier) continue;

			const key = verifiedFindingKey(f);
			if (!earliestByKey.has(key)) {
				earliestByKey.set(key, { ...f, earliestCheckpoint: cp });
			}
		}

		for (const entry of newCatsThisCp) {
			let cats = priorCatsByRegion.get(entry.regionId);
			if (!cats) {
				cats = new Set<FindingCategory>();
				priorCatsByRegion.set(entry.regionId, cats);
			}
			cats.add(entry.category);
		}
		for (const txt of newTextsThisCp) {
			priorFaultTexts.add(txt);
		}
	}

	return {
		byCheckpoint,
		earliestFindings: [...earliestByKey.values()],
		earliestFailingCheckpoint,
		preservedEvidence,
	};
}
