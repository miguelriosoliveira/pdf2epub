import type { NormalizedBBox } from '../types/domain.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	type CoverageCheckpoint,
	type OutputObservationInput,
	type ReconciledRegion,
	type ReconciliationFinding,
	reconcileCheckpoint,
	type SourceInventoryInput,
	type SourceRegionInput,
} from './matcher.ts';
import type { CoverageManifest, CoveragePage, CoverageRegion } from './model.ts';
import { isValidMeasuredBBox, type TrustedOcrOutput } from './provenance.ts';
import {
	fingerprint,
	manifestFingerprint,
	openCoveragePages,
	readCoverageManifest,
	writeCoveragePages,
} from './store.ts';
import { type VerifiedCheckpointResult, verifyReconciledByKind } from './verifiers.ts';

export const MAX_LOCAL_STRATEGIES_PER_REGION = 3;

export const LOCAL_RECOVERY_STRATEGIES = [
	'native-text',
	'higher-resolution',
	'contrast-deskew',
	'separate-overlaps',
	'wider-context',
	'secondary-reading',
	'geometric-reconstruction',
] as const;

export type LocalRecoveryStrategy = (typeof LOCAL_RECOVERY_STRATEGIES)[number];

export type SystemicErrorCode =
	'MISSING_INPUT' | 'EXHAUSTED_STORAGE' | 'PERMISSION_DENIED' | 'IO_ERROR';

export class SystemicRecoveryError extends Error {
	readonly code: SystemicErrorCode;
	readonly originalCode?: string;

	constructor(code: SystemicErrorCode, message: string, originalCode?: string) {
		super(message);
		this.name = 'SystemicRecoveryError';
		this.code = code;
		if (originalCode !== undefined) {
			this.originalCode = originalCode;
		}
	}
}

export type SystemicErrorReport = {
	code: SystemicErrorCode;
	message: string;
	page: number;
	regionId: string | null;
	checkpoint: CoverageCheckpoint;
	originalCode?: string;
};

export type LocalRecoveryRequest = {
	region: SourceRegionInput;
	checkpoint: CoverageCheckpoint;
	strategy: LocalRecoveryStrategy;
	/** Target bounds: starts at `region.bbox` (smallest affected area), widened only for context. */
	area: NormalizedBBox;
	/** Specific failure reason that triggered this recovery attempt. */
	cause: string;
	/** Prior observations collected for this region so strategies can avoid duplicating work. */
	priorObservations: OutputObservationInput[];
	/** Existing output items currently linked to this region (read-only snapshot). */
	currentOutputItems: CheckpointOutputItem[];
};

export type LocalRecoveryResult = {
	/** Verbatim observations produced by this local strategy. */
	observations: OutputObservationInput[];
	/**
	 * Replacement output item(s) scoped strictly to the target region.
	 * Unrelated items and user-edited neighbors are preserved untouched by the coordinator.
	 */
	replacementItems?: CheckpointOutputItem[];
	/** Optional diagnostic note recorded in logs (never semantic guesswork). */
	note?: string;
};

export interface LocalStrategyExecutor {
	runStrategy(request: LocalRecoveryRequest): Promise<LocalRecoveryResult>;
}

export type FallbackHandoffRequest = {
	regionId: string;
	page: number;
	kind: CoverageRegion['kind'];
	checkpoint: CoverageCheckpoint;
	/** Exact source bounds of the unresolved region. */
	bbox: NormalizedBBox;
	/** Slightly widened context bounds (clamped to `[0, 1]`) for visual framing. */
	contextBBox: NormalizedBBox;
	/** Scope of the bounds selected for this handoff. */
	cropScope?: 'region' | 'logical-block' | 'page';
	/** Source regions which the crop is intended to replace exactly once. */
	coveredRegionIds?: string[];
	cause: string;
	attemptedStrategies: LocalRecoveryStrategy[];
	observations: OutputObservationInput[];
	relationships: SourceRegionInput['relationships'];
};

export type FallbackReplacement = {
	asset: {
		src: string;
		present: boolean;
		bytes?: Uint8Array;
		width?: number;
		height?: number;
		svgContent?: string;
	};
	bbox: NormalizedBBox;
	alt?: string;
	location?: string;
};

export interface ImageFallbackHandler {
	requestFallback(request: FallbackHandoffRequest): Promise<FallbackReplacement | null>;
}

export type RecoveryAttemptOutcome =
	'verified' | 'no-new-evidence' | 'verification-failed' | 'neighbor-conflict' | 'strategy-error';

export type RecoveryAttemptRecord = {
	page: number;
	regionId: string;
	area: NormalizedBBox;
	checkpoint: CoverageCheckpoint;
	cause: string;
	strategy: LocalRecoveryStrategy;
	observations: OutputObservationInput[];
	outcome: RecoveryAttemptOutcome;
	nextAction: string;
};

export type FallbackOutcome =
	| { status: 'not-needed' }
	| { status: 'unavailable'; reason: string }
	| { status: 'declined'; reason: string }
	| { status: 'accepted-preserved'; location: string; bbox: NormalizedBBox; evidence: string }
	| { status: 'rejected-invalid'; reason: string };

export type RegionRecoveryReport = {
	regionId: string;
	page: number;
	kind: CoverageRegion['kind'];
	checkpoint: CoverageCheckpoint;
	initialState: CoverageRegion['disposition']['state'];
	finalState: CoverageRegion['disposition']['state'];
	cause: string;
	attemptCount: number;
	totalRecordedAttempts: number;
	attempts: RecoveryAttemptRecord[];
	fallback: FallbackOutcome;
	requiresHumanApproval: boolean;
};

export type RecoveryPersistenceConfig = {
	bookDir: string;
	manifest: CoverageManifest;
	/** Current page content digests (matching `CoveragePage.contributors`). */
	pageDigests: ReadonlyMap<number, string>;
};

export type RecoveryCoordinatorOptions = {
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	input: CheckpointInput;
	executor: LocalStrategyExecutor;
	fallback?: ImageFallbackHandler;
	/**
	 * Output item locations and/or source region IDs edited by a human user.
	 * The coordinator NEVER overwrites or disturbs these items/regions during automated recovery.
	 */
	userModifiedRegionIds?: ReadonlySet<string>;
	userModifiedLocations?: ReadonlySet<string>;
	/** OCR bounds bound to an unchanged original workspace page. */
	trustedOcrBounds?: ReadonlyMap<string, TrustedOcrOutput>;
	/** Optional prior persisted attempts per region (merged with persisted coverage pages if configured). */
	priorAttemptsByRegion?: ReadonlyMap<string, CoverageRegion['recovery']>;
	/** Optional coverage store persistence to read prior attempt counts and persist updated history. */
	persistence?: RecoveryPersistenceConfig;
	/** Optional explicit strategy override ordering per region ID (still validated as local & capped at 3). */
	strategyOrderForRegion?: (
		region: SourceRegionInput,
		findings: readonly ReconciliationFinding[],
	) => readonly LocalRecoveryStrategy[];
};

export type RecoveryCoordinationResult = {
	status: 'completed' | 'stopped-systemic';
	checkpoint: CoverageCheckpoint;
	/** Updated checkpoint input containing ONLY verified localized replacements & preserved fallback crops. */
	updatedInput: CheckpointInput;
	/** Final verified checkpoint reconciliation after all accepted recoveries. */
	verified: VerifiedCheckpointResult;
	/** Per-region recovery history, attempt counts, and outcomes. */
	regionReports: RegionRecoveryReport[];
	/** Pages processed (continuing independent pages past localized failures). */
	processedPages: number[];
	/** Pages skipped only if stopped early due to a systemic error. */
	skippedPages: number[];
	/** Present when `status === 'stopped-systemic'`. */
	systemicError?: SystemicErrorReport;
};

type PreservedFallbackMeta = {
	location: string;
	bbox: NormalizedBBox;
	evidence: string;
	originalKind: CoverageRegion['kind'];
	hasSvg: boolean;
};

// ─── Helpers: Bounds, Fingerprinting, Error Classification ───────────────────

const LOCAL_STRATEGY_SET: ReadonlySet<string> = new Set(LOCAL_RECOVERY_STRATEGIES);

function clamp01(n: number): number {
	return Math.max(0, Math.min(1, n));
}

/**
 * Widen a normalized bounding box by `padX` / `padY` for context while staying inside `[0, 1]`.
 */
export function widenBoundsForContext(
	bbox: NormalizedBBox,
	padX = 0.03,
	padY = 0.025,
): NormalizedBBox {
	const x1 = clamp01(bbox.x - padX);
	const y1 = clamp01(bbox.y - padY);
	const x2 = clamp01(bbox.x + bbox.width + padX);
	const y2 = clamp01(bbox.y + bbox.height + padY);
	return {
		x: x1,
		y: y1,
		width: Math.max(0.0001, x2 - x1),
		height: Math.max(0.0001, y2 - y1),
	};
}

function bboxArea(b: NormalizedBBox): number {
	return Math.max(0, b.width) * Math.max(0, b.height);
}

function unionBBoxes(boxes: readonly NormalizedBBox[]): NormalizedBBox {
	if (boxes.length === 1 && boxes[0]) return { ...boxes[0] };
	const left = Math.min(...boxes.map(box => box.x));
	const top = Math.min(...boxes.map(box => box.y));
	const right = Math.max(...boxes.map(box => box.x + box.width));
	const bottom = Math.max(...boxes.map(box => box.y + box.height));
	return { x: left, y: top, width: right - left, height: bottom - top };
}

function bboxOverlapArea(a: NormalizedBBox, b: NormalizedBBox): number {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	if (x2 <= x1 || y2 <= y1) return 0;
	return (x2 - x1) * (y2 - y1);
}

function bboxContainment(inner: NormalizedBBox, outer: NormalizedBBox): number {
	const area = bboxArea(inner);
	if (area <= 0) return 0;
	return bboxOverlapArea(inner, outer) / area;
}

type PlannedFallbackCrop = {
	bbox: NormalizedBBox;
	contextBBox: NormalizedBBox;
	cropScope: NonNullable<FallbackHandoffRequest['cropScope']>;
	regions: SourceRegionInput[];
};

function sourceBoundsForFallback(source: SourceRegionInput): NormalizedBBox {
	return unionBBoxes([
		source.bbox,
		...source.lines.flatMap(line =>
			line.bbox && isValidMeasuredBBox(line.bbox) ? [line.bbox] : [],
		),
		...(source.marks ?? []).flatMap(mark => (isValidMeasuredBBox(mark.bbox) ? [mark.bbox] : [])),
	]);
}

function bboxEquals(left: NormalizedBBox, right: NormalizedBBox): boolean {
	return (
		Math.abs(left.x - right.x) < 1e-9 &&
		Math.abs(left.y - right.y) < 1e-9 &&
		Math.abs(left.width - right.width) < 1e-9 &&
		Math.abs(left.height - right.height) < 1e-9
	);
}

function planFallbackCrop(
	source: SourceRegionInput,
	inventory: SourceInventoryInput,
	sharedOutputLocations: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): PlannedFallbackCrop {
	const samePage = inventory.regions.filter(
		region => region.page === source.page && region.excluded === undefined,
	);
	const covered = new Set<string>([source.id]);
	const regionById = new Map(samePage.map(region => [region.id, region]));
	let bbox = sourceBoundsForFallback(source);
	const uncertainBoundary = source.ambiguous === true || source.uncertainClassification === true;
	if (uncertainBoundary) bbox = widenBoundsForContext(bbox);
	let expanded = true;
	while (expanded) {
		expanded = false;
		for (const region of samePage) {
			if (covered.has(region.id)) continue;
			const related = [...covered].some(id => {
				const member = regionById.get(id);
				return (
					member?.relationships.some(
						link => link.relation !== 'precedes' && link.targetRegionId === region.id,
					) ||
					region.relationships.some(
						link => link.relation !== 'precedes' && link.targetRegionId === id,
					)
				);
			});
			const overlapping = bboxOverlapArea(sourceBoundsForFallback(region), bbox) > 1e-8;
			const shared = [...covered].some(id => {
				const locations = sharedOutputLocations.get(id);
				return [...(sharedOutputLocations.get(region.id) ?? [])].some(location =>
					locations?.has(location),
				);
			});
			if (!related && !overlapping && !shared) continue;
			covered.add(region.id);
			bbox = unionBBoxes(
				[...covered].flatMap(id => {
					const member = regionById.get(id);
					return member ? [sourceBoundsForFallback(member)] : [];
				}),
			);
			expanded = true;
		}
	}
	const changed = !bboxEquals(bbox, source.bbox) || covered.size > 1 || uncertainBoundary;
	return {
		bbox,
		contextBBox: changed ? { ...bbox } : widenBoundsForContext(bbox),
		cropScope: changed ? 'logical-block' : 'region',
		regions: samePage.filter(region => covered.has(region.id)),
	};
}

function fullPageFallbackCrop(
	source: SourceRegionInput,
	inventory: SourceInventoryInput,
): PlannedFallbackCrop {
	return {
		bbox: { x: 0, y: 0, width: 1, height: 1 },
		contextBBox: { x: 0, y: 0, width: 1, height: 1 },
		cropScope: 'page',
		regions: inventory.regions.filter(
			region => region.page === source.page && region.excluded === undefined,
		),
	};
}

function fallbackCropPlans(
	source: SourceRegionInput,
	inventory: SourceInventoryInput,
	verified: VerifiedCheckpointResult,
): PlannedFallbackCrop[] {
	const locations = new Map(
		verified.regions
			.filter(region => region.page === source.page)
			.map(region => [region.id, new Set(region.outputs.map(output => output.location))]),
	);
	const primary = planFallbackCrop(source, inventory, locations);
	const plans = [primary];
	if (primary.cropScope === 'region' && !bboxEquals(primary.contextBBox, primary.bbox)) {
		plans.push({
			...primary,
			bbox: { ...primary.contextBBox },
			contextBBox: { ...primary.contextBBox },
			cropScope: 'logical-block',
		});
	}
	const fullPage = fullPageFallbackCrop(source, inventory);
	if (!bboxEquals(plans.at(-1)?.bbox ?? primary.bbox, fullPage.bbox)) plans.push(fullPage);
	return plans;
}

/**
 * Content-only digest of a protected output item (excludes mutable global `order` so inserting
 * a recovered missing region earlier in the document never falsely invalidates protected items).
 */
function itemContentDigest(item: CheckpointOutputItem): string {
	return fingerprint(
		JSON.stringify({
			location: item.location,
			page: item.page ?? null,
			kind: item.kind,
			text: item.text ?? item.lines.join('\n'),
			lines: item.lines,
			bbox: item.bbox ?? null,
			marks: item.marks ?? null,
			tableSpans: item.tableSpans ?? null,
			headingLevel: item.headingLevel ?? null,
			sectionHref: item.sectionHref ?? null,
			figureLabels: item.figureLabels ?? null,
			hasLeadingRule: item.hasLeadingRule ?? null,
			continuesFromPrev: item.continuesFromPrev ?? null,
			continuesToNext: item.continuesToNext ?? null,
			codeContinuesFromPrev: item.codeContinuesFromPrev ?? null,
			codeContinuesToNext: item.codeContinuesToNext ?? null,
			asset: item.asset
				? {
						src: item.asset.src,
						present: item.asset.present,
						svgContent: item.asset.svgContent ?? null,
					}
				: null,
		}),
	);
}

/**
 * Verbatim observation fingerprint (preserves whitespace/indentation/blank lines so code & layout
 * improvements are recognized as genuinely new evidence).
 */
function observationEvidenceKey(obs: OutputObservationInput): string {
	return fingerprint(
		JSON.stringify({
			bbox: {
				x: Number(obs.bbox.x.toFixed(4)),
				y: Number(obs.bbox.y.toFixed(4)),
				width: Number(obs.bbox.width.toFixed(4)),
				height: Number(obs.bbox.height.toFixed(4)),
			},
			text: obs.text,
		}),
	);
}

function itemEvidenceKey(item: CheckpointOutputItem): string {
	return fingerprint(
		JSON.stringify({
			kind: item.kind,
			text: item.text ?? item.lines.join('\n'),
			lines: item.lines,
			bbox: item.bbox
				? {
						x: Number(item.bbox.x.toFixed(4)),
						y: Number(item.bbox.y.toFixed(4)),
						width: Number(item.bbox.width.toFixed(4)),
						height: Number(item.bbox.height.toFixed(4)),
					}
				: null,
			marks: (item.marks ?? []).map(m => m.kind).sort((a, b) => a.localeCompare(b)),
			tableSpans: item.tableSpans ?? null,
			headingLevel: item.headingLevel ?? null,
			sectionHref: item.sectionHref ?? null,
			figureLabels: item.figureLabels ?? null,
			hasLeadingRule: item.hasLeadingRule ?? null,
			continuesFromPrev: item.continuesFromPrev ?? null,
			continuesToNext: item.continuesToNext ?? null,
			codeContinuesFromPrev: item.codeContinuesFromPrev ?? null,
			codeContinuesToNext: item.codeContinuesToNext ?? null,
			assetSrc: item.asset?.src ?? null,
			svgContent: item.asset?.svgContent ?? null,
			assetPresent: item.asset?.present ?? null,
		}),
	);
}

/**
 * Classify whether an exception represents a systemic environment failure (missing source input,
 * exhausted disk/quota, permission error) that must stop processing immediately rather than
 * continuing to other pages.
 */
export function classifySystemicError(error: unknown): {
	code: SystemicErrorCode;
	message: string;
	originalCode?: string;
} | null {
	if (error instanceof SystemicRecoveryError) {
		return {
			code: error.code,
			message: error.message,
			...(error.originalCode ? { originalCode: error.originalCode } : {}),
		};
	}
	if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
		const rawCode = error.code;
		if (rawCode === 'ENOSPC' || rawCode === 'EDQUOT' || rawCode === 'EROFS') {
			return { code: 'EXHAUSTED_STORAGE', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'ENOENT' || rawCode === 'ENOTDIR' || rawCode === 'EISDIR') {
			return { code: 'MISSING_INPUT', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'EACCES' || rawCode === 'EPERM') {
			return { code: 'PERMISSION_DENIED', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'EIO') {
			return { code: 'IO_ERROR', message: error.message, originalCode: rawCode };
		}
	}
	return null;
}

/**
 * Select up to 3 distinct local strategies ordered from smallest/cheapest local evidence to
 * wider-context / alternate local recognition, tailored to region kind and failure category.
 * Always starts with the smallest affected area (`region.bbox`); widens only on `wider-context`.
 */
export function selectDefaultStrategies(
	region: SourceRegionInput,
	findings: readonly ReconciliationFinding[],
): LocalRecoveryStrategy[] {
	const hasNativeText = region.lines.some(l => (l.nativeText ?? '').trim().length > 0);
	const categories = new Set(findings.map(f => f.category));

	if (categories.has('clipped')) {
		return ['higher-resolution', 'wider-context', 'separate-overlaps'];
	}
	if (categories.has('order') || categories.has('continuity')) {
		return ['separate-overlaps', 'wider-context', 'secondary-reading'];
	}
	if (categories.has('mark')) {
		if (region.kind === 'table' || region.kind === 'code') {
			return ['geometric-reconstruction', 'higher-resolution', 'contrast-deskew'];
		}
		return ['higher-resolution', 'contrast-deskew', 'secondary-reading'];
	}
	if (region.kind === 'table' || region.kind === 'equation' || region.kind === 'code') {
		return hasNativeText
			? ['geometric-reconstruction', 'native-text', 'higher-resolution']
			: ['geometric-reconstruction', 'higher-resolution', 'secondary-reading'];
	}
	if (region.kind === 'figure') {
		return ['higher-resolution', 'wider-context', 'contrast-deskew'];
	}
	if (hasNativeText) {
		return ['native-text', 'higher-resolution', 'secondary-reading'];
	}
	return ['higher-resolution', 'contrast-deskew', 'secondary-reading'];
}

function areaForStrategy(bbox: NormalizedBBox, strategy: LocalRecoveryStrategy): NormalizedBBox {
	// Always start at the smallest affected area (`bbox`); widen ONLY for `wider-context`.
	return strategy === 'wider-context' ? widenBoundsForContext(bbox) : { ...bbox };
}

function cloneCheckpointInput(input: CheckpointInput): CheckpointInput {
	return {
		items: input.items.map(it => ({
			...it,
			lines: [...it.lines],
			...(it.bbox ? { bbox: { ...it.bbox } } : {}),
			...(it.marks
				? { marks: it.marks.map(m => ({ ...m, ...(m.bbox ? { bbox: { ...m.bbox } } : {}) })) }
				: {}),
			...(it.tableSpans ? { tableSpans: it.tableSpans.map(s => ({ ...s })) } : {}),
			...(it.figureLabels ? { figureLabels: [...it.figureLabels] } : {}),
			...(it.asset ? { asset: { ...it.asset } } : {}),
		})),
		...(input.exclusions ? { exclusions: input.exclusions.map(e => ({ ...e })) } : {}),
		...(input.navigationTargets
			? { navigationTargets: input.navigationTargets.map(t => ({ ...t })) }
			: {}),
	};
}

/**
 * Run reconciliation + kind verification while keeping accepted non-figure fallback image crops
 * matchable as `figure` during matching so their reading order, links, and surrounding relations
 * continue to be verified cleanly on every subsequent region and page!
 */
function runVerification(
	checkpoint: CoverageCheckpoint,
	inventory: SourceInventoryInput,
	input: CheckpointInput,
	preservedFallbacks: ReadonlyMap<string, PreservedFallbackMeta>,
): VerifiedCheckpointResult {
	let effectiveInventory = inventory;
	if (preservedFallbacks.size > 0) {
		effectiveInventory = {
			...inventory,
			regions: inventory.regions.map(r => {
				const fb = preservedFallbacks.get(r.id);
				if (!fb) return r;
				// Clear `uncertainClassification` on verified preserved crops so uncertain regions can resolve cleanly.
				const { uncertainClassification: _uncertain, ...withoutUncertain } = r;
				if (r.kind === 'figure') {
					if (fb.hasSvg) {
						// Keep labels & arrow/connector marks active for SVG fallbacks so SVG checks still run!
						return withoutUncertain;
					}
					// Raster crop fallback: preserve bounds, asset presence & caption links without requiring vector marks.
					const { marks: _droppedMarks, ...restFig } = withoutUncertain;
					return { ...restFig, lines: [] };
				}
				// Non-figure region preserved as verified fallback crop: match geometrically as figure
				// while retaining its exact id, page, order, bbox, and relationships for full link checking!
				const { marks: _droppedMarks, ...rest } = withoutUncertain;
				return {
					...rest,
					kind: 'figure',
					lines: [],
				};
			}),
		};
	}

	const base = reconcileCheckpoint(checkpoint, effectiveInventory, input);
	const verified = verifyReconciledByKind({
		checkpoint,
		inventory: effectiveInventory,
		input,
		reconciled: base,
	});

	if (preservedFallbacks.size === 0) return verified;

	// Restore true source `kind` and `preserved` disposition ONLY for preserved fallback regions
	// that passed reconciliation & relationship/figure checks with zero findings!
	const findingRegionIds = new Set(
		verified.findings.map(f => f.regionId).filter((id): id is string => id !== null),
	);
	const restoredRegions = verified.regions.map(r => {
		const fb = preservedFallbacks.get(r.id);
		if (!fb) return r;
		const hasFault = findingRegionIds.has(r.id) || r.outputs.length === 0;
		return {
			...r,
			kind: fb.originalKind,
			disposition: hasFault
				? r.disposition
				: ({ state: 'preserved', evidence: fb.evidence } as const),
		};
	});

	return {
		...verified,
		regions: restoredRegions,
	};
}

function collectAffectedRelationIds(
	inventory: SourceInventoryInput,
	regionId: string,
): Set<string> {
	const ids = new Set<string>([regionId]);
	for (const r of inventory.regions) {
		if (r.id === regionId) {
			for (const rel of r.relationships) ids.add(rel.targetRegionId);
		} else if (r.relationships.some(rel => rel.targetRegionId === regionId)) {
			ids.add(r.id);
		}
	}
	return ids;
}

/**
 * Splice replacement item(s) strictly for `targetRegion` into a cloned `CheckpointInput` while:
 * - refusing to overwrite any protected/user-edited or shared location,
 * - preserving exact relative order and content of all unrelated items, and
 * - placing newly recovered missing regions at the exact `(page, regionOrder)` slot derived
 *   from matched regions (never confusing per-page `region.order` with global `item.order`).
 */
type SpliceReplacementOptions = {
	currentInput: CheckpointInput;
	currentVerified: VerifiedCheckpointResult;
	targetRegion: SourceRegionInput;
	currentRec: ReconciledRegion;
	replacementItems: readonly CheckpointOutputItem[];
	protectedLocations: ReadonlySet<string>;
	protectedItemDigests: ReadonlyMap<string, string>;
};

type SpliceReplacementResult =
	| { ok: true; candidate: CheckpointInput }
	| { ok: false; outcome: 'verification-failed' | 'neighbor-conflict'; reason: string };

function spliceConflict(reason: string): SpliceReplacementResult {
	return { ok: false, outcome: 'neighbor-conflict', reason };
}

function spliceLocalizedReplacement(options: SpliceReplacementOptions): SpliceReplacementResult {
	const { currentInput, currentVerified, targetRegion, currentRec, replacementItems } = options;
	if (replacementItems.length === 0) {
		return {
			ok: false,
			outcome: 'verification-failed',
			reason: 'Strategy produced no replacement output items',
		};
	}

	const ownedLocations = new Set(currentRec.outputs.map(o => o.location));
	const locationsUsedByOthers = outputLocationsUsedByOtherRegions(currentVerified, targetRegion.id);
	const ownershipConflict = findOwnedLocationConflict({
		ownedLocations,
		locationsUsedByOthers,
		protectedLocations: options.protectedLocations,
	});
	if (ownershipConflict) return spliceConflict(ownershipConflict);

	const replacementConflict = findReplacementLocationConflict({
		currentInput,
		ownedLocations,
		replacementItems,
		protectedLocations: options.protectedLocations,
	});
	if (replacementConflict) return spliceConflict(replacementConflict);

	const candidate = cloneCheckpointInput(currentInput);
	candidate.items.sort((a, b) => a.order - b.order);
	const keptOrderBefore = candidate.items
		.filter(it => !ownedLocations.has(it.location))
		.map(it => it.location);

	if (ownedLocations.size > 0) {
		replaceOwnedItems(candidate, ownedLocations, replacementItems);
	} else {
		insertMissingItems(candidate, currentVerified, targetRegion, replacementItems);
	}

	const reindexed = candidate.items.map((it, idx) => ({ ...it, order: idx }));
	const preservationConflict = findSplicePreservationConflict(
		reindexed,
		keptOrderBefore,
		replacementItems,
		options.protectedItemDigests,
	);
	if (preservationConflict) return spliceConflict(preservationConflict);

	candidate.items = reindexed;
	return { ok: true, candidate };
}

function spliceFallbackReplacement(options: {
	currentInput: CheckpointInput;
	currentVerified: VerifiedCheckpointResult;
	targetRegions: readonly SourceRegionInput[];
	replaceWholePage: boolean;
	replacementItem: CheckpointOutputItem;
	protectedLocations: ReadonlySet<string>;
	protectedItemDigests: ReadonlyMap<string, string>;
	trustedOcrBounds: ReadonlyMap<string, TrustedOcrOutput>;
	inventory: SourceInventoryInput;
}): SpliceReplacementResult {
	const targetIds = new Set(options.targetRegions.map(region => region.id));
	const targetRecs = options.currentVerified.regions.filter(region => targetIds.has(region.id));
	const ownedLocations = new Set(
		targetRecs.flatMap(region => region.outputs.map(out => out.location)),
	);
	const pageLocations =
		options.replaceWholePage && options.targetRegions[0]
			? new Set(
					options.currentInput.items
						.filter(item => item.page === options.targetRegions[0]?.page)
						.map(item => item.location),
				)
			: new Set<string>();
	const removedLocations = new Set([...ownedLocations, ...pageLocations]);
	for (const item of options.currentInput.items) {
		const trusted = options.trustedOcrBounds.get(item.location);
		if (!trusted || !isValidMeasuredBBox(trusted.bbox) || item.asset || item.generatedRole)
			continue;
		if ((item.text ?? item.lines.join('\n')) !== trusted.text || item.kind !== trusted.kind)
			continue;
		const bounds = trusted.bbox;
		const owner = options.targetRegions.find(
			region =>
				region.page === item.page &&
				(region.kind === 'table' || region.kind === 'code') &&
				bboxContainment(bounds, region.bbox) >= 0.99,
		);
		if (!owner) continue;
		const overlapsNeighbor = options.inventory.regions.some(
			region =>
				region.page === item.page &&
				!targetIds.has(region.id) &&
				region.excluded === undefined &&
				bboxOverlapArea(bounds, region.bbox) > 0,
		);
		if (!overlapsNeighbor) removedLocations.add(item.location);
	}
	const locationsUsedByOthers = outputLocationsUsedByOtherRegions(
		options.currentVerified,
		targetIds,
	);
	for (const location of removedLocations) {
		if (options.protectedLocations.has(location)) {
			return spliceConflict(
				`Source image fallback would overwrite protected location "${location}"`,
			);
		}
		if (locationsUsedByOthers.has(location)) {
			return spliceConflict(
				`Source image fallback shares output location "${location}" with another region`,
			);
		}
	}
	const existingLocations = new Set(options.currentInput.items.map(item => item.location));
	if (
		!removedLocations.has(options.replacementItem.location) &&
		existingLocations.has(options.replacementItem.location)
	) {
		return spliceConflict(
			`Source image fallback attempted to overwrite existing location "${options.replacementItem.location}"`,
		);
	}

	const candidate = cloneCheckpointInput(options.currentInput);
	candidate.items.sort((a, b) => a.order - b.order);
	const keptOrderBefore = candidate.items
		.filter(item => !removedLocations.has(item.location))
		.map(item => item.location);
	const firstRemovedIndex = candidate.items.findIndex(item => removedLocations.has(item.location));
	const firstTarget = [...options.targetRegions].sort((a, b) =>
		a.page !== b.page ? a.page - b.page : a.order - b.order,
	)[0];
	const kept = candidate.items.filter(item => !removedLocations.has(item.location));
	const removesAdditionalTrustedItems = [...removedLocations].some(
		location => !ownedLocations.has(location) && !pageLocations.has(location),
	);
	const insertIndex =
		!options.replaceWholePage &&
		firstTarget &&
		(ownedLocations.size === 0 || removesAdditionalTrustedItems)
			? insertionIndexForMissingRegion(
					kept,
					sourcePositionsByLocation(options.currentVerified),
					firstTarget,
				)
			: fallbackInsertionIndex({
					items: candidate.items,
					removedLocations,
					firstRemovedIndex,
					firstTarget,
					currentVerified: options.currentVerified,
				});
	const before = kept.slice(0, Math.min(insertIndex, kept.length));
	const after = kept.slice(Math.min(insertIndex, kept.length));
	candidate.items = [...before, { ...options.replacementItem }, ...after].map((item, index) => ({
		...item,
		order: index,
	}));
	const preservationConflict = findSplicePreservationConflict(
		candidate.items,
		keptOrderBefore,
		[options.replacementItem],
		options.protectedItemDigests,
	);
	return preservationConflict ? spliceConflict(preservationConflict) : { ok: true, candidate };
}

function fallbackInsertionIndex(options: {
	items: readonly CheckpointOutputItem[];
	removedLocations: ReadonlySet<string>;
	firstRemovedIndex: number;
	firstTarget: SourceRegionInput | undefined;
	currentVerified: VerifiedCheckpointResult;
}): number {
	if (options.removedLocations.size > 0) {
		return options.firstRemovedIndex === -1 ? options.items.length : options.firstRemovedIndex;
	}
	if (options.firstTarget) {
		return insertionIndexForMissingRegion(
			options.items,
			sourcePositionsByLocation(options.currentVerified),
			options.firstTarget,
		);
	}
	return options.items.length;
}

function outputLocationsUsedByOtherRegions(
	verified: VerifiedCheckpointResult,
	targetRegionId: string | ReadonlySet<string>,
): Set<string> {
	const targetIds = typeof targetRegionId === 'string' ? new Set([targetRegionId]) : targetRegionId;
	const locations = new Set<string>();
	for (const region of verified.regions) {
		if (targetIds.has(region.id)) continue;
		for (const output of region.outputs) locations.add(output.location);
	}
	return locations;
}

function findOwnedLocationConflict(options: {
	ownedLocations: ReadonlySet<string>;
	locationsUsedByOthers: ReadonlySet<string>;
	protectedLocations: ReadonlySet<string>;
}): string | null {
	for (const location of options.ownedLocations) {
		if (options.protectedLocations.has(location)) {
			return `Target region shares protected user-edited location "${location}"`;
		}
		if (options.locationsUsedByOthers.has(location)) {
			return `Target region shares output location "${location}" with another region`;
		}
	}
	return null;
}

function findReplacementLocationConflict(options: {
	currentInput: CheckpointInput;
	ownedLocations: ReadonlySet<string>;
	replacementItems: readonly CheckpointOutputItem[];
	protectedLocations: ReadonlySet<string>;
}): string | null {
	const existingLocations = new Set(options.currentInput.items.map(item => item.location));
	for (const replacement of options.replacementItems) {
		if (options.protectedLocations.has(replacement.location)) {
			return `Replacement attempted to overwrite protected user-edited location "${replacement.location}"`;
		}
		if (
			!options.ownedLocations.has(replacement.location) &&
			existingLocations.has(replacement.location)
		) {
			return `Replacement attempted to overwrite unrelated existing location "${replacement.location}"`;
		}
	}
	return null;
}

function replaceOwnedItems(
	candidate: CheckpointInput,
	ownedLocations: ReadonlySet<string>,
	replacementItems: readonly CheckpointOutputItem[],
): void {
	const foundIndex = candidate.items.findIndex(item => ownedLocations.has(item.location));
	const insertIndex = foundIndex === -1 ? candidate.items.length : foundIndex;
	const kept = candidate.items.filter(item => !ownedLocations.has(item.location));
	const before = kept.slice(0, Math.min(insertIndex, kept.length));
	const after = kept.slice(Math.min(insertIndex, kept.length));
	candidate.items = [...before, ...replacementItems.map(item => ({ ...item })), ...after];
}

function sourcePositionsByLocation(
	verified: VerifiedCheckpointResult,
): Map<string, { page: number; regionOrder: number }> {
	const positions = new Map<string, { page: number; regionOrder: number }>();
	for (const region of verified.regions) {
		for (const output of region.outputs) {
			if (!positions.has(output.location)) {
				positions.set(output.location, { page: region.page, regionOrder: region.order });
			}
		}
	}
	return positions;
}

function insertionIndexForMissingRegion(
	items: readonly CheckpointOutputItem[],
	sourcePositions: ReadonlyMap<string, { page: number; regionOrder: number }>,
	targetRegion: SourceRegionInput,
): number {
	for (const [index, item] of items.entries()) {
		const mapped = sourcePositions.get(item.location);
		const itemPage = mapped?.page ?? item.page;
		if (itemPage === undefined) continue;
		if (itemPage > targetRegion.page) return index;
		if (
			itemPage === targetRegion.page &&
			mapped !== undefined &&
			mapped.regionOrder >= targetRegion.order
		) {
			return index;
		}
	}
	return items.length;
}

function insertMissingItems(
	candidate: CheckpointInput,
	verified: VerifiedCheckpointResult,
	targetRegion: SourceRegionInput,
	replacementItems: readonly CheckpointOutputItem[],
): void {
	const insertIndex = insertionIndexForMissingRegion(
		candidate.items,
		sourcePositionsByLocation(verified),
		targetRegion,
	);
	candidate.items.splice(insertIndex, 0, ...replacementItems.map(item => ({ ...item })));
}

function findSplicePreservationConflict(
	items: readonly CheckpointOutputItem[],
	keptOrderBefore: readonly string[],
	replacementItems: readonly CheckpointOutputItem[],
	protectedItemDigests: ReadonlyMap<string, string>,
): string | null {
	for (const [location, expectedDigest] of protectedItemDigests) {
		const found = items.find(item => item.location === location);
		if (!found || itemContentDigest(found) !== expectedDigest) {
			return `Protected user-edited item "${location}" would be altered`;
		}
	}

	const replacementLocations = new Set(replacementItems.map(item => item.location));
	const keptOrderAfter = items
		.filter(item => !replacementLocations.has(item.location))
		.map(item => item.location);
	if (
		keptOrderAfter.length !== keptOrderBefore.length ||
		!keptOrderBefore.every((location, index) => keptOrderAfter[index] === location)
	) {
		return 'Replacement altered relative order of unrelated items';
	}
	return null;
}

function findingSignature(f: ReconciliationFinding): string {
	const detail = (f as { detailKind?: string }).detailKind ?? '';
	return `${f.category}:${detail}:${f.reason}`;
}

function findingsByRegion(
	verified: VerifiedCheckpointResult,
): Map<string, ReconciliationFinding[]> {
	const map = new Map<string, ReconciliationFinding[]>();
	for (const f of verified.findings) {
		if (f.regionId === null) continue;
		let list = map.get(f.regionId);
		if (!list) {
			list = [];
			map.set(f.regionId, list);
		}
		list.push(f);
	}
	return map;
}

const DISPOSITION_RANK: Record<CoverageRegion['disposition']['state'], number> = {
	verified: 4,
	preserved: 4,
	excluded: 4,
	'user-modified': 4,
	uncertain: 2,
	unverified: 1,
	conflicting: 0,
	missing: 0,
};

function checkNeighborRegressions(options: {
	before: VerifiedCheckpointResult;
	after: VerifiedCheckpointResult;
	targetRegionIds: ReadonlySet<string>;
	affectedIds: ReadonlySet<string>;
	protectedRegionIds: ReadonlySet<string>;
}): string | null {
	const { before, after, targetRegionIds, affectedIds, protectedRegionIds } = options;
	const unsupportedRegression = findUnsupportedOutputRegression(before, after);
	if (unsupportedRegression) return unsupportedRegression;

	const beforeByRegion = findingsByRegion(before);
	const afterByRegion = findingsByRegion(after);
	const beforeRegionMap = new Map(before.regions.map(region => [region.id, region]));
	for (const afterRegion of after.regions) {
		if (targetRegionIds.has(afterRegion.id)) continue;
		const regression = checkRegionRegression({
			afterRegion,
			beforeRegion: beforeRegionMap.get(afterRegion.id),
			afterFindings: afterByRegion.get(afterRegion.id) ?? [],
			beforeFindings: beforeByRegion.get(afterRegion.id) ?? [],
			label: neighborLabel(afterRegion.id, affectedIds, protectedRegionIds),
		});
		if (regression) return regression;
	}
	return null;
}

function findUnsupportedOutputRegression(
	before: VerifiedCheckpointResult,
	after: VerifiedCheckpointResult,
): string | null {
	const beforeUnsupportedSigs = new Set(
		before.findings
			.filter(f => f.regionId === null)
			.map(f => `${f.page}:${f.outputLocation ?? ''}:${f.category}`),
	);
	for (const f of after.findings) {
		if (f.regionId !== null) continue;
		const sig = `${f.page}:${f.outputLocation ?? ''}:${f.category}`;
		if (!beforeUnsupportedSigs.has(sig)) {
			return `Replacement introduced unsupported output (${f.outputLocation ?? f.reason})`;
		}
	}
	return null;
}

function neighborLabel(
	regionId: string,
	affectedIds: ReadonlySet<string>,
	protectedRegionIds: ReadonlySet<string>,
): string {
	if (protectedRegionIds.has(regionId)) return 'user-edited neighbor';
	return affectedIds.has(regionId) ? 'related region' : 'unrelated region';
}

function checkRegionRegression(options: {
	afterRegion: ReconciledRegion;
	beforeRegion: ReconciledRegion | undefined;
	beforeFindings: readonly ReconciliationFinding[];
	afterFindings: readonly ReconciliationFinding[];
	label: string;
}): string | null {
	const { afterRegion, beforeRegion, label } = options;
	if (beforeRegion && afterRegion.outputs.length < beforeRegion.outputs.length) {
		return `Replacement stripped output link from ${label} ${afterRegion.id}`;
	}
	if (
		beforeRegion &&
		DISPOSITION_RANK[afterRegion.disposition.state] <
			DISPOSITION_RANK[beforeRegion.disposition.state]
	) {
		return `Replacement worsened disposition of ${label} ${afterRegion.id} (${beforeRegion.disposition.state} -> ${afterRegion.disposition.state})`;
	}

	const beforeSignatures = new Set(options.beforeFindings.map(findingSignature));
	for (const finding of options.afterFindings) {
		if (!beforeSignatures.has(findingSignature(finding))) {
			return `Replacement introduced regression on ${label} ${afterRegion.id}: ${finding.reason}`;
		}
	}
	return null;
}

/**
 * Verify a candidate checkpoint replacement:
 * 1. Target region is now clean (`verified`/`preserved` with zero findings).
 * 2. No unrelated region, affected relation neighbor, or user-edited neighbor gained a new finding,
 *    lost an output link, or worsened disposition; no new unsupported output appeared.
 */
function verifyCandidateReplacement(options: {
	before: VerifiedCheckpointResult;
	after: VerifiedCheckpointResult;
	targetRegionIds: ReadonlySet<string>;
	affectedIds: ReadonlySet<string>;
	protectedRegionIds: ReadonlySet<string>;
}):
	| { ok: true }
	| { ok: false; outcome: 'verification-failed' | 'neighbor-conflict'; reason: string } {
	const { before, after, targetRegionIds, affectedIds, protectedRegionIds } = options;

	for (const targetRegionId of targetRegionIds) {
		const targetAfter = after.regions.find(region => region.id === targetRegionId);
		const targetFindings = after.findings.filter(finding => finding.regionId === targetRegionId);
		if (
			!targetAfter ||
			targetFindings.length > 0 ||
			(targetAfter.disposition.state !== 'verified' &&
				targetAfter.disposition.state !== 'preserved')
		) {
			const reason =
				targetFindings[0]?.reason ??
				`Target region ${targetRegionId} stayed in state "${targetAfter?.disposition.state ?? 'unknown'}"`;
			return { ok: false, outcome: 'verification-failed', reason };
		}
	}

	const regression = checkNeighborRegressions({
		before,
		after,
		targetRegionIds,
		affectedIds,
		protectedRegionIds,
	});
	if (regression) {
		return { ok: false, outcome: 'neighbor-conflict', reason: regression };
	}

	return { ok: true };
}

function maxFallbackCropArea(
	cropScope: FallbackHandoffRequest['cropScope'],
	requiredBounds: NormalizedBBox,
	sourceBounds: NormalizedBBox,
): number {
	if (cropScope === 'page') return 1;
	if (cropScope === 'logical-block') {
		return Math.max(
			bboxArea(widenBoundsForContext(requiredBounds, 0.08, 0.08)),
			bboxArea(requiredBounds),
		);
	}
	return Math.max(
		bboxArea(widenBoundsForContext(sourceBounds, 0.08, 0.08)),
		bboxArea(sourceBounds) * 3,
	);
}

/**
 * Validate a fallback image crop returned by `ImageFallbackHandler` before accepting it.
 */
export function verifyFallbackCrop(options: {
	source: SourceRegionInput;
	replacement: FallbackReplacement;
	inventory: SourceInventoryInput;
	userModifiedRegionIds: ReadonlySet<string>;
	coveredRegionIds?: ReadonlySet<string>;
	cropScope?: FallbackHandoffRequest['cropScope'];
}): { ok: true; evidence: string } | { ok: false; reason: string } {
	const { source, replacement, inventory, userModifiedRegionIds } = options;
	const coveredRegionIds = options.coveredRegionIds ?? new Set([source.id]);
	const cropScope = options.cropScope ?? 'region';
	const coveredRegions = inventory.regions.filter(
		region =>
			region.page === source.page &&
			region.excluded === undefined &&
			coveredRegionIds.has(region.id),
	);

	const invalidAsset = invalidFallbackAssetReason(replacement);
	if (invalidAsset) return { ok: false, reason: invalidAsset };
	if (
		cropScope === 'page' &&
		replacement.asset.src.toLowerCase().endsWith('.png') &&
		replacement.asset.bytes !== undefined &&
		![0x89, 0x50, 0x4e, 0x47].every((value, index) => replacement.asset.bytes?.[index] === value)
	) {
		return { ok: false, reason: 'Full-page fallback PNG bytes do not have a valid signature' };
	}
	if (!isValidMeasuredBBox(replacement.bbox)) {
		return { ok: false, reason: 'Fallback crop bbox is invalid or outside [0, 1] page bounds' };
	}

	const requiredCoverage = coveredRegions.length > 0 ? coveredRegions : [source];
	const uncovered = requiredCoverage.find(
		region => bboxContainment(sourceBoundsForFallback(region), replacement.bbox) < 1 - 1e-6,
	);
	const containment = bboxContainment(source.bbox, replacement.bbox);
	if (uncovered) {
		return {
			ok: false,
			reason: `Fallback crop does not completely cover source region ${uncovered.id}`,
		};
	}

	const requiredBounds = unionBBoxes(requiredCoverage.map(sourceBoundsForFallback));
	const maxAllowedArea = maxFallbackCropArea(cropScope, requiredBounds, source.bbox);
	if (bboxArea(replacement.bbox) > maxAllowedArea + 1e-6) {
		return {
			ok: false,
			reason: `Fallback crop area (${bboxArea(replacement.bbox).toFixed(3)}) is excessively oversized for source region (${bboxArea(source.bbox).toFixed(3)})`,
		};
	}

	const overlapReason = fallbackNeighborOverlapReason({
		source,
		replacement,
		regions: inventory.regions,
		userModifiedRegionIds,
		coveredRegionIds,
	});
	if (overlapReason) return { ok: false, reason: overlapReason };

	return {
		ok: true,
		evidence: `Verified fallback image crop "${replacement.asset.src}" covering ${(containment * 100).toFixed(0)}% of region ${source.id}`,
	};
}

function invalidFallbackAssetReason(replacement: FallbackReplacement): string | null {
	if (!replacement.asset.present) return 'Fallback crop asset is marked not present';
	if (!replacement.asset.src || replacement.asset.src.trim().length === 0) {
		return 'Fallback crop asset is missing a valid src path';
	}
	if (replacement.asset.bytes?.byteLength === 0) {
		return 'Fallback crop asset bytes are empty (0 bytes)';
	}
	const invalidWidth =
		replacement.asset.width !== undefined &&
		(!Number.isFinite(replacement.asset.width) || replacement.asset.width <= 0);
	const invalidHeight =
		replacement.asset.height !== undefined &&
		(!Number.isFinite(replacement.asset.height) || replacement.asset.height <= 0);
	return invalidWidth || invalidHeight
		? 'Fallback crop image dimensions must be finite positive numbers'
		: null;
}

function fallbackNeighborOverlapReason(options: {
	source: SourceRegionInput;
	replacement: FallbackReplacement;
	regions: readonly SourceRegionInput[];
	userModifiedRegionIds: ReadonlySet<string>;
	coveredRegionIds: ReadonlySet<string>;
}): string | null {
	for (const other of options.regions) {
		if (isExcludedFallbackNeighbor(options.source, other)) continue;
		if (options.coveredRegionIds.has(other.id)) continue;
		const overlap = bboxContainment(other.bbox, options.replacement.bbox);
		if (overlap <= 0.25) continue;
		const kindLabel = options.userModifiedRegionIds.has(other.id)
			? 'user-edited neighbor'
			: 'neighbor region';
		return `Fallback crop overlaps ${(overlap * 100).toFixed(0)}% of ${kindLabel} ${other.id}`;
	}
	return null;
}

function isExcludedFallbackNeighbor(source: SourceRegionInput, other: SourceRegionInput): boolean {
	return (
		other.id === source.id ||
		other.page !== source.page ||
		other.excluded !== undefined ||
		bboxContainment(other.bbox, source.bbox) > 0.25
	);
}

function toPersistedObservation(
	obs: OutputObservationInput,
): CoverageRegion['observations'][number] | undefined {
	if (!isValidMeasuredBBox(obs.bbox)) return undefined;
	return {
		source: obs.source.trim().length > 0 ? obs.source : 'local-recovery',
		version: obs.version.trim().length > 0 ? obs.version : 'unknown',
		bbox: obs.bbox,
		text: obs.text,
	};
}

function toPersistedAttempt(attempt: RecoveryAttemptRecord): CoverageRegion['recovery'][number] {
	return {
		checkpoint: attempt.checkpoint,
		strategy: attempt.strategy,
		reason: attempt.cause.trim().length > 0 ? attempt.cause : 'Coverage failure',
		observations: attempt.observations.flatMap(observation => {
			const persisted = toPersistedObservation(observation);
			return persisted ? [persisted] : [];
		}),
		outcome: attempt.outcome,
		nextAction: attempt.nextAction,
	};
}

function mergeUniqueObservations(
	lists: ReadonlyArray<ReadonlyArray<OutputObservationInput>>,
): CoverageRegion['observations'] {
	const seen = new Set<string>();
	const merged: CoverageRegion['observations'] = [];
	for (const list of lists) {
		for (const obs of list) {
			const key = observationEvidenceKey(obs);
			if (seen.has(key)) continue;
			seen.add(key);
			const persisted = toPersistedObservation(obs);
			if (persisted) merged.push(persisted);
		}
	}
	return merged;
}

type PersistPageCoverageOptions = {
	persistence: RecoveryPersistenceConfig;
	manifestSha256: string;
	selectedPages: ReadonlySet<number>;
	firstSelectedPage: number;
	page: number;
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	verified: VerifiedCheckpointResult;
	persistedAttemptsByRegion: ReadonlyMap<string, CoverageRegion['recovery']>;
	collectedObservationsByRegion: ReadonlyMap<string, OutputObservationInput[]>;
	userModifiedRegionIds: ReadonlySet<string>;
	preservedFallbacks: ReadonlyMap<string, PreservedFallbackMeta>;
	priorPrintedLabelsByPage: ReadonlyMap<number, string>;
};

function recoveryPageSelection(manifest: CoverageManifest) {
	const selectedPages = new Set(manifest.selectedPages);
	return {
		manifestSha256: manifestFingerprint(manifest),
		selectedPages,
		firstSelectedPage: Math.min(...selectedPages),
	};
}

function buildPageCoverage(options: PersistPageCoverageOptions): CoveragePage {
	const {
		persistence,
		manifestSha256,
		selectedPages,
		firstSelectedPage,
		page,
		checkpoint,
		inventory,
		verified,
		persistedAttemptsByRegion,
		collectedObservationsByRegion,
		userModifiedRegionIds,
		preservedFallbacks,
		priorPrintedLabelsByPage,
	} = options;

	const pageRegions = verified.regions
		.filter(r => r.page === page)
		.sort((a, b) => a.order - b.order);
	const incomingCrossPageRels = collectIncomingCrossPageRelations(verified, page, selectedPages);
	const contributors = persistedContributors(
		persistence,
		page,
		pageRegions,
		incomingCrossPageRels,
		selectedPages,
	);
	const regions = pageRegions.map(region =>
		toPersistedCoverageRegion({
			region,
			inventory,
			selectedPages,
			incomingRelations: incomingCrossPageRels.get(region.id) ?? [],
			persistedAttempts: persistedAttemptsByRegion.get(region.id) ?? [],
			collectedObservations: collectedObservationsByRegion.get(region.id) ?? [],
			isUserModified: userModifiedRegionIds.has(region.id),
			preservedFallback: preservedFallbacks.get(region.id),
		}),
	);
	const outputFindings = persistedOutputFindings(verified, page, firstSelectedPage, selectedPages);

	return {
		version: 1,
		manifestSha256,
		page,
		...(priorPrintedLabelsByPage.has(page)
			? { printedLabel: priorPrintedLabelsByPage.get(page) }
			: {}),
		checkpoint,
		contributors,
		regions,
		outputFindings,
	};
}

type PersistedRelationship = { relation: string; page: number; regionId: string };

function collectIncomingCrossPageRelations(
	verified: VerifiedCheckpointResult,
	page: number,
	selectedPages: ReadonlySet<number>,
): Map<string, PersistedRelationship[]> {
	const incoming = new Map<string, PersistedRelationship[]>();
	for (const region of verified.regions) {
		if (!selectedPages.has(region.page)) continue;
		for (const relationship of region.relationships) {
			const inverse = incomingRelationship(relationship, region.page, page);
			if (!inverse) continue;
			addRelationship(incoming, relationship.regionId, {
				relation: inverse,
				page: region.page,
				regionId: region.id,
			});
		}
	}
	return incoming;
}

function incomingRelationship(
	relationship: PersistedRelationship,
	sourcePage: number,
	targetPage: number,
): string | null {
	if (relationship.page !== targetPage || sourcePage === targetPage) return null;
	if (relationship.relation === 'continues-to') return 'continues-from';
	return relationship.relation === 'has-caption' ? 'caption-for' : null;
}

function addRelationship(
	relationships: Map<string, PersistedRelationship[]>,
	regionId: string,
	relationship: PersistedRelationship,
): void {
	const list = relationships.get(regionId);
	if (list) {
		list.push(relationship);
		return;
	}
	relationships.set(regionId, [relationship]);
}

function persistedContributors(
	persistence: RecoveryPersistenceConfig,
	page: number,
	pageRegions: readonly ReconciledRegion[],
	incomingRelations: ReadonlyMap<string, PersistedRelationship[]>,
	selectedPages: ReadonlySet<number>,
): CoveragePage['contributors'] {
	const contributorPages = new Set<number>([page]);
	for (const region of pageRegions) {
		addSelectedRelationshipPages(contributorPages, region.relationships, selectedPages);
		addSelectedRelationshipPages(
			contributorPages,
			incomingRelations.get(region.id) ?? [],
			selectedPages,
		);
	}
	return [...contributorPages]
		.sort((a, b) => a - b)
		.map(contributorPage => ({
			page: contributorPage,
			contentSha256:
				persistence.pageDigests.get(contributorPage) ?? fingerprint(`page:${contributorPage}`),
		}));
}

function addSelectedRelationshipPages(
	pages: Set<number>,
	relationships: readonly PersistedRelationship[],
	selectedPages: ReadonlySet<number>,
): void {
	for (const relationship of relationships) {
		if (selectedPages.has(relationship.page)) pages.add(relationship.page);
	}
}

function toPersistedCoverageRegion(options: {
	region: ReconciledRegion;
	inventory: SourceInventoryInput;
	selectedPages: ReadonlySet<number>;
	incomingRelations: readonly PersistedRelationship[];
	persistedAttempts: CoverageRegion['recovery'];
	collectedObservations: readonly OutputObservationInput[];
	isUserModified: boolean;
	preservedFallback: PreservedFallbackMeta | undefined;
}): CoverageRegion {
	const { region, inventory } = options;
	const sourceRegion = inventory.regions.find(candidate => candidate.id === region.id);
	const bbox = isValidMeasuredBBox(region.bbox)
		? region.bbox
		: (sourceRegion?.bbox ?? { x: 0, y: 0, width: 1, height: 1 });
	const outputs = persistedOutputs(region, options.preservedFallback);
	const disposition = persistedDisposition(region, outputs, options.isUserModified);
	return {
		id: region.id,
		bbox,
		order: region.order,
		kind: region.kind,
		relationships: persistedRelationships(
			region.relationships,
			options.incomingRelations,
			options.selectedPages,
		),
		outputs,
		observations: mergeUniqueObservations([options.collectedObservations, region.observations]),
		recovery: options.persistedAttempts.slice(0, MAX_LOCAL_STRATEGIES_PER_REGION),
		disposition,
	};
}

function persistedOutputs(
	region: ReconciledRegion,
	preservedFallback: PreservedFallbackMeta | undefined,
): CoverageRegion['outputs'] {
	const outputs = region.outputs.map(output => ({
		location: output.location,
		...(output.sourceRange ? { sourceRange: output.sourceRange } : {}),
		...(output.outputRange ? { outputRange: output.outputRange } : {}),
		...(output.assetPath ? { assetPath: output.assetPath } : {}),
		...(output.fallbackReason ? { fallbackReason: output.fallbackReason } : {}),
	}));
	if (preservedFallback && region.disposition.state === 'preserved' && outputs.length === 0) {
		outputs.push({ location: preservedFallback.location });
	}
	return outputs;
}

function persistedDisposition(
	region: ReconciledRegion,
	outputs: CoverageRegion['outputs'],
	isUserModified: boolean,
): CoverageRegion['disposition'] {
	if (isUserModified) {
		return {
			state: 'user-modified',
			acknowledged: true,
			reason: 'Preserved explicit user edit',
		};
	}
	const represented =
		region.disposition.state === 'verified' || region.disposition.state === 'preserved';
	return represented && outputs.length === 0
		? { state: 'missing', reason: 'Missing output link' }
		: region.disposition;
}

function persistedRelationships(
	relationships: readonly PersistedRelationship[],
	incomingRelations: readonly PersistedRelationship[],
	selectedPages: ReadonlySet<number>,
): PersistedRelationship[] {
	const seen = new Set<string>();
	const persisted: PersistedRelationship[] = [];
	for (const relationship of [...relationships, ...incomingRelations]) {
		const key = `${relationship.relation}:${relationship.page}:${relationship.regionId}`;
		if (!selectedPages.has(relationship.page) || seen.has(key)) continue;
		seen.add(key);
		persisted.push({
			relation: relationship.relation,
			page: relationship.page,
			regionId: relationship.regionId,
		});
	}
	return persisted;
}

function persistedOutputFindings(
	verified: VerifiedCheckpointResult,
	page: number,
	firstSelectedPage: number,
	selectedPages: ReadonlySet<number>,
): CoveragePage['outputFindings'] {
	return verified.outputFindings
		.filter(finding => {
			const ownerPage =
				finding.candidatePage !== undefined && selectedPages.has(finding.candidatePage)
					? finding.candidatePage
					: firstSelectedPage;
			return ownerPage === page;
		})
		.map(finding => ({
			location: finding.location,
			...(finding.candidatePage !== undefined ? { candidatePage: finding.candidatePage } : {}),
			checkpoint: finding.checkpoint,
			reason: finding.reason,
		}));
}

// ─── Main Recovery Coordinator ───────────────────────────────────────────────

/**
 * Coordinate bounded local retries (`<= 3` distinct local strategies per region, smallest area first,
 * stopping on verified success or when no new evidence is available) and hand off remaining
 * unresolved regions to a testable image-fallback interface, verifying every replacement while
 * preserving unrelated content and user edits.
 *
 * - Never performs cloud calls, semantic guesswork, or modal prompts.
 * - Continues independent pages on localized failures.
 * - Stops immediately and clearly on systemic errors (missing input, exhausted storage, etc.).
 */
export async function coordinateLocalRecovery(
	options: RecoveryCoordinatorOptions,
): Promise<RecoveryCoordinationResult> {
	return new LocalRecoveryCoordinator(options).run();
}

type RegionRecoveryContext = {
	source: SourceRegionInput;
	page: number;
	rec: ReconciledRegion;
	initialState: CoverageRegion['disposition']['state'];
	cause: string;
	affectedIds: ReadonlySet<string>;
	priorAttempts: CoverageRegion['recovery'];
	plannedStrategies: readonly LocalRecoveryStrategy[];
	seenEvidence: Set<string>;
	collectedObservations: OutputObservationInput[];
};

type LocalRecoveryRun = {
	resolved: boolean;
	stoppedForNoNewEvidence: boolean;
	attempts: RecoveryAttemptRecord[];
	systemic: boolean;
};

type StrategyRun =
	| { status: 'continue' }
	| { status: 'verified' }
	| { status: 'no-new-evidence' }
	| { status: 'systemic' };

type FallbackRequestResult =
	| { status: 'replacement'; replacement: FallbackReplacement | null }
	| { status: 'rejected-invalid'; reason: string }
	| { status: 'systemic' };

class LocalRecoveryCoordinator {
	private readonly checkpoint: CoverageCheckpoint;
	private readonly inventory: SourceInventoryInput;
	private readonly executor: LocalStrategyExecutor;
	private readonly fallback: ImageFallbackHandler | undefined;
	private readonly persistence: RecoveryPersistenceConfig | undefined;
	private readonly pageSelection: ReturnType<typeof recoveryPageSelection> | undefined;
	private readonly strategyOrderForRegion: RecoveryCoordinatorOptions['strategyOrderForRegion'];
	private readonly input: CheckpointInput;
	private readonly pages: number[];
	private readonly userModifiedRegionIds: Set<string>;
	private readonly userModifiedLocations: Set<string>;
	private readonly trustedOcrBounds: ReadonlyMap<string, TrustedOcrOutput>;
	private readonly persistedAttemptsByRegion = new Map<string, CoverageRegion['recovery']>();
	private readonly priorPrintedLabelsByPage = new Map<number, string>();
	private readonly priorObservationsByRegion = new Map<string, OutputObservationInput[]>();
	private preservedFallbacks = new Map<string, PreservedFallbackMeta>();
	private readonly protectedItemDigests = new Map<string, string>();
	private readonly regionReports: RegionRecoveryReport[] = [];
	private readonly processedPages: number[] = [];
	private readonly legacyPageRecords: CoveragePage[] = [];
	private usesIndividualRecords = false;
	private collectedObservationsByRegion = new Map<string, OutputObservationInput[]>();
	private currentInput!: CheckpointInput;
	private currentVerified!: VerifiedCheckpointResult;
	private systemicError: SystemicErrorReport | undefined;

	constructor(options: RecoveryCoordinatorOptions) {
		this.checkpoint = options.checkpoint;
		this.inventory = options.inventory;
		this.executor = options.executor;
		this.fallback = options.fallback;
		this.persistence = options.persistence;
		this.pageSelection = options.persistence && recoveryPageSelection(options.persistence.manifest);
		this.strategyOrderForRegion = options.strategyOrderForRegion;
		this.input = options.input;
		this.pages = [...new Set(options.inventory.selectedPages)].sort((a, b) => a - b);
		this.userModifiedRegionIds = new Set(options.userModifiedRegionIds ?? []);
		this.userModifiedLocations = new Set(options.userModifiedLocations ?? []);
		this.trustedOcrBounds = options.trustedOcrBounds ?? new Map();
		this.seedPriorAttempts(options.priorAttemptsByRegion);
	}

	async run(): Promise<RecoveryCoordinationResult> {
		const hydrationStop = this.hydratePersistedPages();
		if (hydrationStop) return hydrationStop;

		this.initializeCurrentState();
		this.collectedObservationsByRegion = new Map(this.priorObservationsByRegion);
		for (const page of this.pages) {
			if (await this.processPageWithRollback(page)) break;
			this.processedPages.push(page);
			if (this.usesIndividualRecords && this.persistence) {
				this.legacyPageRecords.push(this.buildCompletedPage(page, this.persistence));
			}
		}

		// Commit completed pages together, including changes to earlier, linked pages.
		this.persistCompletedPages();
		if (this.systemicError) {
			return this.stoppedResult(this.pages.slice(this.processedPages.length), this.systemicError);
		}
		return {
			status: 'completed',
			checkpoint: this.checkpoint,
			updatedInput: this.currentInput,
			verified: this.currentVerified,
			regionReports: this.regionReports,
			processedPages: this.processedPages,
			skippedPages: [],
		};
	}

	private seedPriorAttempts(
		priorAttempts: RecoveryCoordinatorOptions['priorAttemptsByRegion'],
	): void {
		for (const [regionId, attempts] of priorAttempts ?? []) {
			this.persistedAttemptsByRegion.set(regionId, [...attempts]);
		}
	}

	private hydratePersistedPages(): RecoveryCoordinationResult | null {
		const persistence = this.persistence;
		if (!persistence) return null;
		let pageIndex = 0;
		try {
			const manifest = readCoverageManifest(persistence.bookDir, persistence.manifest);
			this.usesIndividualRecords =
				manifest.status === 'current' &&
				manifest.data.pageStorage === undefined &&
				manifest.data.selectedPages.length > 1;
			const readPage = openCoveragePages(
				persistence.bookDir,
				persistence.manifest,
				persistence.pageDigests,
			);
			for (const page of this.pages) {
				const stored = readPage(page);
				if (stored.status === 'current') {
					for (const region of stored.data.regions) this.hydrateStoredRegion(region);
					if (stored.data.printedLabel) {
						this.priorPrintedLabelsByPage.set(page, stored.data.printedLabel);
					}
				}
				pageIndex++;
			}
			return null;
		} catch (error) {
			const systemic = classifySystemicError(error);
			const page = this.pages[pageIndex];
			if (!systemic || page === undefined) throw error;
			const initialInput = cloneCheckpointInput(this.input);
			return {
				status: 'stopped-systemic',
				checkpoint: this.checkpoint,
				updatedInput: initialInput,
				verified: runVerification(
					this.checkpoint,
					this.inventory,
					initialInput,
					this.preservedFallbacks,
				),
				regionReports: [],
				processedPages: [],
				skippedPages: this.pages.slice(pageIndex),
				systemicError: {
					...systemic,
					page,
					regionId: null,
					checkpoint: this.checkpoint,
				},
			};
		}
	}

	private hydrateStoredRegion(region: CoverageRegion): void {
		if (region.recovery.length > 0 && !this.persistedAttemptsByRegion.has(region.id)) {
			this.persistedAttemptsByRegion.set(region.id, [...region.recovery]);
		}
		if (region.observations.length > 0) {
			this.priorObservationsByRegion.set(region.id, [...region.observations]);
		}
		if (region.disposition.state === 'user-modified') {
			this.hydrateUserModifiedRegion(region);
			return;
		}
		const fallback = this.persistedFallbackMeta(region);
		if (fallback) this.preservedFallbacks.set(region.id, fallback);
	}

	private hydrateUserModifiedRegion(region: CoverageRegion): void {
		this.userModifiedRegionIds.add(region.id);
		for (const output of region.outputs) this.userModifiedLocations.add(output.location);
	}

	private persistedFallbackMeta(region: CoverageRegion): PreservedFallbackMeta | null {
		if (region.disposition.state !== 'preserved') return null;
		const linked = this.input.items.find(item =>
			region.outputs.some(output => output.location === item.location),
		);
		if (
			linked?.kind !== 'figure' ||
			linked.asset?.present !== true ||
			linked.asset.sourceKind === undefined ||
			!linked.asset.fallbackReason?.trim() ||
			!linked.bbox ||
			!isValidMeasuredBBox(linked.bbox)
		) {
			return null;
		}
		return {
			location: linked.location,
			bbox: linked.bbox,
			evidence: region.disposition.evidence,
			originalKind: region.kind,
			hasSvg: linked.asset.svgContent !== undefined,
		};
	}

	private initializeCurrentState(): void {
		this.currentInput = cloneCheckpointInput(this.input);
		this.currentVerified = runVerification(
			this.checkpoint,
			this.inventory,
			this.currentInput,
			this.preservedFallbacks,
		);
		this.protectUserModifiedItems();
	}

	private protectUserModifiedItems(): void {
		for (const region of this.currentVerified.regions) {
			if (
				!this.userModifiedRegionIds.has(region.id) &&
				region.disposition.state !== 'user-modified'
			) {
				continue;
			}
			this.userModifiedRegionIds.add(region.id);
			for (const output of region.outputs) this.userModifiedLocations.add(output.location);
		}
		for (const item of this.currentInput.items) {
			if (this.userModifiedLocations.has(item.location)) {
				this.protectedItemDigests.set(item.location, itemContentDigest(item));
			}
		}
	}

	private async processPage(page: number): Promise<boolean> {
		const sources = this.inventory.regions
			.filter(region => region.page === page && region.excluded === undefined)
			.sort((a, b) => a.order - b.order);
		for (const source of sources) {
			if (await this.processRegion(source, page)) return true;
		}
		return false;
	}

	private async processPageWithRollback(page: number): Promise<boolean> {
		const { currentInput, currentVerified, preservedFallbacks } = this;
		const reportCount = this.regionReports.length;
		if (!(await this.processPage(page))) return false;
		// Earlier records must only depend on recoveries from completed pages.
		this.currentInput = currentInput;
		this.currentVerified = currentVerified;
		this.preservedFallbacks = preservedFallbacks;
		this.regionReports.length = reportCount;
		this.synchronizeRegionReports();
		return true;
	}

	private async processRegion(source: SourceRegionInput, page: number): Promise<boolean> {
		if (this.userModifiedRegionIds.has(source.id)) return false;
		const rec = this.currentVerified.regions.find(region => region.id === source.id);
		if (!rec) return false;
		const findings = this.currentVerified.findings.filter(
			finding => finding.regionId === source.id,
		);
		if (!needsRegionRecovery(rec, findings)) return false;

		const context = this.createRegionContext(source, page, rec, findings);
		// A single-region replacement cannot splice a shared output regardless of
		// what an OCR retry returns. A grouped fallback can preserve both regions.
		const otherLocations = outputLocationsUsedByOtherRegions(this.currentVerified, source.id);
		const sharedOutput = rec.outputs.some(output => otherLocations.has(output.location));
		if (this.fallback && sharedOutput) {
			context.cause += ' (local replacement would overwrite a shared output)';
		}
		const local =
			this.fallback && sharedOutput
				? { resolved: false, stoppedForNoNewEvidence: false, attempts: [], systemic: false }
				: await this.runLocalStrategies(context);
		if (local.systemic) return true;
		this.collectedObservationsByRegion.set(source.id, context.collectedObservations);
		const updatedHistory = this.updateAttemptHistory(context, local.attempts);

		const fallback = local.resolved
			? ({ status: 'not-needed' } as const)
			: await this.resolveFallback(context, local.attempts, local.stoppedForNoNewEvidence);
		if (this.systemicError) return true;
		this.addRegionReport(context, local.attempts, updatedHistory, fallback);
		return false;
	}

	private createRegionContext(
		source: SourceRegionInput,
		page: number,
		rec: ReconciledRegion,
		findings: readonly ReconciliationFinding[],
	): RegionRecoveryContext {
		const initialState = rec.disposition.state;
		const priorAttempts = this.persistedAttemptsByRegion.get(source.id) ?? [];
		const context: RegionRecoveryContext = {
			source,
			page,
			rec,
			initialState,
			cause: findings[0]?.reason ?? `Region ${source.id} disposition is ${initialState}`,
			affectedIds: collectAffectedRelationIds(this.inventory, source.id),
			priorAttempts,
			plannedStrategies: planLocalStrategies(
				source,
				findings,
				priorAttempts,
				this.strategyOrderForRegion,
			),
			seenEvidence: new Set(),
			collectedObservations: [],
		};
		this.seedKnownEvidence(context);
		return context;
	}

	private seedKnownEvidence(context: RegionRecoveryContext): void {
		this.addKnownObservations(
			context,
			this.collectedObservationsByRegion.get(context.source.id) ?? [],
		);
		for (const attempt of context.priorAttempts) {
			this.addKnownObservations(context, attempt.observations);
		}
		this.addKnownObservations(context, context.rec.observations);
		const ownedLocations = new Set(context.rec.outputs.map(output => output.location));
		for (const item of this.currentInput.items) {
			if (ownedLocations.has(item.location)) context.seenEvidence.add(itemEvidenceKey(item));
		}
	}

	private addKnownObservations(
		context: RegionRecoveryContext,
		observations: readonly OutputObservationInput[],
	): void {
		for (const observation of observations) {
			const key = observationEvidenceKey(observation);
			if (context.seenEvidence.has(key)) continue;
			context.seenEvidence.add(key);
			context.collectedObservations.push(observation);
		}
	}

	private async runLocalStrategies(context: RegionRecoveryContext): Promise<LocalRecoveryRun> {
		const attempts: RecoveryAttemptRecord[] = [];
		for (const strategy of context.plannedStrategies) {
			const run = await this.runLocalStrategy(context, strategy, attempts);
			if (run.status === 'systemic') {
				return {
					resolved: false,
					stoppedForNoNewEvidence: false,
					attempts,
					systemic: true,
				};
			}
			if (run.status === 'verified') {
				return {
					resolved: true,
					stoppedForNoNewEvidence: false,
					attempts,
					systemic: false,
				};
			}
			if (run.status === 'no-new-evidence') {
				return {
					resolved: false,
					stoppedForNoNewEvidence: true,
					attempts,
					systemic: false,
				};
			}
		}
		return {
			resolved: false,
			stoppedForNoNewEvidence: false,
			attempts,
			systemic: false,
		};
	}

	private async runLocalStrategy(
		context: RegionRecoveryContext,
		strategy: LocalRecoveryStrategy,
		attempts: RecoveryAttemptRecord[],
	): Promise<StrategyRun> {
		const area = areaForStrategy(context.source.bbox, strategy);
		const currentRec =
			this.currentVerified.regions.find(region => region.id === context.source.id) ?? context.rec;
		let strategyResult: LocalRecoveryResult;
		try {
			strategyResult = await this.executor.runStrategy({
				region: context.source,
				checkpoint: this.checkpoint,
				strategy,
				area,
				cause: context.cause,
				priorObservations: [...context.collectedObservations],
				currentOutputItems: this.itemsForRegion(currentRec),
			});
		} catch (error) {
			return this.handleStrategyError(context, strategy, area, attempts, error);
		}

		const validObservations = strategyResult.observations.filter(observation =>
			isValidMeasuredBBox(observation.bbox),
		);
		const discardedInvalidCount = strategyResult.observations.length - validObservations.length;
		const validResult = { ...strategyResult, observations: validObservations };
		const hasNewEvidence = this.recordStrategyEvidence(context, validResult);
		if (!hasNewEvidence) {
			let nextAction: string;
			if (discardedInvalidCount > 0) {
				nextAction = 'discarded-invalid-unmeasured-observations';
			} else if (this.fallback) {
				nextAction = 'handoff-fallback';
			} else {
				nextAction = 'leave-unresolved';
			}
			attempts.push(
				this.attempt(context, strategy, area, validObservations, {
					outcome: discardedInvalidCount > 0 ? 'verification-failed' : 'no-new-evidence',
					nextAction,
				}),
			);
			return { status: 'no-new-evidence' };
		}

		const spliced = this.spliceStrategyReplacement(context, currentRec, validResult);
		if (!spliced.ok) {
			this.recordFailedAttempt(context, strategy, area, validResult, spliced, attempts);
			return { status: 'continue' };
		}
		const check = this.verifyReplacement(context, spliced.candidate);
		if (!check.ok) {
			this.recordFailedAttempt(context, strategy, area, validResult, check, attempts);
			return { status: 'continue' };
		}

		this.acceptVerifiedCandidate(spliced.candidate, check.candidateVerified);
		attempts.push(
			this.attempt(context, strategy, area, validObservations, {
				outcome: 'verified',
				nextAction: 'accept-verified-recovery',
			}),
		);
		return { status: 'verified' };
	}

	private handleStrategyError(
		context: RegionRecoveryContext,
		strategy: LocalRecoveryStrategy,
		area: NormalizedBBox,
		attempts: RecoveryAttemptRecord[],
		error: unknown,
	): StrategyRun {
		const systemic = this.recordSystemicError(error, context.page, context.source.id);
		if (systemic) return { status: 'systemic' };
		const message = error instanceof Error ? error.message : String(error);
		attempts.push(
			this.attempt(context, strategy, area, [], {
				cause: `${context.cause} (${message})`,
				outcome: 'strategy-error',
				nextAction: 'try-next-strategy-or-handoff',
			}),
		);
		return { status: 'continue' };
	}

	private recordStrategyEvidence(
		context: RegionRecoveryContext,
		result: LocalRecoveryResult,
	): boolean {
		let hasNewEvidence = false;
		for (const observation of result.observations) {
			if (!context.seenEvidence.has(observationEvidenceKey(observation))) {
				context.seenEvidence.add(observationEvidenceKey(observation));
				hasNewEvidence = true;
			}
			context.collectedObservations.push(observation);
		}
		for (const replacement of result.replacementItems ?? []) {
			const key = itemEvidenceKey(replacement);
			if (!context.seenEvidence.has(key)) {
				context.seenEvidence.add(key);
				hasNewEvidence = true;
			}
		}
		return hasNewEvidence;
	}

	private spliceStrategyReplacement(
		context: RegionRecoveryContext,
		currentRec: ReconciledRegion,
		result: LocalRecoveryResult,
	): SpliceReplacementResult {
		return spliceLocalizedReplacement({
			currentInput: this.currentInput,
			currentVerified: this.currentVerified,
			targetRegion: context.source,
			currentRec,
			replacementItems: result.replacementItems ?? [],
			protectedLocations: this.userModifiedLocations,
			protectedItemDigests: this.protectedItemDigests,
		});
	}

	private verifyReplacement(
		context: RegionRecoveryContext,
		candidate: CheckpointInput,
		fallbacks = this.preservedFallbacks,
		targetRegionIds: ReadonlySet<string> = new Set([context.source.id]),
	):
		| { ok: true; candidateVerified: VerifiedCheckpointResult }
		| { ok: false; outcome: 'verification-failed' | 'neighbor-conflict'; reason: string } {
		const candidateVerified = runVerification(
			this.checkpoint,
			this.inventory,
			candidate,
			fallbacks,
		);
		const check = verifyCandidateReplacement({
			before: this.currentVerified,
			after: candidateVerified,
			targetRegionIds,
			affectedIds: context.affectedIds,
			protectedRegionIds: this.userModifiedRegionIds,
		});
		return check.ok ? { ok: true, candidateVerified } : check;
	}

	private acceptVerifiedCandidate(
		candidate: CheckpointInput,
		verified: VerifiedCheckpointResult,
	): void {
		this.currentInput = candidate;
		this.currentVerified = verified;
		this.synchronizeRegionReports();
	}

	private synchronizeRegionReports(): void {
		const finalById = new Map(this.currentVerified.regions.map(region => [region.id, region]));
		for (const report of this.regionReports) {
			const finalRegion = finalById.get(report.regionId);
			if (!finalRegion) continue;
			report.finalState = finalRegion.disposition.state;
			report.requiresHumanApproval =
				finalRegion.disposition.state !== 'verified' &&
				finalRegion.disposition.state !== 'preserved';
		}
	}

	private recordFailedAttempt(
		context: RegionRecoveryContext,
		strategy: LocalRecoveryStrategy,
		area: NormalizedBBox,
		result: LocalRecoveryResult,
		failure: {
			outcome: 'verification-failed' | 'neighbor-conflict';
			reason: string;
		},
		attempts: RecoveryAttemptRecord[],
	): void {
		attempts.push(
			this.attempt(context, strategy, area, result.observations, {
				cause: `${context.cause} (${failure.reason})`,
				outcome: failure.outcome,
				nextAction: 'try-next-strategy-or-handoff',
			}),
		);
	}

	private attempt(
		context: RegionRecoveryContext,
		strategy: LocalRecoveryStrategy,
		area: NormalizedBBox,
		observations: OutputObservationInput[],
		result: {
			outcome: RecoveryAttemptOutcome;
			nextAction: string;
			cause?: string;
		},
	): RecoveryAttemptRecord {
		return {
			page: context.page,
			regionId: context.source.id,
			area,
			checkpoint: this.checkpoint,
			cause: result.cause ?? context.cause,
			strategy,
			observations,
			outcome: result.outcome,
			nextAction: result.nextAction,
		};
	}

	private itemsForRegion(region: ReconciledRegion): CheckpointOutputItem[] {
		const locations = new Set(region.outputs.map(output => output.location));
		return this.currentInput.items.filter(item => locations.has(item.location));
	}

	private updateAttemptHistory(
		context: RegionRecoveryContext,
		attempts: readonly RecoveryAttemptRecord[],
	): CoverageRegion['recovery'] {
		const updated = [...context.priorAttempts, ...attempts.map(toPersistedAttempt)].slice(
			0,
			MAX_LOCAL_STRATEGIES_PER_REGION,
		);
		this.persistedAttemptsByRegion.set(context.source.id, updated);
		return updated;
	}

	private async resolveFallback(
		context: RegionRecoveryContext,
		attempts: RecoveryAttemptRecord[],
		stoppedForNoNewEvidence: boolean,
	): Promise<FallbackOutcome> {
		if (!this.fallback) {
			return {
				status: 'unavailable',
				reason: stoppedForNoNewEvidence
					? 'Stopped on no new evidence; no image fallback handler configured'
					: 'Local retries exhausted; no image fallback handler configured',
			};
		}
		const plans = fallbackCropPlans(context.source, this.inventory, this.currentVerified);
		let lastFailure = 'Fallback handler returned no replacement crop';
		for (const plan of plans) {
			const requested = await this.requestFallback(context, attempts, plan);
			if (requested.status === 'systemic') return { status: 'not-needed' };
			if (requested.status === 'rejected-invalid') {
				lastFailure = requested.reason;
				continue;
			}
			if (requested.replacement === null) continue;
			const accepted = this.acceptFallback(context, requested.replacement, plan);
			if (accepted.status === 'accepted-preserved') return accepted;
			if (accepted.status === 'rejected-invalid') lastFailure = accepted.reason;
		}
		return { status: 'rejected-invalid', reason: lastFailure };
	}

	private async requestFallback(
		context: RegionRecoveryContext,
		attempts: readonly RecoveryAttemptRecord[],
		plan: PlannedFallbackCrop,
	): Promise<FallbackRequestResult> {
		if (!this.fallback) throw new Error('Fallback handler is unavailable');
		try {
			const replacement = await this.fallback.requestFallback({
				regionId: context.source.id,
				page: context.page,
				kind: context.source.kind,
				checkpoint: this.checkpoint,
				bbox: { ...plan.bbox },
				contextBBox: { ...plan.contextBBox },
				cropScope: plan.cropScope,
				coveredRegionIds: plan.regions.map(region => region.id),
				cause: context.cause,
				attemptedStrategies: [
					...context.priorAttempts.map(attempt => attempt.strategy as LocalRecoveryStrategy),
					...attempts.map(attempt => attempt.strategy),
				],
				observations: context.collectedObservations,
				relationships: context.source.relationships,
			});
			return { status: 'replacement', replacement };
		} catch (error) {
			if (this.recordSystemicError(error, context.page, context.source.id)) {
				return { status: 'systemic' };
			}
			const message = error instanceof Error ? error.message : String(error);
			return {
				status: 'rejected-invalid',
				reason: `Fallback handler failed locally: ${message}`,
			};
		}
	}

	private acceptFallback(
		context: RegionRecoveryContext,
		replacement: FallbackReplacement,
		plan: PlannedFallbackCrop,
	): FallbackOutcome {
		const coveredRegionIds = new Set(plan.regions.map(region => region.id));
		const cropCheck = verifyFallbackCrop({
			source: context.source,
			replacement,
			inventory: this.inventory,
			userModifiedRegionIds: this.userModifiedRegionIds,
			coveredRegionIds,
			cropScope: plan.cropScope,
		});
		if (!cropCheck.ok) return { status: 'rejected-invalid', reason: cropCheck.reason };

		const location =
			replacement.location ?? `fallback:${this.checkpoint}:p${context.page}:${context.source.id}`;
		const spliced = spliceFallbackReplacement({
			currentInput: this.currentInput,
			currentVerified: this.currentVerified,
			targetRegions: plan.regions,
			replaceWholePage: plan.cropScope === 'page',
			replacementItem: fallbackItem(
				context,
				replacement,
				location,
				plan.regions.map(region => region.id),
			),
			protectedLocations: this.userModifiedLocations,
			protectedItemDigests: this.protectedItemDigests,
			trustedOcrBounds: this.trustedOcrBounds,
			inventory: this.inventory,
		});
		if (!spliced.ok) return { status: 'rejected-invalid', reason: spliced.reason };

		const candidateFallbacks = new Map(this.preservedFallbacks);
		for (const region of plan.regions) {
			candidateFallbacks.set(region.id, {
				location,
				bbox: replacement.bbox,
				evidence: cropCheck.evidence,
				originalKind: region.kind,
				hasSvg: replacement.asset.svgContent !== undefined,
			});
		}
		const check = this.verifyReplacement(
			context,
			spliced.candidate,
			candidateFallbacks,
			coveredRegionIds,
		);
		if (!check.ok) return { status: 'rejected-invalid', reason: check.reason };

		this.acceptVerifiedCandidate(spliced.candidate, check.candidateVerified);
		this.preservedFallbacks = candidateFallbacks;
		return {
			status: 'accepted-preserved',
			location,
			bbox: replacement.bbox,
			evidence: cropCheck.evidence,
		};
	}

	private addRegionReport(
		context: RegionRecoveryContext,
		attempts: RecoveryAttemptRecord[],
		updatedHistory: CoverageRegion['recovery'],
		fallback: FallbackOutcome,
	): void {
		const finalRegion = this.currentVerified.regions.find(
			region => region.id === context.source.id,
		);
		const finalState = finalRegion?.disposition.state ?? context.initialState;
		const resolved = finalState === 'verified' || finalState === 'preserved';
		this.regionReports.push({
			regionId: context.source.id,
			page: context.page,
			kind: context.source.kind,
			checkpoint: this.checkpoint,
			initialState: context.initialState,
			finalState,
			cause: context.cause,
			attemptCount: attempts.length,
			totalRecordedAttempts: updatedHistory.length,
			attempts,
			fallback,
			requiresHumanApproval: !resolved,
		});
	}

	private persistCompletedPages(): void {
		const persistence = this.persistence;
		const firstPage = this.processedPages[0];
		if (!persistence || firstPage === undefined) return;
		let committedCount = 0;
		try {
			// A partial legacy write can fail after any record. Each record must depend
			// only on the evidence available when that page finished processing.
			const records =
				this.usesIndividualRecords &&
				this.processedPages.length < persistence.manifest.selectedPages.length
					? this.legacyPageRecords
					: this.processedPages.map(page => this.buildCompletedPage(page, persistence));
			writeCoveragePages(persistence.bookDir, persistence.manifest, records, () => {
				committedCount++;
			});
		} catch (error) {
			const failedPage = this.processedPages[committedCount] ?? firstPage;
			if (!this.recordSystemicError(error, failedPage, null)) throw error;
			this.processedPages.length = committedCount;
		}
	}

	private buildCompletedPage(page: number, persistence: RecoveryPersistenceConfig): CoveragePage {
		return buildPageCoverage({
			persistence,
			...(this.pageSelection ?? recoveryPageSelection(persistence.manifest)),
			page,
			checkpoint: this.checkpoint,
			inventory: this.inventory,
			verified: this.currentVerified,
			persistedAttemptsByRegion: this.persistedAttemptsByRegion,
			collectedObservationsByRegion: this.collectedObservationsByRegion,
			userModifiedRegionIds: this.userModifiedRegionIds,
			preservedFallbacks: this.preservedFallbacks,
			priorPrintedLabelsByPage: this.priorPrintedLabelsByPage,
		});
	}

	private recordSystemicError(error: unknown, page: number, regionId: string | null): boolean {
		const systemic = classifySystemicError(error);
		if (!systemic) return false;
		this.systemicError = {
			...systemic,
			page,
			regionId,
			checkpoint: this.checkpoint,
		};
		return true;
	}

	private stoppedResult(
		skippedPages: number[],
		systemicError: SystemicErrorReport | undefined,
	): RecoveryCoordinationResult {
		return {
			status: 'stopped-systemic',
			checkpoint: this.checkpoint,
			updatedInput: this.currentInput,
			verified: this.currentVerified,
			regionReports: this.regionReports,
			processedPages: this.processedPages,
			skippedPages,
			...(systemicError ? { systemicError } : {}),
		};
	}
}

function needsRegionRecovery(
	region: ReconciledRegion,
	findings: readonly ReconciliationFinding[],
): boolean {
	return (
		findings.length > 0 ||
		region.disposition.state === 'missing' ||
		region.disposition.state === 'conflicting' ||
		region.disposition.state === 'uncertain' ||
		region.disposition.state === 'unverified'
	);
}

function planLocalStrategies(
	source: SourceRegionInput,
	findings: readonly ReconciliationFinding[],
	priorAttempts: CoverageRegion['recovery'],
	orderForRegion: RecoveryCoordinatorOptions['strategyOrderForRegion'],
): LocalRecoveryStrategy[] {
	const tried = new Set<string>(priorAttempts.map(attempt => attempt.strategy));
	const remainingBudget = Math.max(0, MAX_LOCAL_STRATEGIES_PER_REGION - priorAttempts.length);
	const candidates = orderForRegion
		? orderForRegion(source, findings)
		: selectDefaultStrategies(source, findings);
	const planned: LocalRecoveryStrategy[] = [];
	for (const strategy of candidates) {
		if (planned.length >= remainingBudget) break;
		if (!LOCAL_STRATEGY_SET.has(strategy)) {
			throw new Error(
				`Strategy "${strategy}" is not an allowed local recovery strategy (no cloud or semantic rewrites permitted)`,
			);
		}
		if (!tried.has(strategy) && !planned.includes(strategy)) planned.push(strategy);
	}
	return planned;
}

function fallbackItem(
	context: RegionRecoveryContext,
	replacement: FallbackReplacement,
	location: string,
	fallbackRegionIds: readonly string[] = [context.source.id],
): CheckpointOutputItem {
	const fallbackText = `Source image fallback for ${context.source.kind} on page ${context.page}`;
	return {
		location,
		page: context.page,
		order: context.source.order,
		kind: 'figure',
		bbox: replacement.bbox,
		bboxMeasured: true,
		lines: [fallbackText],
		text: fallbackText,
		asset: {
			src: replacement.asset.src,
			present: replacement.asset.present,
			...(replacement.asset.bytes ? { sha256: fingerprint(replacement.asset.bytes) } : {}),
			...(replacement.asset.svgContent !== undefined
				? { svgContent: replacement.asset.svgContent }
				: {}),
			...(replacement.asset.width !== undefined ? { widthPx: replacement.asset.width } : {}),
			...(replacement.asset.height !== undefined ? { heightPx: replacement.asset.height } : {}),
			sourceKind: context.source.kind,
			fallbackReason: context.cause,
			fallbackRegionIds: [...fallbackRegionIds],
		},
	};
}
