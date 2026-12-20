import type { NormalizedBBox } from './types/domain.ts';

export function isValidMeasuredBBox(
	bbox: NormalizedBBox | undefined | null,
): bbox is NormalizedBBox {
	if (!bbox) return false;
	const { x, y, width, height } = bbox;
	if (![x, y, width, height].every(Number.isFinite)) return false;
	if (x < 0 || y < 0 || width <= 0 || height <= 0) return false;
	if (x + width <= x || y + height <= y) return false;
	return x + width <= 1 && y + height <= 1;
}

export function unionMeasuredBBoxes(boxes: readonly NormalizedBBox[]): NormalizedBBox | undefined {
	const valid = boxes.filter(isValidMeasuredBBox);
	if (valid.length === 0) return undefined;
	let x0 = 1;
	let y0 = 1;
	let x1 = 0;
	let y1 = 0;
	for (const box of valid) {
		x0 = Math.min(x0, box.x);
		y0 = Math.min(y0, box.y);
		x1 = Math.max(x1, box.x + box.width);
		y1 = Math.max(y1, box.y + box.height);
	}
	return {
		x: x0,
		y: y0,
		width: x1 - x0,
		height: y1 - y0,
	};
}
