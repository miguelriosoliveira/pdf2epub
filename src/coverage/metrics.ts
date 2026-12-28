import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildEpubFromWorkspace } from '../epub/builder.ts';
import { writeBookManifest, writePageFile } from '../markdown/page-serializer.ts';
import type { PageDocument, TextBlock } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import {
	buildSourceInventory,
	compareInventoryToReference,
	DEFAULT_MAX_BUFFER_BYTES,
	INVENTORY_VERSION,
	type InventoryComparison,
	type InventoryDocument,
	type ReferenceAnnotation,
} from './inventory.ts';
import type {
	CheckpointInput,
	CoverageCheckpoint,
	FindingCategory,
	SourceInventoryInput,
	SourceRegionInput,
} from './matcher.ts';
import type { CoverageManifest, CoverageRegion } from './model.ts';
import { verifyPackagedEpub } from './packaging.ts';
import {
	COVERAGE_VERIFIER_VERSION,
	computePageContentDigest,
	ENGINE_CAPABILITIES,
	inspectWorkspaceCoverage,
} from './provenance.ts';
import {
	coordinateLocalRecovery,
	type ImageFallbackHandler,
	type LocalStrategyExecutor,
} from './recovery.ts';
import { CoveragePolicyError, evaluatePublicationPolicy } from './report.ts';
import {
	fingerprint,
	initializeCoverage,
	manifestFingerprint,
	writeCoveragePage,
	writeSourceInventory,
} from './store.ts';

// ─── Constants & Initial Ceilings (docs/source-coverage.md) ──────────────────

export const INITIAL_FALSE_INVESTIGATION_CEILING = 0.05;
export const INITIAL_FALSE_UNRESOLVED_CEILING = 0.01;
export const ADDED_WALL_TIME_TARGET_RATIO = 0.5;

export const ALL_CONTENT_KINDS: readonly CoverageRegion['kind'][] = [
	'prose',
	'heading',
	'code',
	'table',
	'equation',
	'figure',
	'caption',
	'footnote',
	'annotation',
	'running-matter',
	'folio',
	'decoration',
	'noise',
	'unknown',
];

// ─── 1) Independent Inventory Audit ──────────────────────────────────────────

export type InventoryAuditBookInput = {
	book: string;
	pdfPath: string;
	annotations: readonly ReferenceAnnotation[];
	excludedNoiseCount: number;
	minIoU?: number;
};

export type InventoryBookAuditResult = {
	book: string;
	pagesAudited: number;
	referenceMeaningfulRegions: number;
	excludedNoiseRegions: number;
	matchedRegions: number;
	missedRegions: number;
	extraRegions: number;
	invisibleTextSuppressed: number;
	peakBufferBytes: number;
	maxBufferBytes: number;
	comparison: InventoryComparison;
};

export type InventoryAuditReport = {
	booksAudited: number;
	pagesAudited: number;
	referenceMeaningfulRegions: number;
	excludedNoiseRegions: number;
	matchedRegions: number;
	observedCriticalMisses: number;
	extraRegions: number;
	perBook: InventoryBookAuditResult[];
	limitations: string[];
};

export async function auditInventoryAgainstReferences(
	inputs: readonly InventoryAuditBookInput[],
): Promise<InventoryAuditReport> {
	const perBook: InventoryBookAuditResult[] = [];
	let pagesAudited = 0;
	let referenceMeaningfulRegions = 0;
	let excludedNoiseRegions = 0;
	let matchedRegions = 0;
	let observedCriticalMisses = 0;
	let extraRegions = 0;

	for (const input of inputs) {
		const inventory = await buildSourceInventory(input.pdfPath);
		const comparison = compareInventoryToReference(
			inventory,
			input.annotations,
			input.minIoU ?? 0.5,
		);
		const invisibleTextSuppressed = inventory.pages.reduce(
			(sum, p) => sum + (p.status === 'ok' ? p.invisibleTextSuppressed : 0),
			0,
		);

		const meaningfulCount = Math.max(0, input.annotations.length - input.excludedNoiseCount);
		const bookResult: InventoryBookAuditResult = {
			book: input.book,
			pagesAudited: inventory.pages.length,
			referenceMeaningfulRegions: meaningfulCount,
			excludedNoiseRegions: input.excludedNoiseCount,
			matchedRegions: comparison.matched.length,
			missedRegions: comparison.missed.length,
			extraRegions: comparison.extra.length,
			invisibleTextSuppressed,
			peakBufferBytes: inventory.peakBufferBytes,
			maxBufferBytes: inventory.maxBufferBytes,
			comparison,
		};
		perBook.push(bookResult);

		pagesAudited += bookResult.pagesAudited;
		referenceMeaningfulRegions += bookResult.referenceMeaningfulRegions;
		excludedNoiseRegions += bookResult.excludedNoiseRegions;
		matchedRegions += bookResult.matchedRegions;
		observedCriticalMisses += bookResult.missedRegions;
		extraRegions += bookResult.extraRegions;
	}

	return {
		booksAudited: inputs.length,
		pagesAudited,
		referenceMeaningfulRegions,
		excludedNoiseRegions,
		matchedRegions,
		observedCriticalMisses,
		extraRegions,
		perBook,
		limitations: [
			`Audited on ${inputs.length} synthetic reference fixture(s) (${pagesAudited} page(s), ${referenceMeaningfulRegions} meaningful reference region(s), ${excludedNoiseRegions} excluded noise region(s)).`,
			'Zero observed misses in this audited set is NOT a statistical guarantee on unseen real books or scanned layouts outside these fixtures.',
			'Real-model OCR, complex multi-book holdout corpora, and scanned print degradation require separate hardware evaluation.',
		],
	};
}

// ─── 2) Injected Critical Failure Detection ──────────────────────────────────

export type InjectedFailureCase = {
	fault: string;
	book: string;
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	extraction: CheckpointInput;
	transformation: CheckpointInput;
	packagingEpub: Uint8Array;
	packagingExclusions?: CheckpointInput['exclusions'];
	expected: {
		page: number;
		region: string | null;
		category: FindingCategory;
		outputText?: string;
	};
};

export type InjectedFailureCaseOutcome = {
	fault: string;
	book: string;
	expectedCheckpoint: CoverageCheckpoint;
	expectedPage: number;
	expectedRegion: string | null;
	expectedCategory: FindingCategory;
	detected: boolean;
	earliestCheckpointMatched: boolean;
	actualEarliestCheckpoint: CoverageCheckpoint | null;
	matchedFindingsCount: number;
	failureReason?: string;
};

export type InjectedFailureDetectionReport = {
	totalScenarios: number;
	detectedCount: number;
	observedCriticalMisses: number;
	byCheckpoint: Record<CoverageCheckpoint, { total: number; detected: number; misses: number }>;
	byCategory: Record<string, { total: number; detected: number; misses: number }>;
	outcomes: InjectedFailureCaseOutcome[];
	missedScenarios: InjectedFailureCaseOutcome[];
	limitations: string[];
};

function matchesExpectedFinding(
	finding: {
		page: number;
		regionId: string | null;
		category: FindingCategory;
		outputText?: string;
		checkpoint: CoverageCheckpoint;
	},
	expected: InjectedFailureCase['expected'],
): boolean {
	if (finding.category !== expected.category) return false;
	if (finding.page !== expected.page) return false;
	if (expected.region !== null) {
		return finding.regionId === expected.region;
	}
	if (finding.regionId !== null) return false;
	if (expected.outputText !== undefined) {
		return (finding.outputText ?? '').includes(expected.outputText);
	}
	return true;
}

export async function evaluateInjectedFailureScenarios(
	cases: readonly InjectedFailureCase[],
): Promise<InjectedFailureDetectionReport> {
	const byCheckpoint: Record<
		CoverageCheckpoint,
		{ total: number; detected: number; misses: number }
	> = {
		extraction: { total: 0, detected: 0, misses: 0 },
		transformation: { total: 0, detected: 0, misses: 0 },
		packaging: { total: 0, detected: 0, misses: 0 },
	};
	const byCategory: Record<string, { total: number; detected: number; misses: number }> = {};
	const outcomes: InjectedFailureCaseOutcome[] = [];

	for (const c of cases) {
		const outcome = await evaluateInjectedFailureCase(c);
		const cpBucket = byCheckpoint[c.checkpoint];
		cpBucket.total += 1;
		const catBucket = byCategory[c.expected.category] ?? { total: 0, detected: 0, misses: 0 };
		catBucket.total += 1;
		byCategory[c.expected.category] = catBucket;

		if (outcome.detected) {
			cpBucket.detected += 1;
			catBucket.detected += 1;
		} else {
			cpBucket.misses += 1;
			catBucket.misses += 1;
		}

		outcomes.push(outcome);
	}

	const missedScenarios = outcomes.filter(o => !o.detected);
	return {
		totalScenarios: cases.length,
		detectedCount: cases.length - missedScenarios.length,
		observedCriticalMisses: missedScenarios.length,
		byCheckpoint,
		byCategory,
		outcomes,
		missedScenarios,
		limitations: [
			`Evaluated ${cases.length} synthetic single-defect scenarios across extraction, transformation, and packaging checkpoints.`,
			'Deterministic offline fixtures do not replace real-model OCR evaluations or multi-book holdout testing.',
		],
	};
}

async function evaluateInjectedFailureCase(
	testCase: InjectedFailureCase,
): Promise<InjectedFailureCaseOutcome> {
	const pkgCheck = await verifyPackagedEpub({
		epub: testCase.packagingEpub,
		inventory: testCase.inventory,
		upstreamCheckpoints: {
			extraction: testCase.extraction,
			transformation: testCase.transformation,
		},
		...(testCase.packagingExclusions ? { exclusions: testCase.packagingExclusions } : {}),
	});
	const multi = pkgCheck.multiCheckpoint;
	const matchingAtExpectedStage = (multi?.earliestFindings ?? []).filter(
		f =>
			f.earliestCheckpoint === testCase.checkpoint && matchesExpectedFinding(f, testCase.expected),
	);
	const pkgMissingAssetMatch =
		testCase.checkpoint === 'packaging' &&
		pkgCheck.verified !== undefined &&
		(multi?.earliestFailingCheckpoint ?? null) === null &&
		pkgCheck.verified.findings.some(f => matchesExpectedFinding(f, testCase.expected));
	const matchedCount = matchingAtExpectedStage.length + Number(pkgMissingAssetMatch);
	const actualEarliest =
		multi?.earliestFailingCheckpoint ??
		(pkgCheck.packageStatus === 'invalid' || (pkgCheck.verified?.findings.length ?? 0) > 0
			? 'packaging'
			: null);
	const earliestMatched = actualEarliest === testCase.checkpoint;
	const detected = matchedCount > 0 && earliestMatched;
	return {
		fault: testCase.fault,
		book: testCase.book,
		expectedCheckpoint: testCase.checkpoint,
		expectedPage: testCase.expected.page,
		expectedRegion: testCase.expected.region,
		expectedCategory: testCase.expected.category,
		detected,
		earliestCheckpointMatched: earliestMatched,
		actualEarliestCheckpoint: actualEarliest,
		matchedFindingsCount: matchedCount,
		...(detected
			? {}
			: {
					failureReason: injectedFailureReason(testCase, matchedCount, actualEarliest),
				}),
	};
}

function injectedFailureReason(
	testCase: InjectedFailureCase,
	matchedCount: number,
	actualEarliest: CoverageCheckpoint | null,
): string {
	if (matchedCount === 0) {
		return `Expected ${testCase.expected.category} at ${testCase.checkpoint} page ${testCase.expected.page} region=${String(testCase.expected.region)} not found`;
	}
	return `Detected at wrong earliest checkpoint: expected ${testCase.checkpoint}, got ${String(actualEarliest)}`;
}

// ─── 3) Per-Kind False-Alarm Rates & Zero Unnecessary Human Intervention ─────

export type ControlEvaluationInput = {
	name: string;
	inventory: SourceInventoryInput;
	extraction: CheckpointInput;
	transformation: CheckpointInput;
	packagingEpub: Uint8Array;
	packagingExclusions?: CheckpointInput['exclusions'];
	/** Optional pages for full end-to-end publication policy check. */
	workspacePages?: readonly PageDocument[];
	/** Optional custom strategy executor for testing multi-attempt region counting. */
	executor?: LocalStrategyExecutor;
	/** Optional custom fallback handler (pass `null` to simulate fallback unavailable). */
	fallback?: ImageFallbackHandler | null;
};

export type PerKindFalseAlarmMetric = {
	kind: CoverageRegion['kind'];
	/** Correctly converted reference regions (denominator). */
	referenceCount: number;
	/** Correctly converted regions unnecessarily investigated (regions, not attempts). */
	unnecessarilyInvestigated: number;
	/** Correctly converted regions still incorrectly unresolved after recovery & packaging. */
	incorrectlyUnresolved: number;
	/** `unnecessarilyInvestigated / referenceCount`, or `null` when absent. */
	investigationRate: number | null;
	/** `incorrectlyUnresolved / referenceCount`, or `null` when absent. */
	unresolvedRate: number | null;
	absent: boolean;
	withinInvestigationCeiling: boolean | null;
	withinUnresolvedCeiling: boolean | null;
};

export type ControlOutcome = {
	name: string;
	referenceRegions: number;
	investigatedRegions: number;
	unresolvedRegions: number;
	publicationDecision: 'publishable' | 'draft-only' | 'blocked';
	requiredHumanIntervention: boolean;
};

export type FalseAlarmReport = {
	ceilings: {
		investigation: number;
		unresolved: number;
	};
	totalReferenceRegions: number;
	totalUnnecessarilyInvestigated: number;
	totalIncorrectlyUnresolved: number;
	overallInvestigationRate: number | null;
	overallUnresolvedRate: number | null;
	perKind: PerKindFalseAlarmMetric[];
	absentKinds: CoverageRegion['kind'][];
	controls: ControlOutcome[];
	unnecessaryHumanInterventions: number;
	allWithinCeilings: boolean;
	limitations: string[];
};

function makeCleanWorkspacePagesForControl(inventory: SourceInventoryInput): PageDocument[] {
	const pages: PageDocument[] = [];
	for (const pageNum of inventory.selectedPages) {
		const pageRegions = inventory.regions
			.filter(r => r.page === pageNum && r.excluded === undefined)
			.sort((a, b) => a.order - b.order);
		const blocks: TextBlock[] = pageRegions.map((r, idx) => ({
			id: `p${pageNum}-b${idx + 1}`,
			kind: controlBlockKind(r.kind),
			text: r.lines.map(l => l.nativeText ?? '').join('\n') || 'placeholder',
			bbox: r.bbox,
			confidence: {
				composite: 0.99,
				ocr: 0.99,
				dictionary: 0.99,
				garble: 0.99,
				flagged: false,
				reasons: [],
			},
		}));
		pages.push({
			frontmatter: {
				page: pageNum,
				status: 'reviewed',
				confidence: 0.99,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks,
		});
	}
	return pages;
}

function controlBlockKind(kind: CoverageRegion['kind']): TextBlock['kind'] {
	switch (kind) {
		case 'heading':
		case 'code':
		case 'table':
			return kind;
		default:
			return 'paragraph';
	}
}

type FalseAlarmCounts = { ref: number; investigated: number; unresolved: number };
type PackagedVerificationResult = Awaited<ReturnType<typeof verifyPackagedEpub>>;
type RecoveryCoordinationResult = Awaited<ReturnType<typeof coordinateLocalRecovery>>;

function collectMeaningfulRegionKinds(
	inventory: SourceInventoryInput,
	countsByKind: Map<CoverageRegion['kind'], FalseAlarmCounts>,
): {
	meaningfulRegions: SourceRegionInput[];
	regionKindById: Map<string, CoverageRegion['kind']>;
} {
	const meaningfulRegions = inventory.regions.filter(r => r.excluded === undefined);
	const regionKindById = new Map<string, CoverageRegion['kind']>();
	for (const region of meaningfulRegions) {
		regionKindById.set(region.id, region.kind);
		const bucket = countsByKind.get(region.kind);
		if (bucket) bucket.ref += 1;
	}
	return { meaningfulRegions, regionKindById };
}

function collectRecoveredTransformationRegions(
	recovery: RecoveryCoordinationResult,
	regionKindById: ReadonlyMap<string, CoverageRegion['kind']>,
): Set<string> {
	const recovered = new Set<string>();
	for (const report of recovery.regionReports) {
		if (
			regionKindById.has(report.regionId) &&
			(report.finalState === 'verified' || report.finalState === 'preserved')
		) {
			recovered.add(report.regionId);
		}
	}
	return recovered;
}

function collectInvestigatedRegionIds(
	pkgVerify: PackagedVerificationResult,
	recovery: RecoveryCoordinationResult,
	regionKindById: ReadonlyMap<string, CoverageRegion['kind']>,
): Set<string> {
	const investigated = new Set<string>();
	for (const finding of pkgVerify.multiCheckpoint?.earliestFindings ?? []) {
		if (finding.regionId !== null && regionKindById.has(finding.regionId)) {
			investigated.add(finding.regionId);
		}
	}
	for (const report of recovery.regionReports) {
		if (
			(report.attempts.length > 0 || report.fallback.status !== 'not-needed') &&
			regionKindById.has(report.regionId)
		) {
			investigated.add(report.regionId);
		}
	}
	return investigated;
}

function collectUnresolvedRegionIds(
	recovery: RecoveryCoordinationResult,
	regionKindById: ReadonlyMap<string, CoverageRegion['kind']>,
): Set<string> {
	const unresolved = new Set<string>();
	const resolvedStates = new Set(['verified', 'preserved', 'excluded', 'user-modified']);
	for (const region of recovery.verified.regions) {
		if (regionKindById.has(region.id) && !resolvedStates.has(region.disposition.state)) {
			unresolved.add(region.id);
		}
	}
	return unresolved;
}

function collectUpstreamResolvedFindingKeys(
	pkgVerify: PackagedVerificationResult,
	recoveredAtTransformation: ReadonlySet<string>,
): Set<string> {
	const nonTransformationFaultRegions = new Set<string>();
	const earliestFindings = pkgVerify.multiCheckpoint?.earliestFindings ?? [];
	for (const finding of earliestFindings) {
		if (finding.regionId !== null && finding.earliestCheckpoint !== 'transformation') {
			nonTransformationFaultRegions.add(finding.regionId);
		}
	}

	const resolvedKeys = new Set<string>();
	for (const finding of earliestFindings) {
		if (
			finding.regionId !== null &&
			finding.earliestCheckpoint === 'transformation' &&
			!nonTransformationFaultRegions.has(finding.regionId) &&
			recoveredAtTransformation.has(finding.regionId)
		) {
			resolvedKeys.add(`${finding.regionId}:${finding.category}`);
		}
	}
	return resolvedKeys;
}

function removeResolvedPackagingFindings(
	pkgVerify: PackagedVerificationResult,
	resolvedFindingKeys: ReadonlySet<string>,
): PackagedVerificationResult {
	if (!pkgVerify.verified || resolvedFindingKeys.size === 0) return pkgVerify;
	return {
		...pkgVerify,
		verified: {
			...pkgVerify.verified,
			findings: pkgVerify.verified.findings.filter(
				finding =>
					finding.regionId === null ||
					!resolvedFindingKeys.has(`${finding.regionId}:${finding.category}`),
			),
		},
	};
}

function addRemainingPackagingFindings(
	findings: NonNullable<PackagedVerificationResult['verified']>['findings'],
	regionKindById: ReadonlyMap<string, CoverageRegion['kind']>,
	investigated: Set<string>,
	unresolved: Set<string>,
): void {
	for (const finding of findings) {
		if (finding.regionId === null || !regionKindById.has(finding.regionId)) continue;
		investigated.add(finding.regionId);
		unresolved.add(finding.regionId);
	}
}

function incrementFalseAlarmCounts(
	countsByKind: Map<CoverageRegion['kind'], FalseAlarmCounts>,
	regionKindById: ReadonlyMap<string, CoverageRegion['kind']>,
	ids: ReadonlySet<string>,
	field: 'investigated' | 'unresolved',
): void {
	for (const id of ids) {
		const kind = regionKindById.get(id);
		const bucket = kind ? countsByKind.get(kind) : undefined;
		if (bucket) bucket[field] += 1;
	}
}

function publicationDecision(
	decision: ReturnType<typeof evaluatePublicationPolicy>['decision'],
): ControlOutcome['publicationDecision'] {
	if (decision === 'publishable') return 'publishable';
	if (decision === 'draft-only') return 'draft-only';
	return 'blocked';
}

function evaluateControlPublication(
	ctrl: ControlEvaluationInput,
	recovery: RecoveryCoordinationResult,
	pkgVerify: PackagedVerificationResult,
): Pick<ControlOutcome, 'publicationDecision' | 'requiredHumanIntervention'> {
	const tempDir = mkdtempSync(join(tmpdir(), 'pdf2epub-metrics-ctrl-'));
	try {
		const pages = ctrl.workspacePages ?? makeCleanWorkspacePagesForControl(ctrl.inventory);
		writeControlCoverageWorkspace(tempDir, ctrl, pages, recovery);
		const evaluation = evaluatePublicationPolicy({
			inspection: inspectWorkspaceCoverage(tempDir),
			pages,
			packagedVerification: pkgVerify,
		});
		return {
			publicationDecision: publicationDecision(evaluation.decision),
			requiredHumanIntervention: !(
				evaluation.allowed &&
				evaluation.decision === 'publishable' &&
				evaluation.draftNotices.length === 0
			),
		};
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

function writeControlCoverageWorkspace(
	tempDir: string,
	ctrl: ControlEvaluationInput,
	pages: readonly PageDocument[],
	recovery: RecoveryCoordinationResult,
): void {
	mkdirSync(resolveWorkspacePath(tempDir, 'pages'), { recursive: true });
	const pageNums = pages.map(p => p.frontmatter.page).sort((a, b) => a - b);
	writeBookManifest(tempDir, {
		title: `Control ${ctrl.name}`,
		author: 'Fixture',
		language: 'en',
		sourcePdf: resolveWorkspacePath(tempDir, 'control.pdf'),
		totalPages: pageNums.length,
		scannedPages: pageNums,
		threshold: 0.8,
		ocrEngine: 'mineru',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z',
		stats: {
			cleanPages: pageNums.length,
			flaggedPages: 0,
			reviewedPages: pageNums.length,
			totalFlaggedBlocks: 0,
		},
	});
	for (const doc of pages) writePageFile(tempDir, doc);

	const manifest: CoverageManifest = {
		version: 1,
		pdfSha256: fingerprint(`control-${ctrl.name}`),
		selectedPages: pageNums,
		engine: 'mineru',
		engineVersion: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
		configSha256: fingerprint('control-config'),
		verifierVersion: COVERAGE_VERIFIER_VERSION,
	};
	initializeCoverage(tempDir, manifest);
	writeSourceInventory(tempDir, manifest, ctrl.inventory);
	const manifestSha = manifestFingerprint(manifest);
	const firstPage = pageNums[0];
	const selectedPageSet = new Set(pageNums);
	for (const pageNum of pageNums) {
		const pageRegions = recovery.verified.regions
			.filter(r => r.page === pageNum)
			.map((region, index) => ({
				id: region.id,
				order: index,
				kind: region.kind,
				bbox: region.bbox,
				relationships: [],
				observations: [
					{
						source: 'mineru' as const,
						version: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
						bbox: region.bbox,
						text: region.observations[0]?.text ?? '',
					},
				],
				outputs: region.outputs.map(o => ({ location: o.location })),
				recovery: [],
				disposition: region.disposition,
			}));
		writeCoveragePage(tempDir, manifest, {
			version: 1,
			manifestSha256: manifestSha,
			page: pageNum,
			checkpoint: 'transformation',
			contributors: [{ page: pageNum, contentSha256: computePageContentDigest(tempDir, pageNum) }],
			regions: pageRegions,
			outputFindings: recovery.verified.outputFindings.filter(finding => {
				const ownerPage =
					finding.candidatePage !== undefined && selectedPageSet.has(finding.candidatePage)
						? finding.candidatePage
						: firstPage;
				return ownerPage === pageNum;
			}),
		});
	}
}

async function evaluateFalseAlarmControl(
	ctrl: ControlEvaluationInput,
	noopExecutor: LocalStrategyExecutor,
	countsByKind: Map<CoverageRegion['kind'], FalseAlarmCounts>,
): Promise<ControlOutcome> {
	const { meaningfulRegions, regionKindById } = collectMeaningfulRegionKinds(
		ctrl.inventory,
		countsByKind,
	);
	const pkgVerify = await verifyPackagedEpub({
		epub: ctrl.packagingEpub,
		inventory: ctrl.inventory,
		upstreamCheckpoints: {
			extraction: ctrl.extraction,
			transformation: ctrl.transformation,
		},
		...(ctrl.workspacePages ? { workspacePages: ctrl.workspacePages } : {}),
		...(ctrl.packagingExclusions ? { exclusions: ctrl.packagingExclusions } : {}),
	});
	const activeFallback = ctrl.fallback ?? undefined;
	const recovery = await coordinateLocalRecovery({
		inventory: ctrl.inventory,
		checkpoint: 'transformation',
		input: ctrl.transformation,
		executor: ctrl.executor ?? noopExecutor,
		...(activeFallback ? { fallback: activeFallback } : {}),
	});
	const recoveredAtTransformation = collectRecoveredTransformationRegions(recovery, regionKindById);
	const investigatedIds = collectInvestigatedRegionIds(pkgVerify, recovery, regionKindById);
	const unresolvedIds = collectUnresolvedRegionIds(recovery, regionKindById);
	const resolvedFindingKeys = collectUpstreamResolvedFindingKeys(
		pkgVerify,
		recoveredAtTransformation,
	);
	const effectivePkgVerify = removeResolvedPackagingFindings(pkgVerify, resolvedFindingKeys);
	addRemainingPackagingFindings(
		effectivePkgVerify.verified?.findings ?? [],
		regionKindById,
		investigatedIds,
		unresolvedIds,
	);
	incrementFalseAlarmCounts(countsByKind, regionKindById, investigatedIds, 'investigated');
	incrementFalseAlarmCounts(countsByKind, regionKindById, unresolvedIds, 'unresolved');
	const publication = evaluateControlPublication(ctrl, recovery, effectivePkgVerify);
	return {
		name: ctrl.name,
		referenceRegions: meaningfulRegions.length,
		investigatedRegions: investigatedIds.size,
		unresolvedRegions: unresolvedIds.size,
		...publication,
	};
}

function createFalseAlarmCounts(): Map<CoverageRegion['kind'], FalseAlarmCounts> {
	return new Map(ALL_CONTENT_KINDS.map(kind => [kind, { ref: 0, investigated: 0, unresolved: 0 }]));
}

function createNoopStrategyExecutor(): LocalStrategyExecutor {
	return {
		async runStrategy() {
			return {
				observations: [],
				note: 'No additional evidence available in deterministic control run',
			};
		},
	};
}

async function evaluateFalseAlarmControls(
	controls: readonly ControlEvaluationInput[],
	countsByKind: Map<CoverageRegion['kind'], FalseAlarmCounts>,
): Promise<{ outcomes: ControlOutcome[]; unnecessaryHumanInterventions: number }> {
	const outcomes: ControlOutcome[] = [];
	let unnecessaryHumanInterventions = 0;
	const executor = createNoopStrategyExecutor();
	for (const control of controls) {
		const outcome = await evaluateFalseAlarmControl(control, executor, countsByKind);
		if (outcome.requiredHumanIntervention) unnecessaryHumanInterventions += 1;
		outcomes.push(outcome);
	}
	return { outcomes, unnecessaryHumanInterventions };
}

type FalseAlarmSummary = {
	perKind: PerKindFalseAlarmMetric[];
	absentKinds: CoverageRegion['kind'][];
	totalReferenceRegions: number;
	totalUnnecessarilyInvestigated: number;
	totalIncorrectlyUnresolved: number;
	allWithinCeilings: boolean;
};

function rateWithinCeiling(rate: number | null, ceiling: number): boolean | null {
	return rate === null ? null : rate <= ceiling;
}

function summarizeFalseAlarmKind(
	kind: CoverageRegion['kind'],
	counts: FalseAlarmCounts,
	investigationCeiling: number,
	unresolvedCeiling: number,
): PerKindFalseAlarmMetric {
	const absent = counts.ref === 0;
	const investigationRate = absent ? null : counts.investigated / counts.ref;
	const unresolvedRate = absent ? null : counts.unresolved / counts.ref;
	return {
		kind,
		referenceCount: counts.ref,
		unnecessarilyInvestigated: counts.investigated,
		incorrectlyUnresolved: counts.unresolved,
		investigationRate,
		unresolvedRate,
		absent,
		withinInvestigationCeiling: rateWithinCeiling(investigationRate, investigationCeiling),
		withinUnresolvedCeiling: rateWithinCeiling(unresolvedRate, unresolvedCeiling),
	};
}

function summarizeFalseAlarmCounts(
	countsByKind: ReadonlyMap<CoverageRegion['kind'], FalseAlarmCounts>,
	investigationCeiling: number,
	unresolvedCeiling: number,
): FalseAlarmSummary {
	const perKind = ALL_CONTENT_KINDS.map(kind =>
		summarizeFalseAlarmKind(
			kind,
			countsByKind.get(kind) ?? { ref: 0, investigated: 0, unresolved: 0 },
			investigationCeiling,
			unresolvedCeiling,
		),
	);
	return {
		perKind,
		absentKinds: perKind.filter(row => row.absent).map(row => row.kind),
		totalReferenceRegions: perKind.reduce((total, row) => total + row.referenceCount, 0),
		totalUnnecessarilyInvestigated: perKind.reduce(
			(total, row) => total + row.unnecessarilyInvestigated,
			0,
		),
		totalIncorrectlyUnresolved: perKind.reduce(
			(total, row) => total + row.incorrectlyUnresolved,
			0,
		),
		allWithinCeilings: perKind.every(
			row => row.withinInvestigationCeiling !== false && row.withinUnresolvedCeiling !== false,
		),
	};
}

export async function measureFalseAlarmRates(
	controls: readonly ControlEvaluationInput[],
	options?: {
		investigationCeiling?: number;
		unresolvedCeiling?: number;
	},
): Promise<FalseAlarmReport> {
	const investigationCeiling = options?.investigationCeiling ?? INITIAL_FALSE_INVESTIGATION_CEILING;
	const unresolvedCeiling = options?.unresolvedCeiling ?? INITIAL_FALSE_UNRESOLVED_CEILING;
	const countsByKind = createFalseAlarmCounts();
	const { outcomes, unnecessaryHumanInterventions } = await evaluateFalseAlarmControls(
		controls,
		countsByKind,
	);
	const summary = summarizeFalseAlarmCounts(countsByKind, investigationCeiling, unresolvedCeiling);
	const allWithinCeilings = summary.allWithinCeilings && unnecessaryHumanInterventions === 0;

	return {
		ceilings: {
			investigation: investigationCeiling,
			unresolved: unresolvedCeiling,
		},
		totalReferenceRegions: summary.totalReferenceRegions,
		totalUnnecessarilyInvestigated: summary.totalUnnecessarilyInvestigated,
		totalIncorrectlyUnresolved: summary.totalIncorrectlyUnresolved,
		overallInvestigationRate:
			summary.totalReferenceRegions > 0
				? summary.totalUnnecessarilyInvestigated / summary.totalReferenceRegions
				: null,
		overallUnresolvedRate:
			summary.totalReferenceRegions > 0
				? summary.totalIncorrectlyUnresolved / summary.totalReferenceRegions
				: null,
		perKind: summary.perKind,
		absentKinds: summary.absentKinds,
		controls: outcomes,
		unnecessaryHumanInterventions,
		allWithinCeilings,
		limitations: [
			`Measured across ${controls.length} supported offline control run(s) totaling ${summary.totalReferenceRegions} correctly converted reference region(s).`,
			`Absent content categories in this set: ${summary.absentKinds.length > 0 ? summary.absentKinds.join(', ') : 'none'}.`,
			'Small per-kind denominators (e.g. 1–2 regions for equation, figure, caption, footnote, table) mean a single false alarm would exceed 5%; larger holdout corpora are needed to tighten statistical confidence.',
		],
	};
}

// ─── 4) Resource Overhead & Bounded Render Buffers ───────────────────────────

export type RenderBufferBoundReport = {
	pagesSimulated: number;
	rawPageBytes: number;
	unboundedBookBytes: number;
	maxBufferBytes: number;
	peakBufferBytes: number;
	bounded: boolean;
	allPagesOk: boolean;
};

/**
 * Prove that `buildSourceInventory` bounds page render buffers (`peakBufferBytes <= maxBufferBytes`)
 * rather than holding a full book of page renders in memory simultaneously.
 */
export async function verifyRenderBuffersBounded(options: {
	pdfPath: string;
	maxBufferBytes?: number;
	simulatedWidth?: number;
	simulatedHeight?: number;
}): Promise<RenderBufferBoundReport> {
	const maxBufferBytes = options.maxBufferBytes ?? 256 * 1024; // 256 KiB tight cap
	const simWidth = options.simulatedWidth ?? 800;
	const simHeight = options.simulatedHeight ?? 1000;
	const rawPageBytes = simWidth * simHeight; // 800,000 bytes (> 3x maxBufferBytes per page!)

	let pagesSimulated = 0;
	const inventory: InventoryDocument = await buildSourceInventory(options.pdfPath, {
		maxBufferBytes,
		rasterizer: () => {
			pagesSimulated += 1;
			const pixels = new Uint8Array(rawPageBytes);
			pixels.fill(255);
			// Paint a single dark band so pixel analysis executes non-trivially on every page
			pixels.fill(20, 50 * simWidth + 40, 50 * simWidth + 300);
			return { width: simWidth, height: simHeight, pixels };
		},
	});

	const allPagesOk = inventory.pages.every(p => p.status === 'ok');
	const unboundedBookBytes = pagesSimulated * rawPageBytes;
	const bounded =
		pagesSimulated > 0 &&
		inventory.peakBufferBytes > 0 &&
		inventory.peakBufferBytes <= maxBufferBytes &&
		inventory.peakBufferBytes < unboundedBookBytes;

	return {
		pagesSimulated,
		rawPageBytes,
		unboundedBookBytes,
		maxBufferBytes,
		peakBufferBytes: inventory.peakBufferBytes,
		bounded,
		allPagesOk,
	};
}

export function measureDirectoryBytes(dirPath: string): number {
	if (!existsSync(dirPath)) return 0;
	let total = 0;
	const entries = readdirSync(dirPath, { withFileTypes: true });
	for (const entry of entries) {
		const full = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			total += measureDirectoryBytes(full);
		} else if (entry.isFile()) {
			total += statSync(full).size;
		}
	}
	return total;
}

export type PhaseMemoryMetrics = {
	peakRssBytes: number;
	peakHeapUsedBytes: number;
};

export type OverheadBenchmarkOptions = {
	workloadName: string;
	iterations?: number;
	warmupIterations?: number;
	targetAddedWallRatio?: number;
	benchmarkContext?: Record<string, string | number>;
	/** Identical baseline workload with coverage verification OFF. */
	runBaseline: () =>
		| Promise<{ tempDiskBytes?: number } | undefined>
		| { tempDiskBytes?: number }
		| undefined;
	/**
	 * Identical workload with coverage verification ON (or ordinary check phase when
	 * `verificationIncludesBaseline` is false).
	 * - When `verificationIncludesBaseline` is `true`, `runVerificationOn` runs the full
	 *   verification-enabled workload and returns its measured ordinary `checkTimeMs` separately.
	 * - When omitted/false, `runOrdinaryChecks` runs immediately after `runBaseline` on each
	 *   interleaved iteration.
	 */
	runOrdinaryChecks: () =>
		| Promise<{
				peakBufferBytes?: number;
				tempDiskBytes?: number;
				coverageStoreBytes?: number;
				checkTimeMs?: number;
				phaseTimingsMs?: Readonly<Record<string, number>>;
		  }>
		| {
				peakBufferBytes?: number;
				tempDiskBytes?: number;
				coverageStoreBytes?: number;
				checkTimeMs?: number;
				phaseTimingsMs?: Readonly<Record<string, number>>;
		  };
	/** Set true when `runOrdinaryChecks` executes the complete verification-ON build end-to-end. */
	verificationIncludesBaseline?: boolean;
	/** Optional exceptional recovery workload timed separately from ordinary checks. */
	runRecovery?: () => Promise<void> | void;
	/** Optional active probes for temporary disk use while each phase is running. */
	sampleBaselineTempDiskBytes?: () => number;
	sampleVerificationTempDiskBytes?: () => number;
	sampleRecoveryTempDiskBytes?: () => number;
	/** Interval for active memory and temporary-disk sampling; defaults to 10ms. */
	resourceSamplingIntervalMs?: number;
	maxBufferBytes?: number;
};

export type TimingSummary = {
	sampleCount: number;
	medianMs: number;
	medianAbsoluteDeviationMs: number;
	minMs: number;
	maxMs: number;
	samplesMs: number[];
};

export type PairedOverheadRatioSummary = {
	sampleCount: number;
	medianRatio: number;
	medianAbsoluteDeviationRatio: number;
	p90Ratio: number;
	minRatio: number;
	maxRatio: number;
	samples: number[];
	confidenceInterval95: {
		lower: number;
		upper: number;
		level: 0.95;
		method: 'paired-percentile-bootstrap';
		resamples: number;
		seed: number;
	} | null;
};

export type PairedOverheadAnalysis = {
	ratio: PairedOverheadRatioSummary;
	targetAddedWallRatio: number;
	wallTimeTargetMet: boolean;
};

export type OverheadBenchmarkReport = {
	workloadName: string;
	iterations: number;
	warmupIterations: number;
	benchmarkContext: Record<string, string | number>;
	baselineTiming: TimingSummary;
	checkTiming: TimingSummary;
	recoveryTiming: TimingSummary;
	verificationOnTiming: TimingSummary;
	addedTiming: TimingSummary;
	phaseTimings: Record<string, TimingSummary>;
	baselineWallMs: number;
	checkTimeMs: number;
	recoveryTimeMs: number;
	verificationOnWallMs: number;
	netWallDeltaMs: number;
	addedWallMs: number;
	addedWallRatio: number | null;
	pairedAddedWallRatio: PairedOverheadRatioSummary;
	targetAddedWallRatio: number;
	wallTimeTargetMet: boolean;
	memoryByPhase: {
		baseline: PhaseMemoryMetrics;
		verificationOn: PhaseMemoryMetrics;
		recovery: PhaseMemoryMetrics;
	};
	peakRssBytes: number;
	peakHeapUsedBytes: number;
	baselineTempDiskBytes: number;
	tempDiskBytes: number;
	coverageStoreBytes: number;
	maxRenderBufferBytes: number;
	peakRenderBufferBytes: number | null;
	renderBuffersBounded: boolean | null;
	unmetTargets: string[];
};

type PhaseMemoryTracker = {
	sample: () => void;
	metrics: PhaseMemoryMetrics;
};

type BenchmarkTotals = {
	baselineSamplesMs: number[];
	verificationOnSamplesMs: number[];
	checkSamplesMs: number[];
	phaseSamplesMs: Map<string, number[]>;
	peakRenderBufferBytes: number | null;
	baselineTempDiskBytes: number;
	tempDiskBytes: number;
	coverageStoreBytes: number;
};

function trackPhaseMemory(): PhaseMemoryTracker {
	const metrics: PhaseMemoryMetrics = { peakRssBytes: 0, peakHeapUsedBytes: 0 };
	return {
		metrics,
		sample: () => {
			const memory = process.memoryUsage();
			metrics.peakRssBytes = Math.max(metrics.peakRssBytes, memory.rss);
			metrics.peakHeapUsedBytes = Math.max(metrics.peakHeapUsedBytes, memory.heapUsed);
		},
	};
}

async function warmUpBenchmark(
	options: OverheadBenchmarkOptions,
	iterations: number,
): Promise<void> {
	for (let i = 0; i < iterations; i++) {
		await options.runBaseline();
		await options.runOrdinaryChecks();
		await options.runRecovery?.();
	}
}

function initialBenchmarkTotals(): BenchmarkTotals {
	return {
		baselineSamplesMs: [],
		verificationOnSamplesMs: [],
		checkSamplesMs: [],
		phaseSamplesMs: new Map(),
		peakRenderBufferBytes: null,
		baselineTempDiskBytes: 0,
		tempDiskBytes: 0,
		coverageStoreBytes: 0,
	};
}

async function measureBenchmarkIteration(
	options: OverheadBenchmarkOptions,
	includesBaseline: boolean,
	baseMemory: PhaseMemoryTracker,
	verificationMemory: PhaseMemoryTracker,
	totals: BenchmarkTotals,
): Promise<void> {
	const samplingIntervalMs = Math.max(1, options.resourceSamplingIntervalMs ?? 10);
	const baselineStart = performance.now();
	const baselineMeasurement = await sampleBenchmarkOperation(
		options.runBaseline,
		baseMemory,
		options.sampleBaselineTempDiskBytes,
		samplingIntervalMs,
	);
	const baselineMs = performance.now() - baselineStart;
	totals.baselineSamplesMs.push(baselineMs);
	totals.baselineTempDiskBytes = Math.max(
		totals.baselineTempDiskBytes,
		baselineMeasurement.peakTempDiskBytes,
		baselineMeasurement.result?.tempDiskBytes ?? 0,
	);

	const verificationStart = performance.now();
	let checkStart = 0;
	const verificationMeasurement = await sampleBenchmarkOperation(
		async () => {
			if (!includesBaseline) await options.runBaseline();
			checkStart = performance.now();
			return options.runOrdinaryChecks();
		},
		verificationMemory,
		options.sampleVerificationTempDiskBytes,
		samplingIntervalMs,
	);
	const verificationMs = performance.now() - verificationStart;
	totals.verificationOnSamplesMs.push(verificationMs);
	const checkTimeMs =
		verificationMeasurement.result.checkTimeMs ??
		(includesBaseline ? Math.max(0, verificationMs - baselineMs) : performance.now() - checkStart);
	totals.checkSamplesMs.push(checkTimeMs);
	for (const [phase, phaseMs] of Object.entries(
		verificationMeasurement.result.phaseTimingsMs ?? {},
	)) {
		if (!Number.isFinite(phaseMs) || phaseMs < 0) continue;
		const samples = totals.phaseSamplesMs.get(phase) ?? [];
		samples.push(phaseMs);
		totals.phaseSamplesMs.set(phase, samples);
	}
	updateBenchmarkResourceTotals(
		totals,
		verificationMeasurement.result,
		verificationMeasurement.peakTempDiskBytes,
	);
}

function updateBenchmarkResourceTotals(
	totals: BenchmarkTotals,
	result: Awaited<ReturnType<OverheadBenchmarkOptions['runOrdinaryChecks']>>,
	peakTempDiskBytes: number,
): void {
	if (result.peakBufferBytes !== undefined) {
		totals.peakRenderBufferBytes =
			totals.peakRenderBufferBytes === null
				? result.peakBufferBytes
				: Math.max(totals.peakRenderBufferBytes, result.peakBufferBytes);
	}
	totals.tempDiskBytes = Math.max(
		totals.tempDiskBytes,
		peakTempDiskBytes,
		result.tempDiskBytes ?? 0,
	);
	if (result.coverageStoreBytes !== undefined) {
		totals.coverageStoreBytes = Math.max(totals.coverageStoreBytes, result.coverageStoreBytes);
	}
}

async function measureBenchmarkRecovery(
	runRecovery: OverheadBenchmarkOptions['runRecovery'],
	iterations: number,
	recoveryMemory: PhaseMemoryTracker,
	tempDiskSampler: OverheadBenchmarkOptions['sampleRecoveryTempDiskBytes'],
	samplingIntervalMs: number,
	totals: BenchmarkTotals,
): Promise<number[]> {
	if (!runRecovery) return Array.from({ length: iterations }, () => 0);
	const samples: number[] = [];
	for (let i = 0; i < iterations; i++) {
		const start = performance.now();
		const measurement = await sampleBenchmarkOperation(
			runRecovery,
			recoveryMemory,
			tempDiskSampler,
			samplingIntervalMs,
		);
		samples.push(performance.now() - start);
		totals.tempDiskBytes = Math.max(totals.tempDiskBytes, measurement.peakTempDiskBytes);
	}
	return samples;
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	if (sorted.length === 0) return 0;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
		: (sorted[middle] ?? 0);
}

function summarizeTiming(samplesMs: readonly number[]): TimingSummary {
	const samples = [...samplesMs];
	const medianMs = median(samples);
	return {
		sampleCount: samples.length,
		medianMs,
		medianAbsoluteDeviationMs: median(samples.map(sample => Math.abs(sample - medianMs))),
		minMs: samples.length === 0 ? 0 : Math.min(...samples),
		maxMs: samples.length === 0 ? 0 : Math.max(...samples),
		samplesMs: samples,
	};
}

function percentile(sortedValues: readonly number[], quantile: number): number {
	const index = (sortedValues.length - 1) * quantile;
	const lowerIndex = Math.floor(index);
	const upperIndex = Math.ceil(index);
	const lower = sortedValues[lowerIndex];
	const upper = sortedValues[upperIndex];
	if (lower === undefined || upper === undefined) {
		throw new Error('Cannot calculate a percentile without samples');
	}
	return lower + (upper - lower) * (index - lowerIndex);
}

function deterministicRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

function pairedBootstrapConfidenceInterval(
	sortedRatios: readonly number[],
): PairedOverheadRatioSummary['confidenceInterval95'] {
	if (sortedRatios.length < 2) return null;
	const resamples = 10_000;
	const seed = 0x5eedc0de;
	const random = deterministicRandom(seed);
	const bootstrapMedians: number[] = [];
	for (let sampleIndex = 0; sampleIndex < resamples; sampleIndex++) {
		const sample: number[] = [];
		for (let pairIndex = 0; pairIndex < sortedRatios.length; pairIndex++) {
			const value = sortedRatios[Math.floor(random() * sortedRatios.length)];
			if (value === undefined) throw new Error('Could not sample a paired overhead ratio');
			sample.push(value);
		}
		bootstrapMedians.push(median(sample));
	}
	bootstrapMedians.sort((a, b) => a - b);
	return {
		lower: percentile(bootstrapMedians, 0.025),
		upper: percentile(bootstrapMedians, 0.975),
		level: 0.95,
		method: 'paired-percentile-bootstrap',
		resamples,
		seed,
	};
}

export function analyzePairedOverhead(
	addedWallSamplesMs: readonly number[],
	baselineSamplesMs: readonly number[],
	targetAddedWallRatio: number,
): PairedOverheadAnalysis {
	if (addedWallSamplesMs.length === 0 || addedWallSamplesMs.length !== baselineSamplesMs.length) {
		throw new Error('Paired overhead analysis requires matching, nonempty sample arrays');
	}
	if (!Number.isFinite(targetAddedWallRatio) || targetAddedWallRatio < 0) {
		throw new Error('Added wall-time target must be a finite nonnegative ratio');
	}
	const ratios = addedWallSamplesMs.map((addedMs, index) => {
		const baselineMs = baselineSamplesMs[index];
		if (
			baselineMs === undefined ||
			!Number.isFinite(addedMs) ||
			addedMs < 0 ||
			!Number.isFinite(baselineMs) ||
			baselineMs <= 0
		) {
			throw new Error('Paired overhead analysis requires finite durations and positive baselines');
		}
		return addedMs / baselineMs;
	});
	const sortedRatios = [...ratios].sort((a, b) => a - b);
	const medianRatio = median(sortedRatios);
	const confidenceInterval95 = pairedBootstrapConfidenceInterval(sortedRatios);
	return {
		ratio: {
			sampleCount: sortedRatios.length,
			medianRatio,
			medianAbsoluteDeviationRatio: median(
				sortedRatios.map(ratio => Math.abs(ratio - medianRatio)),
			),
			p90Ratio: percentile(sortedRatios, 0.9),
			minRatio: sortedRatios[0] ?? 0,
			maxRatio: sortedRatios[sortedRatios.length - 1] ?? 0,
			samples: ratios,
			confidenceInterval95,
		},
		targetAddedWallRatio,
		wallTimeTargetMet:
			confidenceInterval95 !== null && confidenceInterval95.upper <= targetAddedWallRatio,
	};
}

async function sampleBenchmarkOperation<Result>(
	operation: () => Promise<Result> | Result,
	memory: PhaseMemoryTracker,
	tempDiskSampler: (() => number) | undefined,
	intervalMs: number,
): Promise<{ result: Result; peakTempDiskBytes: number }> {
	let peakTempDiskBytes = 0;
	const sample = () => {
		memory.sample();
		if (tempDiskSampler) {
			peakTempDiskBytes = Math.max(peakTempDiskBytes, tempDiskSampler());
		}
	};
	sample();
	const timer = setInterval(sample, intervalMs);
	timer.unref();
	try {
		const result = await operation();
		sample();
		return { result, peakTempDiskBytes };
	} finally {
		clearInterval(timer);
	}
}

function benchmarkUnmetTargets(
	options: OverheadBenchmarkOptions,
	wallTimeTargetMet: boolean,
	addedWallRatio: number | null,
	pairedAddedWallRatio: PairedOverheadRatioSummary,
	renderBuffersBounded: boolean | null,
	peakRenderBufferBytes: number | null,
	maxRenderBufferBytes: number,
	targetAddedWallRatio: number,
): string[] {
	const unmetTargets: string[] = [];
	if (!wallTimeTargetMet) {
		const interval = pairedAddedWallRatio.confidenceInterval95;
		const intervalText = interval
			? `${(interval.lower * 100).toFixed(1)}–${(interval.upper * 100).toFixed(1)}%`
			: 'unavailable (at least two paired samples are required)';
		unmetTargets.push(
			`Paired added wall-time ratio 95% CI ${intervalText} did not establish the ${(targetAddedWallRatio * 100).toFixed(0)}% target on workload "${options.workloadName}" (${pairedAddedWallRatio.sampleCount} pair(s); reported honestly without relaxing fidelity checks; point estimate=${addedWallRatio === null ? 'N/A' : `${(addedWallRatio * 100).toFixed(1)}%`}).`,
		);
	}
	if (renderBuffersBounded === false) {
		unmetTargets.push(
			`Peak render buffer (${peakRenderBufferBytes} bytes) exceeded cap (${maxRenderBufferBytes} bytes).`,
		);
	}
	return unmetTargets;
}

/**
 * Compare identical workloads on the same machine: verification off vs on.
 * Interleaves baseline and verification-ON iterations to reduce JIT/cache bias,
 * records ordinary check time and exceptional recovery time separately, captures
 * per-phase memory and temporary disk vs persistent coverage store bytes, and
 * reports unmet targets explicitly without ever relaxing fidelity checks.
 */
export async function benchmarkCoverageOverhead(
	options: OverheadBenchmarkOptions,
): Promise<OverheadBenchmarkReport> {
	const iterations = Math.max(1, options.iterations ?? 10);
	const warmupIterations = Math.max(0, options.warmupIterations ?? 1);
	const targetAddedWallRatio = options.targetAddedWallRatio ?? ADDED_WALL_TIME_TARGET_RATIO;
	const maxRenderBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
	const includesBaseline = Boolean(options.verificationIncludesBaseline);

	await warmUpBenchmark(options, warmupIterations);
	const baseMemory = trackPhaseMemory();
	const verificationMemory = trackPhaseMemory();
	const recoveryMemory = trackPhaseMemory();
	const totals = initialBenchmarkTotals();
	for (let i = 0; i < iterations; i++) {
		await measureBenchmarkIteration(
			options,
			includesBaseline,
			baseMemory,
			verificationMemory,
			totals,
		);
	}
	const recoverySamplesMs = await measureBenchmarkRecovery(
		options.runRecovery,
		iterations,
		recoveryMemory,
		options.sampleRecoveryTempDiskBytes,
		Math.max(1, options.resourceSamplingIntervalMs ?? 10),
		totals,
	);
	const baselineTiming = summarizeTiming(totals.baselineSamplesMs);
	const checkTiming = summarizeTiming(totals.checkSamplesMs);
	const recoveryTiming = summarizeTiming(recoverySamplesMs);
	const verificationOnTiming = summarizeTiming(
		totals.verificationOnSamplesMs.map((sample, index) => sample + (recoverySamplesMs[index] ?? 0)),
	);
	const baselineWallMs = baselineTiming.medianMs;
	const verificationOnWallMs = verificationOnTiming.medianMs;
	const checkTimeMs = checkTiming.medianMs;
	const recoveryTimeMs = recoveryTiming.medianMs;
	const netWallDeltaMs = verificationOnWallMs - baselineWallMs;
	const addedTiming = summarizeTiming(
		totals.verificationOnSamplesMs.map((sample, index) => {
			const recoveryMs = recoverySamplesMs[index] ?? 0;
			const deltaMs = sample + recoveryMs - (totals.baselineSamplesMs[index] ?? 0);
			return Math.max((totals.checkSamplesMs[index] ?? 0) + recoveryMs, deltaMs);
		}),
	);
	const addedWallMs = addedTiming.medianMs;
	const pairedOverhead = analyzePairedOverhead(
		addedTiming.samplesMs,
		totals.baselineSamplesMs,
		targetAddedWallRatio,
	);
	const addedWallRatio = pairedOverhead.ratio.medianRatio;
	const wallTimeTargetMet = pairedOverhead.wallTimeTargetMet;
	const renderBuffersBounded =
		totals.peakRenderBufferBytes === null
			? null
			: totals.peakRenderBufferBytes <= maxRenderBufferBytes;
	const unmetTargets = benchmarkUnmetTargets(
		options,
		wallTimeTargetMet,
		addedWallRatio,
		pairedOverhead.ratio,
		renderBuffersBounded,
		totals.peakRenderBufferBytes,
		maxRenderBufferBytes,
		targetAddedWallRatio,
	);

	return {
		workloadName: options.workloadName,
		iterations,
		warmupIterations,
		benchmarkContext: options.benchmarkContext ?? {},
		baselineTiming,
		checkTiming,
		recoveryTiming,
		verificationOnTiming,
		addedTiming,
		phaseTimings: Object.fromEntries(
			[...totals.phaseSamplesMs].map(([phase, samples]) => [phase, summarizeTiming(samples)]),
		),
		baselineWallMs,
		checkTimeMs,
		recoveryTimeMs,
		verificationOnWallMs,
		netWallDeltaMs,
		addedWallMs,
		addedWallRatio,
		pairedAddedWallRatio: pairedOverhead.ratio,
		targetAddedWallRatio,
		wallTimeTargetMet,
		memoryByPhase: {
			baseline: baseMemory.metrics,
			verificationOn: verificationMemory.metrics,
			recovery: recoveryMemory.metrics,
		},
		peakRssBytes: Math.max(
			baseMemory.metrics.peakRssBytes,
			verificationMemory.metrics.peakRssBytes,
			recoveryMemory.metrics.peakRssBytes,
		),
		peakHeapUsedBytes: Math.max(
			baseMemory.metrics.peakHeapUsedBytes,
			verificationMemory.metrics.peakHeapUsedBytes,
			recoveryMemory.metrics.peakHeapUsedBytes,
		),
		baselineTempDiskBytes: totals.baselineTempDiskBytes,
		tempDiskBytes: totals.tempDiskBytes,
		coverageStoreBytes: totals.coverageStoreBytes,
		maxRenderBufferBytes,
		peakRenderBufferBytes: totals.peakRenderBufferBytes,
		renderBuffersBounded,
		unmetTargets,
	};
}

// ─── 5) Mandatory Enforcement Check ──────────────────────────────────────────

export type EnforcementCheckReport = {
	enforcementEnabled: boolean;
	blocksUnresolvedNormalExport: boolean;
	rejectsAllowUnreviewedBypass: boolean;
	rejectsMissingFallbackExemption: boolean;
	details: string[];
};

/**
 * Verify that mandatory publication policy enforcement is active and cannot be silently bypassed.
 * Checks 1 & 2 use a `reviewed` page so `needs-review` cannot mask unresolved-region enforcement;
 * Check 3 switches the page to `needs-review` specifically to verify `--allow-unreviewed` does not bypass.
 */
export async function verifyEnforcementEnabled(): Promise<EnforcementCheckReport> {
	const tempDir = mkdtempSync(join(tmpdir(), 'pdf2epub-enforce-check-'));
	const details: string[] = [];
	let blocksUnresolvedNormalExport = false;
	let rejectsAllowUnreviewedBypass = false;
	let rejectsMissingFallbackExemption = false;

	try {
		mkdirSync(resolveWorkspacePath(tempDir, 'pages'), { recursive: true });
		const makeProbePage = (status: PageDocument['frontmatter']['status']): PageDocument => ({
			frontmatter: {
				page: 1,
				status,
				confidence: 0.95,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p1-b1',
					kind: 'paragraph',
					text: 'Enforcement probe paragraph.',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					confidence: {
						composite: 0.95,
						ocr: 0.95,
						dictionary: 0.95,
						garble: 0.95,
						flagged: false,
						reasons: [],
					},
				},
			],
		});

		const reviewedPage = makeProbePage('reviewed');
		writeBookManifest(tempDir, {
			title: 'Enforcement Probe',
			author: 'Probe',
			language: 'en',
			sourcePdf: resolveWorkspacePath(tempDir, 'probe.pdf'),
			totalPages: 1,
			scannedPages: [1],
			threshold: 0.8,
			ocrEngine: 'mineru',
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z',
			stats: { cleanPages: 1, flaggedPages: 0, reviewedPages: 1, totalFlaggedBlocks: 0 },
		});
		writePageFile(tempDir, reviewedPage);

		const manifest: CoverageManifest = {
			version: 1,
			pdfSha256: fingerprint('probe-pdf'),
			selectedPages: [1],
			engine: 'mineru',
			engineVersion: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
			configSha256: fingerprint('probe-config'),
			verifierVersion: COVERAGE_VERIFIER_VERSION,
		};
		initializeCoverage(tempDir, manifest);
		writeSourceInventory(tempDir, manifest, {
			selectedPages: [1],
			regions: [
				{
					id: 'r-missing',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					lines: [],
					relationships: [],
				},
			],
		});
		const manifestSha = manifestFingerprint(manifest);
		const reviewedDigest = computePageContentDigest(tempDir, 1);

		// Check 1: Unresolved region blocks buildEpubFromWorkspace even when page status is `reviewed`!
		writeCoveragePage(tempDir, manifest, {
			version: 1,
			manifestSha256: manifestSha,
			page: 1,
			checkpoint: 'transformation',
			contributors: [{ page: 1, contentSha256: reviewedDigest }],
			regions: [
				{
					id: 'r-missing',
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					relationships: [],
					observations: [],
					outputs: [],
					recovery: [],
					disposition: { state: 'missing', reason: 'probe missing region' },
				},
			],
			outputFindings: [],
		});

		try {
			await buildEpubFromWorkspace({
				bookDir: tempDir,
				outputPath: join(tempDir, 'should-fail.epub'),
			});
			details.push('FAIL: buildEpubFromWorkspace permitted normal export with a missing region');
		} catch (err) {
			if (
				err instanceof CoveragePolicyError &&
				err.evaluation.report.summary.unresolvedRegions === 1 &&
				err.evaluation.report.summary.unreviewedPages === 0 &&
				err.evaluation.blockingReasons.some(r => r.includes('unresolved'))
			) {
				blocksUnresolvedNormalExport = true;
				details.push(
					'PASS: buildEpubFromWorkspace blocked unresolved normal export on reviewed page with CoveragePolicyError',
				);
			} else {
				details.push(`FAIL: unexpected error or blocking reasons: ${String(err)}`);
			}
		}

		// Check 2: Missing fallback is NOT an exemption on a reviewed page with unresolved region
		const fallbackDisabledEval = evaluatePublicationPolicy({
			inspection: inspectWorkspaceCoverage(tempDir),
			pages: [reviewedPage],
			fallbackAvailable: false,
		});
		if (
			!fallbackDisabledEval.allowed &&
			fallbackDisabledEval.report.enforcementMode === 'enforced' &&
			fallbackDisabledEval.report.summary.unresolvedRegions === 1 &&
			fallbackDisabledEval.blockingReasons.some(r => r.includes('fallback disabled'))
		) {
			rejectsMissingFallbackExemption = true;
			details.push('PASS: fallbackAvailable=false does not exempt unresolved regions');
		} else {
			details.push('FAIL: fallbackAvailable=false bypassed policy enforcement');
		}

		// Check 3: `--allow-unreviewed` does NOT silently bypass `needs-review` on coverage-enabled workspace
		const unreviewedPage = makeProbePage('needs-review');
		writePageFile(tempDir, unreviewedPage);
		const unreviewedDigest = computePageContentDigest(tempDir, 1);
		writeCoveragePage(tempDir, manifest, {
			version: 1,
			manifestSha256: manifestSha,
			page: 1,
			checkpoint: 'transformation',
			contributors: [{ page: 1, contentSha256: unreviewedDigest }],
			regions: [
				{
					id: 'r-ok',
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					relationships: [],
					observations: [],
					outputs: [{ location: 'pages/page-0001.md#block-1' }],
					recovery: [],
					disposition: { state: 'verified', evidence: 'matched' },
				},
			],
			outputFindings: [],
		});

		try {
			await buildEpubFromWorkspace({
				bookDir: tempDir,
				outputPath: join(tempDir, 'should-fail-unreviewed.epub'),
				allowUnreviewed: true,
			});
			details.push('FAIL: --allow-unreviewed bypassed needs-review on coverage-enabled workspace');
		} catch (err) {
			if (
				err instanceof CoveragePolicyError &&
				err.evaluation.report.summary.unreviewedPages === 1 &&
				err.evaluation.blockingReasons.some(r => r.includes('needs-review'))
			) {
				rejectsAllowUnreviewedBypass = true;
				details.push(
					'PASS: --allow-unreviewed rejected on coverage-enabled workspace (no silent bypass)',
				);
			} else {
				details.push(`FAIL: unexpected error for allowUnreviewed check: ${String(err)}`);
			}
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}

	return {
		enforcementEnabled:
			blocksUnresolvedNormalExport &&
			rejectsAllowUnreviewedBypass &&
			rejectsMissingFallbackExemption,
		blocksUnresolvedNormalExport,
		rejectsAllowUnreviewedBypass,
		rejectsMissingFallbackExemption,
		details,
	};
}

// ─── 6) Combined Aggregate Qualification Report & Formatter ──────────────────

export type QualificationEnvironment = {
	pdf2epubVersion: string;
	nodeVersion: string;
	platform: string;
	arch: string;
	cpuModel: string;
	logicalCpuCount: number;
	totalMemoryBytes: number;
	inventoryVersion: string;
	verifierVersion: string;
	modelVersions: Record<string, string>;
	generatedAt: string;
};

export type QualificationSourceRevision = {
	headSha: string;
	workingTreeStatus: 'clean' | 'dirty';
	workingTreeSha256: string;
};

export type CoverageQualificationReport = {
	version: 2;
	scope: 'cleared-offline-fixtures' | 'real-model-aggregate';
	containsRawPrivateData: false;
	sourceRevision: QualificationSourceRevision;
	environment: QualificationEnvironment;
	enforcement: EnforcementCheckReport;
	inventoryAudit: InventoryAuditReport;
	injectedFailures: InjectedFailureDetectionReport;
	falseAlarms: FalseAlarmReport;
	renderBufferBound: RenderBufferBoundReport;
	overhead: OverheadBenchmarkReport;
	unmetTargets: string[];
};

export function collectQualificationEnvironment(options?: {
	pdf2epubVersion?: string;
	modelVersions?: Record<string, string>;
	generatedAt?: string;
}): QualificationEnvironment {
	return {
		pdf2epubVersion: options?.pdf2epubVersion ?? '0.1.0',
		nodeVersion: process.version,
		platform: process.platform,
		arch: process.arch,
		cpuModel: cpus()[0]?.model ?? 'unknown',
		logicalCpuCount: cpus().length,
		totalMemoryBytes: totalmem(),
		inventoryVersion: INVENTORY_VERSION,
		verifierVersion: COVERAGE_VERIFIER_VERSION,
		modelVersions: options?.modelVersions ?? {
			mode: 'deterministic-offline-no-weights',
		},
		generatedAt: options?.generatedAt ?? new Date().toISOString(),
	};
}

function formatInventoryAuditSection(report: CoverageQualificationReport): string[] {
	const inventory = report.inventoryAudit;
	const annotated = inventory.referenceMeaningfulRegions + inventory.excludedNoiseRegions;
	return [
		`[2] Independent inventory audit: ${inventory.matchedRegions}/${annotated} annotated regions matched (${inventory.referenceMeaningfulRegions} meaningful, ${inventory.excludedNoiseRegions} noise), ${inventory.observedCriticalMisses} observed critical miss(es), ${inventory.extraRegions} extra across ${inventory.booksAudited} book(s) / ${inventory.pagesAudited} page(s)`,
	];
}

function formatInjectedFailureSection(report: CoverageQualificationReport): string[] {
	const injected = report.injectedFailures;
	const checkpointLines = (['extraction', 'transformation', 'packaging'] as const)
		.map(checkpoint => {
			const counts = injected.byCheckpoint[checkpoint];
			if (!counts) return '';
			return `    - ${checkpoint}: ${counts.detected}/${counts.total} detected (${counts.misses} miss(es))`;
		})
		.filter(Boolean);
	return [
		`[3] Injected critical failures: ${injected.detectedCount}/${injected.totalScenarios} detected (${injected.observedCriticalMisses} observed critical miss(es))`,
		...checkpointLines,
	];
}

function formatFalseAlarmSection(report: CoverageQualificationReport): string[] {
	const falseAlarms = report.falseAlarms;
	const investigationCeiling = (falseAlarms.ceilings.investigation * 100).toFixed(0);
	const unresolvedCeiling = (falseAlarms.ceilings.unresolved * 100).toFixed(0);
	const kindLines = falseAlarms.perKind.map(row => {
		if (row.absent) return `    - ${row.kind.padEnd(11)}: absent (0/0)`;
		const investigation = ((row.investigationRate ?? 0) * 100).toFixed(1);
		const unresolved = ((row.unresolvedRate ?? 0) * 100).toFixed(1);
		return `    - ${row.kind.padEnd(11)}: investigated=${row.unnecessarilyInvestigated}/${row.referenceCount} (${investigation}%), unresolved=${row.incorrectlyUnresolved}/${row.referenceCount} (${unresolved}%)`;
	});
	return [
		`[4] Per-kind false alarms (ceilings: investigation <= ${investigationCeiling}%, unresolved <= ${unresolvedCeiling}%; unnecessary human interventions=${falseAlarms.unnecessaryHumanInterventions}):`,
		...kindLines,
		`    Absent categories: ${falseAlarms.absentKinds.join(', ') || 'none'}`,
	];
}

function formatRenderBufferSection(report: CoverageQualificationReport): string[] {
	const render = report.renderBufferBound;
	const status = render.bounded && render.allPagesOk ? 'BOUNDED (PASS)' : 'UNBOUNDED (FAIL)';
	return [
		`[5] Render buffer bound: peak=${render.peakBufferBytes} bytes <= cap=${render.maxBufferBytes} bytes (unbounded book=${render.unboundedBookBytes} bytes across ${render.pagesSimulated} page(s)) -> ${status}`,
	];
}

function formatOverheadSection(report: CoverageQualificationReport): string[] {
	const overhead = report.overhead;
	const addedPercentage =
		overhead.addedWallRatio === null ? 'N/A' : `${(overhead.addedWallRatio * 100).toFixed(1)}%`;
	const ratioSummary = overhead.pairedAddedWallRatio;
	const confidenceInterval = ratioSummary.confidenceInterval95;
	const confidenceText = confidenceInterval
		? `${(confidenceInterval.lower * 100).toFixed(1)}–${(confidenceInterval.upper * 100).toFixed(1)}%`
		: 'unavailable';
	const timingText = (timing: TimingSummary) =>
		`median=${timing.medianMs.toFixed(2)}ms, MAD=${timing.medianAbsoluteDeviationMs.toFixed(2)}ms, range=${timing.minMs.toFixed(2)}–${timing.maxMs.toFixed(2)}ms`;
	const phaseLines = Object.entries(overhead.phaseTimings).map(
		([phase, timing]) => `    - ${phase}: ${timingText(timing)}`,
	);
	const context = Object.entries(overhead.benchmarkContext)
		.map(([key, value]) => `${key}=${value}`)
		.join(', ');
	return [
		`[6] Resource overhead (${overhead.workloadName}, ${overhead.iterations} measured pairs, ${overhead.warmupIterations} warmup pairs): baseline=${overhead.baselineWallMs.toFixed(2)}ms, on=${overhead.verificationOnWallMs.toFixed(2)}ms, check=${overhead.checkTimeMs.toFixed(2)}ms, recovery=${overhead.recoveryTimeMs.toFixed(2)}ms, added=${addedPercentage} (target <= ${(overhead.targetAddedWallRatio * 100).toFixed(0)}%: ${overhead.wallTimeTargetMet ? 'MET' : 'UNMET'})`,
		`    Paired added ratio: median=${(ratioSummary.medianRatio * 100).toFixed(1)}%, MAD=${(ratioSummary.medianAbsoluteDeviationRatio * 100).toFixed(1)}%, p90=${(ratioSummary.p90Ratio * 100).toFixed(1)}%, 95% CI=${confidenceText}`,
		`    Timing medians: baseline ${timingText(overhead.baselineTiming)} | verification-on ${timingText(overhead.verificationOnTiming)} | added ${timingText(overhead.addedTiming)}`,
		...(context ? [`    Workload context: ${context}`] : []),
		'    Timed phases:',
		...phaseLines,
		`    Memory: baselineRSS=${(overhead.memoryByPhase.baseline.peakRssBytes / (1024 * 1024)).toFixed(1)} MiB, onRSS=${(overhead.memoryByPhase.verificationOn.peakRssBytes / (1024 * 1024)).toFixed(1)} MiB, peakHeap=${(overhead.peakHeapUsedBytes / (1024 * 1024)).toFixed(1)} MiB | Temp disk: ${overhead.tempDiskBytes} bytes (baseline=${overhead.baselineTempDiskBytes} bytes) | Coverage store: ${overhead.coverageStoreBytes} bytes | Peak render buffer: ${overhead.peakRenderBufferBytes ?? 'unmeasured'} bytes`,
	];
}

function formatUnmetTargetSection(report: CoverageQualificationReport): string[] {
	return report.unmetTargets.length === 0
		? []
		: [
				'',
				'[!] Tracked unmet targets (fidelity checks NOT relaxed):',
				...report.unmetTargets.map(target => `    - ${target}`),
			];
}

export function formatQualificationReport(report: CoverageQualificationReport): string {
	const env = report.environment;
	const modelVersions = Object.entries(env.modelVersions)
		.map(([key, value]) => `${key}=${value}`)
		.join(', ');
	return [
		'=== pdf2epub Coverage Qualification & Overhead Report ===',
		`Scope: ${report.scope} | pdf2epub=${env.pdf2epubVersion} | node=${env.nodeVersion} (${env.platform}/${env.arch}) | inventory=${env.inventoryVersion} | verifier=${env.verifierVersion}`,
		`Hardware: ${env.cpuModel} | logicalCPUs=${env.logicalCpuCount} | memory=${env.totalMemoryBytes} bytes`,
		`Models: ${modelVersions}`,
		'',
		`[1] Mandatory enforcement: ${report.enforcement.enforcementEnabled ? 'ENABLED (PASS)' : 'DISABLED (FAIL)'}`,
		...report.enforcement.details.map(detail => `    - ${detail}`),
		'',
		...formatInventoryAuditSection(report),
		'',
		...formatInjectedFailureSection(report),
		'',
		...formatFalseAlarmSection(report),
		'',
		...formatRenderBufferSection(report),
		'',
		...formatOverheadSection(report),
		...formatUnmetTargetSection(report),
		'',
		'Limitations:',
		...[
			...report.inventoryAudit.limitations,
			...report.injectedFailures.limitations,
			...report.falseAlarms.limitations,
		].map(limitation => `  - ${limitation}`),
		'  - Privacy: contains only cleared fixtures and aggregate metrics; keep raw private inputs/outputs local.',
	].join('\n');
}
