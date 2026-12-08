import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import { resolveOcrBatchSize, VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import { writeOcrPagesToWorkspace } from '../../src/pipeline/scan-writer.ts';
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

const cover = 'BT /F1 20 Tf 25 340 Td (Synthetic OCR cover) Tj ET';
const caption = 'BT /F1 18 Tf 25 330 Td (Sample diagram caption) Tj ET';
const plot = '4 w 100 160 m 135 210 l 175 180 l 220 260 l S';
const paragraph = 'BT /F1 18 Tf 25 80 Td (The quick brown fox jumps.) Tj ET';

function pdfText(text: string, x: number, y: number, code = false): string {
	const escaped = text.replace(/[\\()]/g, '\\$&');
	return `BT /${code ? 'F2' : 'F1'} 11 Tf ${x} ${y} Td (${escaped}) Tj ET`;
}

// Generate original PDF pages so native CI never needs the local book fixture.
function writeSyntheticPdf(path: string, pages: readonly string[][]): void {
	const stream = (content: string) =>
		`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
	const page = (contentId: number) =>
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
	const pageIds = pages.map((_, index) => `${index + 5} 0 R`).join(' ');
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		`<< /Type /Pages /Kids [${pageIds}] /Count ${pages.length} >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		'<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
		...pages.map((_, index) => page(index + 5 + pages.length)),
		...pages.map(commands => stream(commands.join('\n'))),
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

describe.skipIf(process.platform !== 'darwin')('Apple Vision with generated PDFs', () => {
	it('recognizes text on multiple pages in separate batches', async () => {
		const pdfPath = join(createTempDir(), 'vision-fixture.pdf');
		writeSyntheticPdf(pdfPath, [[cover], [caption, plot, paragraph]]);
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
	}, 90_000);

	it('crops the diagram without surrounding prose and pads the ink evenly', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'vision-fixture.pdf');
		const imagePath = join(dir, 'diagram.png');
		writeSyntheticPdf(pdfPath, [[cover], [caption, plot, paragraph]]);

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
		const pdfPath = join(dir, 'vision-captioned-graph.pdf');
		writeSyntheticPdf(pdfPath, [[cover], [caption, plot, paragraph], [caption, paragraph]]);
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
		const pdfPath = join(createTempDir(), 'vision-drawings.pdf');
		const upperFlow = [
			'4 w 124 330 72 22 re S',
			'160 330 m 160 290 l S',
			'160 290 m 200 262 l 160 234 l 120 262 l h S',
		];
		const lowerFlow = [
			'120 262 m 70 262 l 70 95 l S',
			'200 262 m 250 262 l 250 95 l S',
			'42 65 56 30 re S',
			'222 65 56 30 re S',
		];
		const alternateFlow = [
			'4 w 52 280 72 28 re S',
			'124 294 m 220 294 l 220 240 l S',
			'178 210 84 30 re S',
			'220 210 m 220 152 l 90 152 l 90 112 l S',
			'58 84 64 28 re S',
		];
		const tree = [
			'5 w 160 272 m 160 242 l 80 192 l 46 150 l S',
			'160 242 m 240 192 l 274 150 l S',
			'80 192 m 115 150 l S',
			'240 192 m 205 150 l S',
		];
		writeSyntheticPdf(pdfPath, [
			[cover],
			[...upperFlow, ...lowerFlow],
			alternateFlow,
			tree,
			upperFlow,
		]);
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [2, 3, 4, 5],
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

		const full = bounds(2);
		expect(full.y).toBeLessThan(0.16);
		expect(full.y + full.height).toBeGreaterThan(0.8);
		const alternate = bounds(3);
		expect(alternate.y).toBeLessThan(0.25);
		expect(alternate.y + alternate.height).toBeGreaterThan(0.75);
		const branches = bounds(4);
		expect(branches.x).toBeLessThan(0.18);
		expect(branches.x + branches.width).toBeGreaterThan(0.82);
		expect(branches.y).toBeLessThan(0.35);
		expect(branches.y + branches.height).toBeGreaterThan(0.6);
		const clipped = bounds(5);
		expect(clipped.y + clipped.height).toBeLessThan(0.5);
	}, 90_000);

	it('reconstructs grid tables and flags only the damaged notation', async () => {
		const pdfPath = join(createTempDir(), 'vision-tables.pdf');
		const table = (notation: string) => {
			const rows = [
				['Level', 'Count', 'Runtime'],
				['First', 'One', notation],
				['Second', 'Two', 'Logarithmic'],
				['Third', 'Four', 'Linear'],
				['Fourth', 'Eight', 'Constant'],
			];
			const columns = [43, 134, 218];
			const rules = [0, 1, 2, 3, 4, 5].map(i => {
				const y = 309 - i * 10;
				return `38 ${y} m 292 ${y} l S`;
			});
			return [
				'0.5 w',
				...rules,
				...[38, 126, 212, 292].map(x => `${x} 259 m ${x} 309 l S`),
				...rows.flatMap((row, i) =>
					row.map((label, j) => pdfText(label, columns[j] ?? 0, 301 - i * 10)),
				),
			];
		};
		writeSyntheticPdf(pdfPath, [[cover], table('O(N?)'), table('O(N)')]);
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [2, 3],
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
		const pdfPath = join(createTempDir(), 'vision-code.pdf');
		const snippet = (notation: string) => [
			pdfText('int count() {', 42, 301, true),
			pdfText('int sum = 0;', 56, 289, true),
			pdfText('sum += items[i];', 56, 277, true),
			pdfText('product *= items[i];', 56, 265, true),
			pdfText(`print("${notation}");`, 56, 253, true),
			pdfText('return sum;', 56, 241, true),
		];
		const pair = (code: boolean) => {
			const columns = code
				? [
						['void show() {', 'int first = 1;', 'print(first); }'],
						['void show() {', 'int second = 2;', 'print(second); }'],
					]
				: [
						['She waited; dawn broke.', 'Birds sang; she smiled.', 'She went home.'],
						['He waited; it rained.', 'It cleared; he smiled.', 'He went home.'],
					];
			return [
				pdfText('First approach', 38, 308),
				pdfText('Second approach', 178, 308),
				...columns.flatMap((lines, j) =>
					lines.map((line, i) => pdfText(line, j === 0 ? 38 : 178, 288 - i * 12, code)),
				),
			];
		};
		writeSyntheticPdf(pdfPath, [
			[cover],
			snippet('O(N?)'),
			snippet('O(N)'),
			pair(true),
			pair(false),
		]);
		const result = await new VisionOcrProvider().recognizePages({
			pdfPath,
			pages: [2, 3, 4, 5],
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
