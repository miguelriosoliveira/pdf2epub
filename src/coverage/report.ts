import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { escapeXml } from '../markdown/html-table.ts';
import type { PageDocument } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import type { CoverageDisposition, CoverageRegion } from './model.ts';
import type { PackagedEpubVerificationResult } from './packaging.ts';
import { inspectWorkspaceCoverage, type WorkspaceCoverageInspection } from './provenance.ts';

// ─── Public Policy & Report Types ────────────────────────────────────────────

export type DispositionState = CoverageDisposition['state'];

export type DispositionCounts = Record<DispositionState, number>;

export type SelectableProseBand =
	'normal' | 'reduced-reflow-warning' | 'limited' | 'not-applicable' | 'unknown';

export type SelectableProseReport = {
	/**
	 * - `measured`: ordinary prose regions exist and their selectable share was estimated.
	 * - `not-applicable`: current evidence exists, every page is covered, no `unknown` regions exist,
	 *   and the book contains 0 ordinary prose regions (e.g. purely visual/diagram pages).
	 * - `unknown`: coverage evidence is missing, legacy, damaged, stale, unintegrated, incomplete,
	 *   or contains unclassified/unverified prose regions.
	 */
	status: 'measured' | 'not-applicable' | 'unknown';
	band: SelectableProseBand;
	/** Estimated ratio in `[0, 1]` when `status === 'measured'`, otherwise `null`. */
	ratio: number | null;
	/** Estimated percentage in `[0, 100]` rounded to 1 decimal place (capped below upper band threshold), otherwise `null`. */
	percentage: number | null;
	ordinaryProseRegions: number;
	selectableRegions: number;
	rasterizedProseRegions: number;
	excludedVisualRegions: number;
	selectableWeight: number;
	totalWeight: number;
	reason?: string;
};

export type ReviewLinkCategory =
	| 'unresolved-region'
	| 'unresolved-output'
	| 'verified-recovery'
	| 'preserved-image'
	| 'acknowledged-edit'
	| 'ocr-flag'
	| 'package-error';

export type CoverageReviewLink = {
	category: ReviewLinkCategory;
	page?: number;
	printedLabel?: string;
	regionId?: string;
	sourceLocation?: string;
	outputLocation?: string;
	checkpoint?: 'extraction' | 'transformation' | 'packaging';
	disposition?: DispositionState;
	reason: string;
};

export type PublicationDecision = 'publishable' | 'draft-only' | 'blocked' | 'legacy-unverified';

export type DraftNoticeEntry = {
	page: number;
	printedLabel?: string;
	regionId?: string;
	outputLocation?: string;
	reason: string;
};

export type CoverageReport = {
	version: 1;
	/** Always true: `coverage/report.json` is a local derived summary and NEVER the authority for publication. */
	derived: true;
	generatedAt: string;
	enforcementMode: 'enforced';
	workspaceStatus: WorkspaceCoverageInspection['status'];
	unverifiedLegacy: boolean;
	publicationDecision: PublicationDecision;
	canPublishNormal: boolean;
	canPublishDraft: boolean;
	blockingReasons: string[];
	summary: {
		pagesTotal: number;
		pagesCovered: number;
		chapterCount: number;
		totalRegions: number;
		accountedForRegions: number;
		unresolvedRegions: number;
		unresolvedOutputFindings: number;
		dispositionCounts: DispositionCounts;
		verifiedRecoveries: number;
		preservedImageRegions: number;
		acknowledgedEdits: number;
		ocrFlaggedBlocks: number;
		unreviewedPages: number;
		packageErrors: number;
	};
	selectableProse: SelectableProseReport;
	/** Separate categorized review links connecting source & output locations (never merged into an accuracy score). */
	sections: {
		ocrFlags: CoverageReviewLink[];
		unresolvedFindings: CoverageReviewLink[];
		verifiedRecoveries: CoverageReviewLink[];
		imageRegions: CoverageReviewLink[];
		acknowledgedEdits: CoverageReviewLink[];
		packageErrors: CoverageReviewLink[];
	};
	draftNotices: DraftNoticeEntry[];
};

export type PublicationPolicyInput = {
	inspection: WorkspaceCoverageInspection;
	pages: readonly PageDocument[];
	chapterCount?: number;
	/** Only honored on legacy workspaces; ignored on coverage-enabled workspaces (no silent bypass). */
	allowUnreviewed?: boolean;
	/** Explicitly request an incomplete draft with accessible generated notices. Never a silent bypass. */
	draft?: boolean;
	/** Whether image-fallback generation is available in this run. Missing fallback is NEVER an exemption. */
	fallbackAvailable?: boolean;
	/** Optional post-packaging verification result for checking archive integrity + packaged findings. */
	packagedVerification?: PackagedEpubVerificationResult;
	/** Optional timestamp override for deterministic tests. */
	generatedAt?: string;
};

export type PublicationPolicyEvaluation = {
	decision: PublicationDecision;
	allowed: boolean;
	isDraft: boolean;
	complete: boolean;
	unverifiedLegacy: boolean;
	blockingReasons: string[];
	draftNotices: DraftNoticeEntry[];
	report: CoverageReport;
};

export class CoveragePolicyError extends Error {
	readonly evaluation: PublicationPolicyEvaluation;

	constructor(evaluation: PublicationPolicyEvaluation) {
		const reasons =
			evaluation.blockingReasons.length > 0
				? evaluation.blockingReasons.map(r => `  - ${r}`).join('\n')
				: '  - Coverage verification did not pass.';
		const hint = evaluation.report.canPublishDraft
			? '\nResolve the remaining findings, or pass --draft to build an explicit incomplete draft with accessible notices.'
			: '\nArchive integrity failed; resolve the package error before exporting.';
		super(`Publication blocked by coverage policy (${evaluation.decision}):\n${reasons}${hint}`);
		this.name = 'CoveragePolicyError';
		this.evaluation = evaluation;
	}
}

// ─── Helpers: Ordinary Prose Selectability ───────────────────────────────────

const ORDINARY_PROSE_KINDS = new Set<CoverageRegion['kind']>([
	'prose',
	'heading',
	'caption',
	'footnote',
	'annotation',
]);

const VISUAL_MATTER_KINDS = new Set<CoverageRegion['kind']>(['figure', 'decoration', 'noise']);

const PUBLISHABLE_DISPOSITIONS = new Set<DispositionState>([
	'verified',
	'preserved',
	'excluded',
	'user-modified',
]);

const IMAGE_LINK_RE = /(?:figures\/|\.(?:png|jpe?g|gif|webp|svg)(?:$|[?#]))/i;
const MARKDOWN_BLOCK_LOC_RE = /^pages\/page-(\d+)\.md#block-(\d+)$/;

function regionWeight(region: CoverageRegion): number {
	const obsLen = region.observations
		.map(o => o.text.trim().length)
		.reduce((max, n) => Math.max(max, n), 0);
	if (obsLen > 0) return obsLen;
	const rangeLen = region.outputs.reduce((sum, out) => {
		if (out.outputRange) return sum + (out.outputRange.end - out.outputRange.start);
		if (out.sourceRange) return sum + (out.sourceRange.end - out.sourceRange.start);
		return sum;
	}, 0);
	if (rangeLen > 0) return rangeLen;
	return Math.max(1, Math.round(region.bbox.width * region.bbox.height * 1000));
}

function outputIsImageFallback(
	location: string,
	pageDocByNum: ReadonlyMap<number, PageDocument>,
): boolean {
	if (IMAGE_LINK_RE.test(location)) return true;
	const mdMatch = MARKDOWN_BLOCK_LOC_RE.exec(location);
	if (mdMatch?.[1] && mdMatch[2]) {
		const pageNum = Number.parseInt(mdMatch[1], 10);
		const blockIdx = Number.parseInt(mdMatch[2], 10) - 1;
		const doc = pageDocByNum.get(pageNum);
		const block = doc?.blocks[blockIdx];
		if (block && /^!\[[^\]]*\]\([^)]+\)$/.test(block.text.trim())) return true;
	}
	return false;
}

/**
 * Returns the rasterized fraction in `[0, 1]` for a prose region:
 * - `1` when `disposition.state === 'preserved'` or all outputs are image fallbacks,
 * - proportional fraction when split across text + image fallback outputs,
 * - `0` when all outputs are selectable text.
 */
function proseRasterizedFraction(
	region: CoverageRegion,
	pageDocByNum: ReadonlyMap<number, PageDocument>,
): number {
	if (region.disposition.state === 'preserved') return 1;
	if (region.outputs.length === 0) return 0;
	let imageOutputs = 0;
	for (const out of region.outputs) {
		if (outputIsImageFallback(out.location, pageDocByNum)) {
			imageOutputs += 1;
		}
	}
	return imageOutputs / region.outputs.length;
}

function unknownProseReport(
	reason: string,
	partial?: Partial<
		Pick<
			SelectableProseReport,
			| 'ordinaryProseRegions'
			| 'selectableRegions'
			| 'rasterizedProseRegions'
			| 'excludedVisualRegions'
			| 'selectableWeight'
			| 'totalWeight'
		>
	>,
): SelectableProseReport {
	return {
		status: 'unknown',
		band: 'unknown',
		ratio: null,
		percentage: null,
		ordinaryProseRegions: partial?.ordinaryProseRegions ?? 0,
		selectableRegions: partial?.selectableRegions ?? 0,
		rasterizedProseRegions: partial?.rasterizedProseRegions ?? 0,
		excludedVisualRegions: partial?.excludedVisualRegions ?? 0,
		selectableWeight: partial?.selectableWeight ?? 0,
		totalWeight: partial?.totalWeight ?? 0,
		reason,
	};
}

/**
 * Estimate selectable ordinary prose share separately from coverage:
 * - `>= 95%`: `normal`
 * - `80% <= r < 95%`: `reduced-reflow-warning`
 * - `< 80%`: `limited`
 * Excludes visual matter (`figure`, `decoration`, `noise`) and excluded/non-content regions.
 * Counts rasterized prose (e.g. prose regions preserved as images) as nonselectable.
 * Distinguishes `not-applicable` (0 ordinary prose regions with complete current evidence) from `unknown`.
 */
export function computeSelectableProseReport(
	inspection: WorkspaceCoverageInspection,
	pages: readonly PageDocument[],
): SelectableProseReport {
	if (inspection.status !== 'current') {
		return unknownProseReport(
			inspection.status === 'legacy'
				? 'Legacy workspace has no coverage evidence to estimate selectable prose.'
				: `Coverage evidence is ${inspection.status}; selectable prose ratio is unknown.`,
		);
	}

	if (!inspection.capabilities.integrated) {
		return unknownProseReport(
			`OCR engine "${inspection.manifest.engine}" lacks integrated coverage verification.`,
		);
	}

	if (pages.length === 0) {
		return unknownProseReport('No workspace pages available to estimate selectable prose.');
	}

	const coveredPageSet = new Set(inspection.pages.map(p => p.page));
	const missingCoveragePages = pages
		.map(p => p.frontmatter.page)
		.filter(p => !coveredPageSet.has(p));
	if (missingCoveragePages.length > 0) {
		return unknownProseReport(
			`Workspace page(s) ${missingCoveragePages.join(', ')} are missing coverage evidence.`,
		);
	}

	const pageDocByNum = new Map(pages.map(p => [p.frontmatter.page, p]));
	let ordinaryProseRegions = 0;
	let selectableRegions = 0;
	let rasterizedProseRegions = 0;
	let excludedVisualRegions = 0;
	let selectableWeight = 0;
	let totalWeight = 0;
	let hasUnverifiedProse = false;
	let hasUnknownKindRegion = false;

	for (const covPage of inspection.pages) {
		for (const region of covPage.regions) {
			if (VISUAL_MATTER_KINDS.has(region.kind)) {
				excludedVisualRegions += 1;
				continue;
			}
			if (region.disposition.state === 'excluded') continue;
			if (region.kind === 'unknown') {
				hasUnknownKindRegion = true;
				continue;
			}
			if (!ORDINARY_PROSE_KINDS.has(region.kind)) continue;

			// Explicit user-acknowledged removal leaves no prose to render; exclude from denominator
			if (region.disposition.state === 'user-modified' && region.outputs.length === 0) {
				continue;
			}

			ordinaryProseRegions += 1;
			const weight = regionWeight(region);
			totalWeight += weight;

			if (region.disposition.state === 'unverified' || region.disposition.state === 'uncertain') {
				hasUnverifiedProse = true;
				continue;
			}

			const rasterFrac = proseRasterizedFraction(region, pageDocByNum);
			if (rasterFrac > 0) {
				rasterizedProseRegions += 1;
			}

			if (region.disposition.state === 'verified' || region.disposition.state === 'user-modified') {
				const selectableFrac = 1 - rasterFrac;
				if (selectableFrac > 0) {
					selectableWeight += weight * selectableFrac;
					if (rasterFrac === 0) {
						selectableRegions += 1;
					}
				}
			}
			// `missing` / `conflicting` without selectable text count in totalWeight (nonselectable)
		}
	}

	if (hasUnknownKindRegion) {
		return unknownProseReport(
			'One or more non-excluded regions have unclassified kind "unknown".',
			{
				ordinaryProseRegions,
				selectableRegions,
				rasterizedProseRegions,
				excludedVisualRegions,
				selectableWeight,
				totalWeight,
			},
		);
	}

	if (ordinaryProseRegions === 0) {
		return {
			status: 'not-applicable',
			band: 'not-applicable',
			ratio: null,
			percentage: null,
			ordinaryProseRegions: 0,
			selectableRegions: 0,
			rasterizedProseRegions: 0,
			excludedVisualRegions,
			selectableWeight: 0,
			totalWeight: 0,
			reason: 'No ordinary prose regions present in selected pages.',
		};
	}

	if (hasUnverifiedProse || totalWeight <= 0) {
		return unknownProseReport(
			'One or more ordinary prose regions remain unverified or uncertain.',
			{
				ordinaryProseRegions,
				selectableRegions,
				rasterizedProseRegions,
				excludedVisualRegions,
				selectableWeight,
				totalWeight,
			},
		);
	}

	// Compare exact weights to avoid float boundary drift at 80% and 95%
	const isNormal = selectableWeight * 100 >= totalWeight * 95;
	const isReduced = !isNormal && selectableWeight * 100 >= totalWeight * 80;
	let band: SelectableProseBand;
	if (isNormal) band = 'normal';
	else if (isReduced) band = 'reduced-reflow-warning';
	else band = 'limited';

	const ratio = Math.min(1, Math.max(0, selectableWeight / totalWeight));
	const rawPct = Math.round(ratio * 1000) / 10;
	// Never round a sub-threshold ratio up onto the next band's threshold in display text
	let percentage = rawPct;
	if (band === 'reduced-reflow-warning') percentage = Math.min(94.9, rawPct);
	else if (band === 'limited') percentage = Math.min(79.9, rawPct);

	return {
		status: 'measured',
		band,
		ratio,
		percentage,
		ordinaryProseRegions,
		selectableRegions,
		rasterizedProseRegions,
		excludedVisualRegions,
		selectableWeight,
		totalWeight,
	};
}

// ─── Policy Evaluation & Report Builder ──────────────────────────────────────

function emptyDispositionCounts(): DispositionCounts {
	return {
		verified: 0,
		preserved: 0,
		excluded: 0,
		'user-modified': 0,
		uncertain: 0,
		missing: 0,
		conflicting: 0,
		unverified: 0,
	};
}

function formatSourceLocation(page: number, region: CoverageRegion): string {
	const { x, y, width, height } = region.bbox;
	return `pdf:page-${page}@${x.toFixed(4)},${y.toFixed(4)},${width.toFixed(4)},${height.toFixed(4)}`;
}

function unresolvedReason(disposition: CoverageDisposition): string {
	switch (disposition.state) {
		case 'uncertain':
		case 'missing':
		case 'conflicting':
			return `${disposition.state}: ${disposition.reason}`;
		case 'unverified':
			return 'unverified: coverage verification has not confirmed this region';
		default:
			return disposition.state;
	}
}

function imageDispositionReason(disposition: CoverageDisposition): string {
	switch (disposition.state) {
		case 'preserved':
			return `Preserved image region (${disposition.evidence})`;
		case 'verified':
			return `Verified figure region (${disposition.evidence})`;
		case 'user-modified':
			return `User-modified figure (${disposition.reason})`;
		default:
			return disposition.state;
	}
}

function isReaderNoticeDelimiter(ch: string): boolean {
	return /\s|["'`()<>[\];,]/.test(ch);
}

function sanitizedReaderPathToken(token: string): string | undefined {
	let coreEnd = token.length;
	while (coreEnd > 0 && '.!?'.includes(token[coreEnd - 1] ?? '')) coreEnd--;
	const suffix = token.slice(coreEnd);
	const normalized = token.slice(0, coreEnd).replaceAll('\\', '/').toLowerCase();
	const pathSegment = `/${normalized}`;
	if (pathSegment.endsWith('/.coverage-enabled')) return `coverage marker${suffix}`;
	if (pathSegment.startsWith('/coverage/') || pathSegment.includes('/coverage/'))
		return `coverage evidence${suffix}`;
	if (pathSegment.startsWith('/pages/page-') || pathSegment.includes('/pages/page-'))
		return `workspace content${suffix}`;
	return undefined;
}

function sanitizeReaderPathTokens(raw: string): string {
	let result = '';
	let cursor = 0;
	while (cursor < raw.length) {
		const start = cursor;
		while (cursor < raw.length && !isReaderNoticeDelimiter(raw[cursor] ?? '')) cursor++;
		if (cursor === start) {
			result += raw[cursor];
			cursor++;
			continue;
		}
		const token = raw.slice(start, cursor);
		result += sanitizedReaderPathToken(token) ?? token;
	}
	return result;
}

/**
 * Strip internal workspace paths, coverage store paths, hashes, and private provenance attribute
 * patterns from reader-facing notice text so generated EPUB notices never leak internal metadata
 * or trip `PRIVATE_PROVENANCE_LEAK` checks during packaging validation.
 */
export function sanitizeReaderNoticeReason(raw: string): string {
	return sanitizeReaderPathTokens(raw)
		.replace(/\b(?:pdfSha256|manifestSha256|coverage-report)\b/gi, 'source fingerprint')
		.replace(/\bdata-(?:source-)?(?:bbox|coords|region-id|ocr(?:-[a-z-]+)?)\s*=/gi, 'metadata=');
}

/**
 * Evaluate mandatory publication policy directly from canonical persisted coverage evidence
 * (`inspectWorkspaceCoverage`) and build the derived `CoverageReport` + draft notices.
 *
 * - Never trusts `coverage/report.json`.
 * - Enforces mandatory coverage for every fidelity mode on coverage-enabled workspaces.
 * - Never treats cleared review flags, `--allow-unreviewed`, or missing fallback support as an exemption.
 * - Keeps true legacy workspaces exportable as clearly designated `legacy-unverified`.
 */
export function evaluatePublicationPolicy(
	input: PublicationPolicyInput,
): PublicationPolicyEvaluation {
	const {
		inspection,
		pages,
		chapterCount = 0,
		allowUnreviewed = false,
		draft = false,
		fallbackAvailable = true,
		packagedVerification,
		generatedAt = new Date().toISOString(),
	} = input;

	const dispositionCounts = emptyDispositionCounts();
	const ocrFlags: CoverageReviewLink[] = [];
	const unresolvedFindings: CoverageReviewLink[] = [];
	const verifiedRecoveries: CoverageReviewLink[] = [];
	const imageRegions: CoverageReviewLink[] = [];
	const acknowledgedEdits: CoverageReviewLink[] = [];
	const packageErrorLinks: CoverageReviewLink[] = [];
	const draftNotices: DraftNoticeEntry[] = [];
	const blockingReasons: string[] = [];

	const printedLabelByPage = new Map<number, string>();
	if (inspection.status === 'current') {
		for (const covPage of inspection.pages) {
			if (covPage.printedLabel) {
				printedLabelByPage.set(covPage.page, covPage.printedLabel);
			}
		}
	}

	// Separate OCR confidence flags from coverage findings (clearing flags never satisfies coverage!)
	const unreviewedPages = pages.filter(p => p.frontmatter.status === 'needs-review');
	for (const doc of pages) {
		for (let idx = 0; idx < doc.blocks.length; idx++) {
			const block = doc.blocks[idx];
			if (!block?.confidence.flagged) continue;
			ocrFlags.push({
				category: 'ocr-flag',
				page: doc.frontmatter.page,
				outputLocation: `pages/page-${String(doc.frontmatter.page).padStart(4, '0')}.md#block-${idx + 1}`,
				reason:
					block.confidence.reasons.length > 0
						? block.confidence.reasons.join('; ')
						: 'Low OCR confidence flag',
			});
		}
	}

	let selectableProse = computeSelectableProseReport(inspection, pages);

	// 1) Legacy workspace handling (exportable under existing review rules, explicitly unverified)
	if (inspection.status === 'legacy') {
		if (packagedVerification) {
			for (const err of packagedVerification.packageErrors) {
				packageErrorLinks.push({
					category: 'package-error',
					outputLocation: err.location,
					checkpoint: 'packaging',
					reason: `${err.code}: ${err.message}`,
				});
			}
			if (
				packagedVerification.packageStatus === 'invalid' ||
				!packagedVerification.canPublishDraft
			) {
				blockingReasons.push(
					`Invalid EPUB archive (${packagedVerification.packageErrors.length} package integrity error(s))`,
				);
			}
		}
		if (unreviewedPages.length > 0 && !allowUnreviewed) {
			const sample = unreviewedPages
				.slice(0, 8)
				.map(p => p.frontmatter.page)
				.join(', ');
			blockingReasons.push(
				`${unreviewedPages.length} page(s) still have status "needs-review" (e.g. pages ${sample})`,
			);
		}
		const archiveValid = packagedVerification
			? packagedVerification.canPublishDraft
			: pages.length > 0;
		const allowed = blockingReasons.length === 0 && archiveValid;
		const report: CoverageReport = {
			version: 1,
			derived: true,
			generatedAt,
			enforcementMode: 'enforced',
			workspaceStatus: 'legacy',
			unverifiedLegacy: true,
			publicationDecision: allowed ? 'legacy-unverified' : 'blocked',
			canPublishNormal: allowed,
			canPublishDraft: false,
			blockingReasons,
			summary: {
				pagesTotal: pages.length,
				pagesCovered: 0,
				chapterCount,
				totalRegions: 0,
				accountedForRegions: 0,
				unresolvedRegions: 0,
				unresolvedOutputFindings: 0,
				dispositionCounts,
				verifiedRecoveries: 0,
				preservedImageRegions: 0,
				acknowledgedEdits: 0,
				ocrFlaggedBlocks: ocrFlags.length,
				unreviewedPages: unreviewedPages.length,
				packageErrors: packageErrorLinks.length,
			},
			selectableProse,
			sections: {
				ocrFlags,
				unresolvedFindings,
				verifiedRecoveries,
				imageRegions,
				acknowledgedEdits,
				packageErrors: packageErrorLinks,
			},
			draftNotices: [],
		};

		return {
			decision: report.publicationDecision,
			allowed,
			isDraft: false,
			complete: false,
			unverifiedLegacy: true,
			blockingReasons,
			draftNotices: [],
			report,
		};
	}

	// 2) Coverage-enabled workspace: inspect canonical store
	let totalRegions = 0;
	let accountedForRegions = 0;
	let unresolvedRegionCount = 0;
	let unresolvedOutputCount = 0;
	let pagesCovered = 0;
	const accountedRegionKeys = new Set<string>();
	const unresolvedRegionKeys = new Set<string>();
	const regionByKey = new Map<
		string,
		{ page: number; region: CoverageRegion; countedState: CoverageDisposition['state'] }
	>();

	if (inspection.status === 'damaged') {
		blockingReasons.push(`Coverage evidence is damaged (${inspection.details})`);
		for (const doc of pages) {
			draftNotices.push({
				page: doc.frontmatter.page,
				reason:
					'Coverage evidence is damaged or unreadable; re-run verification before final export',
			});
		}
	} else if (inspection.status === 'stale') {
		const staleList = inspection.stalePages.join(', ');
		const msg = inspection.manifestStale
			? `Coverage manifest is stale (affected pages: ${staleList || 'all'})`
			: `Coverage evidence is stale on page(s) ${staleList}`;
		blockingReasons.push(msg);
		const affected =
			inspection.stalePages.length > 0 ? inspection.stalePages : pages.map(p => p.frontmatter.page);
		for (const p of affected) {
			draftNotices.push({
				page: p,
				reason: 'Coverage evidence is stale and must be re-verified',
			});
		}
	} else {
		pagesCovered = inspection.pages.length;

		if (!inspection.capabilities.integrated) {
			blockingReasons.push(
				`OCR engine "${inspection.manifest.engine}" does not have an integrated coverage verifier`,
			);
			for (const covPage of inspection.pages) {
				draftNotices.push({
					page: covPage.page,
					...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
					reason: `OCR engine "${inspection.manifest.engine}" lacks integrated coverage verification`,
				});
			}
		}

		const coveredPageSet = new Set(inspection.pages.map(p => p.page));
		const uncoveredWorkspacePages = pages
			.map(p => p.frontmatter.page)
			.filter(p => !coveredPageSet.has(p));
		if (uncoveredWorkspacePages.length > 0) {
			blockingReasons.push(
				`Workspace page(s) ${uncoveredWorkspacePages.join(', ')} are missing coverage evidence`,
			);
			for (const p of uncoveredWorkspacePages) {
				draftNotices.push({
					page: p,
					reason: 'Missing coverage evidence for page',
				});
			}
		}

		const engineIntegrated = inspection.capabilities.integrated;
		for (const covPage of inspection.pages) {
			for (const region of covPage.regions) {
				totalRegions += 1;
				const srcLoc = formatSourceLocation(covPage.page, region);
				const outLoc = region.outputs[0]?.location;
				const key = `${covPage.page}:${region.id}`;

				// Engines without an integrated verifier MUST NOT claim coverage.
				if (!engineIntegrated) {
					dispositionCounts.unverified += 1;
					regionByKey.set(key, { page: covPage.page, region, countedState: 'unverified' });
					unresolvedRegionCount += 1;
					unresolvedRegionKeys.add(key);
					const reason = `OCR engine "${inspection.manifest.engine}" lacks integrated coverage verification`;
					unresolvedFindings.push({
						category: 'unresolved-region',
						page: covPage.page,
						...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
						regionId: region.id,
						sourceLocation: srcLoc,
						...(outLoc ? { outputLocation: outLoc } : {}),
						checkpoint: covPage.checkpoint,
						disposition: 'unverified',
						reason,
					});
					continue;
				}

				dispositionCounts[region.disposition.state] += 1;
				regionByKey.set(key, {
					page: covPage.page,
					region,
					countedState: region.disposition.state,
				});

				if (PUBLISHABLE_DISPOSITIONS.has(region.disposition.state)) {
					accountedForRegions += 1;
					accountedRegionKeys.add(key);

					if (
						region.recovery.length > 0 &&
						(region.disposition.state === 'verified' || region.disposition.state === 'preserved')
					) {
						verifiedRecoveries.push({
							category: 'verified-recovery',
							page: covPage.page,
							...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
							regionId: region.id,
							sourceLocation: srcLoc,
							...(outLoc ? { outputLocation: outLoc } : {}),
							disposition: region.disposition.state,
							reason: `Recovered in ${region.recovery.length} attempt(s): ${region.disposition.evidence}`,
						});
					}

					// Only include genuinely exported/preserved image regions (not excluded or deleted figures)
					if (
						region.disposition.state === 'preserved' ||
						(region.kind === 'figure' &&
							region.disposition.state !== 'excluded' &&
							region.outputs.length > 0)
					) {
						imageRegions.push({
							category: 'preserved-image',
							page: covPage.page,
							...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
							regionId: region.id,
							sourceLocation: srcLoc,
							...(outLoc ? { outputLocation: outLoc } : {}),
							disposition: region.disposition.state,
							reason: imageDispositionReason(region.disposition),
						});
					}

					if (region.disposition.state === 'user-modified') {
						acknowledgedEdits.push({
							category: 'acknowledged-edit',
							page: covPage.page,
							...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
							regionId: region.id,
							sourceLocation: srcLoc,
							...(outLoc ? { outputLocation: outLoc } : {}),
							disposition: 'user-modified',
							reason: region.disposition.reason,
						});
					}
				} else {
					unresolvedRegionCount += 1;
					unresolvedRegionKeys.add(key);
					const reason = unresolvedReason(region.disposition);
					unresolvedFindings.push({
						category: 'unresolved-region',
						page: covPage.page,
						...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
						regionId: region.id,
						sourceLocation: srcLoc,
						...(outLoc ? { outputLocation: outLoc } : {}),
						checkpoint: covPage.checkpoint,
						disposition: region.disposition.state,
						reason,
					});
					draftNotices.push({
						page: covPage.page,
						...(covPage.printedLabel ? { printedLabel: covPage.printedLabel } : {}),
						regionId: region.id,
						...(outLoc ? { outputLocation: outLoc } : {}),
						reason: !fallbackAvailable
							? `${reason} (image fallback disabled; missing fallback is not an exemption)`
							: reason,
					});
				}
			}

			for (const finding of covPage.outputFindings) {
				unresolvedOutputCount += 1;
				const targetPage = finding.candidatePage ?? covPage.page;
				const targetPrintedLabel = printedLabelByPage.get(targetPage);
				unresolvedFindings.push({
					category: 'unresolved-output',
					page: targetPage,
					...(targetPrintedLabel ? { printedLabel: targetPrintedLabel } : {}),
					outputLocation: finding.location,
					checkpoint: finding.checkpoint,
					reason: finding.reason,
				});
				draftNotices.push({
					page: targetPage,
					...(targetPrintedLabel ? { printedLabel: targetPrintedLabel } : {}),
					outputLocation: finding.location,
					reason: `Unmatched output (${finding.reason})`,
				});
			}
		}
	}

	// 3) Post-packaging verification findings & archive integrity errors
	if (packagedVerification) {
		for (const err of packagedVerification.packageErrors) {
			packageErrorLinks.push({
				category: 'package-error',
				outputLocation: err.location,
				checkpoint: 'packaging',
				reason: `${err.code}: ${err.message}`,
			});
		}
		if (packagedVerification.packageStatus === 'invalid' || !packagedVerification.canPublishDraft) {
			blockingReasons.push(
				`Invalid EPUB archive (${packagedVerification.packageErrors.length} package integrity error(s))`,
			);
			selectableProse = unknownProseReport(
				'Packaged EPUB archive is invalid; selectable prose share is unknown.',
			);
		}
		const pkgFindings = packagedVerification.verified?.findings ?? [];
		let packagedProseFailure = false;
		const demotedRegionKeys = new Set<string>();
		for (const f of pkgFindings) {
			const targetPrintedLabel = printedLabelByPage.get(f.page);
			let srcLoc: string | undefined;
			let findingDisposition: CoverageDisposition['state'] | undefined;
			if (f.regionId === null) {
				unresolvedOutputCount += 1;
			} else {
				const key = `${f.page}:${f.regionId}`;
				const entry = regionByKey.get(key);
				if (entry) {
					srcLoc = formatSourceLocation(f.page, entry.region);
					if (ORDINARY_PROSE_KINDS.has(entry.region.kind)) {
						packagedProseFailure = true;
					}
				}
				let demotedState: CoverageDisposition['state'];
				if (f.category === 'missing') demotedState = 'missing';
				else if (f.category === 'uncertain') demotedState = 'uncertain';
				else demotedState = 'conflicting';
				findingDisposition = demotedState;
				if (!unresolvedRegionKeys.has(key)) {
					unresolvedRegionKeys.add(key);
					unresolvedRegionCount += 1;
					if (accountedRegionKeys.has(key)) {
						accountedRegionKeys.delete(key);
						accountedForRegions = Math.max(0, accountedForRegions - 1);
						demotedRegionKeys.add(key);
						if (entry) {
							dispositionCounts[entry.countedState] = Math.max(
								0,
								dispositionCounts[entry.countedState] - 1,
							);
							dispositionCounts[demotedState] += 1;
							entry.countedState = demotedState;
						}
					} else if (!entry) {
						// Unindexed region (e.g. from independent PDF inventory not yet in coverage/page-NNNN.json):
						// keep totalRegions & dispositionCounts consistent and mark selectable prose unknown.
						totalRegions += 1;
						dispositionCounts[demotedState] += 1;
						packagedProseFailure = true;
					}
				}
			}
			unresolvedFindings.push({
				category: f.regionId === null ? 'unresolved-output' : 'unresolved-region',
				page: f.page,
				...(targetPrintedLabel ? { printedLabel: targetPrintedLabel } : {}),
				...(f.regionId !== null ? { regionId: f.regionId } : {}),
				...(srcLoc ? { sourceLocation: srcLoc } : {}),
				...(f.outputLocation ? { outputLocation: f.outputLocation } : {}),
				...(findingDisposition ? { disposition: findingDisposition } : {}),
				checkpoint: f.checkpoint,
				reason: `${f.category}: ${f.reason}`,
			});
			draftNotices.push({
				page: f.page,
				...(targetPrintedLabel ? { printedLabel: targetPrintedLabel } : {}),
				...(f.regionId !== null ? { regionId: f.regionId } : {}),
				...(f.outputLocation ? { outputLocation: f.outputLocation } : {}),
				reason: `${f.category}: ${f.reason}`,
			});
		}
		if (demotedRegionKeys.size > 0) {
			// Prune demoted regions from accounted-for category lists so counts match final packaging outcomes
			for (const list of [verifiedRecoveries, imageRegions, acknowledgedEdits]) {
				for (let i = list.length - 1; i >= 0; i--) {
					const item = list[i];
					if (
						item?.page !== undefined &&
						item.regionId &&
						demotedRegionKeys.has(`${item.page}:${item.regionId}`)
					) {
						list.splice(i, 1);
					}
				}
			}
		}
		if (packagedProseFailure && selectableProse.status !== 'unknown') {
			selectableProse = unknownProseReport(
				'One or more ordinary prose regions failed final EPUB packaging verification; selectable prose share is unknown.',
			);
		}
		if (pkgFindings.length > 0) {
			blockingReasons.push(
				`${pkgFindings.length} unresolved packaging coverage finding(s) in final EPUB`,
			);
		}
	}

	if (unresolvedRegionCount > 0) {
		const breakdown = formatUnresolvedBreakdown(dispositionCounts);
		const fallbackNote = !fallbackAvailable ? ' (image fallback disabled — not an exemption)' : '';
		blockingReasons.push(
			`${unresolvedRegionCount} source region(s) remain unresolved${breakdown ? ` (${breakdown})` : ''}${fallbackNote}`,
		);
	}
	if (unresolvedOutputCount > 0) {
		blockingReasons.push(`${unresolvedOutputCount} unresolved output finding(s) remain`);
	}

	// Quality gate on coverage-enabled workspaces: `needs-review` pages ALWAYS block normal export
	// (`allowUnreviewed` is legacy-only — no silent user-facing bypass on new workspaces!)
	if (unreviewedPages.length > 0) {
		const sample = unreviewedPages
			.slice(0, 8)
			.map(p => p.frontmatter.page)
			.join(', ');
		blockingReasons.push(
			`${unreviewedPages.length} page(s) still have status "needs-review" (e.g. pages ${sample})`,
		);
		for (const doc of unreviewedPages) {
			const printedLabel = printedLabelByPage.get(doc.frontmatter.page);
			draftNotices.push({
				page: doc.frontmatter.page,
				...(printedLabel ? { printedLabel } : {}),
				reason: 'Page still has status "needs-review"',
			});
		}
	}

	const archiveValid = packagedVerification
		? packagedVerification.canPublishDraft
		: pages.length > 0;
	const canPublishNormal = blockingReasons.length === 0 && archiveValid;
	const canPublishDraft = archiveValid;

	let decision: PublicationDecision;
	if (canPublishNormal) decision = 'publishable';
	else if (canPublishDraft) decision = 'draft-only';
	else decision = 'blocked';

	const allowed = canPublishNormal || (draft && canPublishDraft);
	const isDraft = !canPublishNormal && draft && canPublishDraft;
	const complete = canPublishNormal;

	// Complete books NEVER include failure notices!
	const finalNotices = complete ? [] : deduplicateDraftNotices(draftNotices);

	const report: CoverageReport = {
		version: 1,
		derived: true,
		generatedAt,
		enforcementMode: 'enforced',
		workspaceStatus: inspection.status,
		unverifiedLegacy: false,
		publicationDecision: decision,
		canPublishNormal,
		canPublishDraft,
		blockingReasons,
		summary: {
			pagesTotal: pages.length,
			pagesCovered,
			chapterCount,
			totalRegions,
			accountedForRegions,
			unresolvedRegions: unresolvedRegionCount,
			unresolvedOutputFindings: unresolvedOutputCount,
			dispositionCounts,
			verifiedRecoveries: verifiedRecoveries.length,
			preservedImageRegions: imageRegions.length,
			acknowledgedEdits: acknowledgedEdits.length,
			ocrFlaggedBlocks: ocrFlags.length,
			unreviewedPages: unreviewedPages.length,
			packageErrors: packageErrorLinks.length,
		},
		selectableProse,
		sections: {
			ocrFlags,
			unresolvedFindings,
			verifiedRecoveries,
			imageRegions,
			acknowledgedEdits,
			packageErrors: packageErrorLinks,
		},
		draftNotices: finalNotices,
	};

	return {
		decision,
		allowed,
		isDraft,
		complete,
		unverifiedLegacy: false,
		blockingReasons,
		draftNotices: finalNotices,
		report,
	};
}

function formatUnresolvedBreakdown(counts: DispositionCounts): string {
	const parts: string[] = [];
	if (counts.missing > 0) parts.push(`${counts.missing} missing`);
	if (counts.conflicting > 0) parts.push(`${counts.conflicting} conflicting`);
	if (counts.uncertain > 0) parts.push(`${counts.uncertain} uncertain`);
	if (counts.unverified > 0) parts.push(`${counts.unverified} unverified`);
	return parts.join(', ');
}

function deduplicateDraftNotices(notices: readonly DraftNoticeEntry[]): DraftNoticeEntry[] {
	const seen = new Set<string>();
	const out: DraftNoticeEntry[] = [];
	for (const n of notices) {
		const key = `${n.page}|${n.regionId ?? ''}|${n.outputLocation ?? ''}|${n.reason}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(n);
	}
	return out.sort((a, b) => a.page - b.page || (a.regionId ?? '').localeCompare(b.regionId ?? ''));
}

// ─── Accessible Generated Draft Notices (XHTML) ──────────────────────────────

/**
 * Render an accessible, visibly generated draft notice element for a single unresolved finding.
 * Tagged with `role="note"`, `epub:type="notice"`, `data-coverage-notice="true"`, and
 * `data-pdf2epub-generated="draft-notice"` so packaging verification distinguishes it from
 * source content and screen readers announce it clearly. Never inserted into complete books.
 */
export function renderDraftNoticeXhtml(notice: DraftNoticeEntry): string {
	const pageLabel = notice.printedLabel
		? `PDF page ${notice.page} (printed ${notice.printedLabel})`
		: `PDF page ${notice.page}`;
	const regionDetail = notice.regionId ? ` [${notice.regionId}]` : '';
	const ariaLabel = `Incomplete draft notice for ${pageLabel}`;
	const safeReason = sanitizeReaderNoticeReason(notice.reason);

	return [
		`\t\t<aside epub:type="notice" role="note" aria-label="${escapeXml(ariaLabel)}" class="coverage-notice" data-coverage-notice="true" data-pdf2epub-generated="draft-notice">`,
		`\t\t\t<p><strong>Incomplete draft notice (${escapeXml(pageLabel)}${escapeXml(regionDetail)}):</strong> ${escapeXml(safeReason)}</p>`,
		'\t\t</aside>',
	].join('\n');
}

// ─── Derived Report Persistence & Concise CLI Summary ────────────────────────

/**
 * Write the local derived `coverage/report.json` atomically.
 * This file is strictly a derived summary and is NEVER read as authority for publication.
 */
export function writeCoverageReport(bookDir: string, report: CoverageReport): string {
	const reportPath = resolveWorkspacePath(bookDir, 'coverage', 'report.json');
	mkdirSync(dirname(reportPath), { recursive: true });
	const tmp = join(dirname(reportPath), `.report-${randomUUID()}.tmp`);
	try {
		writeFileSync(tmp, `${JSON.stringify(report, null, '\t')}\n`, { flag: 'wx' });
		renameSync(tmp, reportPath);
	} finally {
		rmSync(tmp, { force: true });
	}
	return reportPath;
}

/**
 * Convenience helper to inspect a workspace directly from canonical evidence and produce a report.
 */
export function generateWorkspaceCoverageReport(
	bookDir: string,
	pages: readonly PageDocument[],
	options?: {
		chapterCount?: number;
		allowUnreviewed?: boolean;
		draft?: boolean;
		fallbackAvailable?: boolean;
		packagedVerification?: PackagedEpubVerificationResult;
		writeToDisk?: boolean;
	},
): { evaluation: PublicationPolicyEvaluation; reportPath?: string } {
	const inspection = inspectWorkspaceCoverage(bookDir);
	const evaluation = evaluatePublicationPolicy({
		inspection,
		pages,
		...(options?.chapterCount !== undefined ? { chapterCount: options.chapterCount } : {}),
		...(options?.allowUnreviewed !== undefined ? { allowUnreviewed: options.allowUnreviewed } : {}),
		...(options?.draft !== undefined ? { draft: options.draft } : {}),
		...(options?.fallbackAvailable !== undefined
			? { fallbackAvailable: options.fallbackAvailable }
			: {}),
		...(options?.packagedVerification !== undefined
			? { packagedVerification: options.packagedVerification }
			: {}),
	});

	let reportPath: string | undefined;
	if (options?.writeToDisk && inspection.status !== 'legacy') {
		reportPath = writeCoverageReport(bookDir, evaluation.report);
	}
	return { evaluation, ...(reportPath ? { reportPath } : {}) };
}

/**
 * Format a concise CLI coverage summary separating OCR flags, unresolved findings,
 * verified recoveries, image regions, acknowledged edits, blocking reasons, and estimated selectable prose.
 * Never prints or implies a transcription accuracy percentage.
 */
export function formatCoverageCliSummary(report: CoverageReport): string {
	const lines: string[] = [];
	const { summary, selectableProse } = report;

	let statusLabel = 'blocked (invalid package)';
	if (report.unverifiedLegacy) statusLabel = 'legacy (unverified)';
	else if (report.publicationDecision === 'publishable') statusLabel = 'verified (publishable)';
	else if (report.publicationDecision === 'draft-only') statusLabel = 'incomplete (draft-only)';

	lines.push(
		`[pdf2epub] Coverage status: ${statusLabel}`,
		`[pdf2epub] Scope: ${summary.pagesTotal} page(s) (${summary.pagesCovered} covered), ${summary.chapterCount} chapter(s)`,
	);

	if (!report.unverifiedLegacy) {
		lines.push(
			`[pdf2epub] Accounted-for regions: ${summary.accountedForRegions}/${summary.totalRegions}` +
				` (verified=${summary.dispositionCounts.verified}, preserved=${summary.dispositionCounts.preserved},` +
				` excluded=${summary.dispositionCounts.excluded}, user-modified=${summary.dispositionCounts['user-modified']})`,
			`[pdf2epub] Categories: verified recoveries=${summary.verifiedRecoveries}, image regions=${summary.preservedImageRegions},` +
				` acknowledged edits=${summary.acknowledgedEdits}, OCR flags=${summary.ocrFlaggedBlocks} (separate from coverage)`,
		);
	} else {
		lines.push(
			`[pdf2epub] OCR flags: ${summary.ocrFlaggedBlocks} (legacy workspace; coverage was not run)`,
		);
	}

	if (selectableProse.status === 'measured' && selectableProse.percentage !== null) {
		let bandLabel = 'limited reflow';
		if (selectableProse.band === 'normal') bandLabel = 'normal reflow';
		else if (selectableProse.band === 'reduced-reflow-warning')
			bandLabel = 'reduced-reflow warning';
		lines.push(
			`[pdf2epub] Estimated selectable ordinary prose: ${selectableProse.percentage.toFixed(1)}% (${bandLabel})` +
				` — ${selectableProse.selectableRegions}/${selectableProse.ordinaryProseRegions} prose regions selectable` +
				(selectableProse.rasterizedProseRegions > 0
					? `, ${selectableProse.rasterizedProseRegions} rasterized`
					: ''),
		);
	} else if (selectableProse.status === 'not-applicable') {
		lines.push(
			'[pdf2epub] Estimated selectable ordinary prose: not applicable (0 ordinary prose regions)',
		);
	} else {
		lines.push(
			`[pdf2epub] Estimated selectable ordinary prose: unknown${selectableProse.reason ? ` (${selectableProse.reason})` : ''}`,
		);
	}

	if (report.blockingReasons.length > 0) {
		lines.push('[pdf2epub] Blocking reasons:');
		for (const reason of report.blockingReasons) {
			lines.push(`  - ${reason}`);
		}
	}

	const totalUnresolved = summary.unresolvedRegions + summary.unresolvedOutputFindings;
	if (
		totalUnresolved > 0 ||
		summary.packageErrors > 0 ||
		report.sections.unresolvedFindings.length > 0
	) {
		lines.push(
			`[pdf2epub] Unresolved findings: ${summary.unresolvedRegions} region(s), ${summary.unresolvedOutputFindings} unmatched output(s)` +
				(summary.packageErrors > 0 ? `, ${summary.packageErrors} package error(s)` : ''),
		);
		for (const link of report.sections.unresolvedFindings.slice(0, 8)) {
			const pagePart = link.page !== undefined ? `page ${link.page}` : 'archive';
			const where = [link.sourceLocation, link.outputLocation].filter(Boolean).join(' -> ');
			lines.push(`  - [${pagePart}] ${link.reason}${where ? ` (${where})` : ''}`);
		}
		if (report.sections.unresolvedFindings.length > 8) {
			lines.push(
				`  - ...and ${report.sections.unresolvedFindings.length - 8} more (see coverage/report.json)`,
			);
		}
	}

	return lines.join('\n');
}
