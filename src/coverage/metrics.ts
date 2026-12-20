import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildEpubFromWorkspace } from '../epub/builder.ts';
import { writeBookManifest, writePageFile } from '../markdown/page-serializer.ts';
import type { PageDocument, TextBlock } from '../types/domain.ts';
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
		const cpBucket = byCheckpoint[c.checkpoint];
		cpBucket.total += 1;
		const catBucket = byCategory[c.expected.category] ?? { total: 0, detected: 0, misses: 0 };
		catBucket.total += 1;
		byCategory[c.expected.category] = catBucket;

		const pkgCheck = await verifyPackagedEpub({
			epub: c.packagingEpub,
			inventory: c.inventory,
			upstreamCheckpoints: {
				extraction: c.extraction,
				transformation: c.transformation,
			},
			...(c.packagingExclusions ? { exclusions: c.packagingExclusions } : {}),
		});

		const multi = pkgCheck.multiCheckpoint;
		const allEarliest = [...(multi?.earliestFindings ?? [])];
		const matchingAtExpectedStage = allEarliest.filter(
			f => f.earliestCheckpoint === c.checkpoint && matchesExpectedFinding(f, c.expected),
		);

		// For packaging-stage missing asset faults (e.g. `delete-asset`), `parsePackagedEpub`
		// may also flag `MISSING_ASSET` in `packageErrors` while `verified.findings` flags the region.
		const pkgMissingAssetMatch =
			c.checkpoint === 'packaging' &&
			pkgCheck.verified !== undefined &&
			(multi?.earliestFailingCheckpoint ?? null) === null &&
			pkgCheck.verified.findings.some(f => matchesExpectedFinding(f, c.expected));

		const matchedCount = matchingAtExpectedStage.length + (pkgMissingAssetMatch ? 1 : 0);
		const actualEarliest =
			multi?.earliestFailingCheckpoint ??
			(pkgCheck.packageStatus === 'invalid' || (pkgCheck.verified?.findings.length ?? 0) > 0
				? 'packaging'
				: null);
		const earliestMatched = actualEarliest === c.checkpoint;
		const detected = matchedCount > 0 && earliestMatched;

		if (detected) {
			cpBucket.detected += 1;
			catBucket.detected += 1;
		} else {
			cpBucket.misses += 1;
			catBucket.misses += 1;
		}

		outcomes.push({
			fault: c.fault,
			book: c.book,
			expectedCheckpoint: c.checkpoint,
			expectedPage: c.expected.page,
			expectedRegion: c.expected.region,
			expectedCategory: c.expected.category,
			detected,
			earliestCheckpointMatched: earliestMatched,
			actualEarliestCheckpoint: actualEarliest,
			matchedFindingsCount: matchedCount,
			...(!detected
				? {
						failureReason:
							matchedCount === 0
								? `Expected ${c.expected.category} at ${c.checkpoint} page ${c.expected.page} region=${String(c.expected.region)} not found`
								: `Detected at wrong earliest checkpoint: expected ${c.checkpoint}, got ${String(actualEarliest)}`,
					}
				: {}),
		});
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
			kind:
				r.kind === 'heading'
					? 'heading'
					: r.kind === 'code'
						? 'code'
						: r.kind === 'table'
							? 'table'
							: 'paragraph',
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

export async function measureFalseAlarmRates(
	controls: readonly ControlEvaluationInput[],
	options?: {
		investigationCeiling?: number;
		unresolvedCeiling?: number;
	},
): Promise<FalseAlarmReport> {
	const investigationCeiling = options?.investigationCeiling ?? INITIAL_FALSE_INVESTIGATION_CEILING;
	const unresolvedCeiling = options?.unresolvedCeiling ?? INITIAL_FALSE_UNRESOLVED_CEILING;

	const countsByKind = new Map<
		CoverageRegion['kind'],
		{ ref: number; investigated: number; unresolved: number }
	>();
	for (const kind of ALL_CONTENT_KINDS) {
		countsByKind.set(kind, { ref: 0, investigated: 0, unresolved: 0 });
	}

	const controlOutcomes: ControlOutcome[] = [];
	let unnecessaryHumanInterventions = 0;

	// No-op strategy executor (used only if an unexpected investigation occurs on a clean control)
	const noopExecutor: LocalStrategyExecutor = {
		async runStrategy() {
			return {
				observations: [],
				note: 'No additional evidence available in deterministic control run',
			};
		},
	};

	for (const ctrl of controls) {
		const meaningfulRegions = ctrl.inventory.regions.filter(r => r.excluded === undefined);
		const regionKindById = new Map<string, CoverageRegion['kind']>();
		for (const r of meaningfulRegions) {
			regionKindById.set(r.id, r.kind);
			const bucket = countsByKind.get(r.kind);
			if (bucket) bucket.ref += 1;
		}

		// 1) Run extraction + transformation + packaging verification together
		const pkgVerify = await verifyPackagedEpub({
			epub: ctrl.packagingEpub,
			inventory: ctrl.inventory,
			upstreamCheckpoints: {
				extraction: ctrl.extraction,
				transformation: ctrl.transformation,
			},
			...(ctrl.packagingExclusions ? { exclusions: ctrl.packagingExclusions } : {}),
		});

		// 2) Run recovery coordinator on transformation checkpoint.
		//    Do NOT inject a synthetic fallback handler by default — callers simulating fallback
		//    integration pass `ctrl.fallback` explicitly so real unresolved false alarms are never masked.
		const activeFallback = ctrl.fallback ?? undefined;
		const recoveryRes = await coordinateLocalRecovery({
			inventory: ctrl.inventory,
			checkpoint: 'transformation',
			input: ctrl.transformation,
			executor: ctrl.executor ?? noopExecutor,
			...(activeFallback ? { fallback: activeFallback } : {}),
		});

		// Regions that were ACTUALLY recovered (via local retry or explicit fallback) at transformation
		const recoveredAtTransformation = new Set<string>();
		for (const rep of recoveryRes.regionReports) {
			if (
				regionKindById.has(rep.regionId) &&
				(rep.finalState === 'verified' || rep.finalState === 'preserved')
			) {
				recoveredAtTransformation.add(rep.regionId);
			}
		}

		// Count REGIONS (never attempts!) unnecessarily investigated or still unresolved after recovery
		const investigatedIds = new Set<string>();
		for (const f of pkgVerify.multiCheckpoint?.earliestFindings ?? []) {
			if (f.regionId !== null && regionKindById.has(f.regionId)) {
				investigatedIds.add(f.regionId);
			}
		}
		for (const rep of recoveryRes.regionReports) {
			if (
				(rep.attempts.length > 0 || rep.fallback.status !== 'not-needed') &&
				regionKindById.has(rep.regionId)
			) {
				investigatedIds.add(rep.regionId);
			}
		}

		const unresolvedIds = new Set<string>();
		for (const reg of recoveryRes.verified.regions) {
			if (
				regionKindById.has(reg.id) &&
				reg.disposition.state !== 'verified' &&
				reg.disposition.state !== 'preserved' &&
				reg.disposition.state !== 'excluded' &&
				reg.disposition.state !== 'user-modified'
			) {
				unresolvedIds.add(reg.id);
			}
		}

		// Only filter pre-recovery packaging findings for `(regionId, category)` pairs whose earliest
		// failure was strictly at `transformation` (with NO extraction/packaging failure on that region)
		// AND that were actually recovered at `transformation`.
		const nonTransformationFaultRegions = new Set<string>();
		for (const f of pkgVerify.multiCheckpoint?.earliestFindings ?? []) {
			if (f.regionId !== null && f.earliestCheckpoint !== 'transformation') {
				nonTransformationFaultRegions.add(f.regionId);
			}
		}
		const upstreamResolvedFindingKeys = new Set<string>();
		for (const f of pkgVerify.multiCheckpoint?.earliestFindings ?? []) {
			if (
				f.regionId !== null &&
				f.earliestCheckpoint === 'transformation' &&
				!nonTransformationFaultRegions.has(f.regionId) &&
				recoveredAtTransformation.has(f.regionId)
			) {
				upstreamResolvedFindingKeys.add(`${f.regionId}:${f.category}`);
			}
		}
		const remainingPkgFindings = (pkgVerify.verified?.findings ?? []).filter(
			f => f.regionId === null || !upstreamResolvedFindingKeys.has(`${f.regionId}:${f.category}`),
		);
		for (const f of remainingPkgFindings) {
			if (f.regionId !== null && regionKindById.has(f.regionId)) {
				investigatedIds.add(f.regionId);
				unresolvedIds.add(f.regionId);
			}
		}

		const effectivePkgVerify =
			pkgVerify.verified && upstreamResolvedFindingKeys.size > 0
				? {
						...pkgVerify,
						verified: {
							...pkgVerify.verified,
							findings: remainingPkgFindings,
						},
					}
				: pkgVerify;

		for (const id of investigatedIds) {
			const kind = regionKindById.get(id);
			if (kind) {
				const b = countsByKind.get(kind);
				if (b) b.investigated += 1;
			}
		}
		for (const id of unresolvedIds) {
			const kind = regionKindById.get(id);
			if (kind) {
				const b = countsByKind.get(kind);
				if (b) b.unresolved += 1;
			}
		}

		// 4) Run end-to-end publication policy evaluation on a temporary coverage workspace
		const tempDir = mkdtempSync(join(tmpdir(), 'pdf2epub-metrics-ctrl-'));
		let decision: 'publishable' | 'draft-only' | 'blocked' = 'blocked';
		let needsHuman = true;
		try {
			mkdirSync(join(tempDir, 'pages'), { recursive: true });
			const pages = ctrl.workspacePages ?? makeCleanWorkspacePagesForControl(ctrl.inventory);
			const pageNums = pages.map(p => p.frontmatter.page).sort((a, b) => a - b);
			writeBookManifest(tempDir, {
				title: `Control ${ctrl.name}`,
				author: 'Fixture',
				language: 'en',
				sourcePdf: '/tmp/control.pdf',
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
				const pageRegions = recoveryRes.verified.regions
					.filter(r => r.page === pageNum)
					.map((r, idx) => ({
						id: r.id,
						order: idx,
						kind: r.kind,
						bbox: r.bbox,
						relationships: [],
						observations: [
							{
								source: 'mineru' as const,
								version: ENGINE_CAPABILITIES.mineru.defaultEngineVersion,
								bbox: r.bbox,
								text: r.observations[0]?.text ?? '',
							},
						],
						outputs: r.outputs.map(o => ({ location: o.location })),
						recovery: [],
						disposition: r.disposition,
					}));
				writeCoveragePage(tempDir, manifest, {
					version: 1,
					manifestSha256: manifestSha,
					page: pageNum,
					checkpoint: 'transformation',
					contributors: [
						{ page: pageNum, contentSha256: computePageContentDigest(tempDir, pageNum) },
					],
					regions: pageRegions,
					outputFindings: recoveryRes.verified.outputFindings.filter(f => {
						const ownerPage =
							f.candidatePage !== undefined && selectedPageSet.has(f.candidatePage)
								? f.candidatePage
								: firstPage;
						return ownerPage === pageNum;
					}),
				});
			}

			const evalRes = evaluatePublicationPolicy({
				inspection: inspectWorkspaceCoverage(tempDir),
				pages,
				packagedVerification: effectivePkgVerify,
			});
			decision =
				evalRes.decision === 'publishable'
					? 'publishable'
					: evalRes.decision === 'draft-only'
						? 'draft-only'
						: 'blocked';
			needsHuman = !(
				evalRes.allowed &&
				evalRes.decision === 'publishable' &&
				evalRes.draftNotices.length === 0
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}

		if (needsHuman) unnecessaryHumanInterventions += 1;
		controlOutcomes.push({
			name: ctrl.name,
			referenceRegions: meaningfulRegions.length,
			investigatedRegions: investigatedIds.size,
			unresolvedRegions: unresolvedIds.size,
			publicationDecision: decision,
			requiredHumanIntervention: needsHuman,
		});
	}

	const perKind: PerKindFalseAlarmMetric[] = [];
	const absentKinds: CoverageRegion['kind'][] = [];
	let totalRef = 0;
	let totalInv = 0;
	let totalUnres = 0;
	let allWithinCeilings = true;

	for (const kind of ALL_CONTENT_KINDS) {
		const b = countsByKind.get(kind) ?? { ref: 0, investigated: 0, unresolved: 0 };
		totalRef += b.ref;
		totalInv += b.investigated;
		totalUnres += b.unresolved;

		const absent = b.ref === 0;
		if (absent) absentKinds.push(kind);

		const investigationRate = absent ? null : b.investigated / b.ref;
		const unresolvedRate = absent ? null : b.unresolved / b.ref;
		const withinInvestigationCeiling =
			investigationRate === null ? null : investigationRate <= investigationCeiling;
		const withinUnresolvedCeiling =
			unresolvedRate === null ? null : unresolvedRate <= unresolvedCeiling;

		if (withinInvestigationCeiling === false || withinUnresolvedCeiling === false) {
			allWithinCeilings = false;
		}

		perKind.push({
			kind,
			referenceCount: b.ref,
			unnecessarilyInvestigated: b.investigated,
			incorrectlyUnresolved: b.unresolved,
			investigationRate,
			unresolvedRate,
			absent,
			withinInvestigationCeiling,
			withinUnresolvedCeiling,
		});
	}

	if (unnecessaryHumanInterventions > 0) {
		allWithinCeilings = false;
	}

	return {
		ceilings: {
			investigation: investigationCeiling,
			unresolved: unresolvedCeiling,
		},
		totalReferenceRegions: totalRef,
		totalUnnecessarilyInvestigated: totalInv,
		totalIncorrectlyUnresolved: totalUnres,
		overallInvestigationRate: totalRef > 0 ? totalInv / totalRef : null,
		overallUnresolvedRate: totalRef > 0 ? totalUnres / totalRef : null,
		perKind,
		absentKinds,
		controls: controlOutcomes,
		unnecessaryHumanInterventions,
		allWithinCeilings,
		limitations: [
			`Measured across ${controls.length} supported offline control run(s) totaling ${totalRef} correctly converted reference region(s).`,
			`Absent content categories in this set: ${absentKinds.length > 0 ? absentKinds.join(', ') : 'none'}.`,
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
		  }>
		| {
				peakBufferBytes?: number;
				tempDiskBytes?: number;
				coverageStoreBytes?: number;
				checkTimeMs?: number;
		  };
	/** Set true when `runOrdinaryChecks` executes the complete verification-ON build end-to-end. */
	verificationIncludesBaseline?: boolean;
	/** Optional exceptional recovery workload timed separately from ordinary checks. */
	runRecovery?: () => Promise<void> | void;
	maxBufferBytes?: number;
};

export type OverheadBenchmarkReport = {
	workloadName: string;
	iterations: number;
	baselineWallMs: number;
	checkTimeMs: number;
	recoveryTimeMs: number;
	verificationOnWallMs: number;
	netWallDeltaMs: number;
	addedWallMs: number;
	addedWallRatio: number | null;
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
	const iterations = Math.max(1, options.iterations ?? 3);
	const warmupIterations = Math.max(0, options.warmupIterations ?? 1);
	const targetAddedWallRatio = options.targetAddedWallRatio ?? ADDED_WALL_TIME_TARGET_RATIO;
	const maxRenderBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
	const includesBaseline = Boolean(options.verificationIncludesBaseline);

	for (let i = 0; i < warmupIterations; i++) {
		await options.runBaseline();
		await options.runOrdinaryChecks();
		if (options.runRecovery) await options.runRecovery();
	}

	const trackPhaseMemory = (): { sample: () => void; metrics: PhaseMemoryMetrics } => {
		const metrics: PhaseMemoryMetrics = { peakRssBytes: 0, peakHeapUsedBytes: 0 };
		return {
			metrics,
			sample: () => {
				const m = process.memoryUsage();
				if (m.rss > metrics.peakRssBytes) metrics.peakRssBytes = m.rss;
				if (m.heapUsed > metrics.peakHeapUsedBytes) metrics.peakHeapUsedBytes = m.heapUsed;
			},
		};
	};

	const baseMem = trackPhaseMemory();
	const onMem = trackPhaseMemory();
	const recMem = trackPhaseMemory();

	let baselineTotalMs = 0;
	let verificationOnTotalMs = 0;
	let checkTotalMs = 0;
	let peakRenderBufferBytes: number | null = null;
	let baselineTempDiskBytes = 0;
	let tempDiskBytes = 0;
	let coverageStoreBytes = 0;

	// Interleave OFF and ON iterations so JIT/cache effects are balanced across both arms
	for (let i = 0; i < iterations; i++) {
		// Arm A: verification OFF
		baseMem.sample();
		const baseStart = performance.now();
		const baseRes = await options.runBaseline();
		const iterBaseMs = performance.now() - baseStart;
		baselineTotalMs += iterBaseMs;
		baseMem.sample();
		if (
			baseRes &&
			baseRes.tempDiskBytes !== undefined &&
			baseRes.tempDiskBytes > baselineTempDiskBytes
		) {
			baselineTempDiskBytes = baseRes.tempDiskBytes;
		}

		// Arm B: verification ON
		onMem.sample();
		const onStart = performance.now();
		if (!includesBaseline) {
			await options.runBaseline();
		}
		const checkStart = performance.now();
		const checkResult = await options.runOrdinaryChecks();
		const iterOnMs = performance.now() - onStart;
		const measuredCheckMs =
			checkResult.checkTimeMs ??
			(includesBaseline ? Math.max(0, iterOnMs - iterBaseMs) : performance.now() - checkStart);
		verificationOnTotalMs += iterOnMs;
		checkTotalMs += measuredCheckMs;
		onMem.sample();

		if (checkResult.peakBufferBytes !== undefined) {
			peakRenderBufferBytes =
				peakRenderBufferBytes === null
					? checkResult.peakBufferBytes
					: Math.max(peakRenderBufferBytes, checkResult.peakBufferBytes);
		}
		if (checkResult.tempDiskBytes !== undefined && checkResult.tempDiskBytes > tempDiskBytes) {
			tempDiskBytes = checkResult.tempDiskBytes;
		}
		if (
			checkResult.coverageStoreBytes !== undefined &&
			checkResult.coverageStoreBytes > coverageStoreBytes
		) {
			coverageStoreBytes = checkResult.coverageStoreBytes;
		}
	}

	const baselineWallMs = baselineTotalMs / iterations;
	const verificationOnWallMs = verificationOnTotalMs / iterations;
	const checkTimeMs = checkTotalMs / iterations;

	// Exceptional recovery timed separately (never mixed into ordinary check time)
	let recoveryTimeMs = 0;
	if (options.runRecovery) {
		recMem.sample();
		const recStart = performance.now();
		for (let i = 0; i < iterations; i++) {
			await options.runRecovery();
			recMem.sample();
		}
		recoveryTimeMs = (performance.now() - recStart) / iterations;
	}

	const netWallDeltaMs = verificationOnWallMs - baselineWallMs;
	// Never mask positive ordinary check time behind baseline noise/drift
	const addedWallMs = Math.max(checkTimeMs, netWallDeltaMs);
	const addedWallRatio = baselineWallMs > 0 ? addedWallMs / baselineWallMs : null;
	const wallTimeTargetMet =
		addedWallRatio !== null ? addedWallRatio <= targetAddedWallRatio : false;
	const renderBuffersBounded =
		peakRenderBufferBytes === null ? null : peakRenderBufferBytes <= maxRenderBufferBytes;

	const unmetTargets: string[] = [];
	if (!wallTimeTargetMet) {
		const pct = addedWallRatio !== null ? `${(addedWallRatio * 100).toFixed(1)}%` : 'N/A';
		unmetTargets.push(
			`Added wall time (${pct}) exceeded ${(targetAddedWallRatio * 100).toFixed(0)}% target on workload "${options.workloadName}" (reported honestly without relaxing fidelity checks).`,
		);
	}
	if (renderBuffersBounded === false) {
		unmetTargets.push(
			`Peak render buffer (${peakRenderBufferBytes} bytes) exceeded cap (${maxRenderBufferBytes} bytes).`,
		);
	}

	return {
		workloadName: options.workloadName,
		iterations,
		baselineWallMs,
		checkTimeMs,
		recoveryTimeMs,
		verificationOnWallMs,
		netWallDeltaMs,
		addedWallMs,
		addedWallRatio,
		targetAddedWallRatio,
		wallTimeTargetMet,
		memoryByPhase: {
			baseline: baseMem.metrics,
			verificationOn: onMem.metrics,
			recovery: recMem.metrics,
		},
		peakRssBytes: onMem.metrics.peakRssBytes,
		peakHeapUsedBytes: onMem.metrics.peakHeapUsedBytes,
		baselineTempDiskBytes,
		tempDiskBytes,
		coverageStoreBytes,
		maxRenderBufferBytes,
		peakRenderBufferBytes,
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
		mkdirSync(join(tempDir, 'pages'), { recursive: true });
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
			sourcePdf: '/tmp/probe.pdf',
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
	inventoryVersion: string;
	verifierVersion: string;
	modelVersions: Record<string, string>;
	generatedAt: string;
};

export type CoverageQualificationReport = {
	version: 1;
	scope: 'cleared-offline-fixtures' | 'real-model-aggregate';
	containsRawPrivateData: false;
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
		inventoryVersion: INVENTORY_VERSION,
		verifierVersion: COVERAGE_VERIFIER_VERSION,
		modelVersions: options?.modelVersions ?? {
			mode: 'deterministic-offline-no-weights',
		},
		generatedAt: options?.generatedAt ?? new Date().toISOString(),
	};
}

export function formatQualificationReport(report: CoverageQualificationReport): string {
	const lines: string[] = [];
	const env = report.environment;
	lines.push('=== pdf2epub Coverage Qualification & Overhead Report ===');
	lines.push(
		`Scope: ${report.scope} | pdf2epub=${env.pdf2epubVersion} | node=${env.nodeVersion} (${env.platform}/${env.arch}) | inventory=${env.inventoryVersion} | verifier=${env.verifierVersion}`,
	);
	lines.push(
		`Models: ${Object.entries(env.modelVersions)
			.map(([k, v]) => `${k}=${v}`)
			.join(', ')}`,
	);
	lines.push('');

	lines.push(
		`[1] Mandatory enforcement: ${report.enforcement.enforcementEnabled ? 'ENABLED (PASS)' : 'DISABLED (FAIL)'}`,
	);
	for (const d of report.enforcement.details) {
		lines.push(`    - ${d}`);
	}
	lines.push('');

	const inv = report.inventoryAudit;
	const invTotalAnnotated = inv.referenceMeaningfulRegions + inv.excludedNoiseRegions;
	lines.push(
		`[2] Independent inventory audit: ${inv.matchedRegions}/${invTotalAnnotated} annotated regions matched (${inv.referenceMeaningfulRegions} meaningful, ${inv.excludedNoiseRegions} noise), ${inv.observedCriticalMisses} observed critical miss(es), ${inv.extraRegions} extra across ${inv.booksAudited} book(s) / ${inv.pagesAudited} page(s)`,
	);
	lines.push('');

	const inj = report.injectedFailures;
	lines.push(
		`[3] Injected critical failures: ${inj.detectedCount}/${inj.totalScenarios} detected (${inj.observedCriticalMisses} observed critical miss(es))`,
	);
	for (const cp of ['extraction', 'transformation', 'packaging'] as const) {
		const c = inj.byCheckpoint[cp];
		if (!c) continue;
		lines.push(`    - ${cp}: ${c.detected}/${c.total} detected (${c.misses} miss(es))`);
	}
	lines.push('');

	const fa = report.falseAlarms;
	lines.push(
		`[4] Per-kind false alarms (ceilings: investigation <= ${(fa.ceilings.investigation * 100).toFixed(0)}%, unresolved <= ${(fa.ceilings.unresolved * 100).toFixed(0)}%; unnecessary human interventions=${fa.unnecessaryHumanInterventions}):`,
	);
	for (const row of fa.perKind) {
		if (row.absent) {
			lines.push(`    - ${row.kind.padEnd(11)}: absent (0/0)`);
		} else {
			const invPct = ((row.investigationRate ?? 0) * 100).toFixed(1);
			const unresPct = ((row.unresolvedRate ?? 0) * 100).toFixed(1);
			lines.push(
				`    - ${row.kind.padEnd(11)}: investigated=${row.unnecessarilyInvestigated}/${row.referenceCount} (${invPct}%), unresolved=${row.incorrectlyUnresolved}/${row.referenceCount} (${unresPct}%)`,
			);
		}
	}
	lines.push(`    Absent categories: ${fa.absentKinds.join(', ') || 'none'}`);
	lines.push('');

	const rb = report.renderBufferBound;
	lines.push(
		`[5] Render buffer bound: peak=${rb.peakBufferBytes} bytes <= cap=${rb.maxBufferBytes} bytes (unbounded book=${rb.unboundedBookBytes} bytes across ${rb.pagesSimulated} page(s)) -> ${rb.bounded && rb.allPagesOk ? 'BOUNDED (PASS)' : 'UNBOUNDED (FAIL)'}`,
	);
	lines.push('');

	const oh = report.overhead;
	const addedPct = oh.addedWallRatio !== null ? `${(oh.addedWallRatio * 100).toFixed(1)}%` : 'N/A';
	lines.push(
		`[6] Resource overhead (${oh.workloadName}, ${oh.iterations} iter): baseline=${oh.baselineWallMs.toFixed(2)}ms, on=${oh.verificationOnWallMs.toFixed(2)}ms, check=${oh.checkTimeMs.toFixed(2)}ms, recovery=${oh.recoveryTimeMs.toFixed(2)}ms, added=${addedPct} (target <= ${(oh.targetAddedWallRatio * 100).toFixed(0)}%: ${oh.wallTimeTargetMet ? 'MET' : 'UNMET'})`,
	);
	lines.push(
		`    Memory: baselineRSS=${(oh.memoryByPhase.baseline.peakRssBytes / (1024 * 1024)).toFixed(1)} MiB, onRSS=${(oh.memoryByPhase.verificationOn.peakRssBytes / (1024 * 1024)).toFixed(1)} MiB, peakHeap=${(oh.peakHeapUsedBytes / (1024 * 1024)).toFixed(1)} MiB | Temp disk: ${oh.tempDiskBytes} bytes (baseline=${oh.baselineTempDiskBytes} bytes) | Coverage store: ${oh.coverageStoreBytes} bytes | Peak render buffer: ${oh.peakRenderBufferBytes ?? 'unmeasured'} bytes`,
	);

	if (report.unmetTargets.length > 0) {
		lines.push('');
		lines.push('[!] Tracked unmet targets (fidelity checks NOT relaxed):');
		for (const u of report.unmetTargets) {
			lines.push(`    - ${u}`);
		}
	}

	lines.push('');
	lines.push('Limitations:');
	for (const l of [...inv.limitations, ...inj.limitations, ...fa.limitations]) {
		lines.push(`  - ${l}`);
	}
	lines.push(
		'  - Privacy: contains only cleared fixtures and aggregate metrics; keep raw private inputs/outputs local.',
	);
	return lines.join('\n');
}
