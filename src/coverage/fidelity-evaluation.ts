import type { PageDocument } from '../types/domain.ts';
import {
	collectPackagedRegionText,
	type ExactFidelityRegion,
	type FidelitySampleKind,
	normalizeExactRegionForScoring,
	normalizeProseForScoring,
	type ProseFidelitySegment,
	scoreExactRegions,
	scoreProseSegments,
} from './fidelity-benchmark.ts';
import type { FidelityBenchmarkManifest } from './fidelity-manifest.ts';
import { decodeHtmlEntities, stripMarkupTags } from './html-entities.ts';
import type { CheckpointOutputItem, NavigationTarget, SourceInventoryInput } from './matcher.ts';
import type {
	PackagedAssetCheck,
	PackagedEpubVerificationResult,
	PackagedTraceEntry,
} from './packaging.ts';

type FidelityBook = FidelityBenchmarkManifest['books'][number];
type FidelityAnnotation = FidelityBook['annotations'][number];

const PROSE_KINDS = new Set(['prose', 'heading', 'footnote', 'caption']);
const RELEASE_BLOCKING_FINDING_CATEGORIES = new Set([
	'missing',
	'duplicate',
	'clipped',
	'order',
	'unsupported',
	'mark',
	'false-exclusion',
	'continuity',
	'contradiction',
	'uncertain',
]);

type ContentErrorCounts = {
	comparedRegions: number;
	mismatchedRegions: number;
	flaggedErrors: number;
	missedErrors: number;
	falsePositiveFlags: number;
};

function countVisualMarks(annotation: FidelityAnnotation): number {
	if (annotation.kind === 'visual-mark') return Math.max(1, annotation.marks?.length ?? 0);
	return annotation.marks?.length ?? 0;
}

function proseMismatch(
	annotation: FidelityAnnotation,
	observation: ReturnType<typeof collectPackagedRegionText>[number] | undefined,
): boolean | null {
	if (observation?.verifiedImageFallback) return null;
	if (!observation || observation.outputText === null) return true;
	return (
		normalizeProseForScoring(annotation.referenceText ?? '') !==
		normalizeProseForScoring(observation.outputText)
	);
}

function exactRegionMismatch(exactRegion: ExactFidelityRegion | undefined): boolean | null {
	if (exactRegion?.verifiedImageFallback) return null;
	if (exactRegion?.outputText === undefined) return true;
	return (
		normalizeExactRegionForScoring(exactRegion.referenceText) !==
		normalizeExactRegionForScoring(exactRegion.outputText)
	);
}

function contentMismatch(
	annotation: FidelityAnnotation,
	observation: ReturnType<typeof collectPackagedRegionText>[number] | undefined,
	exactRegion: ExactFidelityRegion | undefined,
): boolean | null {
	if (PROSE_KINDS.has(annotation.kind) && annotation.referenceText !== undefined) {
		return proseMismatch(annotation, observation);
	}
	if (annotation.kind === 'code' || annotation.kind === 'equation' || annotation.kind === 'table') {
		return exactRegionMismatch(exactRegion);
	}
	return null;
}

function scoreContentErrorsForSample(
	book: FidelityBook,
	sample: FidelitySampleKind,
	observationById: ReadonlyMap<string, ReturnType<typeof collectPackagedRegionText>[number]>,
	exactById: ReadonlyMap<string, ExactFidelityRegion>,
	workspacePages: readonly PageDocument[],
): ContentErrorCounts {
	const counts: ContentErrorCounts = {
		comparedRegions: 0,
		mismatchedRegions: 0,
		flaggedErrors: 0,
		missedErrors: 0,
		falsePositiveFlags: 0,
	};
	for (const annotation of book.annotations) {
		if (annotation.sample !== sample) continue;
		const mismatch = contentMismatch(
			annotation,
			observationById.get(annotation.id),
			exactById.get(annotation.id),
		);
		if (mismatch === null) continue;
		counts.comparedRegions += 1;
		const flagged = isFlaggedAnnotation(annotation, workspacePages);
		if (mismatch) {
			counts.mismatchedRegions += 1;
			if (flagged) counts.flaggedErrors += 1;
			else counts.missedErrors += 1;
		} else if (flagged) {
			counts.falsePositiveFlags += 1;
		}
	}
	return counts;
}

function coverageKind(
	annotation: FidelityAnnotation,
): SourceInventoryInput['regions'][number]['kind'] {
	return annotation.kind === 'visual-mark' ? 'annotation' : annotation.kind;
}

function referenceTextForInventory(annotation: FidelityAnnotation): string | undefined {
	if (annotation.referenceText !== undefined) return annotation.referenceText;
	if (!annotation.tableCells) return undefined;
	return annotation.tableCells
		.slice()
		.sort((left, right) => left.row - right.row || left.column - right.column)
		.map(cell => cell.referenceText)
		.join('\n');
}

function sourceRegionCoverage(
	source: FidelityAnnotation['bbox'],
	crop: FidelityAnnotation['bbox'],
): number {
	const sourceArea = source.width * source.height;
	if (sourceArea <= 0) return 0;
	const left = Math.max(source.x, crop.x);
	const top = Math.max(source.y, crop.y);
	const right = Math.min(source.x + source.width, crop.x + crop.width);
	const bottom = Math.min(source.y + source.height, crop.y + crop.height);
	if (right <= left || bottom <= top) return 0;
	return ((right - left) * (bottom - top)) / sourceArea;
}

/** Bind complete source-image blocks to independent annotations by page, kind, and box. */
export function bindFidelityFallbacksToAnnotations(
	pages: readonly PageDocument[],
	annotations: readonly FidelityAnnotation[],
): PageDocument[] {
	const annotationsByPage = new Map<number, FidelityAnnotation[]>();
	for (const annotation of annotations) {
		const pageAnnotations = annotationsByPage.get(annotation.page) ?? [];
		pageAnnotations.push(annotation);
		annotationsByPage.set(annotation.page, pageAnnotations);
	}
	return pages.map(page => ({
		...page,
		blocks: page.blocks.map(block => {
			if (!block.sourceImage) return block;
			const candidates = (annotationsByPage.get(page.frontmatter.page) ?? [])
				.filter(annotation => coverageKind(annotation) === block.sourceImage?.kind)
				.filter(annotation => sourceRegionCoverage(annotation.bbox, block.bbox) >= 0.98)
				.map(annotation => annotation.id);
			if (candidates.length === 0) return block;
			return {
				...block,
				sourceImage: { ...block.sourceImage, regionIds: candidates },
			};
		}),
	}));
}

/** Convert the independently authored private annotations to the verifier's source inventory. */
export function sourceInventoryFromFidelityBook(book: FidelityBook): SourceInventoryInput {
	return {
		selectedPages: book.pageAudits.map(audit => audit.page).sort((left, right) => left - right),
		regions: book.annotations.map(annotation => {
			const referenceText = referenceTextForInventory(annotation);
			const tableSpans = annotation.tableCells?.map(cell => ({
				row: cell.row,
				col: cell.column,
				rowSpan: cell.rowSpan,
				colSpan: cell.colSpan,
			}));
			const marks =
				annotation.marks ??
				(annotation.kind === 'visual-mark'
					? [{ kind: 'visual-mark', bbox: annotation.bbox }]
					: undefined);
			return {
				id: annotation.id,
				page: annotation.page,
				order: annotation.order,
				kind: coverageKind(annotation),
				bbox: annotation.bbox,
				...(annotation.column !== undefined ? { column: annotation.column } : {}),
				lines:
					referenceText === undefined ? [] : [{ bbox: annotation.bbox, nativeText: referenceText }],
				...(referenceText !== undefined
					? { expectedLineCount: Math.max(1, referenceText.split('\n').length) }
					: {}),
				...(marks ? { marks } : {}),
				relationships: [],
				...(tableSpans ? { tableSpans } : {}),
			};
		}),
	};
}

function tableCellText(raw: string): string {
	return decodeHtmlEntities(stripMarkupTags(raw)).normalize('NFC');
}

function readPositiveSpan(attrs: string, name: 'rowspan' | 'colspan'): number {
	const match = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*["']?(\d+)`, 'iu').exec(attrs);
	const value = Number.parseInt(match?.[1] ?? '1', 10);
	return Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function outputTableCells(rawHtml: string) {
	const occupied = new Set<string>();
	const cells: Array<{
		row: number;
		column: number;
		rowSpan: number;
		colSpan: number;
		referenceText: string;
		empty: boolean;
	}> = [];
	const rows = [...rawHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];
	for (const [row, rowMatch] of rows.entries()) {
		const rowHtml = rowMatch[1] ?? '';
		let column = 0;
		const rowCells = /<(td|th)\b([^>]*)>([\s\S]*?)<\/\1\s*>/giu;
		for (const cellMatch of rowHtml.matchAll(rowCells)) {
			while (occupied.has(`${row}:${column}`)) column += 1;
			const attrs = cellMatch[2] ?? '';
			const rowSpan = readPositiveSpan(attrs, 'rowspan');
			const colSpan = readPositiveSpan(attrs, 'colspan');
			const text = tableCellText(cellMatch[3] ?? '');
			cells.push({ row, column, rowSpan, colSpan, referenceText: text, empty: text.length === 0 });
			for (let rowOffset = 0; rowOffset < rowSpan; rowOffset += 1) {
				for (let colOffset = 0; colOffset < colSpan; colOffset += 1) {
					occupied.add(`${row + rowOffset}:${column + colOffset}`);
				}
			}
			column += colSpan;
		}
	}
	return cells;
}

function tableSignature(
	cells: readonly {
		row: number;
		column: number;
		rowSpan: number;
		colSpan: number;
		referenceText: string;
		empty: boolean;
	}[],
): string {
	return JSON.stringify(
		cells
			.slice()
			.sort((left, right) => left.row - right.row || left.column - right.column)
			.map(cell => ({
				row: cell.row,
				column: cell.column,
				rowSpan: cell.rowSpan,
				colSpan: cell.colSpan,
				referenceText: tableCellText(cell.referenceText),
				empty: cell.empty,
			})),
	);
}

function verifiedImageFallback(
	regionId: string,
	outputs: readonly { location: string }[],
	items: readonly CheckpointOutputItem[],
	assets: readonly PackagedAssetCheck[],
): boolean {
	const itemByLocation = new Map(items.map(item => [item.location, item]));
	return outputs.some(output => {
		const item = itemByLocation.get(output.location);
		const evidence = item?.asset;
		if (
			!evidence?.present ||
			!evidence.src ||
			!evidence.sha256 ||
			!evidence.fallbackReason?.trim() ||
			!evidence.fallbackRegionIds?.includes(regionId)
		) {
			return false;
		}
		return assets.some(
			asset =>
				asset.present &&
				asset.validBytes &&
				asset.sha256 === evidence.sha256 &&
				asset.src === evidence.src,
		);
	});
}

function verifiedPackagedImage(
	item: CheckpointOutputItem,
	assets: readonly PackagedAssetCheck[],
): boolean {
	const evidence = item.asset;
	if (!evidence?.present || !evidence.src || !evidence.sha256) return false;
	return assets.some(
		asset =>
			asset.present &&
			asset.validBytes &&
			asset.src === evidence.src &&
			asset.sha256 === evidence.sha256,
	);
}

export type TableCellFidelityScore = {
	total: number;
	matched: number;
	missing: number;
	changed: number;
	extra: number;
	verifiedImageFallbacks: number;
	matchRate: number | null;
	preservationRate: number | null;
};

function scoreTableCells(
	referenceCells: NonNullable<FidelityAnnotation['tableCells']>,
	outputCells: ReturnType<typeof outputTableCells>,
	verifiedImageFallback = false,
): TableCellFidelityScore {
	let matched = 0;
	let missing = 0;
	let changed = 0;
	const verifiedImageFallbacks = verifiedImageFallback ? referenceCells.length : 0;
	const outputByCoordinate = new Map(outputCells.map(cell => [`${cell.row}:${cell.column}`, cell]));
	const expectedCoordinates = new Set(referenceCells.map(cell => `${cell.row}:${cell.column}`));
	for (const reference of verifiedImageFallback ? [] : referenceCells) {
		const key = `${reference.row}:${reference.column}`;
		const output = outputByCoordinate.get(key);
		if (!output) {
			missing += 1;
		} else if (
			output.rowSpan === reference.rowSpan &&
			output.colSpan === reference.colSpan &&
			output.empty === reference.empty &&
			tableCellText(output.referenceText) === tableCellText(reference.referenceText)
		) {
			matched += 1;
		} else {
			changed += 1;
		}
	}
	const extra = outputCells.filter(
		cell => !expectedCoordinates.has(`${cell.row}:${cell.column}`),
	).length;
	return {
		total: referenceCells.length,
		matched,
		missing,
		changed,
		extra,
		verifiedImageFallbacks,
		matchRate: referenceCells.length === 0 ? null : matched / referenceCells.length,
		preservationRate:
			referenceCells.length === 0
				? null
				: (matched + verifiedImageFallbacks) / referenceCells.length,
	};
}

/** Score annotated table cells while preserving whitespace and recording verified image crops. */
export function scoreFidelityTableCells(
	referenceCells: NonNullable<FidelityAnnotation['tableCells']>,
	rawHtml: string | undefined,
	verifiedImageFallback = false,
): TableCellFidelityScore {
	return scoreTableCells(
		referenceCells,
		rawHtml === undefined ? [] : outputTableCells(rawHtml),
		verifiedImageFallback,
	);
}

export function areTableCellsPreserved(score: TableCellFidelityScore): boolean {
	return score.total === 0 || (score.preservationRate === 1 && score.extra === 0);
}

function emptyTableCellScore(): TableCellFidelityScore {
	return {
		total: 0,
		matched: 0,
		missing: 0,
		changed: 0,
		extra: 0,
		verifiedImageFallbacks: 0,
		matchRate: null,
		preservationRate: null,
	};
}

function sumTableCellScores(scores: readonly ReturnType<typeof scoreTableCells>[]) {
	return scores.reduce(
		(total, score) => ({
			total: total.total + score.total,
			matched: total.matched + score.matched,
			missing: total.missing + score.missing,
			changed: total.changed + score.changed,
			extra: total.extra + score.extra,
			verifiedImageFallbacks: total.verifiedImageFallbacks + score.verifiedImageFallbacks,
			matchRate:
				total.total + score.total === 0
					? null
					: (total.matched + score.matched) / (total.total + score.total),
			preservationRate:
				total.total + score.total === 0
					? null
					: (total.matched +
							score.matched +
							total.verifiedImageFallbacks +
							score.verifiedImageFallbacks) /
						(total.total + score.total),
		}),
		emptyTableCellScore(),
	);
}

function isFlaggedAnnotation(
	annotation: FidelityAnnotation,
	pages: readonly PageDocument[],
): boolean {
	const page = pages.find(candidate => candidate.frontmatter.page === annotation.page);
	if (!page) return false;
	return page.blocks.some(
		block => block.confidence.flagged && sourceRegionCoverage(annotation.bbox, block.bbox) >= 0.5,
	);
}

function emptyExactScore() {
	return scoreExactRegions([]);
}

export type FidelityBookEvaluation = {
	prose: ReturnType<typeof scoreProseSegments>;
	exact: ReturnType<typeof scoreExactRegions>;
	imageFallbacks: { overall: number; bySample: Record<FidelitySampleKind, number> };
	tableCells: {
		overall: ReturnType<typeof emptyTableCellScore>;
		bySample: Record<FidelitySampleKind, ReturnType<typeof emptyTableCellScore>>;
	};
	figures: {
		overall: { expected: number; intact: number; missing: number; preservationRate: number | null };
		bySample: Record<
			FidelitySampleKind,
			{ expected: number; intact: number; missing: number; preservationRate: number | null }
		>;
	};
	contentErrors: {
		overall: {
			comparedRegions: number;
			mismatchedRegions: number;
			flaggedErrors: number;
			missedErrors: number;
			falsePositiveFlags: number;
		};
		bySample: Record<
			FidelitySampleKind,
			{
				comparedRegions: number;
				mismatchedRegions: number;
				flaggedErrors: number;
				missedErrors: number;
				falsePositiveFlags: number;
			}
		>;
	};
	structure: {
		findingCounts: Record<string, number>;
		findingCountsBySample: Record<FidelitySampleKind, Record<string, number>>;
		expectedChapters: number;
		matchedChapterNavigation: number;
		allChaptersNavigable: boolean;
		packageStatus: PackagedEpubVerificationResult['packageStatus'];
		packageErrorCodes: string[];
		visualMarks: {
			expected: number;
			failed: number;
			preserved: number;
			bySample: Record<FidelitySampleKind, { expected: number; failed: number; preserved: number }>;
		};
	};
	releaseChecks: Record<string, boolean>;
};

function normalizedChapterText(value: string): string {
	return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/** Match each reviewed chapter to a navigation link targeting its actual packaged chapter file. */
export function scoreChapterNavigation(
	chapters: readonly FidelityBook['chapters'][number][],
	trace: readonly PackagedTraceEntry[],
	navigationTargets: readonly NavigationTarget[],
): { matched: number; expected: number; allNavigable: boolean } {
	let matched = 0;
	for (const chapter of chapters) {
		const expectedFiles = new Set(
			trace
				.filter(
					entry =>
						entry.kind === 'heading' &&
						entry.sourcePages.includes(chapter.startPage) &&
						normalizedChapterText(entry.textPreview) === normalizedChapterText(chapter.title),
				)
				.map(entry => entry.chapterFilename),
		);
		if (expectedFiles.size !== 1) continue;
		const expectedFile = expectedFiles.values().next().value;
		if (!expectedFile) continue;
		const hasTarget = navigationTargets.some(target => {
			const label = normalizedChapterText(target.label);
			const targetFile = target.href.split('#', 1)[0]?.split('/').at(-1);
			return label === normalizedChapterText(chapter.title) && targetFile === expectedFile;
		});
		if (hasTarget) matched += 1;
	}
	return { matched, expected: chapters.length, allNavigable: matched === chapters.length };
}

/** Score source annotations only against the parsed, packaged EPUB artifact. */
export function evaluatePackagedFidelity(
	book: FidelityBook,
	verification: PackagedEpubVerificationResult,
	workspacePages: readonly PageDocument[] = [],
): FidelityBookEvaluation {
	const items = verification.checkpointInput?.items ?? [];
	const verifiedRegions = verification.verified?.regions ?? [];
	const regionById = new Map(verifiedRegions.map(region => [region.id, region]));
	const itemByLocation = new Map(items.map(item => [item.location, item]));
	const packagedText = collectPackagedRegionText(
		book.annotations.map(annotation => {
			const verifiedRegion = regionById.get(annotation.id);
			const fallback = verifiedRegion
				? verifiedImageFallback(
						verifiedRegion.id,
						verifiedRegion.outputs,
						items,
						verification.assets,
					)
				: false;
			return {
				id: annotation.id,
				outputs: verifiedRegion?.outputs ?? [],
				verifiedImageFallback: fallback,
			};
		}),
		items,
	);
	const observationById = new Map(
		packagedText.map(observation => [observation.regionId, observation]),
	);
	const imageFallbacksBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => [
			sample,
			book.annotations.filter(
				annotation =>
					annotation.sample === sample &&
					observationById.get(annotation.id)?.verifiedImageFallback === true,
			).length,
		]),
	) as Record<FidelitySampleKind, number>;

	const proseSegments = book.annotations.flatMap<ProseFidelitySegment>(annotation => {
		if (!PROSE_KINDS.has(annotation.kind) || annotation.referenceText === undefined) return [];
		const observation = observationById.get(annotation.id);
		const common = {
			id: annotation.id,
			sample: annotation.sample as FidelitySampleKind,
			referenceText: annotation.referenceText,
		};
		if (observation?.verifiedImageFallback) {
			return [{ ...common, disposition: 'verified-image-fallback' as const }];
		}
		if (observation?.outputText === null || observation === undefined) {
			return [{ ...common, disposition: 'missing' as const }];
		}
		return [{ ...common, disposition: 'text' as const, outputText: observation.outputText }];
	});

	const exactRegions = book.annotations.flatMap<ExactFidelityRegion>(annotation => {
		if (
			annotation.kind !== 'code' &&
			annotation.kind !== 'equation' &&
			annotation.kind !== 'table'
		) {
			return [];
		}
		const observation = observationById.get(annotation.id);
		const verifiedRegion = regionById.get(annotation.id);
		const fallback = observation?.verifiedImageFallback ?? false;
		let referenceText = annotation.referenceText ?? '';
		let outputText = observation?.outputText ?? undefined;
		if (annotation.kind === 'table') {
			const referenceCells = annotation.tableCells ?? [];
			referenceText = tableSignature(referenceCells);
			const tableOutput = verifiedRegion?.outputs
				.map(link => itemByLocation.get(link.location)?.text)
				.filter((text): text is string => text !== undefined)
				.join('\n');
			outputText =
				tableOutput === undefined ? undefined : tableSignature(outputTableCells(tableOutput));
		}
		return [
			{
				id: annotation.id,
				sample: annotation.sample as FidelitySampleKind,
				kind: annotation.kind === 'equation' ? 'math' : annotation.kind,
				referenceText,
				...(outputText !== undefined ? { outputText } : {}),
				...(fallback ? { verifiedImageFallback: true } : {}),
			},
		];
	});

	const prose = scoreProseSegments(proseSegments);
	const exact = exactRegions.length ? scoreExactRegions(exactRegions) : emptyExactScore();
	const exactById = new Map(exactRegions.map(region => [region.id, region]));
	const tableCellScoresBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => [
			sample,
			sumTableCellScores(
				book.annotations
					.filter(annotation => annotation.kind === 'table' && annotation.sample === sample)
					.map(annotation => {
						const verifiedRegion = regionById.get(annotation.id);
						const raw = verifiedRegion?.outputs
							.map(link => itemByLocation.get(link.location)?.text)
							.filter((text): text is string => text !== undefined)
							.join('\n');
						return scoreFidelityTableCells(
							annotation.tableCells ?? [],
							raw,
							observationById.get(annotation.id)?.verifiedImageFallback === true,
						);
					}),
			),
		]),
	) as FidelityBookEvaluation['tableCells']['bySample'];
	const tableCells = {
		overall: sumTableCellScores(Object.values(tableCellScoresBySample)),
		bySample: tableCellScoresBySample,
	};
	const figureScoresBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => {
			const figures = book.annotations.filter(
				annotation => annotation.kind === 'figure' && annotation.sample === sample,
			);
			const intact = figures.filter(annotation => {
				const region = regionById.get(annotation.id);
				return Boolean(
					region?.outputs.some(link => {
						const item = itemByLocation.get(link.location);
						return item?.kind === 'figure' && verifiedPackagedImage(item, verification.assets);
					}),
				);
			}).length;
			return [
				sample,
				{
					expected: figures.length,
					intact,
					missing: figures.length - intact,
					preservationRate: figures.length === 0 ? null : intact / figures.length,
				},
			];
		}),
	) as FidelityBookEvaluation['figures']['bySample'];
	const figures = {
		overall: (['random', 'difficult'] as const).reduce(
			(total, sample) => {
				const current = figureScoresBySample[sample];
				return {
					expected: total.expected + current.expected,
					intact: total.intact + current.intact,
					missing: total.missing + current.missing,
					preservationRate: null,
				};
			},
			{ expected: 0, intact: 0, missing: 0, preservationRate: null as number | null },
		),
		bySample: figureScoresBySample,
	};
	figures.overall.preservationRate =
		figures.overall.expected === 0 ? null : figures.overall.intact / figures.overall.expected;
	const findingCategories = [
		'missing',
		'duplicate',
		'clipped',
		'order',
		'unsupported',
		'mark',
		'false-exclusion',
		'continuity',
		'contradiction',
		'uncertain',
	] as const;
	const auditedPages = new Set(book.pageAudits.map(audit => audit.page));
	const relevantFindings = (verification.verified?.findings ?? []).filter(finding =>
		auditedPages.has(finding.page),
	);
	const sampleByPage = new Map(book.pageAudits.map(audit => [audit.page, audit.sample]));
	const annotationById = new Map(book.annotations.map(annotation => [annotation.id, annotation]));
	const findingCountsFor = (findings: typeof relevantFindings) =>
		Object.fromEntries(
			findingCategories.map(category => [
				category,
				findings.filter(finding => finding.category === category).length,
			]),
		) as Record<string, number>;
	const findingCounts = findingCountsFor(relevantFindings);
	const findingCountsBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => [
			sample,
			findingCountsFor(
				relevantFindings.filter(finding => {
					const regionSample = finding.regionId
						? annotationById.get(finding.regionId)?.sample
						: undefined;
					return (regionSample ?? sampleByPage.get(finding.page)) === sample;
				}),
			),
		]),
	) as FidelityBookEvaluation['structure']['findingCountsBySample'];
	const navigation = scoreChapterNavigation(
		book.chapters,
		verification.trace ?? [],
		verification.checkpointInput?.navigationTargets ?? [],
	);
	const matchedChapterNavigation = navigation.matched;
	const allChaptersNavigable = navigation.allNavigable;
	const markAnnotations = book.annotations.filter(
		annotation => annotation.kind === 'visual-mark' || Boolean(annotation.marks?.length),
	);
	const markIds = new Set(markAnnotations.map(annotation => annotation.id));
	const markFailureIds = new Set(
		relevantFindings
			.filter(
				finding => finding.category === 'mark' && finding.regionId && markIds.has(finding.regionId),
			)
			.map(finding => finding.regionId as string),
	);
	for (const kindResult of verification.verified?.kindResults ?? []) {
		if (
			markIds.has(kindResult.regionId) &&
			kindResult.findings.some(
				finding => finding.detailKind === 'lost-visual-mark' || finding.category === 'mark',
			)
		) {
			markFailureIds.add(kindResult.regionId);
		}
	}
	const expectedVisualMarks = book.annotations.reduce(
		(count, annotation) => count + countVisualMarks(annotation),
		0,
	);
	const failedVisualMarks = markAnnotations.reduce(
		(count, annotation) =>
			count + (markFailureIds.has(annotation.id) ? countVisualMarks(annotation) : 0),
		0,
	);
	const visualMarksBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => {
			const annotations = markAnnotations.filter(annotation => annotation.sample === sample);
			const expected = annotations.reduce(
				(count, annotation) => count + countVisualMarks(annotation),
				0,
			);
			const failed = annotations.reduce(
				(count, annotation) =>
					count + (markFailureIds.has(annotation.id) ? countVisualMarks(annotation) : 0),
				0,
			);
			return [sample, { expected, failed, preserved: expected - failed }];
		}),
	) as FidelityBookEvaluation['structure']['visualMarks']['bySample'];

	const contentErrorScoresBySample = Object.fromEntries(
		(['random', 'difficult'] as const).map(sample => [
			sample,
			scoreContentErrorsForSample(book, sample, observationById, exactById, workspacePages),
		]),
	) as FidelityBookEvaluation['contentErrors']['bySample'];
	const contentErrors = {
		overall: (['random', 'difficult'] as const).reduce(
			(total, sample) => ({
				comparedRegions: total.comparedRegions + contentErrorScoresBySample[sample].comparedRegions,
				mismatchedRegions:
					total.mismatchedRegions + contentErrorScoresBySample[sample].mismatchedRegions,
				flaggedErrors: total.flaggedErrors + contentErrorScoresBySample[sample].flaggedErrors,
				missedErrors: total.missedErrors + contentErrorScoresBySample[sample].missedErrors,
				falsePositiveFlags:
					total.falsePositiveFlags + contentErrorScoresBySample[sample].falsePositiveFlags,
			}),
			{
				comparedRegions: 0,
				mismatchedRegions: 0,
				flaggedErrors: 0,
				missedErrors: 0,
				falsePositiveFlags: 0,
			},
		),
		bySample: contentErrorScoresBySample,
	};

	const releaseBlockingFindings = Object.entries(findingCounts)
		.filter(([category]) => RELEASE_BLOCKING_FINDING_CATEGORIES.has(category))
		.reduce((count, [, found]) => count + found, 0);
	const exactPreservationPass = (['code', 'math', 'table'] as const).every(kind => {
		const score = exact.byKind[kind];
		return score.total === 0 || score.preservationRate === 1;
	});
	const checks = {
		proseCharacterAccuracy:
			prose.overall.characterAccuracy !== null && prose.overall.characterAccuracy >= 0.999,
		selectableProseCoverage:
			prose.overall.selectableProseCoverage !== null &&
			prose.overall.selectableProseCoverage >= 0.95,
		noStructuralFindings: releaseBlockingFindings === 0,
		exactCodeMathAndTables: exactPreservationPass && areTableCellsPreserved(tableCells.overall),
		figuresPreserved: figures.overall.expected === 0 || figures.overall.missing === 0,
		visualMarksPreserved: failedVisualMarks === 0,
		allChapterNavigationPresent: allChaptersNavigable,
		validEpub: verification.packageStatus === 'valid' && verification.packageErrors.length === 0,
	};

	return {
		prose,
		exact,
		imageFallbacks: {
			overall: imageFallbacksBySample.random + imageFallbacksBySample.difficult,
			bySample: imageFallbacksBySample,
		},
		tableCells,
		figures,
		contentErrors,
		structure: {
			findingCounts,
			findingCountsBySample,
			expectedChapters: book.chapters.length,
			matchedChapterNavigation,
			allChaptersNavigable,
			packageStatus: verification.packageStatus,
			packageErrorCodes: verification.packageErrors.map(issue => issue.code),
			visualMarks: {
				expected: expectedVisualMarks,
				failed: failedVisualMarks,
				preserved: expectedVisualMarks - failedVisualMarks,
				bySample: visualMarksBySample,
			},
		},
		releaseChecks: checks,
	};
}
