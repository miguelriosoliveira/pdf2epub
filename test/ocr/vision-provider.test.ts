import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import { resolveOcrBatchSize, VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import { writeOcrPagesToWorkspace } from '../../src/pipeline/scan-writer.ts';
import { CTCI_PDF_PATH, runCtciTests } from '../support/ctci-fixture.ts';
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

const visionFixture = join(import.meta.dirname, '..', 'fixtures', 'vision-regressions.pdf');

describe.skipIf(process.platform !== 'darwin')('Apple Vision with generated PDFs', () => {
	it('does not render a cached PDF after the source disappears', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'source.pdf');
		copyFileSync(visionFixture, pdfPath);
		const session = await new VisionOcrProvider().openRenderSession(pdfPath);
		const options = { pdfPath, page: 2, outputPath: join(dir, 'page.png'), dpi: 72 };
		try {
			await session.renderPageImage(options);
			rmSync(pdfPath);
			await expect(session.renderPageImage(options)).rejects.toThrow('Could not open PDF');
			copyFileSync(visionFixture, pdfPath);
			await expect(session.renderPageImage(options)).resolves.toBe(options.outputPath);
		} finally {
			await session.close();
		}
	}, 90_000);

	it('renders identical crops in a reusable session and recovers after a bad page', async () => {
		const dir = createTempDir();
		const provider = new VisionOcrProvider();
		const session = await provider.openRenderSession(visionFixture);
		const crop = { x: 0.25, y: 0.3, width: 0.5, height: 0.35 };
		try {
			const single = join(dir, 'single.png');
			const first = join(dir, 'first.png');
			const second = join(dir, 'second.png');
			await provider.renderPageImage({
				pdfPath: visionFixture,
				page: 2,
				outputPath: single,
				dpi: 72,
				crop,
				cropPadding: false,
			});
			await session.renderPageImage({
				pdfPath: visionFixture,
				page: 2,
				outputPath: first,
				dpi: 72,
				crop,
				cropPadding: false,
			});
			await expect(
				session.renderPageImage({
					pdfPath: visionFixture,
					page: 999,
					outputPath: join(dir, 'invalid.png'),
				}),
			).rejects.toThrow();
			await session.renderPageImage({
				pdfPath: visionFixture,
				page: 2,
				outputPath: second,
				dpi: 72,
				crop,
				cropPadding: false,
			});
			expect(readFileSync(first)).toEqual(readFileSync(single));
			expect(readFileSync(second)).toEqual(readFileSync(single));
		} finally {
			await session.close();
		}
		await expect(
			session.renderPageImage({
				pdfPath: visionFixture,
				page: 2,
				outputPath: join(dir, 'closed.png'),
			}),
		).rejects.toThrow();
	}, 90_000);

	it('recognizes text on multiple pages in separate batches', async () => {
		const pdfPath = visionFixture;
		const progress: number[] = [];
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: 'all',
			dpi: 144,
			batchSize: 4,
			onPageProgress: pages => progress.push(pages),
		});

		expect(result.totalPages).toBe(13);
		expect(result.pages.map(page => page.page)).toEqual(
			Array.from({ length: 13 }, (_, index) => index + 1),
		);
		expect(progress).toEqual([4, 8, 12, 13]);
		expect(result.pages[0]?.lines.map(line => line.text).join(' ')).toContain(
			'Synthetic OCR cover',
		);
		expect(result.pages[1]?.lines.map(line => line.text).join(' ')).toContain(
			'The quick brown fox jumps',
		);
	}, 90_000);

	it('crops the diagram without surrounding prose and pads the ink evenly', async () => {
		const dir = createTempDir();
		const pdfPath = visionFixture;
		const imagePath = join(dir, 'diagram.png');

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
	}, 90_000);

	it('finds and crops the captioned graph while leaving adjacent prose', async () => {
		const dir = createTempDir();
		const pdfPath = visionFixture;
		const provider = new VisionOcrProvider();
		const scan = await provider.recognizePages({ pdfPath, pages: [2, 3], dpi: 144 });
		const documents = await writeOcrPagesToWorkspace({
			bookDir: dir,
			pdfPath,
			pages: scan.pages,
			provider,
			dpi: 72,
		});
		const [withPlot, withoutPlot] = documents;
		const isFigure = (block: { text: string }) => block.text.startsWith('![Figure from page');
		const figures = withPlot?.blocks.filter(isFigure);
		expect(figures).toHaveLength(1);
		expect(withoutPlot?.blocks.filter(isFigure)).toHaveLength(0);
		expect(withPlot?.blocks.some(block => block.text.includes('Sample diagram caption'))).toBe(
			true,
		);
		expect(withPlot?.blocks.some(block => block.text.includes('The quick brown fox jumps'))).toBe(
			true,
		);
		const path = join(dir, 'pages', 'figures', 'page-0002-figure-01.png');
		const png = readFileSync(path);
		const width = png.readUInt32BE(16);
		const height = png.readUInt32BE(20);
		expect(width).toBeGreaterThan(115);
		expect(width).toBeLessThan(145);
		expect(height).toBeGreaterThan(95);
		expect(height).toBeLessThan(125);

		// The same page without a crop exposes the caption/prose to the renderer.
		const uncropped = join(dir, 'uncropped.png');
		await provider.renderPageImage({ pdfPath, page: 2, outputPath: uncropped, dpi: 72 });
		expect(readFileSync(uncropped).readUInt32BE(20)).toBeGreaterThan(2 * height);
	}, 90_000);

	it('finds complete flowcharts and a branching tree rather than clipped diagrams', async () => {
		const pdfPath = visionFixture;
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [4, 5, 6, 7],
			dpi: 144,
		});
		const documents = processOcrPagesToDocuments(result.pages);
		const figuresOn = (page: number) =>
			documents
				.find(doc => doc.frontmatter.page === page)
				?.blocks.filter(block => block.text.startsWith('![Figure from page'));
		const bounds = (page: number) => {
			const figures = figuresOn(page);
			expect(figures).toHaveLength(1);
			const box = figures?.[0]?.bbox;
			if (!box) throw new Error(`No figure bounds on page ${page}`);
			return box;
		};

		const full = bounds(4);
		expect(full.y).toBeLessThan(0.16);
		expect(full.y + full.height).toBeGreaterThan(0.8);
		const alternate = bounds(5);
		expect(alternate.y).toBeLessThan(0.25);
		expect(alternate.y + alternate.height).toBeGreaterThan(0.75);
		const branches = bounds(6);
		expect(branches.x).toBeLessThan(0.18);
		expect(branches.x + branches.width).toBeGreaterThan(0.82);
		expect(branches.y).toBeLessThan(0.35);
		expect(branches.y + branches.height).toBeGreaterThan(0.6);
		const clipped = bounds(7);
		expect(clipped.y + clipped.height).toBeLessThan(0.5);
	}, 90_000);

	it('reconstructs grid tables and flags only the damaged notation', async () => {
		const pdfPath = visionFixture;
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [8, 9],
			dpi: 220,
		});
		const [damaged, clean] = processOcrPagesToDocuments(result.pages);
		const tableOn = (blocks: readonly { kind: string; text: string }[]) => {
			expect(blocks.some(block => block.text.startsWith('![Figure from page'))).toBe(false);
			expect(blocks.filter(block => block.kind === 'table')).toHaveLength(1);
		};
		tableOn(damaged?.blocks ?? []);
		tableOn(clean?.blocks ?? []);
		const checked = damaged?.blocks.find(block => block.kind === 'table');
		expect(checked?.text).toContain('| Level | Count | Runtime |');
		expect(checked?.text).toContain('| Third | Four | Linear |');
		expect(checked?.confidence.flagged).toBe(true);
		expect(checked?.confidence.reasons).toContain('table:verify');
		expect(clean?.blocks.find(block => block.kind === 'table')?.confidence.reasons).not.toContain(
			'table:verify',
		);
	}, 90_000);

	it('reconstructs standalone code, comparisons and similarly spaced prose', async () => {
		const pdfPath = visionFixture;
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [10, 11, 12, 13],
			dpi: 220,
		});
		const documents = processOcrPagesToDocuments(result.pages);
		const [damaged, clean, comparison, narrative] = documents;
		for (const doc of [damaged, clean, comparison, narrative]) {
			expect(doc?.blocks.some(block => block.text.startsWith('![Figure from page'))).toBe(false);
		}
		const fragment = damaged?.blocks.find(block => block.kind === 'code');
		expect(fragment?.text).toMatch(/sum\s*\+=\s*items\s*\[i\]/);
		expect(fragment?.text).toMatch(/product\s*\*=\s*items\s*\[i\]/);
		expect(fragment?.text).toContain('O(N?)');
		expect(fragment?.confidence.flagged).toBe(true);
		expect(fragment?.confidence.reasons, fragment?.text).toContain('code:verify');
		const repaired = clean?.blocks.find(block => block.kind === 'code');
		expect(repaired?.text).toContain('O(N)');
		expect(repaired?.confidence.reasons, repaired?.text).not.toContain('code:verify');
		const examples = comparison?.blocks.find(block => block.kind === 'table');
		expect(examples?.text).toContain('<th>First approach</th><th>Second approach</th>');
		expect(examples?.text).toMatch(/print\s*\(first\)/);
		expect(examples?.text).toMatch(/print\s*\(second\)/);
		expect(examples?.confidence.flagged).toBe(true);
		expect(examples?.confidence.reasons).toContain('table:verify');
		expect(narrative?.blocks.some(block => block.text.includes('Birds sang'))).toBe(true);
		expect(narrative?.blocks.some(block => block.kind === 'code' || block.kind === 'table')).toBe(
			false,
		);
	}, 90_000);
});

describe('Apple Vision rendering and batching', () => {
	it.skipIf(!runCtciTests)(
		'trims a graph to its ink bounds and applies equal pixel margins',
		async () => {
			const imagePath = join(createTempDir(), 'tight-graph.png');
			await new VisionOcrProvider().renderPageImage({
				pdfPath: CTCI_PDF_PATH,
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

	it.skipIf(!runCtciTests)(
		'keeps the neighboring caption and paragraph outside the graph crop',
		async () => {
			const imagePath = join(createTempDir(), 'captioned-graph.png');
			await new VisionOcrProvider().renderPageImage({
				pdfPath: CTCI_PDF_PATH,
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
