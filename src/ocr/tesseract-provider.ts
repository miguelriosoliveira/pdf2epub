import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createWorker } from 'tesseract.js';
import type { OcrBatchOutput, OcrLine, OcrPageResult } from '../types/domain.ts';
import { resolveFilePath } from '../workspace-path.ts';
import { PDF_HELPER } from './model-setup.ts';
import type { OcrProvider, OcrRecognizeOptions, RenderPageImageOptions } from './provider.ts';
import { VisionOcrProvider } from './vision-provider.ts';

const execFileAsync = promisify(execFile);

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
	private readonly macHelper = process.platform === 'darwin' ? new VisionOcrProvider() : null;

	async getPdfPageCount(pdfPath: string): Promise<number> {
		if (this.macHelper) {
			return this.macHelper.getPdfPageCount(pdfPath);
		}
		const { stdout } = await execFileAsync('pdfinfo', [resolve(pdfPath)]);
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
			const requestPath = join(dirname(resolvedOut), `.pdf2epub-render-${randomUUID()}.json`);
			try {
				await writeFile(
					requestPath,
					JSON.stringify([
						{
							page: options.page,
							outputPath: resolvedOut,
							dpi: options.dpi ?? 200,
							...(options.crop ? { crop: options.crop } : {}),
							...(options.trimWhitespace ? { trimWhitespace: true } : {}),
						},
					]),
				);
				await execFileAsync(
					process.env.PDF2EPUB_PYTHON || 'python3',
					[PDF_HELPER, 'render', resolvedPdf, requestPath],
					{ maxBuffer: 16 * 1024 * 1024 },
				);
				return resolvedOut;
			} finally {
				await rm(requestPath, { force: true });
			}
		}
		const prefix = resolvedOut.replace(/\.png$/i, '');
		await execFileAsync('pdftoppm', [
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
		const worker = await createWorker(normalizeTesseractLang(options.language));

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
