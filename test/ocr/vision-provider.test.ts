import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { resolveOcrBatchSize, VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import { createTempDir } from '../support/temporary-directory.ts';

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function readPngInkMargins(imagePath: string): number[] {
	const png = readFileSync(imagePath);
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let offset = 8;
	const imageData: Buffer[] = [];

	while (offset + 12 <= png.length) {
		const chunkLength = png.readUInt32BE(offset);
		const chunkType = png.toString('ascii', offset + 4, offset + 8);
		const chunkDataStart = offset + 8;
		if (chunkType === 'IHDR') {
			width = png.readUInt32BE(chunkDataStart);
			height = png.readUInt32BE(chunkDataStart + 4);
			bitDepth = png[chunkDataStart + 8] ?? 0;
			colorType = png[chunkDataStart + 9] ?? 0;
		} else if (chunkType === 'IDAT') {
			imageData.push(png.subarray(chunkDataStart, chunkDataStart + chunkLength));
		} else if (chunkType === 'IEND') {
			break;
		}
		offset = chunkDataStart + chunkLength + 4;
	}

	if (bitDepth !== 8 || colorType !== 6) {
		throw new Error(`Unexpected rendered PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
	}

	const bytesPerPixel = 4;
	const rowBytes = width * bytesPerPixel;
	const inflated = inflateSync(Buffer.concat(imageData));
	let previousRow = Buffer.alloc(rowBytes);
	let minX = width;
	let minY = height;
	let maxX = -1;
	let maxY = -1;
	let sourceOffset = 0;

	for (let y = 0; y < height; y++) {
		const filter = inflated[sourceOffset++];
		const row = Buffer.alloc(rowBytes);
		for (let x = 0; x < rowBytes; x++) {
			const raw = inflated[sourceOffset++] ?? 0;
			const left = x >= bytesPerPixel ? (row[x - bytesPerPixel] ?? 0) : 0;
			const above = previousRow[x] ?? 0;
			const upperLeft = x >= bytesPerPixel ? (previousRow[x - bytesPerPixel] ?? 0) : 0;
			const predictor =
				filter === 1
					? left
					: filter === 2
						? above
						: filter === 3
							? Math.floor((left + above) / 2)
							: filter === 4
								? paethPredictor(left, above, upperLeft)
								: 0;
			row[x] = (raw + predictor) & 0xff;
		}

		for (let x = 0; x < width; x++) {
			const pixel = x * bytesPerPixel;
			const red = row[pixel] ?? 255;
			const green = row[pixel + 1] ?? 255;
			const blue = row[pixel + 2] ?? 255;
			const luminance = (299 * red + 587 * green + 114 * blue) / 1000;
			if (luminance < 245) {
				minX = Math.min(minX, x);
				minY = Math.min(minY, y);
				maxX = Math.max(maxX, x);
				maxY = Math.max(maxY, y);
			}
		}
		previousRow = row;
	}

	return [minX, width - maxX - 1, minY, height - maxY - 1];
}

// Generate two original PDF pages so native CI never needs the local book fixture.
function writeSyntheticPdf(path: string): void {
	const firstPage = 'BT /F1 20 Tf 25 340 Td (Synthetic OCR cover) Tj ET';
	const secondPage = [
		'BT /F1 18 Tf 25 330 Td (Sample diagram caption) Tj ET',
		'4 w 100 160 m 135 210 l 175 180 l 220 260 l S',
		'BT /F1 18 Tf 25 80 Td (The quick brown fox jumps.) Tj ET',
	].join('\n');
	const stream = (content: string) =>
		`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
	const page = (contentId: number) =>
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contentId} 0 R >>`;
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
		page(6),
		page(7),
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		stream(firstPage),
		stream(secondPage),
	];

	let pdf = '%PDF-1.4\n';
	const offsets = objects.map((object, index) => {
		const offset = Buffer.byteLength(pdf);
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	writeFileSync(path, pdf);
}

describe.skipIf(process.platform !== 'darwin')('Apple Vision with a synthetic PDF', () => {
	it(
		'recognizes text on multiple pages in separate batches',
		async () => {
			const pdfPath = join(createTempDir(), 'vision-fixture.pdf');
			writeSyntheticPdf(pdfPath);
			const progress: number[] = [];
			const result = await new VisionOcrProvider().recognizePages({
				pdfPath,
				pages: 'all',
				dpi: 144,
				batchSize: 1,
				onPageProgress: pages => progress.push(pages),
			});

			expect(result.totalPages).toBe(2);
			expect(result.pages.map(page => page.page)).toEqual([1, 2]);
			expect(progress).toEqual([1, 2]);
			expect(result.pages[0]?.lines.map(line => line.text).join(' ')).toContain(
				'Synthetic OCR cover',
			);
			expect(result.pages[1]?.lines.map(line => line.text).join(' ')).toContain(
				'The quick brown fox jumps',
			);
		},
		90_000,
	);

	it(
		'crops the diagram without surrounding prose and pads the ink evenly',
		async () => {
			const dir = createTempDir();
			const pdfPath = join(dir, 'vision-fixture.pdf');
			const imagePath = join(dir, 'diagram.png');
			writeSyntheticPdf(pdfPath);

			await new VisionOcrProvider().renderPageImage({
				pdfPath,
				page: 2,
				outputPath: imagePath,
				dpi: 72,
				crop: { x: 0.25, y: 0.3, width: 0.5, height: 0.35 },
				trimWhitespace: true,
			});

			const png = readFileSync(imagePath);
			const width = png.readUInt32BE(16);
			const height = png.readUInt32BE(20);
			const margins = readPngInkMargins(imagePath);
			expect(width).toBeGreaterThan(120);
			expect(width).toBeLessThan(145);
			expect(height).toBeGreaterThan(100);
			expect(height).toBeLessThan(125);
			expect(Math.min(...margins)).toBeGreaterThanOrEqual(4);
			expect(Math.max(...margins) - Math.min(...margins)).toBeLessThanOrEqual(2);
		},
		90_000,
	);
});

describe('Apple Vision rendering and batching', () => {
	it.skipIf(process.platform !== 'darwin' || !existsSync(join(process.cwd(), 'test/ctci.pdf')))(
		'trims a graph to its ink bounds and applies equal pixel margins',
		async () => {
			const imagePath = join(createTempDir(), 'tight-graph.png');
			await new VisionOcrProvider().renderPageImage({
				pdfPath: join(process.cwd(), 'test/ctci.pdf'),
				page: 51,
				outputPath: imagePath,
				dpi: 160,
				crop: { x: 0.237, y: 0.105, width: 0.41, height: 0.182 },
				trimWhitespace: true,
			});

			const margins = readPngInkMargins(imagePath);
			expect(margins).toHaveLength(4);
			expect(Math.max(...margins) - Math.min(...margins)).toBeLessThanOrEqual(2);
		},
		30_000,
	);

	it.skipIf(process.platform !== 'darwin' || !existsSync(join(process.cwd(), 'test/ctci.pdf')))(
		'keeps the neighboring caption and paragraph outside the graph crop',
		async () => {
			const imagePath = join(createTempDir(), 'captioned-graph.png');
			await new VisionOcrProvider().renderPageImage({
				pdfPath: join(process.cwd(), 'test/ctci.pdf'),
				page: 54,
				outputPath: imagePath,
				dpi: 220,
				crop: {
					x: 0.1305,
					y: 0.345,
					width: 0.7757,
					height: 0.283,
				},
				trimWhitespace: true,
			});

			const png = readFileSync(imagePath);
			const width = png.readUInt32BE(16);
			const height = png.readUInt32BE(20);
			const margins = readPngInkMargins(imagePath);
			expect(height).toBeLessThan(670);
			expect(width / height).toBeLessThan(1.25);
			expect(Math.max(...margins) - Math.min(...margins)).toBeLessThanOrEqual(2);
		},
		30_000,
	);
});

it('resolves a batch size for the selection', () => {
	expect(resolveOcrBatchSize(20, 712)).toBe(20);
	expect(resolveOcrBatchSize('all', 712)).toBe(712);
	expect(resolveOcrBatchSize(undefined, 8)).toBe(8);
});
