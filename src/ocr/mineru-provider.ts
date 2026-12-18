import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { linkCodeContinuations } from '../nlp/code-structure.ts';
import { linkParagraphContinuations } from '../nlp/layout-reconstructor.ts';
import type { PageDocument } from '../types/domain.ts';
import {
	applyCodeIndentation,
	CodeIndentationFindingSchema,
	selectCodeIndentationProbes,
} from './code-indentation.ts';
import {
	applyCodeLineReadings,
	CodeLineFindingSchema,
	punctuationCrops,
	selectCodeLineProbes,
} from './code-punctuation.ts';
import { applyGlmReading, selectGlmCrops } from './glm-ocr.ts';
import {
	applyHeadingHierarchy,
	HeadingStyleSchema,
	headingContextPages,
	selectHeadingProbes,
} from './heading-hierarchy.ts';
import {
	applyLayoutReadings,
	LayoutFindingSchema,
	recoveredRegionCrops,
	selectLayoutProbes,
} from './layout-recovery.ts';
import { runLocalOcr } from './local-runner.ts';
import { importMineruArchive } from './mineru-import.ts';
import { PDF_HELPER, prepareOcrModels } from './model-setup.ts';
import { applyProseStyles, ProseStyleSchema, selectProseStyleProbes } from './prose-style.ts';
import type { OcrRecognizeOptions, RenderPageImageOptions } from './provider.ts';
import { correctContextualComplexity, formatInlineIdentifiers } from './technical-prose.ts';

const RUNTIME_DIR = fileURLToPath(new URL('../../.cache/', import.meta.url));
const readingsSchema = z.array(z.object({ id: z.string(), text: z.string().nullable() }));
const findingsSchema = z.array(
	z.union([
		LayoutFindingSchema,
		CodeLineFindingSchema,
		CodeIndentationFindingSchema,
		HeadingStyleSchema,
		ProseStyleSchema,
	]),
);

interface MineruScanResult {
	totalPages: number;
	documents: PageDocument[];
	assets: { path: string; data: Uint8Array }[];
}

function projectExecutable(runtime: string, executable: string): string | undefined {
	const path = join(RUNTIME_DIR, runtime, 'bin', executable);
	return existsSync(path) ? path : undefined;
}

export class MineruOcrProvider {
	readonly engine = 'mineru' as const;

	private get python(): string {
		return process.env.PDF2EPUB_PYTHON || projectExecutable('mineru', 'python') || 'python3';
	}

	private get glmPython(): string {
		return process.env.PDF2EPUB_GLM_PYTHON || projectExecutable('glm-ocr', 'python') || this.python;
	}

	async getPdfPageCount(pdfPath: string): Promise<number> {
		const response = await runLocalOcr('PDF page counter', this.python, [
			PDF_HELPER,
			'count',
			resolve(pdfPath),
		]);
		return z.number().int().positive().parse(Number(response.trim()));
	}

	private async renderImages(
		pdfPath: string,
		jobs: Omit<RenderPageImageOptions, 'pdfPath'>[],
		dir: string,
	): Promise<void> {
		if (!jobs.length) return;
		const requestPath = join(dir, 'render-jobs.json');
		await writeFile(requestPath, JSON.stringify(jobs.map(job => ({ dpi: 200, ...job }))));
		await runLocalOcr('PDF renderer', this.python, [
			PDF_HELPER,
			'render',
			resolve(pdfPath),
			requestPath,
		]);
	}

	private async inspectLayout(
		pdfPath: string,
		documents: readonly PageDocument[],
		dir: string,
		headingsOnly = false,
	) {
		const probes = [
			...selectHeadingProbes(documents),
			...(headingsOnly
				? []
				: [
						...selectLayoutProbes(documents),
						...selectCodeLineProbes(documents),
						...selectCodeIndentationProbes(documents),
						...selectProseStyleProbes(documents),
					]),
		];
		if (!probes.length) return [];
		const request = join(dir, 'layout-jobs.json');
		const response = join(dir, 'layout-results.json');
		await writeFile(request, JSON.stringify(probes));
		await runLocalOcr('PDF layout probe', this.python, [
			PDF_HELPER,
			'inspect-layout',
			pdfPath,
			request,
			response,
		]);
		return findingsSchema.parse(JSON.parse(await readFile(response, 'utf8')));
	}

	private async readMineruPages(
		mineru: string,
		pdfPath: string,
		archivePath: string,
		pages: readonly number[],
		all = false,
	) {
		await runLocalOcr(
			'MinerU Standard',
			mineru,
			[
				'parse',
				pdfPath,
				'--tier',
				'standard',
				'--ocr-mode',
				'ocr',
				'--pages',
				all ? 'all' : pages.join(','),
				'--format',
				'zip',
				'-o',
				archivePath,
			],
			{ showProgress: true },
		);
		return importMineruArchive(await readFile(archivePath), pages);
	}

	async renderPageImage({ pdfPath, ...job }: RenderPageImageOptions): Promise<string> {
		const outputPath = resolve(job.outputPath);
		await mkdir(dirname(outputPath), { recursive: true });
		const dir = await mkdtemp(join(dirname(outputPath), '.pdf2epub-render-'));
		try {
			const renderedPath = join(dir, 'page.png');
			await this.renderImages(pdfPath, [{ ...job, outputPath: renderedPath }], dir);
			await rename(renderedPath, outputPath);
			return outputPath;
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	async recognizePages(options: OcrRecognizeOptions): Promise<MineruScanResult> {
		const pdfPath = resolve(options.pdfPath);
		const totalPages = await this.getPdfPageCount(pdfPath);
		const requested = options.pages;
		const pages =
			requested === 'all'
				? Array.from({ length: totalPages }, (_, index) => index + 1)
				: [...new Set(requested)].sort((a, b) => a - b);
		if (
			!pages.length ||
			pages.some(page => !Number.isInteger(page) || page < 1 || page > totalPages)
		) {
			throw new Error(`Requested pages must be within 1–${totalPages}.`);
		}

		const mineru =
			process.env.PDF2EPUB_MINERU || projectExecutable('mineru', 'mineru-kit') || 'mineru-kit';
		await prepareOcrModels(mineru, this.glmPython);
		const dir = await mkdtemp(join(tmpdir(), 'pdf2epub-mineru-'));
		try {
			const { documents, assets } = await this.readMineruPages(
				mineru,
				pdfPath,
				join(dir, 'mineru.zip'),
				pages,
				requested === 'all',
			);
			correctContextualComplexity(documents);
			options.onPageProgress?.(documents.length, pages.length);

			const findings = await this.inspectLayout(pdfPath, documents, dir);
			const layout = findings.filter(
				finding => finding.kind === 'columns' || finding.kind === 'trailing-text',
			);
			const codeLines = findings.filter(finding => finding.kind === 'code-lines');
			const codeIndentation = findings.filter(finding => finding.kind === 'code-indentation');
			const focusedLines = new Map(
				codeLines.map(finding => [finding.id, new Set(finding.rows.map(row => row.index))]),
			);
			const crops = selectGlmCrops(documents, focusedLines);
			const cropJobs = [
				...crops.map(({ page, block }) => ({ id: block.id, page, crop: block.bbox })),
				...recoveredRegionCrops(layout),
				...punctuationCrops(codeLines),
			].map(job => ({ ...job, outputPath: join(dir, `${job.id}.png`), dpi: options.dpi ?? 220 }));
			const renderAssets = assets.flatMap(asset =>
				'data' in asset
					? []
					: [
							{
								page: asset.page,
								outputPath: join(dir, asset.path),
								...(asset.crop ? { crop: asset.crop } : {}),
								dpi: options.dpi ?? 220,
							},
						],
			);
			await this.renderImages(pdfPath, [...cropJobs, ...renderAssets], dir);

			if (cropJobs.length) {
				const request = join(dir, 'glm-jobs.json');
				const response = join(dir, 'glm-results.json');
				await writeFile(
					request,
					JSON.stringify(
						cropJobs.map(({ id, outputPath }) => ({
							id,
							imagePath: outputPath,
						})),
					),
				);
				await runLocalOcr('GLM-OCR', this.glmPython, [PDF_HELPER, 'glm', request, response], {
					showProgress: true,
				});
				const raw: unknown = JSON.parse(await readFile(response, 'utf8'));
				const readings = new Map(readingsSchema.parse(raw).map(result => [result.id, result.text]));
				const codeReadings = applyLayoutReadings(documents, layout, readings);
				for (const { block } of crops)
					applyGlmReading(block, codeReadings.get(block.id) ?? readings.get(block.id) ?? null);
				applyCodeLineReadings(documents, codeLines, readings);
			}

			applyCodeIndentation(documents, codeIndentation);
			const headings = findings.filter(finding => finding.kind === 'heading');
			const priorPages = headingContextPages(documents, headings);
			let headingDocuments = documents;
			if (priorPages.length) {
				const context = await this.readMineruPages(
					mineru,
					pdfPath,
					join(dir, 'heading-context.zip'),
					priorPages,
				);
				const contextStyles = await this.inspectLayout(pdfPath, context.documents, dir, true);
				headingDocuments = [...context.documents, ...documents];
				headings.push(...contextStyles.filter(style => style.kind === 'heading'));
			}
			applyHeadingHierarchy(headingDocuments, headings);
			applyProseStyles(
				documents,
				findings.filter(finding => finding.kind === 'prose-style'),
				headings,
			);
			formatInlineIdentifiers(documents);
			for (const { blocks, frontmatter } of documents) {
				frontmatter.flaggedBlocks = blocks.filter(block => block.confidence.flagged).length;
				if (frontmatter.flaggedBlocks) {
					frontmatter.status = 'needs-review';
					frontmatter.confidence = Math.min(...blocks.map(block => block.confidence.composite));
				}
			}
			linkCodeContinuations(documents);
			linkParagraphContinuations(documents);
			return {
				totalPages,
				documents,
				assets: await Promise.all(
					assets.map(async asset => ({
						path: asset.path,
						data: 'data' in asset ? asset.data : await readFile(join(dir, asset.path)),
					})),
				),
			};
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
}
