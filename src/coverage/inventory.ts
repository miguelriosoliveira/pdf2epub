import { readFileSync } from 'node:fs';
import type { NormalizedBBox } from '../types/domain.ts';
import type { CoverageRegion } from './model.ts';
import {
	inspectParsedPdfPage,
	type NativeStroke,
	type NativeTextRun,
	openPdfDocument,
	type ParsedPdfDocument,
	type RawPdfPage,
} from './pdf-inspect.ts';
import {
	analyzeGrayscaleSurface,
	boundGrayscaleSurface,
	type GrayscaleSurface,
	type PixelMark,
} from './pixel-analysis.ts';
import { fingerprint } from './store.ts';

export const INVENTORY_VERSION = '1.0.0';
export const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type InventoryMark = PixelMark;

export type InventoryLine = {
	bbox: NormalizedBBox;
	/** Visible native text when directly present in the PDF; omitted on pure pixel scans. */
	nativeText?: string;
	leadingSpaces?: number;
	fontSize?: number;
};

export type InventoryTableCell = {
	row: number;
	col: number;
	bbox: NormalizedBBox;
	nativeText: string;
	empty: boolean;
};

export type InventoryTableDetail = {
	rows: number;
	columns: number;
	cells: InventoryTableCell[];
};

export type InventoryColumn = {
	index: number;
	xStart: number;
	xEnd: number;
	yStart: number;
	yEnd: number;
};

export type InventoryRelationship = {
	relation: 'precedes' | 'footnote' | 'caption' | 'continues';
	targetPage: number;
	targetRegionId: string;
};

export type InventoryRegion = {
	id: string;
	page: number;
	order: number;
	column: number;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	source: 'native' | 'pixel' | 'mixed';
	/** Small or uncertain visual regions preserved for downstream verification. */
	ambiguous: boolean;
	lines: InventoryLine[];
	marks: InventoryMark[];
	table?: InventoryTableDetail;
	relationships: InventoryRelationship[];
};

export type InventoryPage =
	| {
			page: number;
			status: 'ok';
			widthPt: number;
			heightPt: number;
			rotation: 0 | 90 | 180 | 270;
			skewDeg: number;
			invisibleTextSuppressed: number;
			columns: InventoryColumn[];
			readingPaths: string[][];
			regions: InventoryRegion[];
			bufferBytes: number;
	  }
	| {
			page: number;
			status: 'error';
			error: string;
			regions: [];
			columns: [];
			readingPaths: [];
			bufferBytes: 0;
	  };

export type InventoryDocument = {
	version: string;
	pdfSha256: string;
	totalPages: number;
	selectedPages: number[];
	maxBufferBytes: number;
	peakBufferBytes: number;
	pages: InventoryPage[];
};

export type PageRasterizer = (
	page: number,
) => Promise<GrayscaleSurface | null> | GrayscaleSurface | null;

export type InventoryOptions = {
	pages?: readonly number[] | 'all';
	maxBufferBytes?: number;
	/** Optional external rasterizer (e.g. macOS PDFKit / pdftoppm) for complex raster PDFs. */
	rasterizer?: PageRasterizer;
};

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function makeClampedBBox(x: number, y: number, width: number, height: number): NormalizedBBox {
	const cx = clamp01(x);
	const cy = clamp01(y);
	const maxW = Math.max(1e-6, 1 - cx);
	const maxH = Math.max(1e-6, 1 - cy);
	return {
		x: cx,
		y: cy,
		width: Math.min(maxW, Math.max(1e-6, width)),
		height: Math.min(maxH, Math.max(1e-6, height)),
	};
}

export function bboxIoU(a: NormalizedBBox, b: NormalizedBBox): number {
	const x0 = Math.max(a.x, b.x);
	const y0 = Math.max(a.y, b.y);
	const x1 = Math.min(a.x + a.width, b.x + b.width);
	const y1 = Math.min(a.y + a.height, b.y + b.height);
	if (x1 <= x0 || y1 <= y0) return 0;
	const inter = (x1 - x0) * (y1 - y0);
	const union = a.width * a.height + b.width * b.height - inter;
	return union > 0 ? inter / union : 0;
}

function unionBBox(boxes: readonly NormalizedBBox[]): NormalizedBBox {
	let minX = 1;
	let minY = 1;
	let maxX = 0;
	let maxY = 0;
	for (const b of boxes) {
		if (b.x < minX) minX = b.x;
		if (b.y < minY) minY = b.y;
		if (b.x + b.width > maxX) maxX = b.x + b.width;
		if (b.y + b.height > maxY) maxY = b.y + b.height;
	}
	return makeClampedBBox(minX, minY, maxX - minX, maxY - minY);
}

function pointInsideBox(x: number, y: number, box: NormalizedBBox, margin = 0.005): boolean {
	return (
		x >= box.x - margin &&
		x <= box.x + box.width + margin &&
		y >= box.y - margin &&
		y <= box.y + box.height + margin
	);
}

function boxCenter(b: NormalizedBBox): { x: number; y: number } {
	return { x: b.x + b.width * 0.5, y: b.y + b.height * 0.5 };
}

function padBox(b: NormalizedBBox, padX: number, padY: number): NormalizedBBox {
	const x0 = clamp01(b.x - padX);
	const y0 = clamp01(b.y - padY);
	const x1 = clamp01(b.x + b.width + padX);
	const y1 = clamp01(b.y + b.height + padY);
	return makeClampedBBox(x0, y0, x1 - x0, y1 - y0);
}

function deduplicateSorted(values: number[], tol: number): number[] {
	const sorted = [...values].sort((a, b) => a - b);
	const out: number[] = [];
	for (const v of sorted) {
		const prev = out[out.length - 1];
		if (prev === undefined || v - prev > tol) out.push(v);
	}
	return out;
}

type DraftRegion = Omit<InventoryRegion, 'id' | 'order' | 'column' | 'relationships'>;

function detectNativeTables(
	raw: RawPdfPage,
	usedTextIndices: Set<number>,
	usedStrokeIndices: Set<number>,
): DraftRegion[] {
	const tables: DraftRegion[] = [];
	const padX = 1 / raw.widthPt;
	const padY = 1 / raw.heightPt;

	for (const rect of raw.rectangles) {
		if (!rect.stroked) continue;
		if (rect.pointBBox.width < 40 || rect.pointBBox.height < 24) continue;

		const rx0 = rect.pointBBox.x;
		const ry0 = rect.pointBBox.y;
		const rx1 = rx0 + rect.pointBBox.width;
		const ry1 = ry0 + rect.pointBBox.height;

		const hYs: number[] = [ry0, ry1];
		const vXs: number[] = [rx0, rx1];
		const internalStrokes: number[] = [];

		raw.strokes.forEach((stroke, idx) => {
			if (usedStrokeIndices.has(idx)) return;
			const minX = Math.min(stroke.x1, stroke.x2);
			const maxX = Math.max(stroke.x1, stroke.x2);
			const minY = Math.min(stroke.y1, stroke.y2);
			const maxY = Math.max(stroke.y1, stroke.y2);
			if (
				stroke.orientation === 'horizontal' &&
				minY > ry0 + 2 &&
				maxY < ry1 - 2 &&
				minX <= rx0 + 3 &&
				maxX >= rx1 - 3
			) {
				hYs.push((stroke.y1 + stroke.y2) * 0.5);
				internalStrokes.push(idx);
			} else if (
				stroke.orientation === 'vertical' &&
				minX > rx0 + 2 &&
				maxX < rx1 - 2 &&
				minY <= ry0 + 3 &&
				maxY >= ry1 - 3
			) {
				vXs.push((stroke.x1 + stroke.x2) * 0.5);
				internalStrokes.push(idx);
			}
		});

		const rowEdges = deduplicateSorted(hYs, 3);
		const colEdges = deduplicateSorted(vXs, 3);
		if (rowEdges.length < 3 || colEdges.length < 3) continue;

		for (const idx of internalStrokes) usedStrokeIndices.add(idx);

		const cellTexts: { idx: number; run: NativeTextRun }[] = [];
		raw.visibleTexts.forEach((run, idx) => {
			if (usedTextIndices.has(idx)) return;
			const c = boxCenter(run.bbox);
			if (pointInsideBox(c.x, c.y, rect.bbox, 0.002)) {
				cellTexts.push({ idx, run });
				usedTextIndices.add(idx);
			}
		});

		const rows = rowEdges.length - 1;
		const columns = colEdges.length - 1;
		const cells: InventoryTableCell[] = [];
		const lines: InventoryLine[] = [];

		for (let r = 0; r < rows; r++) {
			const cy0 = rowEdges[r] ?? 0;
			const cy1 = rowEdges[r + 1] ?? 0;
			const rowTexts: string[] = [];
			const rowBoxes: NormalizedBBox[] = [];

			for (let c = 0; c < columns; c++) {
				const cx0 = colEdges[c] ?? 0;
				const cx1 = colEdges[c + 1] ?? 0;
				const cellBBox = makeClampedBBox(
					cx0 / raw.widthPt,
					cy0 / raw.heightPt,
					(cx1 - cx0) / raw.widthPt,
					(cy1 - cy0) / raw.heightPt,
				);
				const inside = cellTexts
					.filter(({ run }) => {
						const center = boxCenter(run.bbox);
						return pointInsideBox(center.x, center.y, cellBBox, 0.001);
					})
					.sort(
						(a, b) =>
							a.run.pointBBox.y - b.run.pointBBox.y || a.run.pointBBox.x - b.run.pointBBox.x,
					);
				const joined = inside
					.map(item => item.run.text.trim())
					.join(' ')
					.trim();
				cells.push({
					row: r,
					col: c,
					bbox: cellBBox,
					nativeText: joined,
					empty: joined.length === 0,
				});
				rowTexts.push(joined);
				rowBoxes.push(cellBBox);
			}

			lines.push({
				bbox: unionBBox(rowBoxes),
				nativeText: rowTexts.join('|'),
			});
		}

		const marks: InventoryMark[] = [];
		raw.strokes.forEach((stroke, idx) => {
			if (usedStrokeIndices.has(idx) || stroke.orientation !== 'horizontal') return;
			const c = boxCenter(stroke.bbox);
			if (!pointInsideBox(c.x, c.y, rect.bbox, 0.001)) return;
			const lenPt = Math.abs(stroke.x2 - stroke.x1);
			if (lenPt < rect.pointBBox.width * 0.5) {
				usedStrokeIndices.add(idx);
				const sy = (stroke.y1 + stroke.y2) * 0.5;
				const sx0 = Math.min(stroke.x1, stroke.x2);
				const sx1 = Math.max(stroke.x1, stroke.x2);
				marks.push({
					kind: 'underline',
					bbox: makeClampedBBox(
						(sx0 - 1) / raw.widthPt,
						(sy - 1) / raw.heightPt,
						(sx1 - sx0 + 2) / raw.widthPt,
						2 / raw.heightPt,
					),
				});
			}
		});

		tables.push({
			page: raw.page,
			kind: 'table',
			bbox: padBox(rect.bbox, padX, padY),
			source: 'native',
			ambiguous: false,
			lines,
			marks,
			table: { rows, columns, cells },
		});
	}

	return tables;
}

type PhysicalNativeLine = {
	text: string;
	bbox: NormalizedBBox;
	pointBBox: { x: number; y: number; width: number; height: number };
	fontSize: number;
	isMonospace: boolean;
	leadingSpaces: number;
	baselineY: number;
};

/**
 * Merge consecutive native text runs that sit on the same baseline with a small
 * horizontal gap (e.g. kerning or bold/italic spans) into physical lines.
 */
function mergeNativeRunsToPhysicalLines(runs: readonly NativeTextRun[]): PhysicalNativeLine[] {
	const sorted = [...runs].sort(
		(a, b) => a.pointBBox.x - b.pointBBox.x || a.baselineY - b.baselineY,
	);
	type RunGroup = {
		runs: NativeTextRun[];
		minX: number;
		maxX: number;
		baselineSum: number;
		maxFont: number;
	};
	const grouped: RunGroup[] = [];

	const compatible = (
		a: { minX: number; maxX: number; baseline: number; font: number },
		b: { minX: number; maxX: number; baseline: number; font: number },
	): boolean => {
		const maxFont = Math.max(a.font, b.font);
		if (Math.abs(a.baseline - b.baseline) > maxFont * 0.35) return false;
		const gapX = Math.max(b.minX - a.maxX, a.minX - b.maxX);
		return gapX <= maxFont * 1.8;
	};

	for (const run of sorted) {
		const rMinX = run.pointBBox.x;
		const rMaxX = rMinX + run.pointBBox.width;
		const target = grouped.find(g =>
			compatible(
				{
					minX: g.minX,
					maxX: g.maxX,
					baseline: g.baselineSum / g.runs.length,
					font: g.maxFont,
				},
				{ minX: rMinX, maxX: rMaxX, baseline: run.baselineY, font: run.fontSize },
			),
		);
		if (target) {
			target.runs.push(run);
			target.minX = Math.min(target.minX, rMinX);
			target.maxX = Math.max(target.maxX, rMaxX);
			target.baselineSum += run.baselineY;
			target.maxFont = Math.max(target.maxFont, run.fontSize);
		} else {
			grouped.push({
				runs: [run],
				minX: rMinX,
				maxX: rMaxX,
				baselineSum: run.baselineY,
				maxFont: run.fontSize,
			});
		}
	}

	let merged = true;
	while (merged) {
		merged = false;
		for (let i = 0; i < grouped.length && !merged; i++) {
			for (let j = i + 1; j < grouped.length && !merged; j++) {
				const a = grouped[i];
				const b = grouped[j];
				if (
					a &&
					b &&
					compatible(
						{
							minX: a.minX,
							maxX: a.maxX,
							baseline: a.baselineSum / a.runs.length,
							font: a.maxFont,
						},
						{
							minX: b.minX,
							maxX: b.maxX,
							baseline: b.baselineSum / b.runs.length,
							font: b.maxFont,
						},
					)
				) {
					a.runs.push(...b.runs);
					a.minX = Math.min(a.minX, b.minX);
					a.maxX = Math.max(a.maxX, b.maxX);
					a.baselineSum += b.baselineSum;
					a.maxFont = Math.max(a.maxFont, b.maxFont);
					grouped.splice(j, 1);
					merged = true;
				}
			}
		}
	}

	return grouped.map(group => {
		const lineRuns = [...group.runs].sort((a, b) => a.pointBBox.x - b.pointBBox.x);
		const first = lineRuns[0];
		if (!first) {
			throw new Error('Unexpected empty native line group');
		}
		let text = first.text;
		for (let i = 1; i < lineRuns.length; i++) {
			const prev = lineRuns[i - 1];
			const cur = lineRuns[i];
			if (!prev || !cur) continue;
			const gapX = cur.pointBBox.x - (prev.pointBBox.x + prev.pointBBox.width);
			const needsSpace =
				gapX > Math.min(prev.fontSize, cur.fontSize) * 0.2 &&
				!text.endsWith(' ') &&
				!cur.text.startsWith(' ');
			text += (needsSpace ? ' ' : '') + cur.text;
		}
		const minX = Math.min(...lineRuns.map(r => r.pointBBox.x));
		const minY = Math.min(...lineRuns.map(r => r.pointBBox.y));
		const maxX = Math.max(...lineRuns.map(r => r.pointBBox.x + r.pointBBox.width));
		const maxY = Math.max(...lineRuns.map(r => r.pointBBox.y + r.pointBBox.height));
		return {
			text,
			bbox: unionBBox(lineRuns.map(r => r.bbox)),
			pointBBox: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
			fontSize: Math.max(...lineRuns.map(r => r.fontSize)),
			isMonospace: lineRuns.every(r => r.isMonospace),
			leadingSpaces: first.leadingSpaces,
			baselineY: group.baselineSum / lineRuns.length,
		};
	});
}

function classifyTextCluster(
	lines: readonly PhysicalNativeLine[],
	bodyFontSize: number,
	pageHasMultipleSizes: boolean,
	pageWidthPt: number,
	hasRuleAbove: boolean,
): { kind: CoverageRegion['kind']; ambiguous: boolean } {
	const trimmed = lines.map(l => l.text.trim()).filter(Boolean);
	const first = trimmed[0] ?? '';
	const maxFont = Math.max(...lines.map(l => l.fontSize));
	const allMono = lines.every(l => l.isMonospace);
	const hasIndentation = lines.some(l => l.leadingSpaces >= 2);

	if (hasRuleAbove) return { kind: 'footnote', ambiguous: false };

	if (/^(?:Figure|Fig\.|Table|Listing|Diagram|Chart)\s+\d+[.:]?\s*/i.test(first)) {
		return { kind: 'caption', ambiguous: false };
	}

	// Evaluate isolated equations BEFORE generic code punctuation so math like
	// "f(x) = g(x)" or "v = d / t" in monospace is not misclassified as code.
	const minX = Math.min(...lines.map(r => r.pointBBox.x));
	const maxX = Math.max(...lines.map(r => r.pointBBox.x + r.pointBBox.width));
	const centerRatio = ((minX + maxX) * 0.5) / pageWidthPt;
	const isCentered = Math.abs(centerRatio - 0.5) <= 0.15;
	const startsWithCodeKeyword =
		/^(?:def |class |return\b|for |while |if |elif |else:|import |from |function |const |let |var |public |private |int |void )/.test(
			first,
		);
	if (
		trimmed.length === 1 &&
		!hasIndentation &&
		!startsWithCodeKeyword &&
		/[=<>≤≥≈∑∫√±×÷]/.test(first) &&
		first.length <= 48 &&
		!/[.!?;]$/.test(first) &&
		(isCentered || /[+\-*/^_]/.test(first))
	) {
		return { kind: 'equation', ambiguous: false };
	}

	const codePattern =
		/^(?:def |class |return\b|for |while |if |elif |else:|import |from |function |const |let |var |public |private |int |void )|[{}();]$/;
	const looksLikeCode =
		allMono &&
		(hasIndentation ||
			trimmed.some(line => codePattern.test(line)) ||
			(trimmed.length > 1 && trimmed.some(line => /:=|==|!=|\+=|-=|=>/.test(line))));
	if (looksLikeCode) {
		return { kind: 'code', ambiguous: false };
	}

	// Heading: noticeably larger than the body font baseline (or standalone display-size
	// single line on a page with no smaller body text).
	const isStandaloneDisplay =
		!pageHasMultipleSizes &&
		lines.length === 1 &&
		maxFont >= 14.5 &&
		first.split(/\s+/).length <= 8;
	const isLargerThanBody = pageHasMultipleSizes && maxFont >= bodyFontSize * 1.25;
	if (
		trimmed.length === 1 &&
		(isLargerThanBody || isStandaloneDisplay) &&
		first.length <= 90 &&
		!/[.!?]$/.test(first)
	) {
		return { kind: 'heading', ambiguous: false };
	}

	const isSmallIsolated = trimmed.length === 1 && first.split(/\s+/).length <= 2;
	return { kind: 'prose', ambiguous: isSmallIsolated };
}

function groupNativeTextRegions(
	raw: RawPdfPage,
	usedTextIndices: Set<number>,
	usedStrokeIndices: Set<number>,
	documentBodyFontSize: number | undefined,
): DraftRegion[] {
	const availableRuns = raw.visibleTexts.filter((_, idx) => !usedTextIndices.has(idx));
	if (availableRuns.length === 0) return [];

	const physicalLines = mergeNativeRunsToPhysicalLines(availableRuns);
	const sortedSizes = physicalLines.map(l => l.fontSize).sort((a, b) => a - b);
	const pageMedianSize = sortedSizes[Math.floor((sortedSizes.length - 1) / 2)] ?? 10;
	const bodyFontSize = documentBodyFontSize ?? pageMedianSize;
	const pageHasMultipleSizes =
		documentBodyFontSize !== undefined
			? physicalLines.some(l => l.fontSize >= documentBodyFontSize * 1.25)
			: (sortedSizes[sortedSizes.length - 1] ?? pageMedianSize) >=
				(sortedSizes[0] ?? pageMedianSize) * 1.2;

	const rules: { idx: number; stroke: NativeStroke; bbox: NormalizedBBox }[] = [];
	raw.strokes.forEach((stroke, idx) => {
		if (usedStrokeIndices.has(idx) || stroke.orientation !== 'horizontal') return;
		const lenPt = Math.abs(stroke.x2 - stroke.x1);
		if (lenPt < 20) return;
		const sy = (stroke.y1 + stroke.y2) * 0.5;
		const sx0 = Math.min(stroke.x1, stroke.x2);
		const sx1 = Math.max(stroke.x1, stroke.x2);
		rules.push({
			idx,
			stroke,
			bbox: makeClampedBBox(
				(sx0 - 1) / raw.widthPt,
				(sy - 1) / raw.heightPt,
				(sx1 - sx0 + 2) / raw.widthPt,
				2 / raw.heightPt,
			),
		});
	});

	const sorted = [...physicalLines].sort(
		(a, b) => a.pointBBox.y - b.pointBBox.y || a.pointBBox.x - b.pointBBox.x,
	);

	type TextCluster = {
		lines: PhysicalNativeLine[];
		minX: number;
		maxX: number;
		minY: number;
		maxY: number;
		maxFont: number;
	};
	const clusters: TextCluster[] = [];

	for (const line of sorted) {
		const rx0 = line.pointBBox.x;
		const rx1 = rx0 + line.pointBBox.width;
		const ry0 = line.pointBBox.y;
		const ry1 = ry0 + line.pointBBox.height;

		const candidate = clusters.find(cluster => {
			if (Math.abs(cluster.maxFont - line.fontSize) > 2) return false;
			const dy = ry0 - cluster.maxY;
			const maxLineGap = Math.max(line.fontSize * 0.9, 9);
			if (dy < -line.fontSize * 0.4 || dy > maxLineGap) return false;
			const horizontalOverlap = Math.min(cluster.maxX, rx1) - Math.max(cluster.minX, rx0);
			const leftAligned = Math.abs(cluster.minX - rx0) <= line.fontSize * 3;
			if (horizontalOverlap <= 0 && !leftAligned) return false;
			const separatedByRule = rules.some(rule => {
				const ry = (rule.stroke.y1 + rule.stroke.y2) * 0.5;
				return ry >= cluster.maxY - 2 && ry <= ry0 + 2;
			});
			return !separatedByRule;
		});

		if (candidate) {
			candidate.lines.push(line);
			if (rx0 < candidate.minX) candidate.minX = rx0;
			if (rx1 > candidate.maxX) candidate.maxX = rx1;
			if (ry0 < candidate.minY) candidate.minY = ry0;
			if (ry1 > candidate.maxY) candidate.maxY = ry1;
			if (line.fontSize > candidate.maxFont) candidate.maxFont = line.fontSize;
		} else {
			clusters.push({
				lines: [line],
				minX: rx0,
				maxX: rx1,
				minY: ry0,
				maxY: ry1,
				maxFont: line.fontSize,
			});
		}
	}

	const padX = 1 / raw.widthPt;
	const padY = 1 / raw.heightPt;

	return clusters.map(cluster => {
		const clusterLines = [...cluster.lines].sort(
			(a, b) => a.pointBBox.y - b.pointBBox.y || a.pointBBox.x - b.pointBBox.x,
		);
		const marks: InventoryMark[] = [];
		let box = padBox(unionBBox(clusterLines.map(r => r.bbox)), padX, padY);

		for (const rule of rules) {
			if (usedStrokeIndices.has(rule.idx)) continue;
			const ruleY = (rule.stroke.y1 + rule.stroke.y2) * 0.5;
			const gapAbove = cluster.minY - ruleY;
			const overlapX =
				Math.min(Math.max(rule.stroke.x1, rule.stroke.x2), cluster.maxX) -
				Math.max(Math.min(rule.stroke.x1, rule.stroke.x2), cluster.minX);
			if (gapAbove >= 0 && gapAbove <= Math.max(cluster.maxFont * 2.2, 22) && overlapX > 10) {
				usedStrokeIndices.add(rule.idx);
				marks.push({ kind: 'rule', bbox: rule.bbox });
				box = unionBBox([box, rule.bbox]);
			}
		}

		const { kind, ambiguous } = classifyTextCluster(
			clusterLines,
			bodyFontSize,
			pageHasMultipleSizes,
			raw.widthPt,
			marks.some(m => m.kind === 'rule'),
		);

		return {
			page: raw.page,
			kind,
			bbox: box,
			source: 'native',
			ambiguous,
			lines: clusterLines.map(r => ({
				bbox: r.bbox,
				nativeText: r.text,
				leadingSpaces: r.leadingSpaces,
				fontSize: r.fontSize,
			})),
			marks,
		};
	});
}

/**
 * Partition regions into single-column and multi-column vertical zones so
 * multi-paragraph two-column layouts read column-wise ([L1, L2, R1, R2])
 * rather than row-wise ([L1, R1, L2, R2]), while preserving full-width
 * headers, footnotes, and footers above/below the column zone.
 */
function assignColumnsAndReadingOrder(drafts: readonly DraftRegion[]): {
	columns: InventoryColumn[];
	ordered: (DraftRegion & { column: number; order: number })[];
} {
	if (drafts.length === 0) return { columns: [], ordered: [] };

	const meaningful = drafts.filter(r => r.kind !== 'noise');
	const noise = drafts.filter(r => r.kind === 'noise');
	const sortedY = [...meaningful].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);

	type RowBand = {
		yStart: number;
		yEnd: number;
		cols: { xStart: number; xEnd: number; items: DraftRegion[] }[];
	};
	const rawBands: RowBand[] = [];

	for (const item of sortedY) {
		const y0 = item.bbox.y;
		const y1 = item.bbox.y + item.bbox.height;
		const prev = rawBands[rawBands.length - 1];
		if (prev && y0 < prev.yEnd - 0.005) {
			if (y1 > prev.yEnd) prev.yEnd = y1;
			prev.cols.push({ xStart: item.bbox.x, xEnd: item.bbox.x + item.bbox.width, items: [item] });
		} else {
			rawBands.push({
				yStart: y0,
				yEnd: y1,
				cols: [{ xStart: item.bbox.x, xEnd: item.bbox.x + item.bbox.width, items: [item] }],
			});
		}
	}

	// Merge horizontally adjacent items within each row band into x-columns (gutter >= 4%).
	for (const band of rawBands) {
		const allItems = band.cols
			.flatMap(c => c.items)
			.sort((a, b) => a.bbox.x - b.bbox.x || a.bbox.y - b.bbox.y);
		const mergedCols: { xStart: number; xEnd: number; items: DraftRegion[] }[] = [];
		for (const item of allItems) {
			const ix0 = item.bbox.x;
			const ix1 = item.bbox.x + item.bbox.width;
			const existing = mergedCols.find(c => ix0 <= c.xEnd + 0.04);
			if (existing) {
				existing.items.push(item);
				if (ix1 > existing.xEnd) existing.xEnd = ix1;
			} else {
				mergedCols.push({ xStart: ix0, xEnd: ix1, items: [item] });
			}
		}
		band.cols = mergedCols;
	}

	// Merge consecutive multi-column bands whose columns align vertically into one
	// column zone, so L1/L2 precede R1/R2 even with paragraph gaps between them.
	const zones: RowBand[] = [];
	for (const band of rawBands) {
		const prev = zones[zones.length - 1];
		const canExtendZone =
			prev &&
			prev.cols.length > 1 &&
			band.cols.length === prev.cols.length &&
			band.cols.every((col, idx) => {
				const pCol = prev.cols[idx];
				if (!pCol) return false;
				const overlapX = Math.min(pCol.xEnd, col.xEnd) - Math.max(pCol.xStart, col.xStart);
				return overlapX > 0 || Math.abs(pCol.xStart - col.xStart) <= 0.05;
			});

		if (canExtendZone && prev) {
			prev.yEnd = Math.max(prev.yEnd, band.yEnd);
			band.cols.forEach((col, idx) => {
				const pCol = prev.cols[idx];
				if (!pCol) return;
				pCol.xStart = Math.min(pCol.xStart, col.xStart);
				pCol.xEnd = Math.max(pCol.xEnd, col.xEnd);
				pCol.items.push(...col.items);
			});
		} else {
			zones.push({
				yStart: band.yStart,
				yEnd: band.yEnd,
				cols: band.cols.map(c => ({ ...c, items: [...c.items] })),
			});
		}
	}

	const ordered: (DraftRegion & { column: number; order: number })[] = [];
	const colByIndex = new Map<number, InventoryColumn>();

	for (const zone of zones) {
		for (const [colIdx, col] of zone.cols.entries()) {
			const existing = colByIndex.get(colIdx);
			if (existing) {
				existing.xStart = Math.min(existing.xStart, col.xStart);
				existing.xEnd = Math.max(existing.xEnd, col.xEnd);
				existing.yStart = Math.min(existing.yStart, zone.yStart);
				existing.yEnd = Math.max(existing.yEnd, zone.yEnd);
			} else {
				colByIndex.set(colIdx, {
					index: colIdx,
					xStart: col.xStart,
					xEnd: col.xEnd,
					yStart: zone.yStart,
					yEnd: zone.yEnd,
				});
			}
			col.items.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
			for (const item of col.items) {
				ordered.push({ ...item, column: colIdx, order: ordered.length });
			}
		}
	}

	const sortedNoise = [...noise].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
	for (const item of sortedNoise) {
		ordered.push({ ...item, column: 0, order: ordered.length });
	}

	const columns = [...colByIndex.values()].sort((a, b) => a.index - b.index);
	return { columns, ordered };
}

function makeStableRegionId(
	page: number,
	kind: CoverageRegion['kind'],
	bbox: NormalizedBBox,
	order: number,
): string {
	const key = `${page}:${kind}:${order}:${bbox.x.toFixed(3)}:${bbox.y.toFixed(3)}:${bbox.width.toFixed(3)}:${bbox.height.toFixed(3)}`;
	return `p${page}-${kind}-${fingerprint(key).slice(0, 8)}`;
}

function attachPageRelationships(page: number, regions: InventoryRegion[]): string[][] {
	const meaningful = regions.filter(r => r.kind !== 'noise');
	const footnotes = meaningful.filter(r => r.kind === 'footnote');

	for (const fn of footnotes) {
		const fnText = fn.lines
			.map(l => l.nativeText ?? '')
			.join(' ')
			.trim();
		const marker = fnText.match(/^(\[\d+\]|\d+[.)])/)?.[1];
		if (!marker) continue;
		for (const other of meaningful) {
			if (other.id === fn.id || other.kind === 'footnote') continue;
			const otherText = other.lines.map(l => l.nativeText ?? '').join(' ');
			if (otherText.includes(marker)) {
				other.relationships.push({
					relation: 'footnote',
					targetPage: page,
					targetRegionId: fn.id,
				});
			}
		}
	}

	for (let i = 0; i < meaningful.length; i++) {
		const current = meaningful[i];
		if (current?.kind !== 'caption') continue;
		for (let j = i - 1; j >= 0; j--) {
			const prev = meaningful[j];
			if (prev && (prev.kind === 'figure' || prev.kind === 'table')) {
				prev.relationships.push({
					relation: 'caption',
					targetPage: page,
					targetRegionId: current.id,
				});
				break;
			}
		}
	}

	const primaryPath: string[] = [];
	for (let i = 0; i < meaningful.length; i++) {
		const cur = meaningful[i];
		if (!cur) continue;
		primaryPath.push(cur.id);
		const next = meaningful[i + 1];
		if (next) {
			cur.relationships.push({
				relation: 'precedes',
				targetPage: page,
				targetRegionId: next.id,
			});
		}
	}

	return primaryPath.length > 0 ? [primaryPath] : [];
}

/**
 * Link cross-page relationships between consecutive inspected pages:
 * - Figure/table at the end of page p → leading caption at top of page p+1.
 * - Trailing code region on page p → leading indented/code region on page p+1.
 */
function attachCrossPageRelationships(pages: InventoryPage[]): void {
	for (let i = 0; i < pages.length - 1; i++) {
		const prevPage = pages[i];
		const nextPage = pages[i + 1];
		if (prevPage?.status !== 'ok' || nextPage?.status !== 'ok') continue;
		if (nextPage.page !== prevPage.page + 1) continue;

		const prevMeaningful = prevPage.regions.filter(r => r.kind !== 'noise');
		const nextMeaningful = nextPage.regions.filter(r => r.kind !== 'noise');
		const lastPrev = prevMeaningful[prevMeaningful.length - 1];
		const firstNext = nextMeaningful[0];
		if (!lastPrev || !firstNext) continue;

		if (
			(lastPrev.kind === 'figure' || lastPrev.kind === 'table') &&
			firstNext.kind === 'caption' &&
			!lastPrev.relationships.some(r => r.relation === 'caption')
		) {
			lastPrev.relationships.push({
				relation: 'caption',
				targetPage: nextPage.page,
				targetRegionId: firstNext.id,
			});
		}

		if (lastPrev.kind === 'code' && firstNext.kind === 'code') {
			const startsIndented = (firstNext.lines[0]?.leadingSpaces ?? 0) > 0;
			const nearBottomOrTop =
				lastPrev.bbox.y + lastPrev.bbox.height >= 0.7 || firstNext.bbox.y <= 0.25;
			if (startsIndented || nearBottomOrTop) {
				lastPrev.relationships.push({
					relation: 'continues',
					targetPage: nextPage.page,
					targetRegionId: firstNext.id,
				});
			}
		}
	}
}

async function inspectSinglePage(
	doc: ParsedPdfDocument,
	pageNumber: number,
	maxBufferBytes: number,
	rasterizer: PageRasterizer | undefined,
	documentBodyFontSize: number | undefined,
): Promise<InventoryPage> {
	try {
		const raw = inspectParsedPdfPage(doc, pageNumber, maxBufferBytes);
		const usedTextIndices = new Set<number>();
		const usedStrokeIndices = new Set<number>();

		const nativeTables = detectNativeTables(raw, usedTextIndices, usedStrokeIndices);
		const nativeTextBlocks = groupNativeTextRegions(
			raw,
			usedTextIndices,
			usedStrokeIndices,
			documentBodyFontSize,
		);
		const drafts: DraftRegion[] = [...nativeTables, ...nativeTextBlocks];

		let skewDeg = 0;
		let pageBufferBytes = 0;

		const surfaces: GrayscaleSurface[] = raw.images.map(img => ({
			width: img.width,
			height: img.height,
			pixels: img.pixels,
			placement: img.bbox,
			peakBufferBytes: img.peakBufferBytes,
		}));

		// When an external rasterizer is supplied and the page has no inline decoded
		// raster scans (e.g. compressed JPEG/CCITT scans or mixed vector+raster pages),
		// consult it within the same buffer cap.
		let usedRasterizer = false;
		if (rasterizer && surfaces.length === 0) {
			const rendered = await rasterizer(pageNumber);
			if (rendered) {
				surfaces.push(rendered);
				usedRasterizer = true;
			}
		}

		for (const rawSurface of surfaces) {
			const bounded = boundGrayscaleSurface(rawSurface, maxBufferBytes);
			const retainedSurfaceBytes =
				surfaces.reduce((sum, surface) => sum + surface.pixels.byteLength, 0) -
				rawSurface.pixels.byteLength;
			const allocationBytes =
				retainedSurfaceBytes + (bounded.peakBufferBytes ?? bounded.pixels.byteLength);
			if (allocationBytes > pageBufferBytes) {
				pageBufferBytes = allocationBytes;
			}
			const analyzed = analyzeGrayscaleSurface(bounded);
			if (Math.abs(analyzed.skewDeg) > Math.abs(skewDeg)) {
				skewDeg = analyzed.skewDeg;
			}

			for (const candidate of analyzed.regions) {
				const overlapsNative = drafts.some(
					existing => bboxIoU(existing.bbox, candidate.bbox) >= 0.4,
				);
				if (overlapsNative) continue;
				drafts.push({
					page: pageNumber,
					kind: candidate.kind,
					bbox: candidate.bbox,
					source: 'pixel',
					ambiguous: candidate.ambiguous,
					lines: candidate.lineBoxes.map(bbox => ({ bbox })),
					marks: candidate.marks,
				});
			}
		}

		// Preserve undecoded image XObject placements (e.g. JPEG/CCITT without rasterizer)
		// as ambiguous figure candidates rather than silently dropping them.
		if (!usedRasterizer) {
			for (const img of raw.undecodedImages) {
				const overlapsExisting = drafts.some(existing => bboxIoU(existing.bbox, img.bbox) >= 0.4);
				if (overlapsExisting) continue;
				drafts.push({
					page: pageNumber,
					kind: 'figure',
					bbox: img.bbox,
					source: 'pixel',
					ambiguous: true,
					lines: [],
					marks: [],
				});
			}
		}

		const { columns, ordered } = assignColumnsAndReadingOrder(drafts);
		const regions: InventoryRegion[] = ordered.map(item => ({
			id: makeStableRegionId(pageNumber, item.kind, item.bbox, item.order),
			page: item.page,
			order: item.order,
			column: item.column,
			kind: item.kind,
			bbox: item.bbox,
			source: item.source,
			ambiguous: item.ambiguous,
			lines: item.lines,
			marks: item.marks,
			...(item.table ? { table: item.table } : {}),
			relationships: [],
		}));

		const readingPaths = attachPageRelationships(pageNumber, regions);

		return {
			page: pageNumber,
			status: 'ok',
			widthPt: raw.widthPt,
			heightPt: raw.heightPt,
			rotation: raw.rotation,
			skewDeg,
			invisibleTextSuppressed: raw.invisibleTextCount,
			columns,
			readingPaths,
			regions,
			bufferBytes: pageBufferBytes,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			page: pageNumber,
			status: 'error',
			error: message,
			regions: [],
			columns: [],
			readingPaths: [],
			bufferBytes: 0,
		};
	}
}

/**
 * Build an independent source-page inventory from an already-parsed PDF document
 * handle to avoid re-parsing the PDF buffer when inspecting metadata first.
 */
export async function buildSourceInventoryFromDocument(
	doc: ParsedPdfDocument,
	pdfSha256: string,
	options: InventoryOptions = {},
): Promise<InventoryDocument> {
	const totalPages = doc.pages.length;
	const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

	const selectedPages =
		options.pages === undefined || options.pages === 'all'
			? Array.from({ length: totalPages }, (_, idx) => idx + 1)
			: [...new Set(options.pages)].sort((a, b) => a - b);

	const pages: InventoryPage[] = [];
	let peakBufferBytes = 0;

	// Process one page at a time so at most one page render buffer is live.
	for (const pageNumber of selectedPages) {
		const result = await inspectSinglePage(
			doc,
			pageNumber,
			maxBufferBytes,
			options.rasterizer,
			undefined,
		);
		if (result.bufferBytes > peakBufferBytes) peakBufferBytes = result.bufferBytes;
		pages.push(result);
	}

	attachCrossPageRelationships(pages);

	return {
		version: INVENTORY_VERSION,
		pdfSha256,
		totalPages,
		selectedPages,
		maxBufferBytes,
		peakBufferBytes,
		pages,
	};
}

/**
 * Build an independent source-page inventory directly from PDF geometry,
 * visible native objects, and bounded per-page pixel analysis—requiring no OCR
 * output, confidence score, or model weights.
 */
export async function buildSourceInventory(
	pdfInput: string | Buffer,
	options: InventoryOptions = {},
): Promise<InventoryDocument> {
	const pdf = typeof pdfInput === 'string' ? readFileSync(pdfInput) : pdfInput;
	const pdfSha256 = fingerprint(pdf);
	const doc = openPdfDocument(pdf);
	return buildSourceInventoryFromDocument(doc, pdfSha256, options);
}

export type ReferenceAnnotation = {
	id: string;
	page: number;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
};

export type InventoryComparison = {
	matched: { referenceId: string; regionId: string; kind: CoverageRegion['kind']; iou: number }[];
	missed: ReferenceAnnotation[];
	extra: InventoryRegion[];
	missedByKind: Partial<Record<CoverageRegion['kind'], number>>;
	extraByKind: Partial<Record<CoverageRegion['kind'], number>>;
};

/**
 * Compare a detected source inventory directly against independent ground-truth
 * annotations, reporting matched, missed, and extra regions by kind.
 */
export function compareInventoryToReference(
	inventory: InventoryDocument,
	annotations: readonly ReferenceAnnotation[],
	minIoU = 0.5,
): InventoryComparison {
	const matched: InventoryComparison['matched'] = [];
	const missed: ReferenceAnnotation[] = [];
	const usedRegionIds = new Set<string>();

	const detected = inventory.pages.flatMap(p => (p.status === 'ok' ? p.regions : []));

	for (const ref of annotations) {
		let bestRegion: InventoryRegion | undefined;
		let bestIoU = 0;
		for (const region of detected) {
			if (region.page !== ref.page || usedRegionIds.has(region.id)) continue;
			if (region.kind !== ref.kind) continue;
			const iou = bboxIoU(ref.bbox, region.bbox);
			if (iou > bestIoU) {
				bestIoU = iou;
				bestRegion = region;
			}
		}
		if (bestRegion && bestIoU >= minIoU) {
			usedRegionIds.add(bestRegion.id);
			matched.push({
				referenceId: ref.id,
				regionId: bestRegion.id,
				kind: ref.kind,
				iou: bestIoU,
			});
		} else {
			missed.push(ref);
		}
	}

	const extra = detected.filter(region => !usedRegionIds.has(region.id));
	const missedByKind: Partial<Record<CoverageRegion['kind'], number>> = {};
	for (const item of missed) missedByKind[item.kind] = (missedByKind[item.kind] ?? 0) + 1;
	const extraByKind: Partial<Record<CoverageRegion['kind'], number>> = {};
	for (const item of extra) extraByKind[item.kind] = (extraByKind[item.kind] ?? 0) + 1;

	return { matched, missed, extra, missedByKind, extraByKind };
}
