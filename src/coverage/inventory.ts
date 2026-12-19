import { readFileSync } from 'node:fs';
import type { NormalizedBBox } from '../types/domain.ts';
import type { CoverageRegion } from './model.ts';
import {
	inspectPdfPage,
	inspectPdfPageCount,
	type NativeStroke,
	type NativeTextRun,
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
	relation: 'precedes' | 'footnote' | 'caption';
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
	const x = clamp01(minX);
	const y = clamp01(minY);
	return {
		x,
		y,
		width: Math.min(1 - x, Math.max(1e-6, maxX - x)),
		height: Math.min(1 - y, Math.max(1e-6, maxY - y)),
	};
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
	const x = clamp01(b.x - padX);
	const y = clamp01(b.y - padY);
	const x1 = clamp01(b.x + b.width + padX);
	const y1 = clamp01(b.y + b.height + padY);
	return {
		x,
		y,
		width: Math.max(1e-6, x1 - x),
		height: Math.max(1e-6, y1 - y),
	};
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

type DraftRegion = Omit<InventoryRegion, 'id' | 'order' | 'column' | 'relationships'> & {
	column?: number;
};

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

		// Collect text runs inside the table rectangle.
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
				const cellBBox: NormalizedBBox = {
					x: clamp01(cx0 / raw.widthPt),
					y: clamp01(cy0 / raw.heightPt),
					width: Math.max(1e-6, (cx1 - cx0) / raw.widthPt),
					height: Math.max(1e-6, (cy1 - cy0) / raw.heightPt),
				};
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

		// Detect short horizontal underlines directly beneath text inside cells.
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
					bbox: {
						x: clamp01((sx0 - 1) / raw.widthPt),
						y: clamp01((sy - 1) / raw.heightPt),
						width: Math.max(1e-6, (sx1 - sx0 + 2) / raw.widthPt),
						height: Math.max(1e-6, 2 / raw.heightPt),
					},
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

function classifyTextCluster(
	runs: readonly NativeTextRun[],
	bodyFontSize: number,
	pageWidthPt: number,
	hasRuleAbove: boolean,
): { kind: CoverageRegion['kind']; ambiguous: boolean } {
	const texts = runs.map(r => r.text);
	const trimmed = texts.map(t => t.trim()).filter(Boolean);
	const first = trimmed[0] ?? '';
	const maxFont = Math.max(...runs.map(r => r.fontSize));
	const allMono = runs.every(r => r.isMonospace);
	const hasIndentation = runs.some(r => r.leadingSpaces >= 2);

	if (hasRuleAbove || /^\[?\d+\]?\s+\S/.test(first)) {
		if (hasRuleAbove) return { kind: 'footnote', ambiguous: false };
	}

	// Caption leader (Figure N, Fig. N, Table N, Listing N, Diagram N).
	if (/^(?:Figure|Fig\.|Table|Listing|Diagram|Chart)\s+\d+[.:]?\s*/i.test(first)) {
		return { kind: 'caption', ambiguous: false };
	}

	// Code structure: syntax tokens or significant indentation on monospace lines.
	const codePattern =
		/^(?:def |class |return\b|for |while |if |elif |else:|import |from |function |const |let |var |public |private |int |void )|[{}();:]$/;
	const looksLikeCode =
		allMono &&
		(hasIndentation ||
			trimmed.some(line => codePattern.test(line)) ||
			(trimmed.length > 1 && trimmed.some(line => /:=|==|!=|\+=|-=|=>/.test(line))));
	if (looksLikeCode) {
		return { kind: 'code', ambiguous: false };
	}

	// Isolated equation: single line with math operators & short tokens (e.g. "v = d / t").
	const minX = Math.min(...runs.map(r => r.pointBBox.x));
	const maxX = Math.max(...runs.map(r => r.pointBBox.x + r.pointBBox.width));
	const centerRatio = ((minX + maxX) * 0.5) / pageWidthPt;
	const isCentered = Math.abs(centerRatio - 0.5) <= 0.15;
	if (
		trimmed.length === 1 &&
		/[=<>≤≥≈∑∫√±×÷]/.test(first) &&
		first.length <= 48 &&
		!/[.!?]$/.test(first) &&
		(isCentered || /[+\-*/^_]/.test(first))
	) {
		return { kind: 'equation', ambiguous: false };
	}

	// Heading: noticeably larger font than body median (or standalone display-sized
	// top line when no body text exists on the page) and short.
	const effectiveBodySize = Math.min(bodyFontSize, 11.5);
	if (
		trimmed.length === 1 &&
		maxFont >= effectiveBodySize * 1.25 &&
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
): DraftRegion[] {
	const available = raw.visibleTexts
		.map((run, idx) => ({ idx, run }))
		.filter(({ idx }) => !usedTextIndices.has(idx));
	if (available.length === 0) return [];

	// Median font size across visible native runs serves as body-text baseline.
	const sortedSizes = available.map(({ run }) => run.fontSize).sort((a, b) => a - b);
	const bodyFontSize = sortedSizes[Math.floor(sortedSizes.length / 2)] ?? 10;

	// Identify candidate horizontal rules (e.g. footnote dividers).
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
			bbox: {
				x: clamp01((sx0 - 1) / raw.widthPt),
				y: clamp01((sy - 1) / raw.heightPt),
				width: Math.max(1e-6, (sx1 - sx0 + 2) / raw.widthPt),
				height: Math.max(1e-6, 2 / raw.heightPt),
			},
		});
	});

	// Sort text runs top-to-bottom, left-to-right.
	const sorted = [...available].sort(
		(a, b) => a.run.pointBBox.y - b.run.pointBBox.y || a.run.pointBBox.x - b.run.pointBBox.x,
	);

	// Cluster vertically close, horizontally compatible text runs into blocks.
	type TextCluster = {
		runs: NativeTextRun[];
		minX: number;
		maxX: number;
		minY: number;
		maxY: number;
		maxFont: number;
	};
	const clusters: TextCluster[] = [];

	for (const { run } of sorted) {
		const rx0 = run.pointBBox.x;
		const rx1 = rx0 + run.pointBBox.width;
		const ry0 = run.pointBBox.y;
		const ry1 = ry0 + run.pointBBox.height;

		const candidate = clusters.find(cluster => {
			// Font size changes break blocks (e.g. heading vs paragraph).
			if (Math.abs(cluster.maxFont - run.fontSize) > 2) return false;
			// Check vertical gap from the bottom of the cluster.
			const dy = ry0 - cluster.maxY;
			const maxLineGap = Math.max(run.fontSize * 0.9, 9);
			if (dy < -run.fontSize * 0.4 || dy > maxLineGap) return false;
			// Check horizontal compatibility (prevents merging left & right columns).
			const horizontalOverlap = Math.min(cluster.maxX, rx1) - Math.max(cluster.minX, rx0);
			const leftAligned = Math.abs(cluster.minX - rx0) <= run.fontSize * 3;
			if (horizontalOverlap <= 0 && !leftAligned) return false;
			// Do not merge across an intervening horizontal rule.
			const separatedByRule = rules.some(rule => {
				const ry = (rule.stroke.y1 + rule.stroke.y2) * 0.5;
				return ry >= cluster.maxY - 2 && ry <= ry0 + 2;
			});
			return !separatedByRule;
		});

		if (candidate) {
			candidate.runs.push(run);
			if (rx0 < candidate.minX) candidate.minX = rx0;
			if (rx1 > candidate.maxX) candidate.maxX = rx1;
			if (ry0 < candidate.minY) candidate.minY = ry0;
			if (ry1 > candidate.maxY) candidate.maxY = ry1;
			if (run.fontSize > candidate.maxFont) candidate.maxFont = run.fontSize;
		} else {
			clusters.push({
				runs: [run],
				minX: rx0,
				maxX: rx1,
				minY: ry0,
				maxY: ry1,
				maxFont: run.fontSize,
			});
		}
	}

	const padX = 1 / raw.widthPt;
	const padY = 1 / raw.heightPt;

	return clusters.map(cluster => {
		const clusterRuns = [...cluster.runs].sort(
			(a, b) => a.pointBBox.y - b.pointBBox.y || a.pointBBox.x - b.pointBBox.x,
		);
		const marks: InventoryMark[] = [];
		let box = padBox(unionBBox(clusterRuns.map(r => r.bbox)), padX, padY);

		// Attach any horizontal rule directly above this cluster (e.g. footnote rule).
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
			clusterRuns,
			bodyFontSize,
			raw.widthPt,
			marks.some(m => m.kind === 'rule'),
		);

		return {
			page: raw.page,
			kind,
			bbox: box,
			source: 'native',
			ambiguous,
			lines: clusterRuns.map(r => ({
				bbox: r.bbox,
				nativeText: r.text,
				leadingSpaces: r.leadingSpaces,
				fontSize: r.fontSize,
			})),
			marks,
		};
	});
}

function assignColumnsAndReadingOrder(drafts: readonly DraftRegion[]): {
	columns: InventoryColumn[];
	ordered: (DraftRegion & { column: number; order: number })[];
	readingPaths: string[][];
} {
	if (drafts.length === 0) return { columns: [], ordered: [], readingPaths: [] };

	// Partition non-noise regions into horizontal bands that don't overlap vertically.
	const meaningful = drafts.filter(r => r.kind !== 'noise');
	const noise = drafts.filter(r => r.kind === 'noise');

	const sortedY = [...meaningful].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
	type Band = { yStart: number; yEnd: number; items: DraftRegion[] };
	const bands: Band[] = [];

	for (const item of sortedY) {
		const y0 = item.bbox.y;
		const y1 = item.bbox.y + item.bbox.height;
		const current = bands[bands.length - 1];
		if (current && y0 < current.yEnd - 0.005) {
			current.items.push(item);
			if (y1 > current.yEnd) current.yEnd = y1;
		} else {
			bands.push({ yStart: y0, yEnd: y1, items: [item] });
		}
	}

	const columns: InventoryColumn[] = [];
	const ordered: (DraftRegion & { column: number; order: number })[] = [];

	for (const band of bands) {
		// Group items within a band into x-separated columns (gutter >= 4% of page width).
		const byX = [...band.items].sort((a, b) => a.bbox.x - b.bbox.x || a.bbox.y - b.bbox.y);
		type ColCluster = { xStart: number; xEnd: number; items: DraftRegion[] };
		const colClusters: ColCluster[] = [];

		for (const item of byX) {
			const ix0 = item.bbox.x;
			const ix1 = item.bbox.x + item.bbox.width;
			const existing = colClusters.find(c => ix0 <= c.xEnd + 0.04);
			if (existing) {
				existing.items.push(item);
				if (ix1 > existing.xEnd) existing.xEnd = ix1;
			} else {
				colClusters.push({ xStart: ix0, xEnd: ix1, items: [item] });
			}
		}

		for (const [colIdx, cluster] of colClusters.entries()) {
			if (colClusters.length > 1 || columns.length === 0) {
				columns.push({
					index: colIdx,
					xStart: cluster.xStart,
					xEnd: cluster.xEnd,
					yStart: band.yStart,
					yEnd: band.yEnd,
				});
			}
			cluster.items.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
			for (const item of cluster.items) {
				ordered.push({ ...item, column: colIdx, order: ordered.length });
			}
		}
	}

	// Keep noise regions deterministically sorted after meaningful regions.
	const sortedNoise = [...noise].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
	for (const item of sortedNoise) {
		ordered.push({ ...item, column: 0, order: ordered.length });
	}

	return { columns, ordered, readingPaths: [] };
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

function attachRelationships(regions: InventoryRegion[]): string[][] {
	const meaningful = regions.filter(r => r.kind !== 'noise');
	const footnotes = meaningful.filter(r => r.kind === 'footnote');

	// Connect footnote anchors (e.g. "[1]" in prose) to matching footnotes on the same page.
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
				other.relationships.push({ relation: 'footnote', targetRegionId: fn.id });
			}
		}
	}

	// Connect captions on the same page to the nearest preceding figure/table.
	for (let i = 0; i < meaningful.length; i++) {
		const current = meaningful[i];
		if (current?.kind !== 'caption') continue;
		for (let j = i - 1; j >= 0; j--) {
			const prev = meaningful[j];
			if (prev && (prev.kind === 'figure' || prev.kind === 'table')) {
				prev.relationships.push({ relation: 'caption', targetRegionId: current.id });
				break;
			}
		}
	}

	// Build primary reading-order path across non-noise regions.
	const primaryPath: string[] = [];
	for (let i = 0; i < meaningful.length; i++) {
		const cur = meaningful[i];
		if (!cur) continue;
		primaryPath.push(cur.id);
		const next = meaningful[i + 1];
		if (next) {
			cur.relationships.push({ relation: 'precedes', targetRegionId: next.id });
		}
	}

	return primaryPath.length > 0 ? [primaryPath] : [];
}

async function inspectSinglePage(
	pdf: Buffer,
	pageNumber: number,
	maxBufferBytes: number,
	rasterizer: PageRasterizer | undefined,
): Promise<InventoryPage> {
	try {
		const raw = inspectPdfPage(pdf, pageNumber);
		const usedTextIndices = new Set<number>();
		const usedStrokeIndices = new Set<number>();

		const nativeTables = detectNativeTables(raw, usedTextIndices, usedStrokeIndices);
		const nativeTextBlocks = groupNativeTextRegions(raw, usedTextIndices, usedStrokeIndices);
		const drafts: DraftRegion[] = [...nativeTables, ...nativeTextBlocks];

		let skewDeg = 0;
		let pageBufferBytes = 0;

		// Analyze embedded raster scans one surface at a time within maxBufferBytes.
		const surfaces: GrayscaleSurface[] = raw.images.map(img => ({
			width: img.width,
			height: img.height,
			pixels: img.pixels,
			placement: img.bbox,
		}));

		// When an external rasterizer is supplied and the page has no embedded scans
		// and no native text/vector objects, consult it inside the same buffer cap.
		if (
			rasterizer &&
			surfaces.length === 0 &&
			raw.visibleTexts.length === 0 &&
			raw.rectangles.length === 0 &&
			raw.strokes.length === 0
		) {
			const rendered = await rasterizer(pageNumber);
			if (rendered) surfaces.push(rendered);
		}

		for (const rawSurface of surfaces) {
			const bounded = boundGrayscaleSurface(rawSurface, maxBufferBytes);
			if (bounded.pixels.byteLength > pageBufferBytes) {
				pageBufferBytes = bounded.pixels.byteLength;
			}
			const analyzed = analyzeGrayscaleSurface(bounded);
			if (Math.abs(analyzed.skewDeg) > Math.abs(skewDeg)) {
				skewDeg = analyzed.skewDeg;
			}

			for (const candidate of analyzed.regions) {
				// Avoid duplicating a region already extracted from visible native objects.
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

		const readingPaths = attachRelationships(regions);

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
	const totalPages = inspectPdfPageCount(pdf);
	const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

	const selectedPages =
		options.pages === undefined || options.pages === 'all'
			? Array.from({ length: totalPages }, (_, idx) => idx + 1)
			: [...new Set(options.pages)].sort((a, b) => a - b);

	const pages: InventoryPage[] = [];
	let peakBufferBytes = 0;

	// Process one page at a time so at most one page render buffer is live.
	for (const pageNumber of selectedPages) {
		const result = await inspectSinglePage(pdf, pageNumber, maxBufferBytes, options.rasterizer);
		if (result.bufferBytes > peakBufferBytes) peakBufferBytes = result.bufferBytes;
		pages.push(result);
	}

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
