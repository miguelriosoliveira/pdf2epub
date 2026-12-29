import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBookMarkdown } from '../markdown/book-markdown.ts';
import { readPageFile } from '../markdown/page-serializer.ts';
import {
	BOOK_COVER_ASSET_PATH,
	figureAssetPathFromMarkdown,
	isBookCoverMarkdown,
	isRasterizedEquationMarkdown,
} from '../nlp/figure-detector.ts';
import type { NormalizedBBox, TextBlock } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { decodeHtmlEntities, stripMarkupTags } from './html-entities.ts';
import type { BookLayoutResult } from './layout-context.ts';
import type {
	CoverageDisposition,
	CoverageManifest,
	CoveragePage,
	CoverageRegion,
	SourceInventoryInput,
	SourceRegionInput,
	SourceRelationship,
	TableCellSpan,
} from './model.ts';
import {
	computePageContentDigest,
	isValidMeasuredBBox,
	MARKDOWN_PLACEHOLDER_BBOX,
	type WorkspaceCoverageInspection,
} from './provenance.ts';
import { fingerprint, manifestFingerprint, writeCoveragePages } from './store.ts';

const transformationMarkdown = createBookMarkdown();

export type CoverageCheckpoint = CoveragePage['checkpoint'];
export type {
	SourceInventoryInput,
	SourceLineEvidence,
	SourceRegionInput,
	SourceRelationship,
	TableCellSpan,
} from './model.ts';

export type FindingCategory =
	| 'missing'
	| 'duplicate'
	| 'clipped'
	| 'order'
	| 'unsupported'
	| 'mark'
	| 'false-exclusion'
	| 'continuity'
	| 'contradiction'
	| 'uncertain';

export type GeneratedRole =
	'navigation' | 'accessibility' | 'draft-notice' | 'cover' | 'title-page';

export type NavigationTarget = {
	label: string;
	href: string;
	level?: number;
};

export type OutputAssetEvidence = {
	src?: string;
	present: boolean;
	svgContent?: string;
	widthPx?: number;
	heightPx?: number;
	sourceKind?: CoverageRegion['kind'];
	fallbackReason?: string;
	fallbackRegionIds?: string[];
	fallbackMetadataStale?: boolean;
	sha256?: string;
};

export type OutputObservationInput = {
	source: string;
	version: string;
	bbox: NormalizedBBox;
	text: string;
};

export type CheckpointOutputItem = {
	location: string;
	page?: number;
	order: number;
	kind: CoverageRegion['kind'];
	bbox?: NormalizedBBox;
	bboxMeasured?: boolean;
	lines: string[];
	text?: string;
	continuesFromPrev?: boolean;
	continuesToNext?: boolean;
	codeContinuesFromPrev?: boolean;
	codeContinuesToNext?: boolean;
	/** True when item represents one page of a per-page workspace rather than a merged document. */
	perPageWorkspace?: boolean;
	asset?: OutputAssetEvidence;
	observations?: OutputObservationInput[];
	generatedRole?: GeneratedRole;
	hasLeadingRule?: boolean;
	marks?: Array<{ kind: string; bbox?: NormalizedBBox }>;
	headingLevel?: number;
	sectionHref?: string;
	tableSpans?: TableCellSpan[];
	figureLabels?: string[];
};

export type PipelineExclusionClaim = {
	regionId?: string;
	page: number;
	bbox?: NormalizedBBox;
	reason: string;
};

export type CheckpointInput = {
	items: CheckpointOutputItem[];
	exclusions?: PipelineExclusionClaim[];
	navigationTargets?: NavigationTarget[];
};

export type TextRange = { start: number; end: number };

export type OutputLink = {
	location: string;
	sourceRange?: TextRange;
	outputRange?: TextRange;
	assetPath?: string;
	fallbackReason?: string;
};

export type ReconciliationFinding = {
	checkpoint: CoverageCheckpoint;
	category: FindingCategory;
	page: number;
	regionId: string | null;
	outputLocation?: string;
	outputText?: string;
	reason: string;
};

export type ReconciledRegion = {
	id: string;
	page: number;
	order: number;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	relationships: Array<{ relation: string; page: number; regionId: string }>;
	outputs: OutputLink[];
	observations: OutputObservationInput[];
	disposition: CoverageDisposition;
	findings: ReconciliationFinding[];
};

export type CheckpointReconciliationResult = {
	checkpoint: CoverageCheckpoint;
	regions: ReconciledRegion[];
	findings: ReconciliationFinding[];
	outputFindings: CoveragePage['outputFindings'];
	generatedLocations: Array<{ location: string; role: GeneratedRole }>;
};

export type AttributedFinding = ReconciliationFinding & {
	earliestCheckpoint: CoverageCheckpoint;
};

export type MultiCheckpointReconciliationResult = {
	byCheckpoint: Partial<Record<CoverageCheckpoint, CheckpointReconciliationResult>>;
	earliestFindings: AttributedFinding[];
	earliestFailingCheckpoint: CoverageCheckpoint | null;
};

// ─── Geometry Helpers (Propose Only) ─────────────────────────────────────────

function bboxArea(b: NormalizedBBox): number {
	return Math.max(0, b.width) * Math.max(0, b.height);
}

function bboxIntersectionArea(a: NormalizedBBox, b: NormalizedBBox): number {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	if (x2 <= x1 || y2 <= y1) return 0;
	return (x2 - x1) * (y2 - y1);
}

function bboxIoU(a: NormalizedBBox, b: NormalizedBBox): number {
	const inter = bboxIntersectionArea(a, b);
	if (inter <= 0) return 0;
	const union = bboxArea(a) + bboxArea(b) - inter;
	return union > 0 ? inter / union : 0;
}

function bboxContainment(inner: NormalizedBBox, outer: NormalizedBBox): number {
	const area = bboxArea(inner);
	if (area <= 0) return 0;
	return bboxIntersectionArea(inner, outer) / area;
}

function unionBBoxes(boxes: NormalizedBBox[]): NormalizedBBox | undefined {
	if (boxes.length === 0) return undefined;
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const b of boxes) {
		if (b.x < minX) minX = b.x;
		if (b.y < minY) minY = b.y;
		if (b.x + b.width > maxX) maxX = b.x + b.width;
		if (b.y + b.height > maxY) maxY = b.y + b.height;
	}

	return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
}

function sourceBoundsForFallback(source: SourceRegionInput): NormalizedBBox {
	return (
		unionBBoxes([
			source.bbox,
			...source.lines.flatMap(line =>
				line.bbox && isValidMeasuredBBox(line.bbox) ? [line.bbox] : [],
			),
			...(source.marks ?? []).flatMap(mark => (isValidMeasuredBBox(mark.bbox) ? [mark.bbox] : [])),
		]) ?? source.bbox
	);
}

function isRasterizedEquationOutput(item: CheckpointOutputItem): boolean {
	if (!item.asset?.present) return false;
	const output = item.text ?? item.lines.join('\n');
	return (
		isRasterizedEquationMarkdown(output.trim()) || /^Equation from page \d+$/.test(output.trim())
	);
}

function verticalOverlapRatio(a: NormalizedBBox, b: NormalizedBBox): number {
	const y1 = Math.max(a.y, b.y);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	const minH = Math.min(a.height, b.height);
	if (y2 <= y1 || minH <= 0) return 0;
	return (y2 - y1) / minH;
}

function horizontalOverlapRatio(a: NormalizedBBox, b: NormalizedBBox): number {
	const x1 = Math.max(a.x, b.x);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const minW = Math.min(a.width, b.width);
	if (x2 <= x1 || minW <= 0) return 0;
	return (x2 - x1) / minW;
}

function geometryProposesMatch(source: NormalizedBBox, output: NormalizedBBox): number {
	const iou = bboxIoU(source, output);
	const containOutInSrc = bboxContainment(output, source);
	const containSrcInOut = bboxContainment(source, output);
	const maxOverlap = Math.max(iou, containOutInSrc * 0.85, containSrcInOut * 0.85);
	if (maxOverlap > 0.05) return maxOverlap;

	const vOverlap = verticalOverlapRatio(source, output);
	const hOverlap = horizontalOverlapRatio(source, output);
	if (vOverlap > 0.4 && hOverlap > 0.2) return 0.25 * vOverlap * hOverlap;
	return 0;
}

// ─── Kind Compatibility ──────────────────────────────────────────────────────

function isTextualKind(kind: CoverageRegion['kind']): boolean {
	return (
		kind === 'prose' ||
		kind === 'heading' ||
		kind === 'caption' ||
		kind === 'footnote' ||
		kind === 'annotation' ||
		kind === 'equation' ||
		kind === 'unknown'
	);
}

function kindsCompatible(
	sourceKind: CoverageRegion['kind'],
	outputKind: CoverageRegion['kind'],
): boolean {
	if (sourceKind === outputKind) return true;
	if (sourceKind === 'unknown' || outputKind === 'unknown') return true;
	if (sourceKind === 'figure') return outputKind === 'figure' || outputKind === 'caption';
	if (sourceKind === 'equation' && outputKind === 'figure') return true;
	if (outputKind === 'figure') return false;
	if (sourceKind === 'table' || outputKind === 'table') return false;
	if (sourceKind === 'code' || outputKind === 'code') return false;
	return isTextualKind(sourceKind) && isTextualKind(outputKind);
}

// ─── Text & Token Evidence Helpers ───────────────────────────────────────────

type TokenSpan = {
	token: string;
	start: number;
	end: number;
};

export type ReconciliationDiagnostics = {
	onTokenization?: (kind: string, text: string) => void;
};

type CachedTokenize = (kind: string, text: string, compute?: () => TokenSpan[]) => TokenSpan[];

function createCachedTokenize(diagnostics?: ReconciliationDiagnostics): CachedTokenize {
	const cache = new Map<string, Map<string, TokenSpan[]>>();
	return (kind, text, compute = () => tokenizeWithSpans(text)) => {
		const byText = cache.get(kind);
		const cached = byText?.get(text);
		if (cached) return cached;
		diagnostics?.onTokenization?.(kind, text);
		const tokens = compute();
		if (byText) byText.set(text, tokens);
		else cache.set(kind, new Map([[text, tokens]]));
		return tokens;
	};
}

function tokenizeWithSpans(text: string): TokenSpan[] {
	const spans: TokenSpan[] = [];
	const re = /<\/?(?:sup|sub)\b[^>]*>|[\p{L}\p{N}]+|[=+\-*/<>≤≥≠±∑∫√|]+/giu;
	for (const match of text.matchAll(re)) {
		const raw = match[0];
		if (/^<\/?(?:sup|sub)\b/i.test(raw)) continue;
		const idx = match.index;
		if (idx === undefined) continue;
		spans.push({ token: raw.toLowerCase(), start: idx, end: idx + raw.length });
	}
	return spans;
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function sourceExpectedText(region: SourceRegionInput): string | undefined {
	const nativeLines = region.lines
		.map(l => l.nativeText)
		.filter((t): t is string => t !== undefined);
	if (nativeLines.length === 0) return undefined;
	return nativeLines.join('\n');
}

function itemText(item: CheckpointOutputItem): string {
	if (item.text !== undefined) return item.text;
	return item.lines.join('\n');
}

function itemNonEmptyLines(item: CheckpointOutputItem): string[] {
	return itemText(item)
		.split('\n')
		.map(l => l.trimEnd())
		.filter(l => l.trim().length > 0);
}

function buildRange(start: number, end: number): TextRange | undefined {
	return end > start ? { start, end } : undefined;
}

function extendMatchedOutputRange(
	kind: CoverageRegion['kind'],
	text: string,
	gap: TextRange,
	start: number,
	end: number,
): TextRange {
	let extendedStart = start;
	let extendedEnd = end;
	while (extendedEnd < gap.end && /[.,;:!?)}\]]/.test(text[extendedEnd] ?? '')) extendedEnd++;
	if (kind !== 'code') return { start: extendedStart, end: extendedEnd };
	const previousNewline = text.lastIndexOf('\n', extendedStart);
	extendedStart = Math.max(gap.start, previousNewline === -1 ? 0 : previousNewline + 1);
	const nextNewline = text.indexOf('\n', extendedEnd);
	extendedEnd = Math.min(gap.end, nextNewline === -1 ? text.length : nextNewline);
	return { start: extendedStart, end: extendedEnd };
}

function normalizeTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
	return trimmed.split('|').map(cell => normalizeWhitespace(cell));
}

function isGfmSeparatorRow(line: string): boolean {
	if (!line.includes('|')) return false;
	const cells = normalizeTableRow(line);
	return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function parseTableRows(text: string): string[][] {
	const trimmed = text.trim();
	if (trimmed.startsWith('<table')) {
		const rows: string[][] = [];
		for (const trMatch of trimmed.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
			const rowBody = trMatch[1] ?? '';
			const cells: string[] = [];
			for (const cellMatch of rowBody.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
				const withScripts = (cellMatch[1] ?? '')
					.replace(/<sup\b[^>]*>/gi, '^')
					.replace(/<sub\b[^>]*>/gi, '_')
					.replace(/<\/(?:sup|sub)\s*>/gi, '');
				const stripped = decodeHtmlEntities(stripMarkupTags(withScripts));
				cells.push(normalizeWhitespace(stripped));
			}
			if (cells.length > 0) rows.push(cells);
		}
		return rows;
	}
	const lines = trimmed
		.split('\n')
		.map(l => l.trim())
		.filter(l => l.length > 0 && !isGfmSeparatorRow(l));
	return lines.map(normalizeTableRow);
}

function tokensForComparison(
	text: string,
	kind: CoverageRegion['kind'],
	tokenize: CachedTokenize,
): TokenSpan[] {
	// Table matching tokenizes parsed cells, while continuation matching needs raw Markdown spans.
	// Keep those strategies in distinct cache namespaces even though both represent table text.
	const cacheKind = kind === 'table' ? 'table-normalized' : kind;
	return tokenize(cacheKind, text, () => {
		if (kind === 'table') {
			const cellText = parseTableRows(text)
				.map(row => row.join(' '))
				.join('\n');
			return tokenizeWithSpans(cellText);
		}
		return tokenizeWithSpans(text);
	});
}

function alignTokens(
	sourceTokens: readonly TokenSpan[],
	outputTokens: readonly TokenSpan[],
	outputStartIndex = 0,
	outputEndIndex = outputTokens.length,
): {
	matchedSourceIndices: number[];
	matchedOutputIndices: number[];
	sourceCoverage: number;
	outputCoverage: number;
} {
	const n = sourceTokens.length;
	const m = Math.max(0, outputEndIndex - outputStartIndex);
	if (n === 0 || m === 0) {
		return {
			matchedSourceIndices: [],
			matchedOutputIndices: [],
			sourceCoverage: n === 0 ? 1 : 0,
			outputCoverage: m === 0 ? 1 : 0,
		};
	}

	if (n === m) {
		let exactMatch = true;
		for (let i = 0; i < n; i++) {
			if (sourceTokens[i]?.token !== outputTokens[outputStartIndex + i]?.token) {
				exactMatch = false;
				break;
			}
		}
		if (exactMatch) {
			return {
				matchedSourceIndices: Array.from({ length: n }, (_, index) => index),
				matchedOutputIndices: Array.from({ length: n }, (_, index) => outputStartIndex + index),
				sourceCoverage: 1,
				outputCoverage: 1,
			};
		}
	}

	if (n * m > 120_000) {
		const matchedSourceIndices: number[] = [];
		const matchedOutputIndices: number[] = [];
		let outCursor = outputStartIndex;
		for (let i = 0; i < n && outCursor < outputEndIndex; i++) {
			const sTok = sourceTokens[i]?.token;
			if (!sTok) continue;
			const searchLimit = Math.min(outputEndIndex, outCursor + 40);
			for (let j = outCursor; j < searchLimit; j++) {
				if (outputTokens[j]?.token === sTok) {
					matchedSourceIndices.push(i);
					matchedOutputIndices.push(j);
					outCursor = j + 1;
					break;
				}
			}
		}
		return {
			matchedSourceIndices,
			matchedOutputIndices,
			sourceCoverage: matchedSourceIndices.length / n,
			outputCoverage: matchedOutputIndices.length / m,
		};
	}

	const dp = new Int32Array((n + 1) * (m + 1));
	const stride = m + 1;
	for (let i = n - 1; i >= 0; i--) {
		const sTok = sourceTokens[i]?.token;
		for (let j = m - 1; j >= 0; j--) {
			const oTok = outputTokens[outputStartIndex + j]?.token;
			if (sTok === oTok) {
				dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
			} else {
				dp[i * stride + j] = Math.max(dp[(i + 1) * stride + j] ?? 0, dp[i * stride + (j + 1)] ?? 0);
			}
		}
	}

	const matchedSourceIndices: number[] = [];
	const matchedOutputIndices: number[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		const sTok = sourceTokens[i]?.token;
		const oTok = outputTokens[outputStartIndex + j]?.token;
		if (sTok === oTok) {
			matchedSourceIndices.push(i);
			matchedOutputIndices.push(outputStartIndex + j);
			i++;
			j++;
		} else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
			i++;
		} else {
			j++;
		}
	}

	return {
		matchedSourceIndices,
		matchedOutputIndices,
		sourceCoverage: matchedSourceIndices.length / n,
		outputCoverage: matchedOutputIndices.length / m,
	};
}

/**
 * Find the best contiguous window inside `outputTokens[minOutIdx..maxOutIdx)` covering
 * `sourceTokens`, probing anchors across the entire source (start, middle, end) so truncated
 * or corrupted leading tokens still anchor reliably.
 */
function findSubsequenceWindow(
	sourceTokens: readonly TokenSpan[],
	outputTokens: readonly TokenSpan[],
	minOutIdx: number,
	maxOutIdx = outputTokens.length,
	minCoverage = 0.45,
): {
	matchedSourceIndices: number[];
	matchedOutputIndices: number[];
	sourceCoverage: number;
	spanStartToken: number;
	spanEndToken: number;
} | null {
	if (sourceTokens.length === 0 || minOutIdx >= maxOutIdx) return null;
	const n = sourceTokens.length;

	// Probe tokens spread across the entire source (first 3, evenly spaced interior, last 2).
	const probeIndices = new Set<number>();
	for (let p = 0; p < Math.min(3, n); p++) probeIndices.add(p);
	for (let p = Math.max(0, n - 2); p < n; p++) probeIndices.add(p);
	if (n > 6) {
		const step = Math.max(1, Math.floor(n / 6));
		for (let p = step; p < n; p += step) probeIndices.add(p);
	}

	const anchorStarts = new Set<number>();
	for (const p of probeIndices) {
		const tok = sourceTokens[p]?.token;
		if (!tok) continue;
		for (let j = minOutIdx; j < maxOutIdx; j++) {
			if (outputTokens[j]?.token === tok) {
				anchorStarts.add(Math.max(minOutIdx, j - p));
			}
		}
	}
	if (anchorStarts.size === 0) return null;

	let best: {
		matchedSourceIndices: number[];
		matchedOutputIndices: number[];
		sourceCoverage: number;
		spanStartToken: number;
		spanEndToken: number;
		score: number;
	} | null = null;

	const maxWindow = Math.max(n + 8, Math.ceil(n * 1.45));
	for (const start of [...anchorStarts].sort((a, b) => a - b)) {
		const end = Math.min(maxOutIdx, start + maxWindow);
		const aligned = alignTokens(sourceTokens, outputTokens, start, end);
		if (aligned.matchedOutputIndices.length === 0) continue;
		const firstOut = aligned.matchedOutputIndices[0];
		const lastOut = aligned.matchedOutputIndices.at(-1);
		if (firstOut === undefined || lastOut === undefined) continue;
		const spanLen = lastOut - firstOut + 1;
		const density = aligned.matchedOutputIndices.length / Math.max(1, spanLen);
		const posTieBreaker = Math.min(
			0.02,
			((firstOut - minOutIdx) / Math.max(1, maxOutIdx - minOutIdx)) * 0.02,
		);
		const score = aligned.sourceCoverage * 0.72 + density * 0.28 - posTieBreaker;
		if (!best || score > best.score) {
			best = {
				matchedSourceIndices: aligned.matchedSourceIndices,
				matchedOutputIndices: aligned.matchedOutputIndices,
				sourceCoverage: aligned.sourceCoverage,
				spanStartToken: firstOut,
				spanEndToken: lastOut,
				score,
			};
		}
	}

	if (!best || best.sourceCoverage < minCoverage) return null;
	return {
		matchedSourceIndices: best.matchedSourceIndices,
		matchedOutputIndices: best.matchedOutputIndices,
		sourceCoverage: best.sourceCoverage,
		spanStartToken: best.spanStartToken,
		spanEndToken: best.spanEndToken,
	};
}

/**
 * Given source tokens and output tokens, find the tightest character span in `outputText`
 * that accounts for the matched output tokens (expanding to line bounds for code and to
 * full length when 100% of output tokens matched).
 */
function matchedOutputSliceRange(
	sourceTokens: readonly TokenSpan[],
	outputText: string,
	outputTokens: readonly TokenSpan[],
	kind: CoverageRegion['kind'],
): {
	range: TextRange | undefined;
	sliceText: string;
	matchedSourceIndices: number[];
	matchedOutputIndices: number[];
	allOutputCovered: boolean;
} {
	if (outputTokens.length === 0 || sourceTokens.length === 0) {
		return {
			range: buildRange(0, outputText.length),
			sliceText: outputText,
			matchedSourceIndices: [],
			matchedOutputIndices: [],
			allOutputCovered: outputTokens.length === 0,
		};
	}

	// If output has substantially more tokens than source, find the tightest contiguous window
	// so trailing/leading invented or duplicated text is NOT absorbed into the matched span!
	let matchedSourceIndices: number[];
	let matchedOutputIndices: number[];
	if (kind !== 'table' && outputTokens.length > sourceTokens.length) {
		const win = findSubsequenceWindow(sourceTokens, outputTokens, 0, outputTokens.length, 0.2);
		if (win) {
			matchedSourceIndices = win.matchedSourceIndices;
			matchedOutputIndices = win.matchedOutputIndices;
		} else {
			const full = alignTokens(sourceTokens, outputTokens);
			matchedSourceIndices = full.matchedSourceIndices;
			matchedOutputIndices = full.matchedOutputIndices;
		}
	} else {
		const full = alignTokens(sourceTokens, outputTokens);
		matchedSourceIndices = full.matchedSourceIndices;
		matchedOutputIndices = full.matchedOutputIndices;
	}

	const allOutputCovered = matchedOutputIndices.length === outputTokens.length;
	if (allOutputCovered || matchedOutputIndices.length === 0 || kind === 'table') {
		return {
			range: buildRange(0, outputText.length),
			sliceText: outputText,
			matchedSourceIndices,
			matchedOutputIndices,
			allOutputCovered: allOutputCovered || kind === 'table',
		};
	}

	const firstIdx = matchedOutputIndices[0];
	const lastIdx = matchedOutputIndices.at(-1);
	let start = firstIdx !== undefined ? (outputTokens[firstIdx]?.start ?? 0) : 0;
	let end =
		lastIdx !== undefined ? (outputTokens[lastIdx]?.end ?? outputText.length) : outputText.length;

	// Include immediately attached <sup>/<sub> tags and trailing punctuation inside the matched slice
	// so clean superscripts/subscripts and sentence punctuation are not left behind as gaps.
	const openScript = /<(?:sup|sub)\b[^>]*>$/i.exec(outputText.slice(0, start));
	if (openScript) start -= openScript[0].length;
	const closeScript = /^<\/(?:sup|sub)\s*>/i.exec(outputText.slice(end));
	if (closeScript) end += closeScript[0].length;

	while (end < outputText.length && /[.,;:!?)}\]]/.test(outputText[end] ?? '')) {
		end++;
	}
	if (start > 0 && /[[({]/.test(outputText[start - 1] ?? '')) {
		start--;
	}

	if (kind === 'code') {
		const prevNl = outputText.lastIndexOf('\n', start);
		start = prevNl === -1 ? 0 : prevNl + 1;
		const nextNl = outputText.indexOf('\n', end);
		end = nextNl === -1 ? outputText.length : nextNl;
	}

	return {
		range: buildRange(start, end),
		sliceText: outputText.slice(start, end),
		matchedSourceIndices,
		matchedOutputIndices,
		allOutputCovered: false,
	};
}

function longestMissingTokenRun(totalSourceTokens: number, matchedSourceIndices: number[]): number {
	const matched = new Set(matchedSourceIndices);
	let longest = 0;
	let current = 0;
	for (let i = 0; i < totalSourceTokens; i++) {
		if (!matched.has(i)) {
			current++;
			if (current > longest) longest = current;
		} else {
			current = 0;
		}
	}
	return longest;
}

function countSentences(text: string): number {
	const normalized = normalizeWhitespace(text);
	if (normalized.length === 0) return 0;
	let sentences = 0;
	let start = 0;
	for (const match of normalized.matchAll(/[!.?]/g)) {
		const separatorEnd = sentenceSeparatorEnd(normalized, match.index + 1);
		if (separatorEnd === undefined) continue;
		const candidate = normalized.slice(start, separatorEnd).trim();
		if (/[\p{L}\p{N}]/u.test(candidate)) sentences++;
		start = separatorEnd;
	}
	const remainder = normalized.slice(start).trim();
	if (remainder && /[\p{L}\p{N}]/u.test(remainder)) sentences++;
	return sentences;
}

function sentenceSeparatorEnd(text: string, afterTerminator: number): number | undefined {
	const cursor = skipSentenceClosers(text, afterTerminator);
	let separatorEnd = cursor;
	while (separatorEnd < text.length && /\s/.test(text[separatorEnd] ?? '')) separatorEnd++;
	return separatorEnd === cursor ? undefined : separatorEnd;
}

function skipSentenceClosers(text: string, from: number): number {
	let cursor = from;
	while (cursor < text.length) {
		const ch = text[cursor] ?? '';
		if (`"'”’)]`.includes(ch)) {
			cursor++;
			continue;
		}
		if (ch !== '[') break;
		const citationEnd = skipDigits(text, cursor + 1);
		if (citationEnd === cursor + 1 || text[citationEnd] !== ']') break;
		cursor = citationEnd + 1;
	}
	return cursor;
}

function skipDigits(text: string, from: number): number {
	let cursor = from;
	while (cursor < text.length && /\d/.test(text[cursor] ?? '')) cursor++;
	return cursor;
}

// ─── SVG & Figure Clipping Checks ────────────────────────────────────────────

type SvgClipAnalysis = {
	clipped: boolean;
	reason?: string;
	viewBoxWidth?: number;
	viewBoxHeight?: number;
};

function parseAttrNumber(tag: string, name: string): number | undefined {
	const re = new RegExp(String.raw`\b${name}\s*=\s*["'](-?\d+(?:\.\d+)?)["']`, 'i');
	const m = re.exec(tag);
	if (!m?.[1]) return undefined;
	const n = Number(m[1]);
	return Number.isFinite(n) ? n : undefined;
}

function analyzeSvgClipping(svg: string, sourceBBox: NormalizedBBox): SvgClipAnalysis {
	const vbMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg);
	if (!vbMatch?.[1]) return { clipped: false };
	const parts = vbMatch[1]
		.trim()
		.split(/[\s,]+/)
		.map(Number);
	if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) {
		return { clipped: false };
	}
	const vbX = parts[0] ?? 0;
	const vbY = parts[1] ?? 0;
	const vbW = parts[2] ?? 0;
	const vbH = parts[3] ?? 0;
	if (vbW <= 0 || vbH <= 0) {
		return { clipped: true, reason: 'SVG viewBox has non-positive dimensions' };
	}

	const vbRight = vbX + vbW;
	const vbBottom = vbY + vbH;

	for (const rectMatch of svg.matchAll(/<rect\b[^>]*>/gi)) {
		const tag = rectMatch[0];
		const rx = parseAttrNumber(tag, 'x') ?? 0;
		const ry = parseAttrNumber(tag, 'y') ?? 0;
		const rw = parseAttrNumber(tag, 'width') ?? 0;
		const rh = parseAttrNumber(tag, 'height') ?? 0;
		if (rx + rw > vbRight + 2 || ry + rh > vbBottom + 2 || rx < vbX - 2 || ry < vbY - 2) {
			return {
				clipped: true,
				viewBoxWidth: vbW,
				viewBoxHeight: vbH,
				reason: `SVG rect (${rx + rw}x${ry + rh}) extends outside viewBox (${vbW}x${vbH})`,
			};
		}
	}

	for (const textMatch of svg.matchAll(/<text\b[^>]*>/gi)) {
		const tag = textMatch[0];
		const tx = parseAttrNumber(tag, 'x');
		const ty = parseAttrNumber(tag, 'y');
		if (
			(tx !== undefined && (tx > vbRight + 2 || tx < vbX - 2)) ||
			(ty !== undefined && (ty > vbBottom + 2 || ty < vbY - 2))
		) {
			return {
				clipped: true,
				viewBoxWidth: vbW,
				viewBoxHeight: vbH,
				reason: `SVG text position (${tx ?? '?'},${ty ?? '?'}) falls outside viewBox (${vbW}x${vbH})`,
			};
		}
	}

	for (const circleMatch of svg.matchAll(/<circle\b[^>]*>/gi)) {
		const tag = circleMatch[0];
		const cx = parseAttrNumber(tag, 'cx') ?? 0;
		const cy = parseAttrNumber(tag, 'cy') ?? 0;
		const r = parseAttrNumber(tag, 'r') ?? 0;
		if (cx + r > vbRight + 2 || cy + r > vbBottom + 2 || cx - r < vbX - 2 || cy - r < vbY - 2) {
			return {
				clipped: true,
				viewBoxWidth: vbW,
				viewBoxHeight: vbH,
				reason: `SVG circle extends outside viewBox (${vbW}x${vbH})`,
			};
		}
	}

	if (sourceBBox.width > 0 && sourceBBox.height > 0) {
		const svgAspect = vbW / vbH;
		if (svgAspect < 0.05 || svgAspect > 50) {
			return {
				clipped: true,
				viewBoxWidth: vbW,
				viewBoxHeight: vbH,
				reason: `SVG viewBox aspect ratio (${svgAspect.toFixed(2)}) is severely distorted`,
			};
		}
	}

	return { clipped: false, viewBoxWidth: vbW, viewBoxHeight: vbH };
}

function checkFigureBoundsClipping(
	sourceBBox: NormalizedBBox,
	outputBBox: NormalizedBBox | undefined,
	asset: OutputAssetEvidence | undefined,
): { clipped: boolean; reason?: string } {
	if (outputBBox && isValidMeasuredBBox(outputBBox)) {
		const widthRatio = outputBBox.width / Math.max(1e-6, sourceBBox.width);
		const heightRatio = outputBBox.height / Math.max(1e-6, sourceBBox.height);
		const containment = bboxContainment(sourceBBox, outputBBox);
		if (widthRatio < 0.85) {
			return {
				clipped: true,
				reason: `Figure output width (${(widthRatio * 100).toFixed(0)}% of source) is clipped`,
			};
		}
		if (heightRatio < 0.85) {
			return {
				clipped: true,
				reason: `Figure output height (${(heightRatio * 100).toFixed(0)}% of source) is clipped`,
			};
		}
		if (containment < 0.85) {
			return {
				clipped: true,
				reason: `Figure output box covers only ${(containment * 100).toFixed(0)}% of source area (shifted/clipped crop)`,
			};
		}
	}

	if (asset?.svgContent) {
		const svgCheck = analyzeSvgClipping(asset.svgContent, sourceBBox);
		if (svgCheck.clipped) {
			return {
				clipped: true,
				...(svgCheck.reason ? { reason: svgCheck.reason } : {}),
			};
		}
	}

	return { clipped: false };
}

// ─── Independent Evidence Verification (After Geometry/Matching Proposes) ───

type ExtraContentFinding = {
	category: 'duplicate' | 'unsupported';
	text: string;
	location: string;
	reason: string;
};

type VerificationOutcome =
	| {
			ok: true;
			state: 'verified' | 'preserved';
			evidence: string;
			extraFindings?: ExtraContentFinding[];
	  }
	| {
			ok: false;
			state: 'missing' | 'conflicting' | 'uncertain';
			category: FindingCategory;
			reason: string;
			extraFindings?: ExtraContentFinding[];
	  };

function checkObservationContradiction(
	observations: OutputObservationInput[] | undefined,
	tokenize: CachedTokenize,
): string | null {
	if (!observations || observations.length < 2) return null;
	const first = observations[0];
	if (!first) return null;
	const firstTokens = tokenize('observation', first.text);
	for (let i = 1; i < observations.length; i++) {
		const other = observations[i];
		if (!other) continue;
		const otherTokens = tokenize('observation', other.text);
		if (firstTokens.length === 0 && otherTokens.length === 0) continue;
		const aligned = alignTokens(firstTokens, otherTokens);
		const minCov = Math.min(aligned.sourceCoverage, aligned.outputCoverage);
		if (minCov < 0.55) {
			return `Conflicting observations between ${first.source} and ${other.source} (token agreement ${(minCov * 100).toFixed(0)}%)`;
		}
	}
	return null;
}

function isPreservedImageForSource(source: SourceRegionInput, item: CheckpointOutputItem): boolean {
	if (
		item.asset?.present !== true ||
		!item.asset.fallbackReason?.trim() ||
		(item.page !== undefined && item.page !== source.page)
	) {
		return false;
	}
	return (
		item.asset.sourceKind === source.kind ||
		item.asset.fallbackRegionIds?.includes(source.id) === true
	);
}

function verifySingleRegionMatch(
	source: SourceRegionInput,
	outputItems: CheckpointOutputItem[],
	outputSlices: string[],
	checkpoint: CoverageCheckpoint,
	tokenize: CachedTokenize,
): VerificationOutcome {
	// 1) Check contradictory observations attached to output items.
	for (const item of outputItems) {
		const contradiction = checkObservationContradiction(item.observations, tokenize);
		if (contradiction) {
			return {
				ok: false,
				state: 'conflicting',
				category: 'contradiction',
				reason: contradiction,
			};
		}
	}

	const preservedImage = outputItems.find(item => isPreservedImageForSource(source, item));
	if (preservedImage) {
		const measuredBounds =
			preservedImage.bbox !== undefined &&
			preservedImage.bboxMeasured !== false &&
			isValidMeasuredBBox(preservedImage.bbox)
				? preservedImage.bbox
				: undefined;
		if (!measuredBounds && checkpoint !== 'packaging') {
			return {
				ok: false,
				state: 'conflicting',
				category: 'clipped',
				reason: `Preserved source image for ${source.kind} region ${source.id} lacks valid measured bounds`,
			};
		}
		const requiredBounds = sourceBoundsForFallback(source);
		if (measuredBounds && bboxContainment(requiredBounds, measuredBounds) < 1 - 1e-6) {
			return {
				ok: false,
				state: 'conflicting',
				category: 'clipped',
				reason: `Preserved source image does not completely cover ${source.kind} region ${source.id}`,
			};
		}
		return {
			ok: true,
			state: 'preserved',
			evidence: `Preserved source image asset "${preservedImage.asset?.src ?? 'unreferenced'}" for ${source.kind} on page ${source.page}`,
		};
	}

	// 2) Raster preservation checks for figures.
	if (source.kind === 'figure') {
		const figureItem = outputItems.find(it => it.kind === source.kind) ?? outputItems[0];
		if (!figureItem) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: 'Figure has no matched output item',
			};
		}
		if (figureItem.asset && !figureItem.asset.present) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: `Raster asset is missing (${figureItem.asset.src ?? 'unreferenced'})`,
			};
		}
		const clipCheck = checkFigureBoundsClipping(
			source.bbox,
			figureItem.bboxMeasured !== false ? figureItem.bbox : undefined,
			figureItem.asset,
		);
		if (clipCheck.clipped) {
			return {
				ok: false,
				state: 'conflicting',
				category: 'clipped',
				reason: clipCheck.reason ?? 'Figure output is clipped relative to source bounds',
			};
		}

		// If this single figure source also carried a split caption output, independently verify the caption text!
		const captionItems = outputItems.filter(it => it !== figureItem);
		const expectedCaption = sourceExpectedText(source);
		if (captionItems.length > 0 && expectedCaption !== undefined) {
			const captionText = captionItems.map(itemText).join('\n');
			const srcTokens = tokenize(source.kind, expectedCaption);
			const capTokens = tokenize(source.kind, captionText);
			if (srcTokens.length > 0) {
				const aligned = alignTokens(srcTokens, capTokens);
				if (aligned.sourceCoverage < 0.35) {
					return {
						ok: false,
						state: 'conflicting',
						category: 'contradiction',
						reason: `Figure split caption contradicts source caption text (${(aligned.sourceCoverage * 100).toFixed(0)}% matched)`,
					};
				}
				if (aligned.sourceCoverage < 0.85) {
					return {
						ok: false,
						state: 'missing',
						category: 'missing',
						reason: `Figure split caption truncated (${aligned.matchedSourceIndices.length}/${srcTokens.length} tokens matched)`,
					};
				}
			}
		}

		const hasAssetEvidence = figureItem.asset?.present === true;
		const hasMeasuredBBox =
			figureItem.bbox !== undefined &&
			figureItem.bboxMeasured !== false &&
			isValidMeasuredBBox(figureItem.bbox);
		if (!hasAssetEvidence && !hasMeasuredBBox) {
			return {
				ok: false,
				state: 'uncertain',
				category: 'uncertain',
				reason: 'Figure lacks measured bounds and asset verification evidence',
			};
		}
		const verifiedState = hasAssetEvidence ? 'preserved' : 'verified';
		const verifiedEvidence = hasAssetEvidence ? 'asset' : 'bounds';
		return {
			ok: true,
			state: verifiedState,
			evidence: `Figure ${verifiedEvidence} verified (${checkpoint})`,
		};
	}

	const combinedOutput = outputSlices.join('\n');
	const combinedTrimmed = combinedOutput.trim();
	if (combinedTrimmed.length === 0) {
		return {
			ok: false,
			state: 'missing',
			category: 'missing',
			reason: 'Matched output is empty',
		};
	}

	const expectedText = sourceExpectedText(source);
	const expectedLineCount = source.expectedLineCount ?? source.lines.length;

	// 3) Extraction bbox extent check for non-figure regions when measured bboxes exist on both sides.
	if (checkpoint === 'extraction') {
		const measuredOutBoxes = outputItems
			.map(it => (it.bboxMeasured !== false ? it.bbox : undefined))
			.filter((b): b is NormalizedBBox => b !== undefined && isValidMeasuredBBox(b));
		const combinedOutBox = unionBBoxes(measuredOutBoxes);
		if (combinedOutBox) {
			const lineBoxes = source.lines
				.map(l => l.bbox)
				.filter((b): b is NormalizedBBox => b !== undefined && isValidMeasuredBBox(b));
			const effectiveSourceBox = unionBBoxes(lineBoxes) ?? source.bbox;
			const containment = bboxContainment(effectiveSourceBox, combinedOutBox);
			// If output geometry misses >= 30% of the source region's visible extent (and isn't just a
			// tighter horizontal fit around single-line text), verify text/lines don't also lose content;
			// when no native text exists, severe vertical/area truncation directly signals clipping/loss!
			const verticalCoverage =
				Math.max(
					0,
					Math.min(
						effectiveSourceBox.y + effectiveSourceBox.height,
						combinedOutBox.y + combinedOutBox.height,
					) - Math.max(effectiveSourceBox.y, combinedOutBox.y),
				) / Math.max(1e-6, effectiveSourceBox.height);
			if (expectedText === undefined && (containment < 0.7 || verticalCoverage < 0.75)) {
				return {
					ok: false,
					state: 'conflicting',
					category: 'clipped',
					reason: `Output bounds cover only ${(containment * 100).toFixed(0)}% of source area (${(verticalCoverage * 100).toFixed(0)}% vertical extent)`,
				};
			}
		}
	}

	// 4) Table structural check (rows, columns, and extra fabricated/duplicated rows!).
	if (source.kind === 'table') {
		const outRows = parseTableRows(combinedOutput);
		if (expectedText !== undefined) {
			const srcRows = parseTableRows(expectedText);
			if (outRows.length < srcRows.length) {
				return {
					ok: false,
					state: 'missing',
					category: 'missing',
					reason: `Table missing ${srcRows.length - outRows.length} row(s) (expected ${srcRows.length}, got ${outRows.length})`,
				};
			}
			const srcTokens = tokensForComparison(expectedText, 'table', tokenize);
			const outTokens = tokensForComparison(combinedOutput, 'table', tokenize);
			const aligned = alignTokens(srcTokens, outTokens);
			if (aligned.sourceCoverage < 0.85) {
				return {
					ok: false,
					state: aligned.sourceCoverage < 0.35 ? 'conflicting' : 'missing',
					category: aligned.sourceCoverage < 0.35 ? 'contradiction' : 'missing',
					reason: `Table content mismatch (source token coverage ${(aligned.sourceCoverage * 100).toFixed(0)}%)`,
				};
			}
			// Check for extra fabricated or duplicated table rows!
			if (outRows.length > srcRows.length) {
				const srcRowKeys = new Set(srcRows.map(r => r.join('|').toLowerCase()));
				const matchedSrc = new Set<number>();
				const extraFindings: ExtraContentFinding[] = [];
				const loc = outputItems[0]?.location ?? 'table';
				for (let rIdx = 0; rIdx < outRows.length; rIdx++) {
					const row = outRows[rIdx];
					if (!row) continue;
					const key = row.join('|').toLowerCase();
					const matchIdx = srcRows.findIndex(
						(sr, sIdx) => !matchedSrc.has(sIdx) && sr.join('|').toLowerCase() === key,
					);
					if (matchIdx >= 0) {
						matchedSrc.add(matchIdx);
					} else if (srcRowKeys.has(key)) {
						extraFindings.push({
							category: 'duplicate',
							text: row.join(' | '),
							location: `${loc}[row-${rIdx + 1}]`,
							reason: `duplicate: extra table row "${row.join(' | ')}" duplicates an existing row`,
						});
					} else {
						extraFindings.push({
							category: 'unsupported',
							text: row.join(' | '),
							location: `${loc}[row-${rIdx + 1}]`,
							reason: `unsupported: extra table row "${row.join(' | ')}" not present in source table`,
						});
					}
				}
				if (extraFindings.length > 0) {
					const hasDup = extraFindings.some(e => e.category === 'duplicate');
					if (hasDup) {
						return {
							ok: false,
							state: 'conflicting',
							category: 'duplicate',
							reason: extraFindings[0]?.reason ?? 'Duplicated table row',
							extraFindings,
						};
					}
					return {
						ok: true,
						state: 'verified',
						evidence: `Table source rows verified (${srcRows.length} rows, ${checkpoint}) with unsupported extra row(s)`,
						extraFindings,
					};
				}
			}
			return {
				ok: true,
				state: 'verified',
				evidence: `Table verified (${outRows.length}/${srcRows.length} rows, ${checkpoint})`,
			};
		}
		if (expectedLineCount > 0 && outRows.length < expectedLineCount) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: `Table missing rows against line evidence (expected ${expectedLineCount}, got ${outRows.length})`,
			};
		}
		if (expectedLineCount === 0) {
			return {
				ok: false,
				state: 'uncertain',
				category: 'uncertain',
				reason: 'Table lacks source row/text evidence for verification',
			};
		}
		return {
			ok: true,
			state: 'verified',
			evidence: `Table row count verified (${outRows.length} rows, ${checkpoint})`,
		};
	}

	// 5) Code structural check (physical line count, line content, and extra fabricated/duplicated lines).
	if (source.kind === 'code') {
		const outLines = combinedOutput
			.split('\n')
			.map(l => l.trimEnd())
			.filter(l => l.trim().length > 0);
		if (expectedText !== undefined) {
			const srcLines = expectedText
				.split('\n')
				.map(l => l.trimEnd())
				.filter(l => l.trim().length > 0);
			if (outLines.length < srcLines.length) {
				return {
					ok: false,
					state: 'missing',
					category: 'missing',
					reason: `Code region missing ${srcLines.length - outLines.length} line(s) (expected ${srcLines.length}, got ${outLines.length})`,
				};
			}
			let cursor = 0;
			const matchedOutLineIndices = new Set<number>();
			let matchedLines = 0;
			for (const srcLine of srcLines) {
				const sTok = tokenize(source.kind, srcLine);
				for (let j = cursor; j < outLines.length; j++) {
					const oLine = outLines[j] ?? '';
					if (srcLine.trim() === oLine.trim()) {
						matchedLines++;
						matchedOutLineIndices.add(j);
						cursor = j + 1;
						break;
					}
					const oTok = tokenize(source.kind, oLine);
					const aligned = alignTokens(sTok, oTok);
					if (sTok.length > 0 && aligned.sourceCoverage >= 0.85) {
						matchedLines++;
						matchedOutLineIndices.add(j);
						cursor = j + 1;
						break;
					}
				}
			}
			if (matchedLines < srcLines.length) {
				const missingCount = srcLines.length - matchedLines;
				return {
					ok: false,
					state: matchedLines === 0 ? 'conflicting' : 'missing',
					category: matchedLines === 0 ? 'contradiction' : 'missing',
					reason: `Code region missing ${missingCount} expected line(s) (${matchedLines}/${srcLines.length} matched)`,
				};
			}
			// Detect extra fabricated or duplicated code lines inside this region's slice!
			if (outLines.length > srcLines.length) {
				const srcLineSet = new Set(srcLines.map(l => l.trim()));
				const extraFindings: ExtraContentFinding[] = [];
				const loc = outputItems[0]?.location ?? 'code';
				for (let j = 0; j < outLines.length; j++) {
					if (matchedOutLineIndices.has(j)) continue;
					const extraLine = outLines[j] ?? '';
					if (srcLineSet.has(extraLine.trim())) {
						extraFindings.push({
							category: 'duplicate',
							text: extraLine,
							location: `${loc}[line-${j + 1}]`,
							reason: `duplicate: extra code line "${extraLine.trim()}" duplicates a source line`,
						});
					} else {
						extraFindings.push({
							category: 'unsupported',
							text: extraLine,
							location: `${loc}[line-${j + 1}]`,
							reason: `unsupported: extra code line "${extraLine.trim()}" not present in source`,
						});
					}
				}
				if (extraFindings.length > 0) {
					const hasDup = extraFindings.some(e => e.category === 'duplicate');
					if (hasDup) {
						return {
							ok: false,
							state: 'conflicting',
							category: 'duplicate',
							reason: extraFindings[0]?.reason ?? 'Duplicated code line',
							extraFindings,
						};
					}
					return {
						ok: true,
						state: 'verified',
						evidence: `Code source lines verified (${srcLines.length} line(s), ${checkpoint}) with unsupported extra line(s)`,
						extraFindings,
					};
				}
			}
			return {
				ok: true,
				state: 'verified',
				evidence: `Code verified (${srcLines.length} physical line(s), ${checkpoint})`,
			};
		}
		if (expectedLineCount > 0 && outLines.length < expectedLineCount) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: `Code region missing lines against line evidence (expected ${expectedLineCount}, got ${outLines.length})`,
			};
		}
		if (expectedLineCount === 0) {
			return {
				ok: false,
				state: 'uncertain',
				category: 'uncertain',
				reason: 'Code region lacks source line/text evidence',
			};
		}
		return {
			ok: true,
			state: 'verified',
			evidence: `Code line count verified (${outLines.length} line(s), ${checkpoint})`,
		};
	}

	// Equation text must survive completely, and extra interior symbols cannot pass silently.
	if (source.kind === 'equation' && expectedText !== undefined) {
		const srcTokens = tokenize(source.kind, expectedText);
		const outTokens = tokenize(source.kind, combinedOutput);
		const aligned = alignTokens(srcTokens, outTokens);
		if (aligned.sourceCoverage < 0.9) {
			return {
				ok: false,
				state: aligned.sourceCoverage < 0.4 ? 'conflicting' : 'missing',
				category: aligned.sourceCoverage < 0.4 ? 'contradiction' : 'missing',
				reason: `Equation missing or altered symbols (${(aligned.sourceCoverage * 100).toFixed(0)}% matched)`,
			};
		}
		if (aligned.matchedOutputIndices.length < outTokens.length) {
			const matchedOutSet = new Set(aligned.matchedOutputIndices);
			const srcSet = new Set(srcTokens.map(t => t.token));
			const extraFindings: ExtraContentFinding[] = [];
			const loc = outputItems[0]?.location ?? 'equation';
			let runStart = -1;
			const flushEqRun = (startIdx: number, endIdx: number) => {
				const charStart = outTokens[startIdx]?.start ?? 0;
				const charEnd = outTokens[endIdx]?.end ?? combinedOutput.length;
				const gapText = combinedOutput.slice(charStart, charEnd).trim();
				if (gapText.length === 0) return;
				const runToks = outTokens.slice(startIdx, endIdx + 1).map(t => t.token);
				const isDup = runToks.length >= 2 && runToks.every(t => srcSet.has(t));
				extraFindings.push({
					category: isDup ? 'duplicate' : 'unsupported',
					text: gapText,
					location: `${loc}[${charStart}:${charEnd}]`,
					reason: isDup
						? `duplicate: repeated equation symbols "${gapText}" inside ${loc}`
						: `unsupported: extra equation symbols "${gapText}" inside ${loc}`,
				});
			};
			for (let j = 0; j < outTokens.length; j++) {
				if (!matchedOutSet.has(j)) {
					if (runStart === -1) runStart = j;
				} else if (runStart !== -1) {
					flushEqRun(runStart, j - 1);
					runStart = -1;
				}
			}
			if (runStart !== -1) flushEqRun(runStart, outTokens.length - 1);
			if (extraFindings.length > 0) {
				const hasDup = extraFindings.some(e => e.category === 'duplicate');
				if (hasDup) {
					return {
						ok: false,
						state: 'conflicting',
						category: 'duplicate',
						reason: extraFindings[0]?.reason ?? 'Duplicated equation symbols',
						extraFindings,
					};
				}
				return {
					ok: false,
					state: 'conflicting',
					category: 'unsupported',
					reason: extraFindings[0]?.reason ?? 'Extra unsupported equation symbols',
					extraFindings,
				};
			}
		}
		return {
			ok: true,
			state: 'verified',
			evidence: `Equation symbols verified (${checkpoint})`,
		};
	}

	// 7) Prose / heading / caption / footnote / annotation / unknown checks:
	//    Accept legal reflow, catch even 1-word dropped sentences, reject contradictions,
	//    and keep missing-evidence regions uncertain.
	if (expectedText !== undefined) {
		const srcTokens = tokenize(source.kind, expectedText);
		const outTokens = tokenize(source.kind, combinedOutput);
		if (srcTokens.length === 0) {
			return {
				ok: false,
				state: 'uncertain',
				category: 'uncertain',
				reason: 'Source region has no verifiable tokens',
			};
		}
		const aligned = alignTokens(srcTokens, outTokens);
		const missingRun = longestMissingTokenRun(srcTokens.length, aligned.matchedSourceIndices);
		const srcSentences = countSentences(expectedText);
		const outSentences = countSentences(combinedOutput);

		if (aligned.sourceCoverage < 0.35) {
			return {
				ok: false,
				state: 'conflicting',
				category: 'contradiction',
				reason: `Output text contradicts source evidence (token overlap ${(aligned.sourceCoverage * 100).toFixed(0)}%)`,
			};
		}

		const missingTokensCount = srcTokens.length - aligned.matchedSourceIndices.length;
		// Even a single-word dropped sentence (e.g. "Pause.") is a coverage failure!
		const droppedSentence =
			srcSentences >= 2 && outSentences < srcSentences && missingTokensCount >= 1;
		const droppedSpan = missingRun >= 2 && aligned.sourceCoverage < 0.92;
		const droppedShortText = srcTokens.length <= 4 && aligned.sourceCoverage < 1;
		const droppedLargePortion = aligned.sourceCoverage < 0.85;

		if (droppedSentence || droppedSpan || droppedShortText || droppedLargePortion) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: droppedSentence
					? `Missing sentence(s) in ${source.kind} region (${outSentences}/${srcSentences} sentences, ${(aligned.sourceCoverage * 100).toFixed(0)}% tokens)`
					: `Truncated ${source.kind} region (${aligned.matchedSourceIndices.length}/${srcTokens.length} tokens matched)`,
			};
		}

		// Detect interior invented or duplicated token runs inside the matched output slice!
		const matchedOutSet = new Set(aligned.matchedOutputIndices);
		const extraFindings: ExtraContentFinding[] = [];
		const loc = outputItems[0]?.location ?? 'output';
		const srcTokenStrings = srcTokens.map(t => t.token);
		const containsContiguousInSource = (runTokens: string[]): boolean => {
			if (runTokens.length === 0 || runTokens.length > srcTokenStrings.length) return false;
			for (let s = 0; s <= srcTokenStrings.length - runTokens.length; s++) {
				let allMatch = true;
				for (let k = 0; k < runTokens.length; k++) {
					if (srcTokenStrings[s + k] !== runTokens[k]) {
						allMatch = false;
						break;
					}
				}
				if (allMatch) return true;
			}
			return false;
		};

		let runStart = -1;
		const flushRun = (startIdx: number, endIdx: number) => {
			const runLen = endIdx - startIdx + 1;
			const runTokenStrings = outTokens.slice(startIdx, endIdx + 1).map(t => t.token);
			const isDuplicateRun = containsContiguousInSource(runTokenStrings);
			const hasExtraSentence = outSentences > srcSentences;
			if (runLen < 2 && !(hasExtraSentence && (isDuplicateRun || runLen >= 1))) return;
			const charStart = outTokens[startIdx]?.start ?? 0;
			const charEnd = outTokens[endIdx]?.end ?? combinedOutput.length;
			const gapText = combinedOutput.slice(charStart, charEnd).trim();
			if (gapText.length === 0) return;
			if (isDuplicateRun) {
				extraFindings.push({
					category: 'duplicate',
					text: gapText,
					location: `${loc}[${charStart}:${charEnd}]`,
					reason: `duplicate: repeated interior text "${gapText.slice(0, 60)}" inside ${loc}`,
				});
			} else {
				extraFindings.push({
					category: 'unsupported',
					text: gapText,
					location: `${loc}[${charStart}:${charEnd}]`,
					reason: `unsupported: unbacked interior text "${gapText.slice(0, 60)}" inside ${loc}`,
				});
			}
		};

		for (let j = 0; j < outTokens.length; j++) {
			if (!matchedOutSet.has(j)) {
				if (runStart === -1) runStart = j;
			} else if (runStart !== -1) {
				flushRun(runStart, j - 1);
				runStart = -1;
			}
		}
		if (runStart !== -1) flushRun(runStart, outTokens.length - 1);

		if (extraFindings.length > 0) {
			const hasDup = extraFindings.some(e => e.category === 'duplicate');
			if (hasDup) {
				return {
					ok: false,
					state: 'conflicting',
					category: 'duplicate',
					reason: extraFindings[0]?.reason ?? 'Duplicated interior text',
					extraFindings,
				};
			}
			return {
				ok: true,
				state: 'verified',
				evidence: `Source tokens verified (${aligned.matchedSourceIndices.length}/${srcTokens.length}, ${checkpoint}) with unsupported interior text`,
				extraFindings,
			};
		}

		return {
			ok: true,
			state: 'verified',
			evidence: `Verified against independent source text (${aligned.matchedSourceIndices.length}/${srcTokens.length} tokens, ${checkpoint})`,
		};
	}

	// 8) Scanned pixel-only source region (no native text):
	//    Check independent line-count & extent evidence; missing corroboration stays `uncertain`.
	if (source.ambiguous) {
		return {
			ok: false,
			state: 'uncertain',
			category: 'uncertain',
			reason: 'Ambiguous source region lacks independent confirmation',
		};
	}
	if (expectedLineCount === 0) {
		return {
			ok: false,
			state: 'uncertain',
			category: 'uncertain',
			reason: 'Source region has no native text or line-count evidence',
		};
	}

	const hasMeasuredOutputBox = outputItems.some(
		it => it.bbox !== undefined && it.bboxMeasured !== false && isValidMeasuredBBox(it.bbox),
	);
	const outLines = outputItems.flatMap(itemNonEmptyLines);
	const outWordCount = tokenize(source.kind, combinedOutput).length;

	if (checkpoint === 'extraction') {
		if (!hasMeasuredOutputBox) {
			return {
				ok: false,
				state: 'uncertain',
				category: 'uncertain',
				reason: 'Extraction output lacks measured geometry and source lacks native text',
			};
		}
		// Require at least 80% of visible lines (catches 12->8 and 2->1 line drops!).
		if (expectedLineCount >= 2 && outLines.length < Math.ceil(expectedLineCount * 0.8)) {
			return {
				ok: false,
				state: 'missing',
				category: 'missing',
				reason: `Extraction returned ${outLines.length} line(s) for ${expectedLineCount} visible source line(s)`,
			};
		}
		const hasMultipleObservations = outputItems.some(it => (it.observations?.length ?? 0) >= 2);
		if (hasMultipleObservations && outWordCount > 0) {
			return {
				ok: true,
				state: 'verified',
				evidence: `Verified by corroborating observations and line evidence (${outLines.length}/${expectedLineCount} lines)`,
			};
		}
		return {
			ok: false,
			state: 'uncertain',
			category: 'uncertain',
			reason:
				'Scanned region matched by geometry/line count only; lacks independent text corroboration',
		};
	}

	return {
		ok: false,
		state: 'uncertain',
		category: 'uncertain',
		reason: 'Source region lacks native text evidence for transformation verification',
	};
}

// ─── Bidirectional Matcher (Extraction & Transformation) ─────────────────────

type RegionAssignment = {
	outputs: OutputLink[];
	outputItems: CheckpointOutputItem[];
	outputSlices: string[];
	/** Canonical reading position `(contentIndex, outputRangeStart)` for order checks. */
	firstPosition: { contentIndex: number; charOffset: number } | null;
	lastPosition: { contentIndex: number; charOffset: number } | null;
};

type ItemCoverageSpan = {
	regionId: string;
	start: number;
	end: number;
};

function mergeCoverageSpans(spans: ItemCoverageSpan[]): Array<{ start: number; end: number }> {
	if (spans.length === 0) return [];
	const sorted = [...spans].sort((a, b) => a.start - b.start);
	const merged: Array<{ start: number; end: number }> = [];
	for (const s of sorted) {
		const prev = merged.at(-1);
		if (!prev || s.start > prev.end) {
			merged.push({ start: s.start, end: s.end });
		} else {
			prev.end = Math.max(prev.end, s.end);
		}
	}
	return merged;
}

function isSignificantGapText(
	text: string,
	kind: CoverageRegion['kind'] | undefined,
	tokenize: CachedTokenize,
): boolean {
	if (tokenize(kind ?? 'unknown', text).length === 0) return false;
	if (kind === 'code' || kind === 'equation') return true;
	// For prose/heading/caption/footnote/table, ignore pure Markdown formatting delimiters (*, **, >, -).
	return /[\p{L}\p{N}]/u.test(text);
}

function computeUncoveredTextSpans(
	text: string,
	spans: ItemCoverageSpan[],
	kind: CoverageRegion['kind'] | undefined,
	tokenize: CachedTokenize,
): Array<{ start: number; end: number; text: string }> {
	if (spans.length === 0) {
		const trimmed = text.trim();
		return isSignificantGapText(trimmed, kind, tokenize)
			? [{ start: 0, end: text.length, text: trimmed }]
			: [];
	}
	const merged = mergeCoverageSpans(spans);
	const gaps: Array<{ start: number; end: number; text: string }> = [];
	let cursor = 0;
	for (const seg of merged) {
		if (seg.start > cursor) {
			const gapText = text.slice(cursor, seg.start).trim();
			if (isSignificantGapText(gapText, kind, tokenize)) {
				gaps.push({ start: cursor, end: seg.start, text: gapText });
			}
		}
		cursor = Math.max(cursor, seg.end);
	}
	if (cursor < text.length) {
		const tail = text.slice(cursor).trim();
		if (isSignificantGapText(tail, kind, tokenize)) {
			gaps.push({ start: cursor, end: text.length, text: tail });
		}
	}
	return gaps;
}

function inferCandidatePage(
	item: CheckpointOutputItem,
	allItems: CheckpointOutputItem[],
	itemMatchedPages: Map<string, number>,
	selectedPages: number[],
): number {
	if (item.page !== undefined) return item.page;
	const matchedSelf = itemMatchedPages.get(item.location);
	if (matchedSelf !== undefined) return matchedSelf;
	const idx = allItems.indexOf(item);
	const matchedPageSet = new Set(itemMatchedPages.values());

	let prevPage: number | undefined;
	for (let i = idx - 1; i >= 0; i--) {
		const p = itemMatchedPages.get(allItems[i]?.location ?? '');
		if (p !== undefined) {
			prevPage = p;
			break;
		}
	}
	let nextPage: number | undefined;
	for (let i = idx + 1; i < allItems.length; i++) {
		const p = itemMatchedPages.get(allItems[i]?.location ?? '');
		if (p !== undefined) {
			nextPage = p;
			break;
		}
	}

	if (prevPage === undefined && nextPage !== undefined) {
		const earlier = selectedPages.filter(p => p < nextPage);
		if (earlier.length > 0) return earlier[0] ?? nextPage;
		return nextPage;
	}
	if (prevPage !== undefined && nextPage !== undefined && nextPage > prevPage + 1) {
		const blankBetween = selectedPages.filter(
			p => p > prevPage && p < nextPage && !matchedPageSet.has(p),
		);
		if (blankBetween.length > 0) return blankBetween[0] ?? prevPage;
	}
	if (prevPage !== undefined && nextPage === undefined) {
		const trailingBlank = selectedPages.filter(p => p > prevPage && !matchedPageSet.has(p));
		if (trailingBlank.length > 0) return trailingBlank[0] ?? prevPage;
	}
	if (prevPage !== undefined) return prevPage;
	return selectedPages[0] ?? 1;
}

function checkTextMatchesAssignedSources(
	text: string,
	kind: CoverageRegion['kind'],
	assignedSources: SourceRegionInput[],
	tokenize: CachedTokenize,
): SourceRegionInput[] {
	const outTokens = tokensForComparison(text, kind, tokenize);
	if (outTokens.length === 0) return [];

	for (const src of assignedSources) {
		if (!kindsCompatible(src.kind, kind)) continue;
		const srcText = sourceExpectedText(src);
		if (!srcText) continue;
		const srcTokens = tokensForComparison(srcText, src.kind, tokenize);
		const cmpOutTokens = tokensForComparison(text, src.kind, tokenize);
		if (srcTokens.length === 0) continue;
		const aligned = alignTokens(srcTokens, cmpOutTokens);
		if (aligned.sourceCoverage >= 0.8 && aligned.outputCoverage >= 0.65) {
			return [src];
		}
	}

	const byId = new Map(assignedSources.map(s => [s.id, s]));
	const hasIncomingCont = new Set<string>();
	for (const src of assignedSources) {
		for (const rel of src.relationships) {
			if (rel.relation === 'continues') hasIncomingCont.add(rel.targetRegionId);
		}
	}
	for (const head of assignedSources) {
		if (hasIncomingCont.has(head.id)) continue;
		if (!kindsCompatible(head.kind, kind)) continue;
		const chain: SourceRegionInput[] = [head];
		let cur: SourceRegionInput | undefined = head;
		while (cur) {
			const nextRel: SourceRelationship | undefined = cur.relationships.find(
				r => r.relation === 'continues',
			);
			const nextNode: SourceRegionInput | undefined = nextRel
				? byId.get(nextRel.targetRegionId)
				: undefined;
			if (!nextNode || chain.includes(nextNode)) break;
			chain.push(nextNode);
			cur = nextNode;
		}
		if (chain.length < 2) continue;
		const chainText = chain.map(s => sourceExpectedText(s) ?? '').join('\n');
		const chainTokens = tokenize('text', chainText);
		if (chainTokens.length === 0) continue;
		const aligned = alignTokens(chainTokens, outTokens);
		if (aligned.sourceCoverage >= 0.7 && aligned.outputCoverage >= 0.65) {
			return chain;
		}
	}

	return [];
}

function checkFigureDuplicatesAssignedSource(
	item: CheckpointOutputItem,
	assignedFigureSources: SourceRegionInput[],
	assignments: Map<string, RegionAssignment>,
): SourceRegionInput | undefined {
	if (item.kind !== 'figure') return undefined;
	for (const src of assignedFigureSources) {
		const assign = assignments.get(src.id);
		if (!assign) continue;
		const matchedFig = assign.outputItems.find(it => it.kind === 'figure');
		if (!matchedFig) continue;
		if (item.asset?.src && matchedFig.asset?.src && item.asset.src === matchedFig.asset.src) {
			return src;
		}
		if (
			item.asset?.svgContent &&
			matchedFig.asset?.svgContent &&
			item.asset.svgContent === matchedFig.asset.svgContent
		) {
			return src;
		}
		if (
			item.page === src.page &&
			item.bbox &&
			item.bboxMeasured !== false &&
			geometryProposesMatch(src.bbox, item.bbox) > 0.35
		) {
			return src;
		}
	}
	return undefined;
}

/**
 * Match meaningful source regions and output items in both directions at a single checkpoint
 * (`extraction` or `transformation`).
 */
export function reconcileCheckpoint(
	checkpoint: CoverageCheckpoint,
	inventory: SourceInventoryInput,
	input: CheckpointInput,
	diagnostics?: ReconciliationDiagnostics,
): CheckpointReconciliationResult {
	const tokenize = createCachedTokenize(diagnostics);
	const tokenizeTransient: CachedTokenize = (
		kind,
		text,
		compute = () => tokenizeWithSpans(text),
	) => {
		diagnostics?.onTokenization?.(kind, text);
		return compute();
	};
	const generatedLocations: Array<{ location: string; role: GeneratedRole }> = [];
	const contentItems: CheckpointOutputItem[] = [];
	for (const item of [...input.items].sort((a, b) => a.order - b.order)) {
		if (item.generatedRole) {
			generatedLocations.push({ location: item.location, role: item.generatedRole });
		} else {
			contentItems.push(item);
		}
	}

	const contentIndexByLocation = new Map<string, number>();
	for (let idx = 0; idx < contentItems.length; idx++) {
		const it = contentItems[idx];
		if (it) contentIndexByLocation.set(it.location, idx);
	}

	const meaningfulSources = inventory.regions
		.filter(r => r.excluded === undefined)
		.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.order - b.order));
	const excludedSources = inventory.regions.filter(r => r.excluded !== undefined);

	const assignments = new Map<string, RegionAssignment>();
	for (const src of meaningfulSources) {
		assignments.set(src.id, {
			outputs: [],
			outputItems: [],
			outputSlices: [],
			firstPosition: null,
			lastPosition: null,
		});
	}

	const itemSpans = new Map<string, ItemCoverageSpan[]>();
	const itemFullyMatched = new Set<string>();
	const itemMatchedPages = new Map<string, number>();

	const spanOverlapsExisting = (location: string, start: number, end: number): boolean => {
		const existing = itemSpans.get(location) ?? [];
		return existing.some(s => start < s.end && end > s.start);
	};

	const recordMatch = (
		src: SourceRegionInput,
		item: CheckpointOutputItem,
		sourceRange: TextRange | undefined,
		outputRange: TextRange | undefined,
		sliceText: string,
		marksItemFullyCovered: boolean,
	) => {
		const assignment = assignments.get(src.id);
		if (!assignment) return;
		const link: OutputLink = {
			location: item.location,
			...(sourceRange ? { sourceRange } : {}),
			...(outputRange ? { outputRange } : {}),
			...(item.asset?.src ? { assetPath: item.asset.src } : {}),
			...(item.asset?.fallbackReason ? { fallbackReason: item.asset.fallbackReason } : {}),
		};
		assignment.outputs.push(link);
		assignment.outputItems.push(item);
		assignment.outputSlices.push(sliceText);
		const contentIndex = contentIndexByLocation.get(item.location) ?? item.order;
		const charOffset = outputRange?.start ?? 0;
		const pos = { contentIndex, charOffset };
		if (
			!assignment.firstPosition ||
			pos.contentIndex < assignment.firstPosition.contentIndex ||
			(pos.contentIndex === assignment.firstPosition.contentIndex &&
				pos.charOffset < assignment.firstPosition.charOffset)
		) {
			assignment.firstPosition = pos;
		}
		if (
			!assignment.lastPosition ||
			pos.contentIndex > assignment.lastPosition.contentIndex ||
			(pos.contentIndex === assignment.lastPosition.contentIndex &&
				pos.charOffset > assignment.lastPosition.charOffset)
		) {
			assignment.lastPosition = pos;
		}

		if (marksItemFullyCovered) {
			itemFullyMatched.add(item.location);
			const fullLen = itemText(item).length;
			const spans = itemSpans.get(item.location) ?? [];
			spans.push({ regionId: src.id, start: 0, end: fullLen });
			itemSpans.set(item.location, spans);
		} else if (outputRange) {
			const spans = itemSpans.get(item.location) ?? [];
			spans.push({ regionId: src.id, start: outputRange.start, end: outputRange.end });
			itemSpans.set(item.location, spans);
		} else if (src.kind === 'figure' && item.kind === 'figure') {
			itemFullyMatched.add(item.location);
			const fullLen = itemText(item).length;
			const spans = itemSpans.get(item.location) ?? [];
			spans.push({ regionId: src.id, start: 0, end: fullLen });
			itemSpans.set(item.location, spans);
		}
		if (!itemMatchedPages.has(item.location)) {
			itemMatchedPages.set(item.location, src.page);
		}
	};

	const assignedSourceIds = new Set<string>();
	const sourceMatchedTokenEnd = new Map<string, number>();

	for (const item of contentItems) {
		const fallbackIds = item.asset?.fallbackRegionIds;
		if (!fallbackIds || item.asset?.present !== true || !item.asset.fallbackReason?.trim()) {
			continue;
		}
		for (const source of meaningfulSources) {
			if (
				assignedSourceIds.has(source.id) ||
				!fallbackIds.includes(source.id) ||
				(item.page !== undefined && item.page !== source.page)
			) {
				continue;
			}
			const text = itemText(item);
			recordMatch(source, item, undefined, buildRange(0, text.length), text, false);
			assignedSourceIds.add(source.id);
		}
	}

	// ── Step 1: Geometry-proposed matching at extraction (handles 1-to-1, 1-to-many, and many-to-1!) ──
	const measuredItems =
		checkpoint === 'extraction'
			? contentItems.filter(
					item => item.bbox && item.bboxMeasured !== false && isValidMeasuredBBox(item.bbox),
				)
			: [];
	if (measuredItems.length > 0) {
		type GeoProposal = {
			src: SourceRegionInput;
			item: CheckpointOutputItem;
			geoScore: number;
			textScore: number;
		};
		const proposals: GeoProposal[] = [];
		const proposalsBySrc = new Map<string, GeoProposal[]>();
		const proposalsByItem = new Map<string, GeoProposal[]>();

		for (const src of meaningfulSources) {
			const srcText = sourceExpectedText(src);
			const srcTokens = srcText ? tokensForComparison(srcText, src.kind, tokenize) : [];
			for (const item of measuredItems) {
				if (item.page !== undefined && item.page !== src.page) continue;
				if (!kindsCompatible(src.kind, item.kind)) continue;
				const geoScore = item.bbox ? geometryProposesMatch(src.bbox, item.bbox) : 0;
				if (geoScore <= 0) continue;

				let textScore = 0;
				if (srcTokens.length > 0) {
					const outTokens = tokensForComparison(itemText(item), src.kind, tokenize);
					const aligned = alignTokens(srcTokens, outTokens);
					textScore = (aligned.sourceCoverage + aligned.outputCoverage) / 2;
				}
				const prop: GeoProposal = { src, item, geoScore, textScore };
				proposals.push(prop);
				const sList = proposalsBySrc.get(src.id) ?? [];
				sList.push(prop);
				proposalsBySrc.set(src.id, sList);
				const iList = proposalsByItem.get(item.location) ?? [];
				iList.push(prop);
				proposalsByItem.set(item.location, iList);
			}
		}

		// 1a) Many-to-one at extraction: multiple sources overlap a single merged output block.
		for (const [loc, iProps] of proposalsByItem.entries()) {
			if (iProps.length < 2) continue;
			const item = iProps[0]?.item;
			if (!item || item.kind === 'table') continue;
			const fullText = itemText(item);
			const outTokens = tokensForComparison(fullText, item.kind, tokenize);
			const orderedSources = [...iProps].sort((a, b) => a.src.order - b.src.order).map(p => p.src);

			let tokenCursor = 0;
			const slices: Array<{
				src: SourceRegionInput;
				sourceRange: TextRange | undefined;
				outputRange: TextRange | undefined;
				sliceText: string;
			}> = [];

			for (const src of orderedSources) {
				if (assignedSourceIds.has(src.id)) continue;
				const srcText = sourceExpectedText(src);
				if (!srcText || outTokens.length === 0) continue;
				const sTokens = tokensForComparison(srcText, src.kind, tokenize);
				const win = findSubsequenceWindow(sTokens, outTokens, tokenCursor, outTokens.length, 0.45);
				if (!win) continue;
				const startSpan = outTokens[win.spanStartToken];
				const endSpan = outTokens[win.spanEndToken];
				if (!startSpan || !endSpan) continue;
				let charStart = startSpan.start;
				let charEnd = endSpan.end;
				while (charEnd < fullText.length && /[.,;:!?)}\]]/.test(fullText[charEnd] ?? '')) charEnd++;
				if (src.kind === 'code') {
					const prevNl = fullText.lastIndexOf('\n', charStart);
					charStart = prevNl === -1 ? 0 : prevNl + 1;
					const nextNl = fullText.indexOf('\n', charEnd);
					charEnd = nextNl === -1 ? fullText.length : nextNl;
				}
				if (spanOverlapsExisting(loc, charStart, charEnd)) continue;
				slices.push({
					src,
					sourceRange: buildRange(0, srcText.length),
					outputRange: buildRange(charStart, charEnd),
					sliceText: fullText.slice(charStart, charEnd),
				});
				tokenCursor = win.spanEndToken + 1;
			}

			if (slices.length >= 2) {
				for (const s of slices) {
					recordMatch(s.src, item, s.sourceRange, s.outputRange, s.sliceText, false);
					assignedSourceIds.add(s.src.id);
				}
			}
		}

		// 1b) One-to-many at extraction: one source overlaps multiple split output items.
		for (const [srcId, sProps] of proposalsBySrc.entries()) {
			if (assignedSourceIds.has(srcId) || sProps.length < 2) continue;
			const src = sProps[0]?.src;
			if (!src || src.kind === 'table') continue;
			// Only take items that are NOT more strongly proposed for a different source!
			const exclusiveProps = sProps
				.filter(p => {
					const competing = proposalsByItem.get(p.item.location) ?? [];
					return competing.every(c => c.src.id === srcId || p.geoScore >= c.geoScore);
				})
				.sort((a, b) => a.item.order - b.item.order);
			if (exclusiveProps.length < 2) continue;

			const srcText = sourceExpectedText(src);
			if (src.kind === 'figure') {
				const figProp = exclusiveProps.find(p => p.item.kind === 'figure');
				const capProp = exclusiveProps.find(
					p => p.item.kind === 'caption' || p.item.kind === 'prose',
				);
				if (figProp && capProp) {
					const figTxt = itemText(figProp.item);
					recordMatch(src, figProp.item, undefined, buildRange(0, figTxt.length), figTxt, true);
					const capTxt = itemText(capProp.item);
					recordMatch(
						src,
						capProp.item,
						srcText ? buildRange(0, srcText.length) : undefined,
						buildRange(0, capTxt.length),
						capTxt,
						true,
					);
					assignedSourceIds.add(srcId);
					continue;
				}
			}

			if (srcText) {
				const srcTokens = tokensForComparison(srcText, src.kind, tokenize);
				let srcCursor = 0;
				const pieces: Array<{
					item: CheckpointOutputItem;
					sourceRange: TextRange | undefined;
					outputRange: TextRange | undefined;
					sliceText: string;
				}> = [];
				for (const p of exclusiveProps) {
					if (itemFullyMatched.has(p.item.location)) continue;
					const outTxt = itemText(p.item);
					const outTokens = tokensForComparison(outTxt, src.kind, tokenize);
					if (outTokens.length === 0) continue;
					const win = findSubsequenceWindow(
						outTokens,
						srcTokens,
						srcCursor,
						srcTokens.length,
						0.55,
					);
					if (!win) continue;
					const sStart = srcTokens[win.spanStartToken]?.start ?? 0;
					const sEnd = srcTokens[win.spanEndToken]?.end ?? srcText.length;
					pieces.push({
						item: p.item,
						sourceRange: buildRange(sStart, sEnd),
						outputRange: buildRange(0, outTxt.length),
						sliceText: outTxt,
					});
					srcCursor = win.spanEndToken + 1;
				}
				if (pieces.length >= 2) {
					for (const piece of pieces) {
						recordMatch(
							src,
							piece.item,
							piece.sourceRange,
							piece.outputRange,
							piece.sliceText,
							true,
						);
					}
					assignedSourceIds.add(srcId);
				}
			}
		}

		// 1c) Remaining 1-to-1 geometry proposals, recording exact matched output spans (never blindly swallowing invented tails!).
		proposals.sort((a, b) => {
			if (Math.abs(b.geoScore - a.geoScore) > 0.05) return b.geoScore - a.geoScore;
			if (Math.abs(b.textScore - a.textScore) > 0.05) return b.textScore - a.textScore;
			return a.item.order - b.item.order;
		});

		for (const prop of proposals) {
			if (assignedSourceIds.has(prop.src.id)) continue;
			if (itemFullyMatched.has(prop.item.location)) continue;
			if ((itemSpans.get(prop.item.location)?.length ?? 0) > 0) continue;

			const txt = itemText(prop.item);
			const srcTxt = sourceExpectedText(prop.src);
			if (prop.src.kind === 'figure') {
				recordMatch(prop.src, prop.item, undefined, buildRange(0, txt.length), txt, true);
				assignedSourceIds.add(prop.src.id);
				continue;
			}
			if (srcTxt !== undefined) {
				const srcTokens = tokensForComparison(srcTxt, prop.src.kind, tokenize);
				const outTokens = tokensForComparison(txt, prop.src.kind, tokenize);
				const sliced = matchedOutputSliceRange(srcTokens, txt, outTokens, prop.src.kind);
				recordMatch(
					prop.src,
					prop.item,
					buildRange(0, srcTxt.length),
					sliced.range,
					sliced.sliceText,
					sliced.allOutputCovered,
				);
			} else {
				recordMatch(prop.src, prop.item, undefined, buildRange(0, txt.length), txt, true);
			}
			assignedSourceIds.add(prop.src.id);
		}
	}

	// ── Step 2: Explicit continuation chains (many-to-one stitched joins, e.g. 3-page paragraph/listing) ──
	const sourceById = new Map(meaningfulSources.map(s => [s.id, s]));
	const hasIncomingContinue = new Set<string>();
	for (const src of meaningfulSources) {
		for (const rel of src.relationships) {
			if (rel.relation === 'continues') hasIncomingContinue.add(rel.targetRegionId);
		}
	}

	const continuationChains: SourceRegionInput[][] = [];
	for (const src of meaningfulSources) {
		if (hasIncomingContinue.has(src.id)) continue;
		const chain: SourceRegionInput[] = [src];
		let cur: SourceRegionInput | undefined = src;
		while (cur) {
			const nextRel: SourceRelationship | undefined = cur.relationships.find(
				r => r.relation === 'continues',
			);
			const nextNode: SourceRegionInput | undefined = nextRel
				? sourceById.get(nextRel.targetRegionId)
				: undefined;
			if (!nextNode || chain.includes(nextNode)) break;
			chain.push(nextNode);
			cur = nextNode;
		}
		if (chain.length >= 2) continuationChains.push(chain);
	}

	for (const chain of continuationChains) {
		const unassignedMembers = chain.filter(m => !assignedSourceIds.has(m.id));
		if (unassignedMembers.length < 2) continue;

		for (const item of contentItems) {
			if (itemFullyMatched.has(item.location)) continue;
			const firstMember = unassignedMembers[0];
			if (!firstMember || !kindsCompatible(firstMember.kind, item.kind)) continue;
			const fullText = itemText(item);
			const outTokens = tokenize(item.kind, fullText);
			if (outTokens.length === 0) continue;

			let cursor = 0;
			const sliceMatches: Array<{
				member: SourceRegionInput;
				sourceRange: TextRange | undefined;
				outputRange: TextRange | undefined;
				sliceText: string;
			}> = [];

			for (const member of unassignedMembers) {
				const memberText = sourceExpectedText(member);
				if (!memberText) continue;
				const sTokens = tokenize(member.kind, memberText);
				if (sTokens.length === 0) continue;
				const win = findSubsequenceWindow(sTokens, outTokens, cursor, outTokens.length, 0.45);
				if (!win) continue;
				const startSpan = outTokens[win.spanStartToken];
				const endSpan = outTokens[win.spanEndToken];
				if (!startSpan || !endSpan) continue;
				let charStart = startSpan.start;
				let charEnd = endSpan.end;
				while (charEnd < fullText.length && /[.,;:!?)}\]]/.test(fullText[charEnd] ?? '')) charEnd++;
				if (member.kind === 'code') {
					const prevNl = fullText.lastIndexOf('\n', charStart);
					charStart = prevNl === -1 ? 0 : prevNl + 1;
					const nextNl = fullText.indexOf('\n', charEnd);
					charEnd = nextNl === -1 ? fullText.length : nextNl;
				}
				if (spanOverlapsExisting(item.location, charStart, charEnd)) continue;
				sliceMatches.push({
					member,
					sourceRange: buildRange(0, memberText.length),
					outputRange: buildRange(charStart, charEnd),
					sliceText: fullText.slice(charStart, charEnd),
				});
				cursor = win.spanEndToken + 1;
			}

			if (sliceMatches.length >= 2) {
				for (const m of sliceMatches) {
					recordMatch(m.member, item, m.sourceRange, m.outputRange, m.sliceText, false);
					assignedSourceIds.add(m.member.id);
				}
				break;
			}
		}
	}

	// ── Step 3: High-confidence 1-to-1 matching in reading order ──
	// Consumes identical passages (`Listen again.` x2) bijectively in reading order while
	// deferring split/merged/many-to-many blocks (coverage < 0.72) to Step 4!
	let firstAvailable = 0;
	const isClaimed = (item: CheckpointOutputItem) =>
		itemFullyMatched.has(item.location) || (itemSpans.get(item.location)?.length ?? 0) > 0;
	for (const src of meaningfulSources) {
		if (assignedSourceIds.has(src.id)) continue;
		const srcText = sourceExpectedText(src);
		const srcTokens = srcText ? tokensForComparison(srcText, src.kind, tokenize) : [];

		let bestItem: CheckpointOutputItem | null = null;
		let bestScore = -1;

		while (firstAvailable < contentItems.length) {
			const item = contentItems[firstAvailable];
			if (item && !isClaimed(item)) break;
			firstAvailable++;
		}
		for (let index = firstAvailable; index < contentItems.length; index++) {
			const item = contentItems[index];
			if (!item || isClaimed(item)) continue;
			if (item.page !== undefined && item.page !== src.page) continue;
			if (!kindsCompatible(src.kind, item.kind)) continue;

			let score = 0;
			let perfectSameKindTextMatch = false;
			const preservedSourceImage =
				item.asset?.present === true &&
				Boolean(item.asset.fallbackReason?.trim()) &&
				(item.asset.sourceKind === src.kind ||
					item.asset.fallbackRegionIds?.includes(src.id) === true);
			if (preservedSourceImage) {
				score = 0.9;
				if (item.bbox && item.bboxMeasured !== false && isValidMeasuredBBox(item.bbox)) {
					score += geometryProposesMatch(src.bbox, item.bbox) * 0.1;
				}
			} else if (
				(src.kind === 'figure' && item.kind === 'figure') ||
				(src.kind === 'equation' && item.kind === 'equation' && isRasterizedEquationOutput(item))
			) {
				score = 0.85;
				if (item.bbox && item.bboxMeasured !== false && isValidMeasuredBBox(item.bbox)) {
					score += geometryProposesMatch(src.bbox, item.bbox) * 0.15;
				}
			} else if (srcTokens.length > 0) {
				const outTokens = tokensForComparison(itemText(item), src.kind, tokenize);
				// Even a full match of the shorter side cannot reach both coverage thresholds.
				const shorter = Math.min(srcTokens.length, outTokens.length);
				const longer = Math.max(srcTokens.length, outTokens.length);
				if (shorter / longer < 0.72) continue;
				const aligned = alignTokens(srcTokens, outTokens);
				if (aligned.sourceCoverage < 0.72 || aligned.outputCoverage < 0.72) continue;
				score = aligned.sourceCoverage * 0.55 + aligned.outputCoverage * 0.45;
				if (src.kind === item.kind) {
					score += 0.04;
					perfectSameKindTextMatch = aligned.sourceCoverage === 1 && aligned.outputCoverage === 1;
				}
			} else {
				if (item.page === src.page && item.kind === src.kind) {
					score = 0.5;
				} else {
					continue;
				}
			}

			if (score > bestScore) {
				bestScore = score;
				bestItem = item;
			}
			if (perfectSameKindTextMatch) break;
		}

		if (bestItem && bestScore >= 0.5) {
			const txt = itemText(bestItem);
			if (src.kind === 'figure' || srcText === undefined) {
				recordMatch(src, bestItem, undefined, buildRange(0, txt.length), txt, true);
			} else {
				const outTokens = tokensForComparison(txt, src.kind, tokenize);
				const sliced = matchedOutputSliceRange(srcTokens, txt, outTokens, src.kind);
				recordMatch(
					src,
					bestItem,
					buildRange(0, srcText.length),
					sliced.range,
					sliced.sliceText,
					sliced.allOutputCovered,
				);
			}
			assignedSourceIds.add(src.id);
		}
	}

	// ── Step 3b: Fallback whole-table matching (after intact tables are claimed in Step 3!) ──
	// Matches modified/truncated/extra-row tables as whole structured items so verifySingleRegionMatch
	// inspects rows without slicing raw Markdown/HTML by synthetic cellText offsets, AND without letting
	// a deleted earlier table steal an intact later table sharing a header.
	for (const src of meaningfulSources) {
		if (assignedSourceIds.has(src.id) || src.kind !== 'table') continue;
		const srcText = sourceExpectedText(src);
		if (!srcText) continue;
		const srcTokens = tokensForComparison(srcText, 'table', tokenize);
		if (srcTokens.length === 0) continue;

		let bestItem: CheckpointOutputItem | null = null;
		let bestScore = -1;
		for (const item of contentItems) {
			if (itemFullyMatched.has(item.location)) continue;
			if ((itemSpans.get(item.location)?.length ?? 0) > 0) continue;
			if (item.page !== undefined && item.page !== src.page) continue;
			if (item.kind !== 'table') continue;
			const outTokens = tokensForComparison(itemText(item), 'table', tokenize);
			const aligned = alignTokens(srcTokens, outTokens);
			if (aligned.sourceCoverage < 0.35 && aligned.outputCoverage < 0.35) continue;
			const score = aligned.sourceCoverage * 0.55 + aligned.outputCoverage * 0.45;
			if (score > bestScore) {
				bestScore = score;
				bestItem = item;
			}
		}
		if (bestItem && bestScore >= 0.35) {
			const txt = itemText(bestItem);
			recordMatch(
				src,
				bestItem,
				buildRange(0, srcText.length),
				buildRange(0, txt.length),
				txt,
				true,
			);
			assignedSourceIds.add(src.id);
		}
	}

	// ── Step 4: Unified many-to-many span matching (ad-hoc joins, 1-to-many splits, figure+caption, and partial truncations/tails!) ──
	// First handle figure+caption splits for already-matched figure regions with no distinct caption source.
	for (const src of meaningfulSources) {
		if (!assignedSourceIds.has(src.id) || src.kind !== 'figure') continue;
		const srcText = sourceExpectedText(src);
		const hasSeparateCaptionSource = src.relationships.some(r => r.relation === 'caption');
		if (!srcText || hasSeparateCaptionSource) continue;
		const srcTokens = tokenize(src.kind, srcText);
		if (srcTokens.length === 0) continue;

		for (const item of contentItems) {
			if (itemFullyMatched.has(item.location)) continue;
			if ((itemSpans.get(item.location)?.length ?? 0) > 0) continue;
			if (item.page !== undefined && item.page !== src.page) continue;
			if (item.kind !== 'caption' && item.kind !== 'prose') continue;
			const txt = itemText(item);
			const outTokens = tokenize(item.kind, txt);
			if (outTokens.length === 0) continue;
			const aligned = alignTokens(srcTokens, outTokens);
			if (aligned.outputCoverage >= 0.75) {
				const firstSrc = aligned.matchedSourceIndices[0];
				const lastSrc = aligned.matchedSourceIndices.at(-1);
				const sStart = firstSrc !== undefined ? (srcTokens[firstSrc]?.start ?? 0) : 0;
				const sEnd =
					lastSrc !== undefined ? (srcTokens[lastSrc]?.end ?? srcText.length) : srcText.length;
				recordMatch(src, item, buildRange(sStart, sEnd), buildRange(0, txt.length), txt, true);
				break;
			}
		}
	}

	// Now match remaining unassigned sources across uncovered spans of one OR MORE output items!
	// This natively handles:
	// - many-to-one joins (S1 + S2 -> O1)
	// - one-to-many splits (S1 -> O1 + O2)
	// - true many-to-many regroupings (S1 -> O1[0..a], S2 -> O1[a..end] + O2[0..end])
	// - partial truncations (S1 -> surviving prefix O1) without false `unsupported` on O1!
	// - single block with large invented tail (S1 -> O1[0..k], leaving O1[k..end] as `unsupported`)!
	for (const src of meaningfulSources) {
		if (assignedSourceIds.has(src.id) || src.kind === 'table') continue;
		const srcText = sourceExpectedText(src);
		if (!srcText) continue;
		const srcTokens = tokensForComparison(srcText, src.kind, tokenize);
		if (srcTokens.length === 0) continue;

		let srcCursor = sourceMatchedTokenEnd.get(src.id) ?? 0;

		for (const item of contentItems) {
			if (srcCursor >= srcTokens.length) break;
			if (itemFullyMatched.has(item.location)) continue;
			if (item.page !== undefined && item.page !== src.page) continue;
			if (!kindsCompatible(src.kind, item.kind)) continue;

			const fullText = itemText(item);
			const existingSpans = itemSpans.get(item.location) ?? [];
			// Partial matches generate shrinking substrings. Retaining them would grow the cache quadratically.
			const tokenizeGap = existingSpans.length > 0 ? tokenizeTransient : tokenize;
			const freeGaps = computeUncoveredTextSpans(fullText, existingSpans, undefined, tokenizeGap);
			if (freeGaps.length === 0) continue;

			const remainingSrcTokens = srcTokens.slice(srcCursor);
			if (remainingSrcTokens.length === 0) break;

			for (const gap of freeGaps) {
				const gapText = fullText.slice(gap.start, gap.end);
				const gapTokens = tokensForComparison(gapText, src.kind, tokenizeGap);
				if (gapTokens.length === 0) continue;

				// Case A: Most of `remainingSrcTokens` fits inside a window of `gapTokens` (many-to-one or block+tail).
				const srcInGap = findSubsequenceWindow(
					remainingSrcTokens,
					gapTokens,
					0,
					gapTokens.length,
					0.4,
				);
				// Case B: Most of `gapTokens` fits inside a window of `remainingSrcTokens` (one-to-many split or truncation).
				const gapInSrc = findSubsequenceWindow(
					gapTokens,
					remainingSrcTokens,
					0,
					remainingSrcTokens.length,
					0.65,
				);

				// Prefer the interpretation that matches more tokens tightly!
				const srcInGapCount = srcInGap?.matchedSourceIndices.length ?? 0;
				const gapInSrcCount = gapInSrc?.matchedSourceIndices.length ?? 0;

				if (srcInGap && srcInGapCount >= gapInSrcCount && srcInGap.sourceCoverage >= 0.4) {
					const firstOutTok = gapTokens[srcInGap.spanStartToken];
					const lastOutTok = gapTokens[srcInGap.spanEndToken];
					const firstSrcRel = srcInGap.matchedSourceIndices[0];
					const lastSrcRel = srcInGap.matchedSourceIndices.at(-1);
					if (firstOutTok && lastOutTok && firstSrcRel !== undefined && lastSrcRel !== undefined) {
						const outputRange = extendMatchedOutputRange(
							src.kind,
							fullText,
							gap,
							gap.start + firstOutTok.start,
							gap.start + lastOutTok.end,
						);
						const { start: outStart, end: outEnd } = outputRange;
						const sStart = remainingSrcTokens[firstSrcRel]?.start ?? 0;
						const sEnd = remainingSrcTokens[lastSrcRel]?.end ?? srcText.length;
						const coversAllGap =
							srcInGap.matchedOutputIndices.length === gapTokens.length &&
							existingSpans.length === 0;
						if (!spanOverlapsExisting(item.location, outStart, outEnd)) {
							recordMatch(
								src,
								item,
								buildRange(sStart, sEnd),
								buildRange(outStart, outEnd),
								fullText.slice(outStart, outEnd),
								coversAllGap,
							);
							srcCursor += lastSrcRel + 1;
							sourceMatchedTokenEnd.set(src.id, srcCursor);
							assignedSourceIds.add(src.id);
							break;
						}
					}
				} else if (gapInSrc && gapInSrc.sourceCoverage >= 0.65) {
					const firstSrcRel = gapInSrc.spanStartToken;
					const lastSrcRel = gapInSrc.spanEndToken;
					const firstOutRel = gapInSrc.matchedSourceIndices[0];
					const lastOutRel = gapInSrc.matchedSourceIndices.at(-1);
					if (firstOutRel !== undefined && lastOutRel !== undefined) {
						const outputRange = extendMatchedOutputRange(
							src.kind,
							fullText,
							gap,
							gap.start + (gapTokens[firstOutRel]?.start ?? 0),
							gap.start + (gapTokens[lastOutRel]?.end ?? gapText.length),
						);
						const { start: outStart, end: outEnd } = outputRange;
						const sStart = remainingSrcTokens[firstSrcRel]?.start ?? 0;
						const sEnd = remainingSrcTokens[lastSrcRel]?.end ?? srcText.length;
						const coversAllGap =
							gapInSrc.matchedSourceIndices.length === gapTokens.length &&
							existingSpans.length === 0;
						if (!spanOverlapsExisting(item.location, outStart, outEnd)) {
							recordMatch(
								src,
								item,
								buildRange(sStart, sEnd),
								buildRange(outStart, outEnd),
								fullText.slice(outStart, outEnd),
								coversAllGap,
							);
							srcCursor += lastSrcRel + 1;
							sourceMatchedTokenEnd.set(src.id, srcCursor);
							assignedSourceIds.add(src.id);
							break;
						}
					}
				}
			}
		}
	}

	// ── Step 5: Independent Verification of Every Meaningful Source Region ──
	const findings: ReconciliationFinding[] = [];
	const outputFindings: CoveragePage['outputFindings'] = [];
	for (const failure of inventory.pageFailures ?? []) {
		const reason = `Source inventory is unavailable for page ${failure.page}: ${failure.reason}`;
		findings.push({
			checkpoint,
			category: 'uncertain',
			page: failure.page,
			regionId: null,
			reason,
		});
		outputFindings.push({
			location: `pdf:page-${failure.page}`,
			candidatePage: failure.page,
			checkpoint,
			reason,
		});
	}
	const reconciledById = new Map<string, ReconciledRegion>();

	const exclusionClaims = input.exclusions ?? [];
	const findMatchingFalseExclusion = (
		src: SourceRegionInput,
	): PipelineExclusionClaim | undefined => {
		for (const claim of exclusionClaims) {
			if (claim.regionId && claim.regionId === src.id) return claim;
			if (
				claim.page === src.page &&
				claim.bbox &&
				geometryProposesMatch(src.bbox, claim.bbox) > 0.25
			) {
				return claim;
			}
		}
		return undefined;
	};

	const normalizeRelationName = (rel: SourceRelationship['relation']): string => {
		if (rel === 'continues') return 'continues-to';
		if (rel === 'caption') return 'has-caption';
		return rel;
	};

	for (const src of meaningfulSources) {
		const assignment = assignments.get(src.id);
		const regionFindings: ReconciliationFinding[] = [];
		let disposition: CoverageDisposition;

		const falseExclusion = findMatchingFalseExclusion(src);

		if (!assignment || assignment.outputs.length === 0) {
			if (falseExclusion) {
				const reason = `Meaningful region falsely excluded as "${falseExclusion.reason}"`;
				disposition = { state: 'missing', reason };
				regionFindings.push({
					checkpoint,
					category: 'false-exclusion',
					page: src.page,
					regionId: src.id,
					reason,
				});
			} else {
				const reason = `Missing ${src.kind} region on page ${src.page}`;
				disposition = { state: 'missing', reason };
				regionFindings.push({
					checkpoint,
					category: 'missing',
					page: src.page,
					regionId: src.id,
					reason,
				});
			}
		} else {
			const verified = verifySingleRegionMatch(
				src,
				assignment.outputItems,
				assignment.outputSlices,
				checkpoint,
				tokenize,
			);
			if (verified.ok) {
				disposition =
					verified.state === 'preserved'
						? { state: 'preserved', evidence: verified.evidence }
						: { state: 'verified', evidence: verified.evidence };
			} else {
				disposition = { state: verified.state, reason: verified.reason };
				regionFindings.push({
					checkpoint,
					category: verified.category,
					page: src.page,
					regionId: src.id,
					...(assignment.outputs[0]?.location
						? { outputLocation: assignment.outputs[0].location }
						: {}),
					reason: verified.reason,
				});
			}

			// Propagate any extra fabricated/duplicated table rows or code lines into outputFindings & findings.
			for (const extra of verified.extraFindings ?? []) {
				outputFindings.push({
					location: extra.location,
					candidatePage: src.page,
					checkpoint,
					reason: extra.reason,
				});
				if (extra.category === 'unsupported') {
					findings.push({
						checkpoint,
						category: 'unsupported',
						page: src.page,
						regionId: null,
						outputLocation: extra.location,
						outputText: extra.text,
						reason: extra.reason,
					});
				}
			}
		}

		// Collect validated measured observations only (never copy placeholder/invalid boxes into CoveragePage!).
		const observations: OutputObservationInput[] = [];
		for (const item of assignment?.outputItems ?? []) {
			if (item.observations && item.observations.length > 0) {
				for (const obs of item.observations) {
					if (isValidMeasuredBBox(obs.bbox)) observations.push(obs);
				}
			} else if (item.bbox && item.bboxMeasured !== false && isValidMeasuredBBox(item.bbox)) {
				observations.push({
					source: checkpoint,
					version: '1',
					bbox: item.bbox,
					text: itemText(item),
				});
			}
		}

		const rec: ReconciledRegion = {
			id: src.id,
			page: src.page,
			order: src.order,
			kind: src.kind,
			bbox: src.bbox,
			relationships: src.relationships.map(rel => ({
				relation: normalizeRelationName(rel.relation),
				page: rel.targetPage,
				regionId: rel.targetRegionId,
			})),
			outputs: assignment?.outputs ?? [],
			observations,
			disposition,
			findings: regionFindings,
		};
		reconciledById.set(src.id, rec);
		findings.push(...regionFindings);
	}

	for (const excl of excludedSources) {
		const rec: ReconciledRegion = {
			id: excl.id,
			page: excl.page,
			order: excl.order,
			kind: excl.kind,
			bbox: excl.bbox,
			relationships: [],
			outputs: [],
			observations: [],
			disposition: {
				state: 'excluded',
				reason: excl.excluded?.reason ?? 'Documented exclusion',
			},
			findings: [],
		};
		reconciledById.set(excl.id, rec);
	}

	// ── Step 6: Check Relationship Constraints Independently (transitive `precedes`, `footnote`, `continues`, `caption`) ──
	const comparePos = (
		a: { contentIndex: number; charOffset: number },
		b: { contentIndex: number; charOffset: number },
	): number => {
		if (a.contentIndex !== b.contentIndex) return a.contentIndex - b.contentIndex;
		return a.charOffset - b.charOffset;
	};

	const flagRegionConflict = (
		regionId: string,
		category: FindingCategory,
		reason: string,
		outputLocation?: string,
	) => {
		const rec = reconciledById.get(regionId);
		if (!rec) return;
		const f: ReconciliationFinding = {
			checkpoint,
			category,
			page: rec.page,
			regionId: rec.id,
			...(outputLocation ? { outputLocation } : {}),
			reason,
		};
		rec.findings.push(f);
		findings.push(f);
		if (
			rec.disposition.state === 'verified' ||
			rec.disposition.state === 'preserved' ||
			rec.disposition.state === 'uncertain'
		) {
			rec.disposition = { state: 'conflicting', reason };
		}
	};

	// Build direct precedes adjacency for transitive closure (catches A->B->C inversions even when B is missing!).
	const precedesAdj = new Map<string, string[]>();
	for (const src of meaningfulSources) {
		for (const rel of src.relationships) {
			if (rel.relation === 'precedes') {
				const list = precedesAdj.get(src.id) ?? [];
				list.push(rel.targetRegionId);
				precedesAdj.set(src.id, list);
			}
		}
	}

	const reportedOrderPairs = new Set<string>();

	for (const src of meaningfulSources) {
		const srcAssign = assignments.get(src.id);
		if (!srcAssign?.firstPosition) continue;

		// Check direct + transitive precedes constraints (traversing through missing intermediate regions).
		const visited = new Set<string>([src.id]);
		const queue: Array<{ targetId: string; viaMissing: boolean }> = (
			precedesAdj.get(src.id) ?? []
		).map(targetId => ({ targetId, viaMissing: false }));
		while (queue.length > 0) {
			const next = queue.shift();
			if (!next || visited.has(next.targetId)) continue;
			visited.add(next.targetId);
			const targetAssign = assignments.get(next.targetId);
			if (targetAssign?.firstPosition) {
				if (comparePos(srcAssign.firstPosition, targetAssign.firstPosition) > 0) {
					const pairKey = `${src.id}->${next.targetId}`;
					if (!reportedOrderPairs.has(pairKey)) {
						reportedOrderPairs.add(pairKey);
						flagRegionConflict(
							src.id,
							'order',
							`Order inversion: region ${src.id} must precede ${next.targetId}, but appeared after it`,
							srcAssign.outputs[0]?.location,
						);
					}
				}
				// Stop traversing past matched nodes (direct edges from matched nodes are checked in their own iteration).
			} else {
				// Intermediate node is missing: continue transitively to preserve ordering across the gap!
				for (const onward of precedesAdj.get(next.targetId) ?? []) {
					if (!visited.has(onward)) queue.push({ targetId: onward, viaMissing: true });
				}
			}
		}

		// Check `footnote`, `continues`, and `caption` constraints.
		for (const rel of src.relationships) {
			const targetAssign = assignments.get(rel.targetRegionId);
			if (!targetAssign?.firstPosition) continue;

			if (rel.relation === 'footnote') {
				if (comparePos(srcAssign.firstPosition, targetAssign.firstPosition) > 0) {
					flagRegionConflict(
						rel.targetRegionId,
						'order',
						`Footnote ${rel.targetRegionId} appeared before its citing region ${src.id}`,
						targetAssign.outputs[0]?.location,
					);
				}
			} else if (rel.relation === 'continues') {
				if (comparePos(srcAssign.firstPosition, targetAssign.firstPosition) > 0) {
					flagRegionConflict(
						rel.targetRegionId,
						'order',
						`Continuation order inverted: ${src.id} appeared after ${rel.targetRegionId}`,
						targetAssign.outputs[0]?.location,
					);
					continue;
				}
				if (checkpoint === 'transformation' || checkpoint === 'packaging') {
					const srcLastItem = srcAssign.outputItems.at(-1);
					const tgtFirstItem = targetAssign.outputItems[0];
					const sameOutputBlock =
						srcLastItem !== undefined &&
						tgtFirstItem !== undefined &&
						srcLastItem.location === tgtFirstItem.location;

					const perPageLinked =
						srcLastItem?.perPageWorkspace === true &&
						tgtFirstItem?.perPageWorkspace === true &&
						(src.kind === 'code'
							? srcLastItem.codeContinuesToNext === true &&
								tgtFirstItem.codeContinuesFromPrev === true
							: srcLastItem.continuesToNext === true && tgtFirstItem.continuesFromPrev === true);

					if (!sameOutputBlock && !perPageLinked) {
						flagRegionConflict(
							rel.targetRegionId,
							'continuity',
							`Broken continuation join between ${src.id} (page ${src.page}) and ${rel.targetRegionId} (page ${rel.targetPage})`,
							tgtFirstItem?.location,
						);
					}
				}
			} else if (rel.relation === 'caption') {
				const gap = Math.abs(
					srcAssign.firstPosition.contentIndex - targetAssign.firstPosition.contentIndex,
				);
				if (gap > 3) {
					flagRegionConflict(
						rel.targetRegionId,
						'order',
						`Caption ${rel.targetRegionId} detached from ${src.id} (separated by ${gap} content blocks)`,
						targetAssign.outputs[0]?.location,
					);
				}
			}
		}
	}

	// ── Step 7: Output-to-Source Check (Unsupported Output & Accidental Duplicates on ALL Items!) ──
	const assignedSourcesList = meaningfulSources.filter(s => assignedSourceIds.has(s.id));
	const assignedFigureSources = assignedSourcesList.filter(s => s.kind === 'figure');
	const duplicatedSourceIds = new Set<string>();

	for (const item of contentItems) {
		const spans = itemSpans.get(item.location) ?? [];
		const fullText = itemText(item);

		if (spans.length === 0) {
			// Check duplicated figure first, then duplicated text against ALREADY-MATCHED sources only!
			const dupFig = checkFigureDuplicatesAssignedSource(item, assignedFigureSources, assignments);
			if (dupFig) {
				const reason = `duplicate: figure output at ${item.location} duplicates ${dupFig.id}`;
				const candPage =
					item.page ??
					dupFig.page ??
					inferCandidatePage(item, contentItems, itemMatchedPages, inventory.selectedPages);
				outputFindings.push({
					location: item.location,
					candidatePage: candPage,
					checkpoint,
					reason,
				});
				if (!duplicatedSourceIds.has(dupFig.id)) {
					duplicatedSourceIds.add(dupFig.id);
					flagRegionConflict(dupFig.id, 'duplicate', reason, item.location);
				}
				continue;
			}

			const dupSources = checkTextMatchesAssignedSources(
				fullText,
				item.kind,
				assignedSourcesList,
				tokenize,
			);
			if (dupSources.length > 0) {
				const reason = `duplicate: output at ${item.location} duplicates ${dupSources.map(s => s.id).join(', ')}`;
				const candPage =
					item.page ??
					dupSources[0]?.page ??
					inferCandidatePage(item, contentItems, itemMatchedPages, inventory.selectedPages);
				outputFindings.push({
					location: item.location,
					candidatePage: candPage,
					checkpoint,
					reason,
				});
				for (const dupSrc of dupSources) {
					if (!duplicatedSourceIds.has(dupSrc.id)) {
						duplicatedSourceIds.add(dupSrc.id);
						flagRegionConflict(dupSrc.id, 'duplicate', reason, item.location);
					}
				}
			} else {
				const candPage = inferCandidatePage(
					item,
					contentItems,
					itemMatchedPages,
					inventory.selectedPages,
				);
				const preview = normalizeWhitespace(fullText).slice(0, 80);
				const reason = `unsupported: unbacked output at ${item.location} ("${preview}")`;
				outputFindings.push({
					location: item.location,
					candidatePage: candPage,
					checkpoint,
					reason,
				});
				findings.push({
					checkpoint,
					category: 'unsupported',
					page: candPage,
					regionId: null,
					outputLocation: item.location,
					outputText: fullText,
					reason,
				});
			}
		} else if (!itemFullyMatched.has(item.location)) {
			// Check uncovered spans on EVERY partially-covered output item (including 1-to-1 items with appended/prepended text!).
			const uncoveredGaps = computeUncoveredTextSpans(fullText, spans, item.kind, tokenize);
			for (const gap of uncoveredGaps) {
				const candPage = inferCandidatePage(
					item,
					contentItems,
					itemMatchedPages,
					inventory.selectedPages,
				);
				const dupSources = checkTextMatchesAssignedSources(
					gap.text,
					item.kind,
					assignedSourcesList,
					tokenize,
				);
				if (dupSources.length > 0) {
					const reason = `duplicate: extra slice "${gap.text.slice(0, 60)}" in ${item.location} duplicates ${dupSources.map(s => s.id).join(', ')}`;
					outputFindings.push({
						location: `${item.location}[${gap.start}:${gap.end}]`,
						candidatePage: candPage,
						checkpoint,
						reason,
					});
					for (const dupSrc of dupSources) {
						if (!duplicatedSourceIds.has(dupSrc.id)) {
							duplicatedSourceIds.add(dupSrc.id);
							flagRegionConflict(dupSrc.id, 'duplicate', reason, item.location);
						}
					}
				} else {
					const reason = `unsupported: unbacked text slice "${gap.text.slice(0, 60)}" in ${item.location}`;
					outputFindings.push({
						location: `${item.location}[${gap.start}:${gap.end}]`,
						candidatePage: candPage,
						checkpoint,
						reason,
					});
					findings.push({
						checkpoint,
						category: 'unsupported',
						page: candPage,
						regionId: null,
						outputLocation: `${item.location}[${gap.start}:${gap.end}]`,
						outputText: gap.text,
						reason,
					});
				}
			}
		}
	}

	const regions = [...reconciledById.values()].sort((a, b) =>
		a.page !== b.page ? a.page - b.page : a.order - b.order,
	);

	return {
		checkpoint,
		regions,
		findings,
		outputFindings,
		generatedLocations,
	};
}

// ─── Multi-Checkpoint Attribution (Earliest Failing Checkpoint) ──────────────

const CHECKPOINT_ORDER: readonly CoverageCheckpoint[] = [
	'extraction',
	'transformation',
	'packaging',
];

function findingKey(f: ReconciliationFinding): string {
	if (f.regionId !== null) return `region:${f.regionId}`;
	return `output:${f.page}:${f.category}:${normalizeWhitespace(f.outputText ?? f.outputLocation ?? '')}`;
}

/**
 * Reconcile extraction and transformation checkpoints together and attribute each discrepancy
 * to the earliest failing checkpoint (avoiding spurious downstream attribution when an earlier
 * extraction fault like a hallucination causes a downstream transformation miss/unsupported block).
 */
export function reconcileCheckpoints(
	inventory: SourceInventoryInput,
	checkpoints: {
		extraction?: CheckpointInput;
		transformation?: CheckpointInput;
		packaging?: CheckpointInput;
	},
): MultiCheckpointReconciliationResult {
	const byCheckpoint: Partial<Record<CoverageCheckpoint, CheckpointReconciliationResult>> = {};
	if (checkpoints.extraction) {
		byCheckpoint.extraction = reconcileCheckpoint('extraction', inventory, checkpoints.extraction);
	}
	if (checkpoints.transformation) {
		byCheckpoint.transformation = reconcileCheckpoint(
			'transformation',
			inventory,
			checkpoints.transformation,
		);
	}
	if (checkpoints.packaging) {
		byCheckpoint.packaging = reconcileCheckpoint('packaging', inventory, checkpoints.packaging);
	}

	const earliestByKey = new Map<string, AttributedFinding>();
	let earliestFailingCheckpoint: CoverageCheckpoint | null = null;
	// Track faulted output texts from earlier checkpoints so downstream unsupported findings
	// carrying the exact same upstream-faulted text aren't re-attributed to a later stage.
	const priorFaultTexts = new Set<string>();

	for (const cp of CHECKPOINT_ORDER) {
		const res = byCheckpoint[cp];
		if (!res) continue;
		if (res.findings.length > 0 && earliestFailingCheckpoint === null) {
			earliestFailingCheckpoint = cp;
		}
		for (const f of res.findings) {
			if (
				cp !== 'extraction' &&
				f.regionId === null &&
				f.category === 'unsupported' &&
				f.outputText !== undefined &&
				priorFaultTexts.has(normalizeWhitespace(f.outputText))
			) {
				continue;
			}
			const key = findingKey(f);
			if (!earliestByKey.has(key)) {
				earliestByKey.set(key, { ...f, earliestCheckpoint: cp });
			}
		}

		const cpInput = checkpoints[cp];
		const failedLocs = new Set<string>();
		for (const f of res.findings) {
			if (f.outputLocation) failedLocs.add(f.outputLocation);
			if (f.outputText) {
				const norm = normalizeWhitespace(f.outputText);
				if (norm.length > 0) priorFaultTexts.add(norm);
			}
		}
		if (cpInput) {
			for (const item of cpInput.items) {
				if (failedLocs.has(item.location)) {
					const norm = normalizeWhitespace(itemText(item));
					if (norm.length > 0) priorFaultTexts.add(norm);
				}
			}
		}
	}

	return {
		byCheckpoint,
		earliestFindings: [...earliestByKey.values()],
		earliestFailingCheckpoint,
	};
}

// ─── Adapters: BookLayoutResult, Markdown, and Workspace Persistence ─────────

/**
 * Build a `SourceInventoryInput` directly from `01.04`'s `BookLayoutResult`.
 */
export function sourceInventoryFromBookLayout(layout: BookLayoutResult): SourceInventoryInput {
	const regions: SourceRegionInput[] = [];
	const printedLabels: Record<number, string> = {};
	const pageFailures: Array<{ page: number; reason: string }> = [];

	for (const pageResult of layout.pages) {
		if (pageResult.status !== 'ok') {
			pageFailures.push({
				page: pageResult.page,
				reason: pageResult.error,
			});
			continue;
		}
		if (pageResult.printedLabel) {
			printedLabels[pageResult.page] = pageResult.printedLabel;
		}
		for (const reg of pageResult.meaningfulRegions) {
			regions.push({
				id: reg.id,
				page: reg.page,
				order: reg.order,
				kind: reg.kind,
				bbox: reg.bbox,
				column: reg.column,
				lines: reg.lines.map(l => ({
					bbox: l.bbox,
					...(l.nativeText !== undefined ? { nativeText: l.nativeText } : {}),
					...(l.leadingSpaces !== undefined ? { leadingSpaces: l.leadingSpaces } : {}),
					...(l.fontSize !== undefined ? { fontSize: l.fontSize } : {}),
				})),
				marks: reg.marks.map(m => ({ kind: m.kind, bbox: m.bbox })),
				relationships: reg.relationships.map(r => ({
					relation: r.relation,
					targetPage: r.targetPage,
					targetRegionId: r.targetRegionId,
				})),
				ambiguous: reg.ambiguous,
			});
		}
		for (const excl of pageResult.excludedRegions) {
			regions.push({
				id: excl.region.id,
				page: excl.region.page,
				order: excl.region.order,
				kind: excl.decision.resolvedKind,
				bbox: excl.region.bbox,
				column: excl.region.column,
				lines: excl.region.lines.map(l => ({
					bbox: l.bbox,
					...(l.nativeText !== undefined ? { nativeText: l.nativeText } : {}),
				})),
				relationships: [],
				excluded: {
					category: excl.decision.category,
					reason: excl.decision.reason,
				},
			});
		}
	}

	return {
		selectedPages: [...layout.selectedPages],
		...(Object.keys(printedLabels).length > 0 ? { printedLabels } : {}),
		regions,
		...(pageFailures.length > 0 ? { pageFailures } : {}),
	};
}

/**
 * Compatibility adapter for coverage stores created before the canonical source inventory was
 * persisted separately. It is intentionally callable only from an explicit versioned migration.
 */
function relationshipKindFromStoredRelation(
	relation: CoverageRegion['relationships'][number]['relation'],
): SourceRelationship['relation'] | undefined {
	if (relation.includes('continues')) return 'continues';
	if (relation.includes('caption')) return 'caption';
	if (relation.includes('footnote')) return 'footnote';
	return relation === 'precedes' ? 'precedes' : undefined;
}

function sourceRegionFromStoredCoverage(region: CoverageRegion, page: number): SourceRegionInput {
	const observation =
		region.observations.find(item => item.source === 'independent-inventory') ??
		region.observations[0];
	const nativeLines = (observation?.text ?? '').split('\n');
	const relationships: SourceRelationship[] = [];
	for (const relationship of region.relationships) {
		const relation = relationshipKindFromStoredRelation(relationship.relation);
		if (!relation) continue;
		relationships.push({
			relation,
			targetPage: relationship.page,
			targetRegionId: relationship.regionId,
		});
	}

	return {
		id: region.id,
		page,
		order: region.order,
		kind: region.kind,
		bbox: region.bbox,
		lines: nativeLines.map(nativeText => ({
			bbox: region.bbox,
			nativeText,
		})),
		...(nativeLines.length > 0 ? { expectedLineCount: nativeLines.length } : {}),
		relationships,
		...(region.disposition.state === 'excluded'
			? { excluded: { reason: region.disposition.reason } }
			: {}),
	};
}

export function sourceInventoryFromCoverageInspection(
	inspection: Extract<WorkspaceCoverageInspection, { status: 'current' }>,
	migration: { source: 'pre-canonical-coverage-v1'; version: 1 },
): SourceInventoryInput {
	if (migration.source !== 'pre-canonical-coverage-v1' || migration.version !== 1) {
		throw new Error('Unsupported coverage inventory migration');
	}
	const printedLabels: Record<number, string> = {};
	const regions: SourceRegionInput[] = [];

	for (const page of inspection.pages) {
		if (page.printedLabel) {
			printedLabels[page.page] = page.printedLabel;
		}
		for (const region of page.regions) {
			regions.push(sourceRegionFromStoredCoverage(region, page.page));
		}
	}

	return {
		selectedPages: [...inspection.manifest.selectedPages],
		...(Object.keys(printedLabels).length > 0 ? { printedLabels } : {}),
		regions,
	};
}

function detectGeneratedRole(text: string): GeneratedRole | undefined {
	const commentMatch =
		/<!--\s*pdf2epub:generated:(navigation|accessibility|draft-notice)\s*-->/i.exec(text);
	if (commentMatch?.[1]) {
		return commentMatch[1].toLowerCase() as GeneratedRole;
	}
	const attrMatch =
		/data-pdf2epub-generated\s*=\s*["'](navigation|accessibility|draft-notice)["']/i.exec(text);
	if (attrMatch?.[1]) {
		return attrMatch[1].toLowerCase() as GeneratedRole;
	}
	if (/^<nav\b[^>]*epub:type\s*=\s*["']toc["']/i.test(text.trim())) {
		return 'navigation';
	}
	return undefined;
}

const SOLO_GENERATED_COMMENT_RE =
	/^<!--\s*pdf2epub:generated:(navigation|accessibility|draft-notice)\s*-->$/i;

function parseMarkdownHeading(line: string): { level: number; text: string } | undefined {
	let level = 0;
	while (line[level] === '#') level++;
	if (level < 1 || level > 6 || !/\s/.test(line[level] ?? '')) return undefined;
	const text = line.slice(level).trimStart();
	return text ? { level, text } : undefined;
}

function parseMarkdownImage(line: string): { alt: string; source: string } | undefined {
	const tokens = transformationMarkdown.parse(line, {});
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

function isParagraphBoundary(lines: readonly string[], index: number): boolean {
	const line = (lines[index] ?? '').trim();
	const startsGfmTable =
		line.includes('|') && index + 1 < lines.length && isGfmSeparatorRow(lines[index + 1] ?? '');
	return (
		line.length === 0 ||
		/^(`{3,}|~{3,})/.test(line) ||
		parseMarkdownHeading(line) !== undefined ||
		parseMarkdownImage(line) !== undefined ||
		line.startsWith('<table') ||
		/^<(?:nav|aside)\b/i.test(line) ||
		SOLO_GENERATED_COMMENT_RE.test(line) ||
		startsGfmTable ||
		/^(?:---+|\*\*\*+|___+)$/.test(line)
	);
}

/**
 * Deterministically parse a transformed Markdown document (supporting headings, multi-backtick
 * fenced code, GFM & HTML tables, figure image links, horizontal rules, and explicit generated
 * notices/nav) into `CheckpointInput`.
 */
export function parseTransformationMarkdown(
	markdown: string,
	options?: {
		artifactName?: string;
		assets?: Record<string, OutputAssetEvidence>;
		exclusions?: PipelineExclusionClaim[];
	},
): CheckpointInput {
	const artifact = options?.artifactName ?? 'markdown';
	const items: CheckpointOutputItem[] = [];
	const rawLines = markdown.replaceAll('\r\n', '\n').split('\n');

	let i = 0;
	let order = 0;
	let pendingRule = false;

	const pushItem = (
		kind: CoverageRegion['kind'],
		lines: string[],
		extra?: Partial<CheckpointOutputItem>,
	) => {
		const text = lines.join('\n');
		const generatedRole = extra?.generatedRole ?? detectGeneratedRole(text);
		items.push({
			location: `${artifact}#block-${order}`,
			order,
			kind,
			lines,
			text,
			...(pendingRule ? { hasLeadingRule: true } : {}),
			...(generatedRole ? { generatedRole } : {}),
			...extra,
		});
		pendingRule = false;
		order++;
	};

	while (i < rawLines.length) {
		const line = rawLines[i] ?? '';
		const trimmed = line.trim();
		if (trimmed.length === 0) {
			i++;
			continue;
		}

		if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
			pendingRule = true;
			i++;
			continue;
		}

		// Explicit generated HTML comment applies ONLY to an immediately adjacent (non-blank) plain paragraph block.
		const soloGeneratedRole = SOLO_GENERATED_COMMENT_RE.exec(trimmed);
		if (soloGeneratedRole?.[1]) {
			const role = soloGeneratedRole[1].toLowerCase() as GeneratedRole;
			i++;
			const blockLines: string[] = [];
			while (i < rawLines.length) {
				if (isParagraphBoundary(rawLines, i)) break;
				blockLines.push(rawLines[i] ?? '');
				i++;
			}
			if (blockLines.length > 0) {
				pushItem('prose', blockLines, { generatedRole: role });
			}
			continue;
		}

		// Fenced code block (preserves exact fence char & length, e.g. ```` or ~~~)
		const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
		if (fenceMatch?.[1]) {
			const fenceChar = fenceMatch[1][0] ?? '`';
			const fenceLen = fenceMatch[1].length;
			const closeRe = new RegExp(String.raw`^${fenceChar}{${fenceLen},}\s*$`);
			i++;
			const codeLines: string[] = [];
			while (i < rawLines.length && !closeRe.test((rawLines[i] ?? '').trim())) {
				codeLines.push(rawLines[i] ?? '');
				i++;
			}
			if (i < rawLines.length) i++;
			pushItem('code', codeLines);
			continue;
		}

		const heading = parseMarkdownHeading(trimmed);
		if (heading) {
			pushItem('heading', [heading.text], { headingLevel: heading.level });
			i++;
			continue;
		}

		const image = parseMarkdownImage(trimmed);
		if (image) {
			const src = image.source.trim();
			const asset = options?.assets?.[src] ?? { src, present: false };
			const equationPage = /^Equation from page (\d+)$/i.exec(image.alt)?.[1];
			pushItem(equationPage ? 'equation' : 'figure', [trimmed], {
				asset,
				...(equationPage ? { page: Number.parseInt(equationPage, 10) } : {}),
			});
			i++;
			continue;
		}

		if (trimmed.startsWith('<table')) {
			const tableLines: string[] = [];
			while (i < rawLines.length) {
				const l = rawLines[i] ?? '';
				tableLines.push(l);
				i++;
				if (l.includes('</table>')) break;
			}
			pushItem('table', tableLines);
			continue;
		}

		if (
			trimmed.includes('|') &&
			i + 1 < rawLines.length &&
			isGfmSeparatorRow(rawLines[i + 1] ?? '')
		) {
			const tableLines: string[] = [];
			while (i < rawLines.length && (rawLines[i] ?? '').trim().includes('|')) {
				tableLines.push(rawLines[i] ?? '');
				i++;
			}
			pushItem('table', tableLines);
			continue;
		}

		if (/^<(?:nav|aside)\b/i.test(trimmed)) {
			const tagMatch = /^<(nav|aside)\b/i.exec(trimmed);
			const tag = (tagMatch?.[1] ?? 'nav').toLowerCase();
			const htmlLines: string[] = [];
			while (i < rawLines.length) {
				const l = rawLines[i] ?? '';
				htmlLines.push(l);
				i++;
				if (l.toLowerCase().includes(`</${tag}>`)) break;
			}
			pushItem('prose', htmlLines);
			continue;
		}

		// Paragraph: stop cleanly before any structural block, generated marker, HTML nav/aside, or GFM table!
		const paraLines: string[] = [];
		while (i < rawLines.length) {
			if (isParagraphBoundary(rawLines, i)) break;
			paraLines.push(rawLines[i] ?? '');
			i++;
		}
		if (paraLines.length > 0) {
			pushItem('prose', paraLines);
		}
	}

	return {
		items,
		...(options?.exclusions ? { exclusions: options.exclusions } : {}),
	};
}

function textBlockKindToCoverageKind(
	block: TextBlock,
	trustSourceImage = true,
): CoverageRegion['kind'] {
	if (trustSourceImage && block.sourceImage) {
		return block.sourceImage.kind;
	}
	switch (block.kind) {
		case 'heading':
			return 'heading';
		case 'code':
			return 'code';
		case 'table':
			return 'table';
		case 'paragraph':
			if (isRasterizedEquationMarkdown(block.text)) {
				return 'equation';
			}
			if (figureAssetPathFromMarkdown(block.text) || isBookCoverMarkdown(block.text)) {
				return 'figure';
			}
			return 'prose';
	}
}

/**
 * Build a transformation `CheckpointInput` from persisted `pages/page-NNNN.md` files in a workspace.
 * Uses 1-based `#block-N` locators matching `src/coverage/provenance.ts`.
 */
export function transformationInputFromWorkspace(
	bookDir: string,
	selectedPages: readonly number[],
): CheckpointInput {
	const items: CheckpointOutputItem[] = [];
	let globalOrder = 0;
	let pendingLeadingRule = false;

	for (const page of [...selectedPages].sort((a, b) => a - b)) {
		const doc = readPageFile(bookDir, page);
		for (let idx = 0; idx < doc.blocks.length; idx++) {
			const block = doc.blocks[idx];
			if (!block) continue;
			if (/^(?:---+|\*\*\*+|___+)$/.test(block.text.trim())) {
				pendingLeadingRule = true;
				continue;
			}
			const leadingRule = /^(?:---+|\*\*\*+|___+)[ \t]*\r?\n(?:[ \t]*\r?\n)+/.exec(block.text);
			const transformedText = leadingRule ? block.text.slice(leadingRule[0].length) : block.text;
			const sourceImageAssetPath = block.sourceImage
				? parseMarkdownImage(transformedText.trim())?.source
				: undefined;
			const figureRelPath =
				sourceImageAssetPath ??
				figureAssetPathFromMarkdown(block.text) ??
				(isBookCoverMarkdown(block.text) ? BOOK_COVER_ASSET_PATH : undefined);
			let asset: OutputAssetEvidence | undefined;
			if (figureRelPath) {
				const fullPath = join(bookDir, 'pages', figureRelPath);
				const present = existsSync(fullPath);
				const assetSha256 = present ? fingerprint(readFileSync(fullPath)) : undefined;
				const sourceImageMetadataTrusted =
					!block.sourceImage ||
					(assetSha256 !== undefined && block.sourceImage.assetSha256 === assetSha256);
				const svgContent =
					present && figureRelPath.toLowerCase().endsWith('.svg')
						? readFileSync(fullPath, 'utf8')
						: undefined;
				asset = {
					src: figureRelPath,
					present,
					...(assetSha256 ? { sha256: assetSha256 } : {}),
					...(svgContent !== undefined ? { svgContent } : {}),
					...(block.sourceImage
						? {
								fallbackMetadataStale: !sourceImageMetadataTrusted,
								...(sourceImageMetadataTrusted
									? {
											sourceKind: block.sourceImage.kind,
											fallbackReason: block.sourceImage.reason,
											...(block.sourceImage.regionIds
												? { fallbackRegionIds: [...block.sourceImage.regionIds] }
												: {}),
										}
									: {}),
							}
						: {}),
				};
			}
			const sourceImageMetadataTrusted =
				!block.sourceImage ||
				(asset?.sha256 !== undefined && block.sourceImage.assetSha256 === asset.sha256);
			const kind = textBlockKindToCoverageKind(block, sourceImageMetadataTrusted);
			const generatedRole = detectGeneratedRole(transformedText);
			const isPlaceholder =
				block.bbox.x === MARKDOWN_PLACEHOLDER_BBOX.x &&
				block.bbox.y === MARKDOWN_PLACEHOLDER_BBOX.y &&
				block.bbox.width === MARKDOWN_PLACEHOLDER_BBOX.width &&
				block.bbox.height === MARKDOWN_PLACEHOLDER_BBOX.height;

			items.push({
				location: `pages/page-${String(page).padStart(4, '0')}.md#block-${idx + 1}`,
				page,
				order: globalOrder++,
				kind,
				...(!isPlaceholder && isValidMeasuredBBox(block.bbox)
					? { bbox: block.bbox, bboxMeasured: true }
					: { bboxMeasured: false }),
				lines: transformedText.split('\n'),
				text: transformedText,
				...(leadingRule || pendingLeadingRule ? { hasLeadingRule: true } : {}),
				perPageWorkspace: true,
				...(idx === 0 && doc.frontmatter.continuesFromPrev ? { continuesFromPrev: true } : {}),
				...(idx === doc.blocks.length - 1 && doc.frontmatter.continuesToNext
					? { continuesToNext: true }
					: {}),
				...(idx === 0 && doc.frontmatter.codeContinuesFromPrev
					? { codeContinuesFromPrev: true }
					: {}),
				...(idx === doc.blocks.length - 1 && doc.frontmatter.codeContinuesToNext
					? { codeContinuesToNext: true }
					: {}),
				...(asset ? { asset } : {}),
				...(generatedRole ? { generatedRole } : {}),
				...(block.kind === 'heading' ? { headingLevel: block.headingLevel ?? 1 } : {}),
			});
			pendingLeadingRule = false;
		}
	}

	return { items };
}

/**
 * Convert a `CheckpointReconciliationResult` into schema-validated `CoveragePage` records
 * (symmetrizing cross-page `continues-from` / `caption-for` links and contributor digests)
 * and persist them atomically via `writeCoveragePages`.
 */
type PersistReconciliationPagesOptions = {
	bookDir: string;
	manifest: CoverageManifest;
	result: CheckpointReconciliationResult;
	printedLabels?: Record<number, string>;
	pageContentDigests?: ReadonlyMap<number, string>;
	priorPages?: readonly CoveragePage[];
};

function cloneReconciledRegions(
	selectedPages: readonly number[],
	regions: readonly ReconciledRegion[],
): {
	regionsByPage: Map<number, ReconciledRegion[]>;
	clonedRegionById: Map<string, ReconciledRegion>;
} {
	const regionsByPage = new Map<number, ReconciledRegion[]>();
	const clonedRegionById = new Map<string, ReconciledRegion>();
	for (const page of selectedPages) regionsByPage.set(page, []);
	for (const region of regions) {
		const cloned: ReconciledRegion = {
			...region,
			relationships: region.relationships.map(relationship => ({ ...relationship })),
			outputs: region.outputs.map(output => ({ ...output })),
			observations: region.observations.map(observation => ({ ...observation })),
			findings: [...region.findings],
		};
		clonedRegionById.set(cloned.id, cloned);
		const list = regionsByPage.get(cloned.page);
		if (list) list.push(cloned);
	}
	return { regionsByPage, clonedRegionById };
}

function inverseRelationFor(relation: string): string | undefined {
	if (relation === 'continues-to') return 'continues-from';
	if (relation === 'has-caption') return 'caption-for';
	return undefined;
}

function symmetrizeCrossPageRelationships(
	clonedRegionById: ReadonlyMap<string, ReconciledRegion>,
): void {
	for (const region of clonedRegionById.values()) {
		for (const relationship of region.relationships) {
			const inverseRelation = inverseRelationFor(relationship.relation);
			if (!inverseRelation) continue;
			const target = clonedRegionById.get(relationship.regionId);
			if (!target) continue;
			const exists = target.relationships.some(
				candidate =>
					candidate.relation === inverseRelation &&
					candidate.page === region.page &&
					candidate.regionId === region.id,
			);
			if (exists) continue;
			target.relationships.push({
				relation: inverseRelation,
				page: region.page,
				regionId: region.id,
			});
		}
	}
}

function contentDigestsForPages(options: PersistReconciliationPagesOptions): Map<number, string> {
	const digests = new Map<number, string>();
	for (const page of options.manifest.selectedPages) {
		const provided = options.pageContentDigests?.get(page);
		digests.set(page, provided ?? computePageContentDigest(options.bookDir, page));
	}
	return digests;
}

function requireInitializedCoverageManifest(bookDir: string): void {
	const manifestFilePath = resolveWorkspacePath(bookDir, 'coverage', 'manifest.json');
	const rawManifest = existsSync(manifestFilePath) ? readFileSync(manifestFilePath, 'utf8') : '';
	if (!rawManifest) {
		throw new Error('Coverage manifest must be initialized before persisting reconciliation pages');
	}
}

function priorPageIndexes(priorPages: readonly CoveragePage[] = []): {
	priorByRegionId: Map<string, CoverageRegion>;
	priorPrintedLabels: Map<number, string>;
} {
	const priorByRegionId = new Map<string, CoverageRegion>();
	const priorPrintedLabels = new Map<number, string>();
	for (const priorPage of priorPages) {
		if (priorPage.printedLabel) priorPrintedLabels.set(priorPage.page, priorPage.printedLabel);
		for (const region of priorPage.regions) priorByRegionId.set(region.id, region);
	}
	return { priorByRegionId, priorPrintedLabels };
}

function outputFindingsByPage(
	selectedPages: readonly number[],
	findings: CoveragePage['outputFindings'],
): Map<number, CoveragePage['outputFindings']> {
	const selectedSet = new Set(selectedPages);
	const findingsByPage = new Map<number, CoveragePage['outputFindings']>();
	for (const page of selectedPages) findingsByPage.set(page, []);
	const fallbackPage = selectedPages[0] ?? 1;
	for (const finding of findings) {
		const targetPage =
			finding.candidatePage !== undefined && selectedSet.has(finding.candidatePage)
				? finding.candidatePage
				: fallbackPage;
		const bucket = findingsByPage.get(targetPage);
		if (bucket) bucket.push(finding);
	}
	return findingsByPage;
}

function contributorPagesFor(
	page: number,
	pageRegions: readonly ReconciledRegion[],
	digests: ReadonlyMap<number, string>,
): Set<number> {
	const contributorPages = new Set<number>([page]);
	for (const region of pageRegions) {
		for (const relationship of region.relationships) {
			if (digests.has(relationship.page)) contributorPages.add(relationship.page);
		}
	}
	return contributorPages;
}

function coverageRegionsForPage(
	pageRegions: readonly ReconciledRegion[],
	contributorPages: ReadonlySet<number>,
	priorByRegionId: ReadonlyMap<string, CoverageRegion>,
): CoverageRegion[] {
	return pageRegions.map((region, index) => {
		const prior = priorByRegionId.get(region.id);
		const observations = [...(prior?.observations ?? []), ...region.observations].filter(
			(observation, observationIndex, all) =>
				all.findIndex(
					other =>
						other.source === observation.source &&
						other.version === observation.version &&
						other.bbox.x === observation.bbox.x &&
						other.bbox.y === observation.bbox.y &&
						other.bbox.width === observation.bbox.width &&
						other.bbox.height === observation.bbox.height &&
						other.text === observation.text,
				) === observationIndex,
		);
		return {
			id: region.id,
			bbox: region.bbox,
			order: index,
			kind: region.kind,
			relationships: region.relationships.filter(relationship =>
				contributorPages.has(relationship.page),
			),
			outputs: region.outputs,
			observations,
			recovery: prior?.recovery.slice(0, 3) ?? [],
			disposition: persistedPriorDisposition(region, prior),
		};
	});
}

export function reconciliationPagesFromResult(
	options: PersistReconciliationPagesOptions,
): CoveragePage[] {
	const { regionsByPage, clonedRegionById } = cloneReconciledRegions(
		options.manifest.selectedPages,
		options.result.regions,
	);

	// Symmetrize cross-page links so downstream pages carry inverse links and contributor fingerprints!
	symmetrizeCrossPageRelationships(clonedRegionById);

	const digests = contentDigestsForPages(options);
	requireInitializedCoverageManifest(options.bookDir);

	const computedManifestSha = manifestFingerprint(options.manifest);
	const { priorByRegionId, priorPrintedLabels } = priorPageIndexes(options.priorPages);

	const outputFindingsBySelectedPage = outputFindingsByPage(
		options.manifest.selectedPages,
		options.result.outputFindings,
	);

	const written: CoveragePage[] = [];
	for (const page of options.manifest.selectedPages) {
		const pageRegions = regionsByPage.get(page) ?? [];
		const contributorPages = contributorPagesFor(page, pageRegions, digests);

		const contributors = [...contributorPages]
			.sort((a, b) => a - b)
			.map(p => ({
				page: p,
				contentSha256: digests.get(p) ?? '0'.repeat(64),
			}));

		const regions = coverageRegionsForPage(pageRegions, contributorPages, priorByRegionId);

		const printedLabel = options.printedLabels?.[page] ?? priorPrintedLabels.get(page);
		const record: CoveragePage = {
			version: 1,
			manifestSha256: computedManifestSha,
			page,
			...(printedLabel ? { printedLabel } : {}),
			checkpoint: options.result.checkpoint,
			contributors,
			regions,
			outputFindings: outputFindingsBySelectedPage.get(page) ?? [],
		};

		written.push(record);
	}
	return written;
}

export function persistReconciliationPages(
	options: PersistReconciliationPagesOptions,
): CoveragePage[] {
	const written = reconciliationPagesFromResult(options);
	return writeCoveragePages(options.bookDir, options.manifest, written);
}

function persistedPriorDisposition(
	region: ReconciledRegion,
	prior: CoverageRegion | undefined,
): ReconciledRegion['disposition'] {
	if (prior?.disposition.state === 'user-modified') {
		return prior.disposition;
	}
	return region.disposition;
}
