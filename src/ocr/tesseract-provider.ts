import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync, inflateSync } from 'node:zlib';
import { createWorker } from 'tesseract.js';
import type { OcrBatchOutput, OcrLine, OcrPageResult } from '../types/domain.ts';
import { resolveFilePath } from '../workspace-path.ts';
import type { OcrProvider, OcrRecognizeOptions, RenderPageImageOptions } from './provider.ts';
import { VisionOcrProvider } from './vision-provider.ts';

const execFileAsync = promisify(execFile);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

type TesseractCommandRunner = (command: string, args: string[]) => Promise<string>;

async function runTesseractCommand(command: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync(command, args, { maxBuffer: 16 * 1024 * 1024 });
	return stdout;
}

function paethPredictor(left: number, above: number, upperLeft: number): number {
	const prediction = left + above - upperLeft;
	const leftDistance = Math.abs(prediction - left);
	const aboveDistance = Math.abs(prediction - above);
	const upperLeftDistance = Math.abs(prediction - upperLeft);
	if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
	if (aboveDistance <= upperLeftDistance) return above;
	return upperLeft;
}

interface RgbImage {
	width: number;
	height: number;
	pixels: Buffer;
}

interface PngSource {
	width: number;
	height: number;
	bitDepth: number;
	colorType: number;
	compressed: Buffer;
}

function parsePngSource(input: Buffer): PngSource {
	if (!input.subarray(0, 8).equals(PNG_SIGNATURE)) {
		throw new Error('Poppler returned an invalid PNG image');
	}

	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	const compressedParts: Buffer[] = [];
	let offset = 8;

	while (offset + 12 <= input.length) {
		const length = input.readUInt32BE(offset);
		const type = input.toString('ascii', offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > input.length) break;
		const data = input.subarray(dataStart, dataEnd);
		if (type === 'IHDR') {
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			bitDepth = data[8] ?? 0;
			colorType = data[9] ?? 0;
			if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
				throw new Error('Interlaced or unsupported Poppler PNG output');
			}
		} else if (type === 'IDAT') {
			compressedParts.push(data);
		} else if (type === 'IEND') {
			break;
		}
		offset = dataEnd + 4;
	}

	return {
		width,
		height,
		bitDepth,
		colorType,
		compressed: Buffer.concat(compressedParts),
	};
}

function unfilterPngRow(row: Buffer, previous: Buffer, filter: number, channels: number): void {
	for (let index = 0; index < row.length; index++) {
		const value = row[index] ?? 0;
		const left = index >= channels ? (row[index - channels] ?? 0) : 0;
		const above = previous[index] ?? 0;
		const upperLeft = index >= channels ? (previous[index - channels] ?? 0) : 0;
		switch (filter) {
			case 0:
				row[index] = value;
				break;
			case 1:
				row[index] = (value + left) & 0xff;
				break;
			case 2:
				row[index] = (value + above) & 0xff;
				break;
			case 3:
				row[index] = (value + Math.floor((left + above) / 2)) & 0xff;
				break;
			case 4:
				row[index] = (value + paethPredictor(left, above, upperLeft)) & 0xff;
				break;
			default:
				throw new Error(`Unsupported PNG filter ${filter}`);
		}
	}
}

function rgbaPixel(row: Buffer, offset: number, colorType: number): [number, number, number] {
	let red = row[offset] ?? 0;
	let green = colorType === 0 || colorType === 4 ? red : (row[offset + 1] ?? 0);
	let blue = colorType === 0 || colorType === 4 ? red : (row[offset + 2] ?? 0);
	const alpha = colorType === 4 ? (row[offset + 1] ?? 255) : (row[offset + 3] ?? 255);
	if (alpha === 255) return [red, green, blue];
	red = Math.round((red * alpha + 255 * (255 - alpha)) / 255);
	green = Math.round((green * alpha + 255 * (255 - alpha)) / 255);
	blue = Math.round((blue * alpha + 255 * (255 - alpha)) / 255);
	return [red, green, blue];
}

function decodePngPixels(source: PngSource, channels: number): Buffer {
	const rowBytes = source.width * channels;
	const raw = inflateSync(source.compressed);
	if (raw.length !== (rowBytes + 1) * source.height) {
		throw new Error('Poppler returned a truncated PNG image');
	}

	const pixels = Buffer.allocUnsafe(source.width * source.height * 3);
	let previous = Buffer.alloc(rowBytes);
	let rawOffset = 0;
	for (let y = 0; y < source.height; y++) {
		const filter = raw[rawOffset++] ?? 0;
		const row = Buffer.from(raw.subarray(rawOffset, rawOffset + rowBytes));
		rawOffset += rowBytes;
		unfilterPngRow(row, previous, filter, channels);
		for (let x = 0; x < source.width; x++) {
			const [red, green, blue] = rgbaPixel(row, x * channels, source.colorType);
			const target = (y * source.width + x) * 3;
			pixels[target] = red;
			pixels[target + 1] = green;
			pixels[target + 2] = blue;
		}
		previous = row;
	}
	return pixels;
}

function decodeRgbPng(input: Buffer): RgbImage {
	const source = parsePngSource(input);
	const channelCount: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
	const channels = channelCount[source.colorType];
	if (!source.width || !source.height || source.bitDepth !== 8 || channels === undefined) {
		throw new Error('Poppler returned an unsupported PNG format');
	}
	return {
		width: source.width,
		height: source.height,
		pixels: decodePngPixels(source, channels),
	};
}

function cropRgbImage(
	image: RgbImage,
	left: number,
	top: number,
	width: number,
	height: number,
): RgbImage {
	const pixels = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) {
		const source = ((top + y) * image.width + left) * 3;
		image.pixels.copy(pixels, y * width * 3, source, source + width * 3);
	}
	return { width, height, pixels };
}

function inkBounds(image: RgbImage): [number, number, number, number] | undefined {
	let left = image.width;
	let top = image.height;
	let right = 0;
	let bottom = 0;
	for (let y = 0; y < image.height; y++) {
		for (let x = 0; x < image.width; x++) {
			const offset = (y * image.width + x) * 3;
			const red = image.pixels[offset] ?? 255;
			const green = image.pixels[offset + 1] ?? 255;
			const blue = image.pixels[offset + 2] ?? 255;
			const luminance = red * 0.299 + green * 0.587 + blue * 0.114;
			if (255 - luminance > 10) {
				left = Math.min(left, x);
				top = Math.min(top, y);
				right = Math.max(right, x + 1);
				bottom = Math.max(bottom, y + 1);
			}
		}
	}
	return right > left && bottom > top ? [left, top, right, bottom] : undefined;
}

function transformRgbPng(
	image: RgbImage,
	options: Pick<RenderPageImageOptions, 'crop' | 'trimWhitespace'>,
): RgbImage {
	let transformed = image;
	if (options.crop) {
		const left = Math.max(0, Math.floor(options.crop.x * image.width));
		const top = Math.max(0, Math.floor(options.crop.y * image.height));
		const right = Math.min(
			image.width,
			Math.ceil((options.crop.x + options.crop.width) * image.width),
		);
		const bottom = Math.min(
			image.height,
			Math.ceil((options.crop.y + options.crop.height) * image.height),
		);
		if (right <= left || bottom <= top) {
			throw new Error('Empty crop on rendered PDF page');
		}
		transformed = cropRgbImage(image, left, top, right - left, bottom - top);
	}

	if (options.trimWhitespace) {
		const bounds = inkBounds(transformed);
		if (bounds) {
			const [left, top, right, bottom] = bounds;
			transformed = cropRgbImage(transformed, left, top, right - left, bottom - top);
			const padded = Buffer.alloc((transformed.width + 24) * (transformed.height + 24) * 3, 255);
			for (let y = 0; y < transformed.height; y++) {
				const source = y * transformed.width * 3;
				const target = ((y + 12) * (transformed.width + 24) + 12) * 3;
				transformed.pixels.copy(padded, target, source, source + transformed.width * 3);
			}
			transformed = {
				width: transformed.width + 24,
				height: transformed.height + 24,
				pixels: padded,
			};
		}
	}
	return transformed;
}

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < CRC_TABLE.length; index++) {
	let value = index;
	for (let bit = 0; bit < 8; bit++) {
		value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
	}
	CRC_TABLE[index] = value >>> 0;
}

function crc32(data: Buffer): number {
	let value = 0xffffffff;
	for (const byte of data) {
		value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
	}
	return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const name = Buffer.from(type, 'ascii');
	const output = Buffer.allocUnsafe(data.length + 12);
	output.writeUInt32BE(data.length, 0);
	name.copy(output, 4);
	data.copy(output, 8);
	output.writeUInt32BE(crc32(Buffer.concat([name, data])), output.length - 4);
	return output;
}

function encodeRgbPng(image: RgbImage): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(image.width, 0);
	header.writeUInt32BE(image.height, 4);
	header[8] = 8;
	header[9] = 2;
	const raw = Buffer.allocUnsafe((image.width * 3 + 1) * image.height);
	for (let y = 0; y < image.height; y++) {
		const target = y * (image.width * 3 + 1);
		raw[target] = 0;
		image.pixels.copy(raw, target + 1, y * image.width * 3, (y + 1) * image.width * 3);
	}
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk('IHDR', header),
		pngChunk('IDAT', deflateSync(raw)),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

function clamp01(val: number): number {
	return Math.min(1, Math.max(0, val));
}

export function resolveTesseractLang(lang = 'en'): string | undefined {
	const normalized = lang.trim().toLowerCase();
	if (normalized === 'chi_sim' || normalized === 'chi_tra') return normalized;
	const parts = normalized.split(/[-_]/);
	const cleaned = parts[0] ?? '';
	if (cleaned === 'zh' && ['hant', 'tw', 'hk', 'mo'].includes(parts[1] ?? '')) return 'chi_tra';
	const map: Record<string, string> = {
		en: 'eng',
		pt: 'por',
		es: 'spa',
		fr: 'fra',
		de: 'deu',
		it: 'ita',
		nl: 'nld',
		pl: 'pol',
		ru: 'rus',
		uk: 'ukr',
		ar: 'ara',
		ja: 'jpn',
		ko: 'kor',
		zh: 'chi_sim',
	};
	return map[cleaned] ?? (/^[a-z]{3}$/.test(cleaned) ? cleaned : undefined);
}

export function normalizeTesseractLang(lang = 'en'): string {
	return resolveTesseractLang(lang) ?? 'eng';
}

export class TesseractOcrProvider implements OcrProvider {
	readonly engine = 'tesseract' as const;
	private readonly macHelper: VisionOcrProvider | null;
	private readonly runCommand: TesseractCommandRunner;

	constructor(options: { platform?: NodeJS.Platform; runCommand?: TesseractCommandRunner } = {}) {
		this.macHelper =
			(options.platform ?? process.platform) === 'darwin' ? new VisionOcrProvider() : null;
		this.runCommand = options.runCommand ?? runTesseractCommand;
	}

	async getPdfPageCount(pdfPath: string): Promise<number> {
		if (this.macHelper) {
			return this.macHelper.getPdfPageCount(pdfPath);
		}
		const stdout = await this.runCommand('pdfinfo', [resolve(pdfPath)]);
		const match = /Pages:\s+(\d+)/.exec(stdout);
		if (!match?.[1]) {
			throw new Error(`Could not determine page count from pdfinfo for ${pdfPath}`);
		}
		return Number.parseInt(match[1], 10);
	}

	async renderPageImage(options: RenderPageImageOptions): Promise<string> {
		if (this.macHelper) {
			return this.macHelper.renderPageImage(options);
		}
		const resolvedPdf = resolveFilePath(options.pdfPath);
		const resolvedOut = resolveFilePath(options.outputPath);
		mkdirSync(dirname(resolvedOut), { recursive: true });
		if (options.crop || options.trimWhitespace) {
			const prefix = join(dirname(resolvedOut), `.pdf2epub-render-${randomUUID()}`);
			const renderedPath = `${prefix}.png`;
			try {
				await this.runCommand('pdftoppm', [
					'-png',
					'-r',
					String(options.dpi ?? 200),
					'-f',
					String(options.page),
					'-l',
					String(options.page),
					'-singlefile',
					resolvedPdf,
					prefix,
				]);
				const rendered = decodeRgbPng(await readFile(renderedPath));
				await writeFile(resolvedOut, encodeRgbPng(transformRgbPng(rendered, options)));
				return resolvedOut;
			} finally {
				await rm(renderedPath, { force: true });
			}
		}
		const prefix = resolvedOut.replace(/\.png$/i, '');
		await this.runCommand('pdftoppm', [
			'-png',
			'-r',
			String(options.dpi ?? 200),
			'-f',
			String(options.page),
			'-l',
			String(options.page),
			'-singlefile',
			resolvedPdf,
			prefix,
		]);
		return `${prefix}.png`;
	}

	async recognizePages(options: OcrRecognizeOptions): Promise<OcrBatchOutput> {
		const totalPages = await this.getPdfPageCount(options.pdfPath);
		const targetPages =
			options.pages === 'all'
				? Array.from({ length: totalPages }, (_, idx) => idx + 1)
				: options.pages.filter(p => p >= 1 && p <= totalPages);

		const tempDir = mkdtempSync(join(tmpdir(), 'pdf2epub-tess-'));
		const cachePath = process.env.PDF2EPUB_TESSERACT_CACHE_PATH;
		if (cachePath !== undefined) mkdirSync(cachePath, { recursive: true });
		const language = normalizeTesseractLang(options.language);
		const worker =
			cachePath === undefined
				? await createWorker(language)
				: await createWorker(language, undefined, { cachePath });

		try {
			const pages: OcrPageResult[] = [];
			for (let idx = 0; idx < targetPages.length; idx++) {
				const pageNumber = targetPages[idx];
				if (pageNumber === undefined) {
					continue;
				}
				const imagePath = join(tempDir, `page-${pageNumber}.png`);
				await this.renderPageImage({
					pdfPath: options.pdfPath,
					page: pageNumber,
					outputPath: imagePath,
					dpi: options.dpi ?? 200,
				});

				const response = await worker.recognize(imagePath, {}, { blocks: true });
				const lines: OcrLine[] = [];
				let widthPx = 1600;
				let heightPx = 2200;

				const blocks = response.data.blocks ?? [];
				for (const block of blocks) {
					for (const para of block.paragraphs) {
						for (const line of para.lines) {
							widthPx = Math.max(widthPx, line.bbox.x1);
							heightPx = Math.max(heightPx, line.bbox.y1);
						}
					}
				}

				for (const block of blocks) {
					for (const para of block.paragraphs) {
						for (const line of para.lines) {
							const text = line.text.trim();
							if (!text) {
								continue;
							}
							lines.push({
								text,
								confidence: clamp01(line.confidence / 100),
								bbox: {
									x: clamp01(line.bbox.x0 / widthPx),
									y: clamp01(line.bbox.y0 / heightPx),
									width: clamp01((line.bbox.x1 - line.bbox.x0) / widthPx),
									height: clamp01((line.bbox.y1 - line.bbox.y0) / heightPx),
								},
							});
						}
					}
				}

				pages.push({
					page: pageNumber,
					widthPx,
					heightPx,
					lines,
				});
				options.onPageProgress?.(idx + 1, targetPages.length);
			}

			return {
				totalPages,
				pages,
			};
		} finally {
			await worker.terminate();
			rmSync(tempDir, { recursive: true, force: true });
		}
	}
}
