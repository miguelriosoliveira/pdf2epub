import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
	blockKindToRegionKind,
	type CapturedBlockProvenance,
	type CapturedObservation,
	type CapturedPageProvenance,
	type CapturedSubstitution,
	isValidMeasuredBBox,
	recordSubstitutions,
	snapshotText,
} from '../coverage/provenance.ts';
import { unionMeasuredBBoxes } from '../geometry.ts';
import { linkCodeContinuations } from '../nlp/code-structure.ts';
import { linkParagraphContinuations } from '../nlp/layout-reconstructor.ts';
import type { NormalizedBBox, PageDocument } from '../types/domain.ts';
import { resolveFilePath } from '../workspace-path.ts';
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

export interface MineruScanResult {
	totalPages: number;
	documents: PageDocument[];
	assets: { path: string; data: Uint8Array }[];
	provenance: CapturedPageProvenance[];
}

export const GLM_OCR_VERSION = 'glm-ocr:model=unknown';

/**
 * Attach secondary GLM-OCR observations (both agreements and disagreements, plus
 * targeted code-line and layout-recovery crops) onto MinerU provenance before
 * temporary crop files and archives are discarded. Never promotes unmeasured
 * placeholder boxes to measured evidence.
 */
export function attachMineruGlmProvenance(options: {
	provenance: readonly CapturedPageProvenance[];
	documents: readonly PageDocument[];
	cropBoxes: ReadonlyMap<string, NormalizedBBox>;
	readings: ReadonlyMap<string, string | null>;
	codeLineOwners?: ReadonlyMap<string, string>;
	substitutions?: ReadonlyMap<string, readonly CapturedSubstitution[]>;
}): CapturedPageProvenance[] {
	// Clone provenance blocks so caller-owned arrays are never mutated in place.
	const blockProvById = new Map<string, CapturedBlockProvenance>();
	const pageProvByPage = new Map<number, CapturedPageProvenance>();
	for (const pageProv of options.provenance) {
		const clonedBlocks = pageProv.blocks.map(bp => ({
			...bp,
			observations: bp.observations.map(o => ({ ...o })),
		}));
		pageProvByPage.set(pageProv.page, { ...pageProv, blocks: clonedBlocks });
		for (const bp of clonedBlocks) {
			blockProvById.set(bp.blockId, bp);
		}
	}

	const finalBlockIds = new Set(options.documents.flatMap(doc => doc.blocks.map(b => b.id)));
	const resolveOwnerId = (jobId: string): string => {
		const mappedCodeOwner = options.codeLineOwners?.get(jobId);
		if (mappedCodeOwner) return mappedCodeOwner;
		if (jobId.endsWith('-left') || jobId.endsWith('-right')) {
			return jobId.replace(/-(?:left|right)$/, '');
		}
		if (jobId.endsWith('-tail')) {
			const baseId = jobId.slice(0, -'-tail'.length);
			const recoveredId = `${baseId}-recovered-text`;
			return finalBlockIds.has(recoveredId) ? recoveredId : baseId;
		}
		return jobId;
	};

	const recoveredObservationsByOwner = new Map<string, CapturedObservation[]>();
	for (const [jobId, reading] of options.readings) {
		if (reading === null) continue;
		const ownerId = resolveOwnerId(jobId);
		const target = blockProvById.get(ownerId);
		const cropBox =
			options.cropBoxes.get(jobId) ?? (target?.bboxMeasured ? target.bbox : undefined);
		if (!cropBox || !isValidMeasuredBBox(cropBox)) continue;
		const obs: CapturedObservation = {
			source: 'glm-ocr',
			version: GLM_OCR_VERSION,
			bbox: cropBox,
			bboxMeasured: true,
			text: reading,
		};
		if (target) {
			target.observations.push(obs);
		} else {
			const list = recoveredObservationsByOwner.get(ownerId) ?? [];
			list.push(obs);
			recoveredObservationsByOwner.set(ownerId, list);
		}
	}

	return options.documents.map(doc => {
		const page = doc.frontmatter.page;
		const existingPage = pageProvByPage.get(page);
		const blocks: CapturedBlockProvenance[] = doc.blocks.map(block => {
			const existing = blockProvById.get(block.id);
			if (existing) {
				let finalKind = existing.kind;
				if (block.kind === 'table' && existing.kind === 'code') finalKind = 'table';
				else if (existing.kind === 'heading' && block.kind === 'paragraph') finalKind = 'prose';
				const leftBox = options.cropBoxes.get(`${block.id}-left`);
				const rightBox = options.cropBoxes.get(`${block.id}-right`);
				const updatedBox =
					finalKind === 'table' && existing.kind === 'code' && leftBox && rightBox
						? (unionMeasuredBBoxes([existing.bbox, leftBox, rightBox]) ?? existing.bbox)
						: existing.bbox;
				const substitutions = options.substitutions?.get(block.id) ?? [];
				return {
					...existing,
					kind: finalKind,
					bbox: updatedBox,
					extractedText: block.text,
					...(substitutions.length > 0 ? { substitutions: [...substitutions] } : {}),
				};
			}

			const tailJobId = block.id.endsWith('-recovered-text')
				? `${block.id.slice(0, -'-recovered-text'.length)}-tail`
				: block.id;
			const measuredCropBox = options.cropBoxes.get(tailJobId) ?? options.cropBoxes.get(block.id);
			const bboxMeasured = isValidMeasuredBBox(measuredCropBox);
			const observations = bboxMeasured ? (recoveredObservationsByOwner.get(block.id) ?? []) : [];
			return {
				blockId: block.id,
				kind: blockKindToRegionKind(block),
				bbox: bboxMeasured ? measuredCropBox : block.bbox,
				bboxMeasured,
				observations,
				extractedText: block.text,
			};
		});
		const printedLabel = existingPage?.printedLabel ?? doc.frontmatter.printedPage;
		return {
			page,
			...(printedLabel ? { printedLabel } : {}),
			blocks,
		};
	});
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
		const outputPath = resolveFilePath(job.outputPath);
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
			const {
				documents,
				assets,
				provenance: initialProvenance,
			} = await this.readMineruPages(
				mineru,
				pdfPath,
				join(dir, 'mineru.zip'),
				pages,
				requested === 'all',
			);
			correctContextualComplexity(documents);
			const substitutions = new Map<string, CapturedSubstitution[]>();
			let textSnapshot = snapshotText(documents);
			const capturePhase = (rule: string, evidence: string[]): void => {
				recordSubstitutions(textSnapshot, documents, { rule, evidence }, substitutions);
				textSnapshot = snapshotText(documents);
			};
			capturePhase('contextual-complexity-review', ['complexity-context']);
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
			const punctJobs = punctuationCrops(codeLines);
			const cropJobs = [
				...crops.map(({ page, block }) => ({ id: block.id, page, crop: block.bbox })),
				...recoveredRegionCrops(layout),
				...punctJobs,
			].map(job => ({ ...job, outputPath: join(dir, `${job.id}.png`), dpi: options.dpi ?? 220 }));
			const cropBoxes = new Map<string, NormalizedBBox>(cropJobs.map(job => [job.id, job.crop]));
			const codeLineOwners = new Map<string, string>();
			for (const finding of codeLines) {
				for (const row of finding.rows) {
					codeLineOwners.set(`${finding.id}-line-${row.index}`, finding.id);
				}
			}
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

			let glmReadings = new Map<string, string | null>();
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
				glmReadings = new Map(readingsSchema.parse(raw).map(result => [result.id, result.text]));
				const codeReadings = applyLayoutReadings(documents, layout, glmReadings);
				for (const { block } of crops)
					applyGlmReading(block, codeReadings.get(block.id) ?? glmReadings.get(block.id) ?? null);
				applyCodeLineReadings(documents, codeLines, glmReadings);
			}
			capturePhase('layout-and-code-readings', [
				'source-geometry',
				'glm-ocr',
				'printed-line-numbers',
				'pdf-text-layer',
			]);

			applyCodeIndentation(documents, codeIndentation);
			capturePhase('code-indentation', [
				'source-rows',
				'printed-line-numbers',
				'glm-ocr',
				'pdf-text-layer',
			]);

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
			capturePhase('structure-and-style', ['layout-findings', 'source-geometry']);

			formatInlineIdentifiers(documents);
			capturePhase('inline-identifier-formatting', ['code-context', 'identifier-syntax']);

			for (const { blocks, frontmatter } of documents) {
				frontmatter.flaggedBlocks = blocks.filter(block => block.confidence.flagged).length;
				if (frontmatter.flaggedBlocks) {
					frontmatter.status = 'needs-review';
					frontmatter.confidence = Math.min(...blocks.map(block => block.confidence.composite));
				}
			}
			linkCodeContinuations(documents);
			linkParagraphContinuations(documents);
			const provenance = attachMineruGlmProvenance({
				provenance: initialProvenance,
				documents,
				cropBoxes,
				readings: glmReadings,
				codeLineOwners,
				substitutions,
			});
			return {
				totalPages,
				documents,
				assets: await Promise.all(
					assets.map(async asset => ({
						path: asset.path,
						data: 'data' in asset ? asset.data : await readFile(join(dir, asset.path)),
					})),
				),
				provenance,
			};
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
}
