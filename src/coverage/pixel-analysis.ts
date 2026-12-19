import type { NormalizedBBox } from '../types/domain.ts';
import type { CoverageRegion } from './model.ts';

export type GrayscaleSurface = {
	width: number;
	height: number;
	/** 8-bit grayscale intensities (0 = black, 255 = white), length === width * height. */
	pixels: Uint8Array;
	/** Normalized placement of this surface on the visible page. */
	placement?: NormalizedBBox;
};

export type PixelMark = {
	kind: 'arrow' | 'rule' | 'underline';
	bbox: NormalizedBBox;
	direction?: 'left-to-right' | 'right-to-left' | 'top-to-bottom' | 'bottom-to-top';
};

export type PixelRegionCandidate = {
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	ambiguous: boolean;
	lineBoxes: NormalizedBBox[];
	marks: PixelMark[];
	componentCount: number;
	meanInkContrast: number;
};

export type PixelAnalysisResult = {
	skewDeg: number;
	backgroundLevel: number;
	inkThreshold: number;
	regions: PixelRegionCandidate[];
};

type Component = {
	id: number;
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
	width: number;
	height: number;
	area: number;
	sumContrast: number;
	hollowFrame: boolean;
};

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function estimateBackground(pixels: Uint8Array): number {
	const hist = new Uint32Array(256);
	for (let i = 0; i < pixels.length; i++) {
		const v = pixels[i] ?? 255;
		hist[v] = (hist[v] ?? 0) + 1;
	}
	let bestLevel = 255;
	let bestCount = 0;
	for (let level = 128; level < 256; level++) {
		const count = hist[level] ?? 0;
		if (count >= bestCount) {
			bestCount = count;
			bestLevel = level;
		}
	}
	return bestLevel;
}

/**
 * Downsample a grayscale surface deterministically when its raw byte size
 * exceeds the configured bounded render buffer cap.
 */
export function boundGrayscaleSurface(
	surface: GrayscaleSurface,
	maxBufferBytes: number,
): GrayscaleSurface {
	if (surface.pixels.byteLength <= maxBufferBytes) return surface;
	if (maxBufferBytes < 16) {
		throw new Error(`Render buffer cap (${maxBufferBytes} bytes) is too small`);
	}
	const scale = Math.sqrt(maxBufferBytes / surface.pixels.byteLength);
	const targetW = Math.max(4, Math.floor(surface.width * scale));
	const targetH = Math.max(4, Math.floor(surface.height * scale));
	const out = new Uint8Array(targetW * targetH);
	for (let y = 0; y < targetH; y++) {
		const sy0 = Math.floor((y * surface.height) / targetH);
		const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * surface.height) / targetH));
		for (let x = 0; x < targetW; x++) {
			const sx0 = Math.floor((x * surface.width) / targetW);
			const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * surface.width) / targetW));
			// Preserve faint/thin ink by taking the darkest sample in the cell.
			let darkest = 255;
			for (let sy = sy0; sy < sy1; sy++) {
				const row = sy * surface.width;
				for (let sx = sx0; sx < sx1; sx++) {
					const val = surface.pixels[row + sx] ?? 255;
					if (val < darkest) darkest = val;
				}
			}
			out[y * targetW + x] = darkest;
		}
	}
	return surface.placement
		? { width: targetW, height: targetH, pixels: out, placement: surface.placement }
		: { width: targetW, height: targetH, pixels: out };
}

/**
 * Estimate small page skew in degrees using horizontal projection profile
 * variance over ink coordinates. Returns 0 for blank/noise-only pages.
 */
function estimateSkewDegrees(mask: Uint8Array, width: number, height: number): number {
	const xs: number[] = [];
	const ys: number[] = [];
	const stride = Math.max(1, Math.floor(Math.max(width, height) / 240));
	for (let y = 0; y < height; y += stride) {
		const row = y * width;
		for (let x = 0; x < width; x += stride) {
			if (mask[row + x] === 1) {
				xs.push(x);
				ys.push(y);
			}
		}
	}
	if (xs.length < 40) return 0;

	const cx = width * 0.5;
	const cy = height * 0.5;
	const bins = Math.ceil(height / stride) + 4;

	function scoreAngle(deg: number): number {
		const rad = (deg * Math.PI) / 180;
		const sin = Math.sin(rad);
		const cos = Math.cos(rad);
		const profile = new Uint32Array(bins);
		for (let i = 0; i < xs.length; i++) {
			const dx = (xs[i] ?? 0) - cx;
			const dy = (ys[i] ?? 0) - cy;
			const ry = Math.round((-dx * sin + dy * cos + cy) / stride);
			if (ry >= 0 && ry < bins) profile[ry] = (profile[ry] ?? 0) + 1;
		}
		let sumSq = 0;
		for (let b = 0; b < bins; b++) {
			const v = profile[b] ?? 0;
			sumSq += v * v;
		}
		return sumSq;
	}

	const zeroScore = scoreAngle(0);
	let bestDeg = 0;
	let bestScore = zeroScore;

	for (let deg = -6; deg <= 6; deg += 1) {
		const s = scoreAngle(deg);
		if (s > bestScore) {
			bestScore = s;
			bestDeg = deg;
		}
	}
	// Refine around best coarse angle.
	const center = bestDeg;
	for (let deg = center - 0.75; deg <= center + 0.75; deg += 0.25) {
		const s = scoreAngle(deg);
		if (s > bestScore) {
			bestScore = s;
			bestDeg = deg;
		}
	}
	// Only report skew if the rotated profile improves variance meaningfully.
	if (bestScore < zeroScore * 1.04 || Math.abs(bestDeg) < 0.5) return 0;
	return Number(bestDeg.toFixed(2));
}

function deskewMask(
	mask: Uint8Array,
	pixels: Uint8Array,
	width: number,
	height: number,
	skewDeg: number,
): { mask: Uint8Array; pixels: Uint8Array } {
	if (Math.abs(skewDeg) < 0.5) return { mask, pixels };
	const outMask = new Uint8Array(width * height);
	const outPixels = new Uint8Array(width * height).fill(255);
	const rad = (skewDeg * Math.PI) / 180;
	const cos = Math.cos(rad);
	const sin = Math.sin(rad);
	const cx = width * 0.5;
	const cy = height * 0.5;

	for (let y = 0; y < height; y++) {
		const dy = y - cy;
		for (let x = 0; x < width; x++) {
			const dx = x - cx;
			const sx = Math.round(dx * cos - dy * sin + cx);
			const sy = Math.round(dx * sin + dy * cos + cy);
			if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
				const srcIdx = sy * width + sx;
				const dstIdx = y * width + x;
				outMask[dstIdx] = mask[srcIdx] ?? 0;
				outPixels[dstIdx] = pixels[srcIdx] ?? 255;
			}
		}
	}
	return { mask: outMask, pixels: outPixels };
}

function isHollowRectangle(
	comp: Omit<Component, 'hollowFrame'>,
	labels: Int32Array,
	width: number,
): boolean {
	if (comp.width < 16 || comp.height < 16) return false;
	const bboxArea = comp.width * comp.height;
	const fillRatio = comp.area / bboxArea;
	if (fillRatio > 0.45) return false;

	// Check that top, bottom, left, and right perimeter edges are largely ink.
	const band = Math.max(2, Math.round(Math.min(comp.width, comp.height) * 0.08));
	let topHits = 0;
	let bottomHits = 0;
	for (let x = comp.minX; x <= comp.maxX; x++) {
		let topInk = false;
		let botInk = false;
		for (let d = 0; d < band; d++) {
			if (labels[(comp.minY + d) * width + x] === comp.id) topInk = true;
			if (labels[(comp.maxY - d) * width + x] === comp.id) botInk = true;
		}
		if (topInk) topHits++;
		if (botInk) bottomHits++;
	}
	let leftHits = 0;
	let rightHits = 0;
	for (let y = comp.minY; y <= comp.maxY; y++) {
		let leftInk = false;
		let rightInk = false;
		for (let d = 0; d < band; d++) {
			if (labels[y * width + (comp.minX + d)] === comp.id) leftInk = true;
			if (labels[y * width + (comp.maxX - d)] === comp.id) rightInk = true;
		}
		if (leftInk) leftHits++;
		if (rightInk) rightHits++;
	}
	return (
		topHits / comp.width >= 0.7 &&
		bottomHits / comp.width >= 0.7 &&
		leftHits / comp.height >= 0.7 &&
		rightHits / comp.height >= 0.7
	);
}

function isGeometricDiagramComponent(
	comp: Omit<Component, 'hollowFrame'>,
	labels: Int32Array,
	width: number,
): boolean {
	if (isHollowRectangle(comp, labels, width)) return true;
	if (comp.width < 40 || comp.height < 24) return false;
	const fillRatio = comp.area / (comp.width * comp.height);
	if (fillRatio > 0.35) return false;

	// Count long horizontal and vertical straight runs (strokes, frames, connectors).
	let longHorizontalRuns = 0;
	for (let y = comp.minY; y <= comp.maxY; y++) {
		let run = 0;
		const row = y * width;
		for (let x = comp.minX; x <= comp.maxX; x++) {
			if (labels[row + x] === comp.id) {
				run++;
			} else {
				if (run >= 20) longHorizontalRuns++;
				run = 0;
			}
		}
		if (run >= 20) longHorizontalRuns++;
	}

	let longVerticalRuns = 0;
	for (let x = comp.minX; x <= comp.maxX; x++) {
		let run = 0;
		for (let y = comp.minY; y <= comp.maxY; y++) {
			if (labels[y * width + x] === comp.id) {
				run++;
			} else {
				if (run >= 20) longVerticalRuns++;
				run = 0;
			}
		}
		if (run >= 20) longVerticalRuns++;
	}

	return longHorizontalRuns >= 3 && longVerticalRuns >= 3;
}
function extractConnectedComponents(
	mask: Uint8Array,
	pixels: Uint8Array,
	background: number,
	width: number,
	height: number,
): { components: Component[]; labels: Int32Array } {
	const labels = new Int32Array(width * height);
	const components: Component[] = [];
	const queue = new Int32Array(width * height);
	let nextId = 1;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const start = y * width + x;
			if (mask[start] !== 1 || labels[start] !== 0) continue;

			const id = nextId++;
			labels[start] = id;
			let head = 0;
			let tail = 0;
			queue[tail++] = start;

			let minX = x;
			let maxX = x;
			let minY = y;
			let maxY = y;
			let area = 0;
			let sumContrast = 0;

			while (head < tail) {
				const idx = queue[head++] ?? 0;
				const cy = Math.floor(idx / width);
				const cx = idx - cy * width;
				area++;
				sumContrast += Math.max(0, background - (pixels[idx] ?? background));
				if (cx < minX) minX = cx;
				if (cx > maxX) maxX = cx;
				if (cy < minY) minY = cy;
				if (cy > maxY) maxY = cy;

				for (let dy = -1; dy <= 1; dy++) {
					const ny = cy + dy;
					if (ny < 0 || ny >= height) continue;
					const row = ny * width;
					for (let dx = -1; dx <= 1; dx++) {
						if (dx === 0 && dy === 0) continue;
						const nx = cx + dx;
						if (nx < 0 || nx >= width) continue;
						const nIdx = row + nx;
						if (mask[nIdx] === 1 && labels[nIdx] === 0) {
							labels[nIdx] = id;
							queue[tail++] = nIdx;
						}
					}
				}
			}

			const base = {
				id,
				minX,
				minY,
				maxX,
				maxY,
				width: maxX - minX + 1,
				height: maxY - minY + 1,
				area,
				sumContrast,
			};
			components.push({
				...base,
				hollowFrame: isGeometricDiagramComponent(base, labels, width),
			});
		}
	}

	return { components, labels };
}

function toPageBox(
	minX: number,
	minY: number,
	maxX: number,
	maxY: number,
	width: number,
	height: number,
	placement: NormalizedBBox,
): NormalizedBBox {
	const lx = clamp01(minX / width);
	const ly = clamp01(minY / height);
	const lw = Math.min(1 - lx, Math.max(1e-6, (maxX - minX + 1) / width));
	const lh = Math.min(1 - ly, Math.max(1e-6, (maxY - minY + 1) / height));
	const x = clamp01(placement.x + lx * placement.width);
	const y = clamp01(placement.y + ly * placement.height);
	const bw = Math.min(1 - x, Math.max(1e-6, lw * placement.width));
	const bh = Math.min(1 - y, Math.max(1e-6, lh * placement.height));
	return { x, y, width: bw, height: bh };
}

function boxGap(
	a: { minX: number; minY: number; maxX: number; maxY: number },
	b: { minX: number; minY: number; maxX: number; maxY: number },
): { dx: number; dy: number } {
	const dx = Math.max(0, b.minX - a.maxX - 1, a.minX - b.maxX - 1);
	const dy = Math.max(0, b.minY - a.maxY - 1, a.minY - b.maxY - 1);
	return { dx, dy };
}

function containsBox(outer: Component, inner: Component): boolean {
	return (
		inner.minX >= outer.minX &&
		inner.maxX <= outer.maxX &&
		inner.minY >= outer.minY &&
		inner.maxY <= outer.maxY
	);
}

/**
 * Detect horizontal arrow connectors inside a diagram region, whether the
 * shaft touches the flanking nodes/frames or sits in a gap between them.
 */
function detectArrowsInDiagram(
	mask: Uint8Array,
	width: number,
	minX: number,
	minY: number,
	maxX: number,
	maxY: number,
	placement: NormalizedBBox,
	surfaceHeight: number,
): PixelMark[] {
	const spanX = maxX - minX + 1;
	const spanY = maxY - minY + 1;
	if (spanX < 24 || spanY < 16) return [];

	// Compute vertical ink span for every column inside the diagram box.
	const colSpans = new Int32Array(spanX);
	const colMinY = new Int32Array(spanX);
	const colMaxY = new Int32Array(spanX);
	for (let i = 0; i < spanX; i++) {
		const x = minX + i;
		let cMin = Number.POSITIVE_INFINITY;
		let cMax = -1;
		for (let y = minY; y <= maxY; y++) {
			if (mask[y * width + x] === 1) {
				if (y < cMin) cMin = y;
				if (y > cMax) cMax = y;
			}
		}
		if (cMax >= cMin) {
			colSpans[i] = cMax - cMin + 1;
			colMinY[i] = cMin;
			colMaxY[i] = cMax;
		}
	}

	// Find contiguous horizontal spans whose columns are shorter than the
	// flanking nodes (e.g. a connector/arrow between taller boxes).
	const nodeThreshold = Math.max(16, Math.round(spanY * 0.75));
	const marks: PixelMark[] = [];
	let i = 0;
	while (i < spanX) {
		if ((colSpans[i] ?? 0) === 0 || (colSpans[i] ?? 0) >= nodeThreshold) {
			i++;
			continue;
		}
		const segStart = i;
		while (i < spanX && (colSpans[i] ?? 0) > 0 && (colSpans[i] ?? 0) < nodeThreshold) {
			i++;
		}
		const segEnd = i - 1;
		const segLen = segEnd - segStart + 1;
		if (segLen < 12) continue;

		// Require taller flanking structure on both sides for an internal connector.
		const hasLeftNode = segStart > 0 && (colSpans[segStart - 1] ?? 0) >= nodeThreshold;
		const hasRightNode = segEnd + 1 < spanX && (colSpans[segEnd + 1] ?? 0) >= nodeThreshold;
		if (!hasLeftNode || !hasRightNode) continue;

		let aMinY = Number.POSITIVE_INFINITY;
		let aMaxY = -1;
		for (let k = segStart; k <= segEnd; k++) {
			const cMin = colMinY[k] ?? aMinY;
			const cMax = colMaxY[k] ?? aMaxY;
			if (cMin < aMinY) aMinY = cMin;
			if (cMax > aMaxY) aMaxY = cMax;
		}
		const q = Math.max(2, Math.floor(segLen * 0.25));
		let leftMax = 0;
		let midMax = 0;
		let rightMax = 0;
		for (let k = segStart; k < segStart + q; k++) leftMax = Math.max(leftMax, colSpans[k] ?? 0);
		for (let k = segStart + q; k <= segEnd - q; k++) midMax = Math.max(midMax, colSpans[k] ?? 0);
		for (let k = segEnd - q + 1; k <= segEnd; k++) rightMax = Math.max(rightMax, colSpans[k] ?? 0);

		const bbox = toPageBox(
			minX + segStart,
			aMinY,
			minX + segEnd,
			aMaxY,
			width,
			surfaceHeight,
			placement,
		);
		if (rightMax > midMax * 2 && rightMax > leftMax) {
			marks.push({ kind: 'arrow', bbox, direction: 'left-to-right' });
		} else if (leftMax > midMax * 2 && leftMax > rightMax) {
			marks.push({ kind: 'arrow', bbox, direction: 'right-to-left' });
		}
	}
	return marks;
}

/**
 * Inspect an ink connector between two frames to classify an arrow mark and
 * determine its pointing direction (wider vertical span at the arrowhead end).
 */
function detectArrowBetweenFrames(
	mask: Uint8Array,
	width: number,
	height: number,
	leftFrame: Component,
	rightFrame: Component,
	placement: NormalizedBBox,
): PixelMark | undefined {
	const gapX0 = leftFrame.maxX + 1;
	const gapX1 = rightFrame.minX - 1;
	if (gapX1 - gapX0 < 6) return undefined;
	const y0 = Math.max(0, Math.min(leftFrame.minY, rightFrame.minY));
	const y1 = Math.min(height - 1, Math.max(leftFrame.maxY, rightFrame.maxY));

	let minX = Number.POSITIVE_INFINITY;
	let maxX = -1;
	let minY = Number.POSITIVE_INFINITY;
	let maxY = -1;
	const colSpans: number[] = [];

	for (let x = gapX0; x <= gapX1; x++) {
		let cMinY = Number.POSITIVE_INFINITY;
		let cMaxY = -1;
		for (let y = y0; y <= y1; y++) {
			if (mask[y * width + x] === 1) {
				if (y < cMinY) cMinY = y;
				if (y > cMaxY) cMaxY = y;
			}
		}
		if (cMaxY >= cMinY) {
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (cMinY < minY) minY = cMinY;
			if (cMaxY > maxY) maxY = cMaxY;
			colSpans.push(cMaxY - cMinY + 1);
		} else {
			colSpans.push(0);
		}
	}
	if (maxX < minX || maxY < minY) return undefined;
	const spanX = maxX - minX + 1;
	const spanY = maxY - minY + 1;
	if (spanX < 8) return undefined;

	// Compare vertical spread near left quarter vs right quarter to find arrowhead.
	const q = Math.max(2, Math.floor(colSpans.length * 0.25));
	const leftMax = Math.max(...colSpans.slice(0, q));
	const rightMax = Math.max(...colSpans.slice(-q));
	const midMax = Math.max(...colSpans.slice(q, Math.max(q + 1, colSpans.length - q)));

	const bbox = toPageBox(minX, minY, maxX, maxY, width, height, placement);
	if (rightMax > midMax * 2 && rightMax > leftMax) {
		return { kind: 'arrow', bbox, direction: 'left-to-right' };
	}
	if (leftMax > midMax * 2 && leftMax > rightMax) {
		return { kind: 'arrow', bbox, direction: 'right-to-left' };
	}
	if (spanY <= Math.max(4, spanX * 0.08)) {
		return { kind: 'rule', bbox };
	}
	return undefined;
}

/**
 * Analyze a single bounded grayscale page/image surface for visible ink regions,
 * skew, tiny noise specks, diagrams with frames/arrows, and standalone text.
 */
export function analyzeGrayscaleSurface(surface: GrayscaleSurface): PixelAnalysisResult {
	const { width, height, pixels } = surface;
	const placement: NormalizedBBox = surface.placement ?? { x: 0, y: 0, width: 1, height: 1 };
	const background = estimateBackground(pixels);
	// Adaptive contrast floor that detects faint ink (e.g. 190 on 255) without
	// catching single-level compression noise.
	const inkThreshold = Math.max(20, Math.round(background * 0.1));

	const rawMask = new Uint8Array(width * height);
	for (let i = 0; i < pixels.length; i++) {
		if (background - (pixels[i] ?? background) >= inkThreshold) {
			rawMask[i] = 1;
		}
	}

	const skewDeg = estimateSkewDegrees(rawMask, width, height);
	const aligned = deskewMask(rawMask, pixels, width, height, skewDeg);
	const { components } = extractConnectedComponents(
		aligned.mask,
		aligned.pixels,
		background,
		width,
		height,
	);

	if (components.length === 0) {
		return { skewDeg, backgroundLevel: background, inkThreshold, regions: [] };
	}

	const consumed = new Set<number>();
	const regions: PixelRegionCandidate[] = [];

	// 1. Identify tiny isolated specks (scanner dust) with no nearby non-speck ink.
	const isTinySpeck = (c: Component) => c.area <= 6 && c.width <= 3 && c.height <= 3;
	const nonSpecks = components.filter(c => !isTinySpeck(c));
	for (const comp of components) {
		if (!isTinySpeck(comp)) continue;
		const nearBody = nonSpecks.some(other => {
			const gap = boxGap(comp, other);
			return gap.dx <= 12 && gap.dy <= 12;
		});
		if (!nearBody) {
			consumed.add(comp.id);
			regions.push({
				kind: 'noise',
				bbox: toPageBox(comp.minX, comp.minY, comp.maxX, comp.maxY, width, height, placement),
				ambiguous: false,
				lineBoxes: [],
				marks: [],
				componentCount: 1,
				meanInkContrast: comp.sumContrast / comp.area,
			});
		}
	}

	// 2. Detect framed diagrams / figures (hollow frames, internal labels, connectors/arrows).
	const frames = components.filter(c => !consumed.has(c.id) && c.hollowFrame);
	if (frames.length > 0) {
		const frameGroupVisited = new Set<number>();
		for (const seed of frames) {
			if (frameGroupVisited.has(seed.id)) continue;
			const groupFrames: Component[] = [seed];
			frameGroupVisited.add(seed.id);

			// Group frames connected by proximity or an ink connector bridging them.
			let expanded = true;
			while (expanded) {
				expanded = false;
				for (const candidate of frames) {
					if (frameGroupVisited.has(candidate.id)) continue;
					const touchesGroup = groupFrames.some(f => {
						const gap = boxGap(f, candidate);
						return gap.dx <= Math.max(width * 0.45, 160) && gap.dy <= Math.max(height * 0.15, 60);
					});
					if (touchesGroup) {
						frameGroupVisited.add(candidate.id);
						groupFrames.push(candidate);
						expanded = true;
					}
				}
			}

			// Collect all components inside the frames or bridging between them.
			let minX = Math.min(...groupFrames.map(f => f.minX));
			let minY = Math.min(...groupFrames.map(f => f.minY));
			let maxX = Math.max(...groupFrames.map(f => f.maxX));
			let maxY = Math.max(...groupFrames.map(f => f.maxY));

			const members: Component[] = [];
			for (const comp of components) {
				if (consumed.has(comp.id)) continue;
				const insideBounds =
					comp.minX >= minX - 2 &&
					comp.maxX <= maxX + 2 &&
					comp.minY >= minY - 2 &&
					comp.maxY <= maxY + 2;
				const insideAnyFrame = groupFrames.some(f => containsBox(f, comp));
				if (insideBounds || insideAnyFrame) {
					members.push(comp);
					consumed.add(comp.id);
					if (comp.minX < minX) minX = comp.minX;
					if (comp.minY < minY) minY = comp.minY;
					if (comp.maxX > maxX) maxX = comp.maxX;
					if (comp.maxY > maxY) maxY = comp.maxY;
				}
			}

			// Detect connector arrows both between separate frames and inside connected diagrams.
			const sortedFrames = [...groupFrames].sort((a, b) => a.minX - b.minX);
			const marks: PixelMark[] = [];
			for (let i = 0; i < sortedFrames.length - 1; i++) {
				const left = sortedFrames[i];
				const right = sortedFrames[i + 1];
				if (!left || !right) continue;
				const mark = detectArrowBetweenFrames(aligned.mask, width, height, left, right, placement);
				if (mark) marks.push(mark);
			}
			if (marks.length === 0) {
				marks.push(
					...detectArrowsInDiagram(aligned.mask, width, minX, minY, maxX, maxY, placement, height),
				);
			}

			const totalArea = members.reduce((sum, c) => sum + c.area, 0);
			const totalContrast = members.reduce((sum, c) => sum + c.sumContrast, 0);
			regions.push({
				kind: 'figure',
				bbox: toPageBox(minX, minY, maxX, maxY, width, height, placement),
				ambiguous: false,
				lineBoxes: [],
				marks,
				componentCount: members.length,
				meanInkContrast: totalArea > 0 ? totalContrast / totalArea : 0,
			});
		}
	}

	// 3. Group remaining non-noise ink components into text lines and blocks.
	const remaining = components
		.filter(c => !consumed.has(c.id))
		.sort((a, b) => a.minY - b.minY || a.minX - b.minX);

	if (remaining.length > 0) {
		type LineCluster = {
			minX: number;
			minY: number;
			maxX: number;
			maxY: number;
			members: Component[];
		};
		const lines: LineCluster[] = [];

		for (const comp of remaining) {
			const best = lines.find(line => {
				const overlapY = Math.min(line.maxY, comp.maxY) - Math.max(line.minY, comp.minY) + 1;
				const minH = Math.max(1, Math.min(line.maxY - line.minY + 1, comp.height));
				const verticalAligned = overlapY / minH >= 0.4;
				if (!verticalAligned) return false;
				const avgH = Math.max(line.maxY - line.minY + 1, comp.height);
				const gap = boxGap(line, comp);
				return gap.dx <= Math.max(avgH * 1.4, 18);
			});
			if (best) {
				best.members.push(comp);
				if (comp.minX < best.minX) best.minX = comp.minX;
				if (comp.minY < best.minY) best.minY = comp.minY;
				if (comp.maxX > best.maxX) best.maxX = comp.maxX;
				if (comp.maxY > best.maxY) best.maxY = comp.maxY;
			} else {
				lines.push({
					minX: comp.minX,
					minY: comp.minY,
					maxX: comp.maxX,
					maxY: comp.maxY,
					members: [comp],
				});
			}
		}

		// Group vertically adjacent, horizontally overlapping lines into regions.
		lines.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
		type BlockCluster = {
			minX: number;
			minY: number;
			maxX: number;
			maxY: number;
			lines: LineCluster[];
		};
		const blocks: BlockCluster[] = [];

		for (const line of lines) {
			const lineH = line.maxY - line.minY + 1;
			const target = blocks.find(block => {
				const dy = line.minY - block.maxY - 1;
				if (dy < -lineH || dy > Math.max(lineH * 1.1, 14)) return false;
				const overlapX = Math.min(block.maxX, line.maxX) - Math.max(block.minX, line.minX);
				const minW = Math.min(block.maxX - block.minX + 1, line.maxX - line.minX + 1);
				return overlapX > 0 || Math.abs(block.minX - line.minX) <= Math.max(lineH, 16) || minW <= 0;
			});
			if (target) {
				target.lines.push(line);
				if (line.minX < target.minX) target.minX = line.minX;
				if (line.minY < target.minY) target.minY = line.minY;
				if (line.maxX > target.maxX) target.maxX = line.maxX;
				if (line.maxY > target.maxY) target.maxY = line.maxY;
			} else {
				blocks.push({
					minX: line.minX,
					minY: line.minY,
					maxX: line.maxX,
					maxY: line.maxY,
					lines: [line],
				});
			}
		}

		for (const block of blocks) {
			const members = block.lines.flatMap(l => l.members);
			const totalArea = members.reduce((sum, c) => sum + c.area, 0);
			const totalContrast = members.reduce((sum, c) => sum + c.sumContrast, 0);
			const isSingleSmall = block.lines.length === 1 && members.length <= 12;
			regions.push({
				kind: 'prose',
				bbox: toPageBox(block.minX, block.minY, block.maxX, block.maxY, width, height, placement),
				ambiguous: isSingleSmall,
				lineBoxes: block.lines.map(l =>
					toPageBox(l.minX, l.minY, l.maxX, l.maxY, width, height, placement),
				),
				marks: [],
				componentCount: members.length,
				meanInkContrast: totalArea > 0 ? totalContrast / totalArea : 0,
			});
		}
	}

	return { skewDeg, backgroundLevel: background, inkThreshold, regions };
}
