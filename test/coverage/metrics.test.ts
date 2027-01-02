import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	annotationsForBook,
	exclusionsFromSample,
	extractionInputFromSample,
	fixtureSourceInventory,
	runOfflineQualification,
	transformationInputFromRun,
	writeQualificationReport,
} from '../../scripts/eval-coverage.ts';
import {
	ADDED_WALL_TIME_TARGET_RATIO,
	ALL_CONTENT_KINDS,
	analyzePairedOverhead,
	auditInventoryAgainstReferences,
	benchmarkCoverageOverhead,
	evaluateInjectedFailureScenarios,
	formatQualificationReport,
	INITIAL_FALSE_INVESTIGATION_CEILING,
	INITIAL_FALSE_UNRESOLVED_CEILING,
	measureFalseAlarmRates,
	verifyEnforcementEnabled,
	verifyRenderBuffersBounded,
} from '../../src/coverage/metrics.ts';
import { scenarios } from '../fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../fixtures/coverage/checkpoints.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures/coverage');

describe('01.11 · Coverage misses, false alarms, enforcement, and resource overhead', () => {
	it('audits the independent source inventory against cleared PDF annotations with zero observed critical misses', async () => {
		const notesMeta = annotationsForBook('notes');
		const signalsMeta = annotationsForBook('signals');
		const audit = await auditInventoryAgainstReferences([
			{
				book: 'notes',
				pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
				annotations: notesMeta.annotations,
				excludedNoiseCount: notesMeta.excludedNoiseCount,
			},
			{
				book: 'signals',
				pdfPath: resolve(FIXTURES_DIR, 'signals.pdf'),
				annotations: signalsMeta.annotations,
				excludedNoiseCount: signalsMeta.excludedNoiseCount,
			},
		]);

		expect(audit.booksAudited).toBe(2);
		expect(audit.pagesAudited).toBe(9);
		expect(audit.referenceMeaningfulRegions).toBe(16);
		expect(audit.excludedNoiseRegions).toBe(3);
		expect(audit.matchedRegions).toBe(19);
		expect(audit.observedCriticalMisses).toBe(0);
		expect(audit.extraRegions).toBe(0);
		// Invisible "WRONG" text on signals.pdf page 3 is suppressed
		const signalsAudit = audit.perBook.find(b => b.book === 'signals');
		expect(signalsAudit?.invisibleTextSuppressed).toBeGreaterThanOrEqual(1);
		// Limitations explicitly state sample sizes and that zero observed misses is not a guarantee on unseen books
		expect(audit.limitations.some(l => l.includes('9 page(s)'))).toBe(true);
		expect(audit.limitations.some(l => l.includes('NOT a statistical guarantee'))).toBe(true);
	});

	it('detects every injected critical failure at its exact location and earliest failing checkpoint (0 misses)', async () => {
		const cases = await Promise.all(
			scenarios.map(async sc => {
				const run = await exercise(sc);
				return {
					fault: sc.fault,
					book: sc.book,
					checkpoint: sc.checkpoint,
					inventory: fixtureSourceInventory(sc.book),
					extraction: extractionInputFromSample(run.extraction),
					transformation: transformationInputFromRun(run),
					packagingEpub: run.packaging,
					packagingExclusions: exclusionsFromSample(run.extraction),
					expected: {
						page: sc.expected.page,
						region: sc.expected.region,
						category: sc.expected.category,
						...('output' in sc.expected && sc.expected.output
							? { outputText: sc.expected.output.text }
							: {}),
					},
				};
			}),
		);

		const report = await evaluateInjectedFailureScenarios(cases);
		expect(report.totalScenarios).toBe(scenarios.length);
		expect(report.observedCriticalMisses).toBe(0);
		expect(report.detectedCount).toBe(scenarios.length);
		expect(report.missedScenarios).toEqual([]);
		expect(report.byCheckpoint.extraction?.misses).toBe(0);
		expect(report.byCheckpoint.transformation?.misses).toBe(0);
		expect(report.byCheckpoint.packaging?.misses).toBe(0);
		expect(report.outcomes.every(o => o.detected && o.earliestCheckpointMatched)).toBe(true);
	});

	it('measures per-kind false-investigation (<= 5%) and false-unresolved (<= 1%) rates with numerators, denominators, absent categories, and zero unnecessary human interventions', async () => {
		const notesRun = await controlRun('notes');
		const reflowRun = await controlRun('reflowed-notes');
		const signalsRun = await controlRun('signals');

		const report = await measureFalseAlarmRates([
			{
				name: 'notes',
				inventory: fixtureSourceInventory('notes'),
				extraction: extractionInputFromSample(notesRun.extraction),
				transformation: transformationInputFromRun(notesRun),
				packagingEpub: notesRun.packaging,
				packagingExclusions: exclusionsFromSample(notesRun.extraction),
			},
			{
				name: 'reflowed-notes',
				inventory: fixtureSourceInventory('notes'),
				extraction: extractionInputFromSample(reflowRun.extraction),
				transformation: transformationInputFromRun(reflowRun),
				packagingEpub: reflowRun.packaging,
				packagingExclusions: exclusionsFromSample(reflowRun.extraction),
			},
			{
				name: 'signals',
				inventory: fixtureSourceInventory('signals'),
				extraction: extractionInputFromSample(signalsRun.extraction),
				transformation: transformationInputFromRun(signalsRun),
				packagingEpub: signalsRun.packaging,
				packagingExclusions: exclusionsFromSample(signalsRun.extraction),
			},
		]);

		expect(report.ceilings.investigation).toBe(INITIAL_FALSE_INVESTIGATION_CEILING);
		expect(report.ceilings.unresolved).toBe(INITIAL_FALSE_UNRESOLVED_CEILING);
		// notes (12 meaningful) + reflowed-notes (12 meaningful) + signals (4 meaningful) = 28 reference regions
		expect(report.totalReferenceRegions).toBe(28);
		expect(report.totalUnnecessarilyInvestigated).toBe(0);
		expect(report.totalIncorrectlyUnresolved).toBe(0);
		expect(report.overallInvestigationRate).toBe(0);
		expect(report.overallUnresolvedRate).toBe(0);
		expect(report.allWithinCeilings).toBe(true);
		// Zero unnecessary mandatory human intervention on supported end-to-end controls!
		expect(report.unnecessaryHumanInterventions).toBe(0);
		expect(report.controls.every(c => c.publicationDecision === 'publishable')).toBe(true);
		expect(report.controls.every(c => !c.requiredHumanIntervention)).toBe(true);

		// Every CoverageRegion['kind'] is accounted for, and absent categories are explicitly reported
		expect(report.perKind.map(r => r.kind)).toEqual([...ALL_CONTENT_KINDS]);
		expect(report.absentKinds).toContain('annotation');
		expect(report.absentKinds).toContain('running-matter');
		expect(report.absentKinds).toContain('noise');
		expect(report.absentKinds).toContain('unknown');
		for (const absentKind of report.absentKinds) {
			const row = report.perKind.find(r => r.kind === absentKind);
			expect(row?.absent).toBe(true);
			expect(row?.referenceCount).toBe(0);
			expect(row?.investigationRate).toBeNull();
			expect(row?.unresolvedRate).toBeNull();
		}
	});

	it('fails qualification when raw plus downsampled render allocations exceed the cap', async () => {
		const boundReport = await verifyRenderBuffersBounded({
			pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
			maxBufferBytes: 256 * 1024,
			simulatedWidth: 800,
			simulatedHeight: 1000,
		});

		expect(boundReport.pagesSimulated).toBe(5);
		expect(boundReport.rawPageBytes).toBe(800_000);
		expect(boundReport.unboundedBookBytes).toBe(4_000_000);
		expect(boundReport.peakBufferBytes).toBeGreaterThan(boundReport.rawPageBytes);
		expect(boundReport.peakBufferBytes).toBeGreaterThan(boundReport.maxBufferBytes);
		expect(boundReport.bounded).toBe(false);
		expect(boundReport.allPagesOk).toBe(true);

		const honestlyCapped = await verifyRenderBuffersBounded({
			pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
			maxBufferBytes: 2 * 1024 * 1024,
			simulatedWidth: 800,
			simulatedHeight: 1000,
		});
		expect(honestlyCapped.peakBufferBytes).toBe(800_000);
		expect(honestlyCapped.bounded).toBe(true);
	});

	it('reports median and dispersion for paired runs and each measured phase', async () => {
		let phaseIteration = 0;
		const report = await benchmarkCoverageOverhead({
			workloadName: 'timing-summary-probe',
			iterations: 3,
			warmupIterations: 0,
			runBaseline: () => undefined,
			runOrdinaryChecks: () => ({
				phaseTimingsMs: { inventory: [3, 1, 2][phaseIteration++] ?? 0 },
			}),
		});

		expect(report.baselineTiming.sampleCount).toBe(3);
		expect(report.verificationOnTiming.sampleCount).toBe(3);
		expect(report.baselineTiming.medianMs).toBeGreaterThanOrEqual(0);
		expect(report.baselineTiming.medianAbsoluteDeviationMs).toBeGreaterThanOrEqual(0);
		expect(report.phaseTimings.inventory).toMatchObject({
			sampleCount: 3,
			medianMs: 2,
		});
	});

	it('uses a deterministic paired bootstrap interval and requires its upper bound to meet the wall-time ceiling', () => {
		const baseline = Array.from({ length: 20 }, () => 100);
		const stable = analyzePairedOverhead(
			Array.from({ length: 20 }, () => 40),
			baseline,
			0.5,
		);

		expect(stable.ratio).toMatchObject({
			sampleCount: 20,
			medianRatio: 0.4,
			medianAbsoluteDeviationRatio: 0,
			p90Ratio: 0.4,
			confidenceInterval95: {
				lower: 0.4,
				upper: 0.4,
				level: 0.95,
				method: 'paired-percentile-bootstrap',
				resamples: 10_000,
			},
		});
		expect(stable.wallTimeTargetMet).toBe(true);
		expect(
			analyzePairedOverhead(
				Array.from({ length: 20 }, () => 40),
				baseline,
				0.5,
			),
		).toEqual(stable);

		const variable = analyzePairedOverhead(
			[...Array.from({ length: 11 }, () => 40), ...Array.from({ length: 9 }, () => 60)],
			baseline,
			0.5,
		);
		expect(variable.ratio.medianRatio).toBe(0.4);
		expect(variable.ratio.confidenceInterval95?.upper).toBeGreaterThan(0.5);
		expect(variable.wallTimeTargetMet).toBe(false);

		const singlePair = analyzePairedOverhead([40], [100], 0.5);
		expect(singlePair.ratio.confidenceInterval95).toBeNull();
		expect(singlePair.wallTimeTargetMet).toBe(false);
	});

	it('records check time separately from recovery time, tracks memory & temp disk, and reports unmet overhead targets without relaxing fidelity checks', async () => {
		// Synthetic workload where verification exceeds the 50% wall-time target to prove honest reporting
		const busyWait = (ms: number) => {
			const end = performance.now() + ms;
			while (performance.now() < end) {
				// spin deterministically
			}
		};

		const overBudget = await benchmarkCoverageOverhead({
			workloadName: 'synthetic-over-budget-probe',
			iterations: 2,
			warmupIterations: 0,
			targetAddedWallRatio: ADDED_WALL_TIME_TARGET_RATIO,
			runBaseline: () => {
				busyWait(5);
				return { tempDiskBytes: 0 };
			},
			runOrdinaryChecks: () => {
				busyWait(6); // > 100% added wall time over 5ms baseline
				return { peakBufferBytes: 4096, tempDiskBytes: 2048 };
			},
			runRecovery: () => busyWait(3),
		});

		expect(overBudget.baselineWallMs).toBeGreaterThanOrEqual(4);
		expect(overBudget.checkTimeMs).toBeGreaterThanOrEqual(5);
		expect(overBudget.recoveryTimeMs).toBeGreaterThanOrEqual(2);
		expect(overBudget.wallTimeTargetMet).toBe(false);
		expect(overBudget.renderBuffersBounded).toBe(true);
		expect(overBudget.peakRssBytes).toBeGreaterThan(0);
		expect(overBudget.peakHeapUsedBytes).toBeGreaterThan(0);
		expect(overBudget.tempDiskBytes).toBe(2048);
		expect(overBudget.unmetTargets).toHaveLength(1);
		expect(overBudget.unmetTargets[0]).toContain('without relaxing fidelity checks');
	});

	it('actively samples memory and temporary disk peaks during benchmark operations', async () => {
		const lowMemory: NodeJS.MemoryUsage = {
			rss: 1_000,
			heapTotal: 2_000,
			heapUsed: 500,
			external: 0,
			arrayBuffers: 0,
		};
		const baselinePeakMemory: NodeJS.MemoryUsage = {
			...lowMemory,
			rss: 24_000,
			heapUsed: 12_000,
		};
		let currentMemory = lowMemory;
		let baselineTempDiskBytes = 0;
		let verificationTempDiskBytes = 0;
		let recoveryTempDiskBytes = 0;
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => currentMemory);
		const waitForSampling = () => new Promise<void>(resolve => setTimeout(resolve, 25));

		try {
			const report = await benchmarkCoverageOverhead({
				workloadName: 'active-resource-sampling-probe',
				iterations: 1,
				warmupIterations: 0,
				verificationIncludesBaseline: true,
				resourceSamplingIntervalMs: 2,
				sampleBaselineTempDiskBytes: () => baselineTempDiskBytes,
				sampleVerificationTempDiskBytes: () => verificationTempDiskBytes,
				sampleRecoveryTempDiskBytes: () => recoveryTempDiskBytes,
				runBaseline: async () => {
					currentMemory = baselinePeakMemory;
					baselineTempDiskBytes = 2_048;
					await waitForSampling();
					currentMemory = lowMemory;
					baselineTempDiskBytes = 8;
					return { tempDiskBytes: baselineTempDiskBytes };
				},
				runOrdinaryChecks: async () => {
					currentMemory = { ...lowMemory, rss: 8_000, heapUsed: 4_000 };
					verificationTempDiskBytes = 4_096;
					await waitForSampling();
					currentMemory = lowMemory;
					verificationTempDiskBytes = 16;
					return { tempDiskBytes: verificationTempDiskBytes };
				},
				runRecovery: async () => {
					currentMemory = { ...lowMemory, rss: 16_000, heapUsed: 6_000 };
					recoveryTempDiskBytes = 8_192;
					await waitForSampling();
					currentMemory = lowMemory;
					recoveryTempDiskBytes = 32;
				},
			});

			expect(report.baselineTempDiskBytes).toBe(2_048);
			expect(report.tempDiskBytes).toBe(8_192);
			expect(report.memoryByPhase.baseline.peakRssBytes).toBe(baselinePeakMemory.rss);
			expect(report.memoryByPhase.baseline.peakHeapUsedBytes).toBe(baselinePeakMemory.heapUsed);
			expect(report.memoryByPhase.verificationOn.peakRssBytes).toBe(8_000);
			expect(report.memoryByPhase.verificationOn.peakHeapUsedBytes).toBe(4_000);
			expect(report.memoryByPhase.recovery.peakRssBytes).toBe(16_000);
			expect(report.memoryByPhase.recovery.peakHeapUsedBytes).toBe(6_000);
			expect(report.peakRssBytes).toBe(baselinePeakMemory.rss);
			expect(report.peakHeapUsedBytes).toBe(baselinePeakMemory.heapUsed);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('includes recovery time in verification wall overhead and the 50% gate', async () => {
		const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
		const report = await benchmarkCoverageOverhead({
			workloadName: 'recovery-budget-probe',
			iterations: 2,
			warmupIterations: 0,
			targetAddedWallRatio: 0.5,
			verificationIncludesBaseline: true,
			resourceSamplingIntervalMs: 5,
			runBaseline: async () => {
				await wait(80);
			},
			runOrdinaryChecks: async () => {
				// With the baseline included, add 20 ms of checks to the same 80 ms workload.
				await wait(100);
				return {};
			},
			runRecovery: async () => {
				await wait(60);
			},
		});

		expect(report.checkTimeMs / report.baselineWallMs).toBeLessThan(0.5);
		expect(report.recoveryTimeMs).toBeGreaterThanOrEqual(25);
		expect(report.verificationOnWallMs).toBeGreaterThanOrEqual(
			report.checkTimeMs + report.recoveryTimeMs,
		);
		expect(report.addedWallMs).toBeGreaterThan(report.checkTimeMs);
		expect(report.addedWallRatio).toBeGreaterThan(0.5);
		expect(report.wallTimeTargetMet).toBe(false);
	});

	it('verifies mandatory enforcement is enabled and cannot be silently bypassed', async () => {
		const check = await verifyEnforcementEnabled();
		expect(check.enforcementEnabled).toBe(true);
		expect(check.blocksUnresolvedNormalExport).toBe(true);
		expect(check.rejectsAllowUnreviewedBypass).toBe(true);
		expect(check.rejectsMissingFallbackExemption).toBe(true);
	});

	it('runs the full deterministic offline qualification script cleanly and formats aggregate results without private data', async () => {
		const report = await runOfflineQualification({ iterations: 2 });
		const reportPath = join(createTempDir(), 'runs', 'qualification.json');
		expect(report.scope).toBe('cleared-offline-fixtures');
		expect(report.containsRawPrivateData).toBe(false);
		expect(report.sourceRevision.headSha).toMatch(/^[a-f0-9]{40,64}$/);
		expect(report.sourceRevision.workingTreeSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(['clean', 'dirty']).toContain(report.sourceRevision.workingTreeStatus);
		expect(report.enforcement.enforcementEnabled).toBe(true);
		expect(report.inventoryAudit.observedCriticalMisses).toBe(0);
		expect(report.injectedFailures.observedCriticalMisses).toBe(0);
		expect(report.falseAlarms.allWithinCeilings).toBe(true);
		expect(report.falseAlarms.unnecessaryHumanInterventions).toBe(0);
		expect(report.renderBufferBound.bounded).toBe(true);
		expect(report.renderBufferBound.allPagesOk).toBe(true);
		expect(report.overhead.peakRssBytes).toBeGreaterThan(0);
		expect(report.overhead.coverageStoreBytes).toBeGreaterThan(0);
		expect(report.overhead.renderBuffersBounded).toBe(true);
		expect(report.overhead.checkTimeMs).toBeGreaterThanOrEqual(0);
		expect(report.overhead.recoveryTimeMs).toBeGreaterThan(0);
		expect(report.overhead.baselineTiming.sampleCount).toBe(2);
		expect(report.overhead.phaseTimings.sourceInventory?.sampleCount).toBe(2);
		expect(report.overhead.benchmarkContext).toMatchObject({
			fixtureName: 'notes-50.pdf',
			fixturePages: 50,
		});
		expect(report.environment.cpuModel).not.toBe('unknown');
		writeQualificationReport(report, reportPath);
		expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual(report);
		expect(() => writeQualificationReport(report, reportPath)).toThrow();

		const formatted = formatQualificationReport(report);
		expect(formatted).toContain('Mandatory enforcement: ENABLED (PASS)');
		expect(formatted).toContain('0 observed critical miss(es)');
		expect(formatted).toContain('Absent categories:');
		expect(formatted).toContain('BOUNDED (PASS)');
		expect(formatted).toContain('Timing medians');
		expect(formatted).toContain('Workload context: fixtureName=notes-50.pdf');
		expect(formatted).toContain('keep raw private inputs/outputs local');
		// Includes injected failure limitations alongside inventory and false-alarm limitations
		expect(formatted).toContain('single-defect scenarios');
	});

	it('counts regions (not attempts), enforces 5%/1% ceilings, and handles fallback recovery vs unnecessary human intervention', async () => {
		const notesInv = fixtureSourceInventory('notes');
		const deleteFormula = scenarios.find(
			s => s.fault === 'delete-formula' && s.checkpoint === 'transformation',
		);
		if (!deleteFormula) throw new Error('expected delete-formula transformation scenario');
		const broken = await exercise(deleteFormula);

		// 1) Multi-attempt recovery (3 attempts on 1 equation region) resolved by EXPLICIT fallback ->
		//    investigated = 1 region (NOT 3 attempts!), unresolved = 0, requiredHumanIntervention = false!
		let strategyCalls = 0;
		const recoveredReport = await measureFalseAlarmRates([
			{
				name: 'recovered-via-fallback',
				inventory: notesInv,
				extraction: extractionInputFromSample(broken.extraction),
				transformation: transformationInputFromRun(broken),
				packagingEpub: broken.packaging,
				packagingExclusions: exclusionsFromSample(broken.extraction),
				fallback: {
					async requestFallback(req) {
						return {
							asset: { src: `figures/${req.regionId}.png`, present: true },
							bbox: req.bbox,
							location: `figures/page-${String(req.page).padStart(4, '0')}-${req.regionId}.png`,
						};
					},
				},
				executor: {
					async runStrategy(req) {
						strategyCalls += 1;
						// Return distinct observation + still-incomplete replacement so all 3 local strategies run
						const partialText = `v = d ${strategyCalls}`;
						return {
							observations: [
								{
									source: 'mineru',
									version: `attempt-${strategyCalls}`,
									bbox: req.region.bbox,
									text: partialText,
								},
							],
							replacementItems: [
								{
									location: `retry-${strategyCalls}#${req.region.id}`,
									page: req.region.page,
									order: req.region.order,
									kind: req.region.kind,
									bbox: req.region.bbox,
									bboxMeasured: true,
									lines: [partialText],
									text: partialText,
								},
							],
						};
					},
				},
			},
		]);

		// Multiple attempts occurred on the single region, yet only 1 region is counted!
		expect(strategyCalls).toBe(3);
		const eqRow = recoveredReport.perKind.find(r => r.kind === 'equation');
		expect(eqRow?.referenceCount).toBe(1);
		expect(eqRow?.unnecessarilyInvestigated).toBe(1);
		expect(eqRow?.incorrectlyUnresolved).toBe(0);
		expect(eqRow?.withinInvestigationCeiling).toBe(false); // 1/1 = 100% > 5% ceiling!
		expect(eqRow?.withinUnresolvedCeiling).toBe(true); // 0/1 = 0% <= 1% ceiling!
		expect(recoveredReport.allWithinCeilings).toBe(false);
		// Fallback resolved the region -> zero unnecessary human intervention!
		expect(recoveredReport.unnecessaryHumanInterventions).toBe(0);
		expect(recoveredReport.controls[0]?.publicationDecision).toBe('publishable');
		expect(recoveredReport.controls[0]?.requiredHumanIntervention).toBe(false);

		// 2) Same control with NO explicit fallback (omitted `fallback`) -> MUST NOT silently mask unresolved region!
		const unresolvedReport = await measureFalseAlarmRates([
			{
				name: 'unresolved-no-fallback',
				inventory: notesInv,
				extraction: extractionInputFromSample(broken.extraction),
				transformation: transformationInputFromRun(broken),
				packagingEpub: broken.packaging,
				packagingExclusions: exclusionsFromSample(broken.extraction),
			},
		]);
		const unresolvedEqRow = unresolvedReport.perKind.find(r => r.kind === 'equation');
		expect(unresolvedEqRow?.incorrectlyUnresolved).toBe(1);
		expect(unresolvedEqRow?.withinUnresolvedCeiling).toBe(false); // 1/1 > 1%
		expect(unresolvedReport.unnecessaryHumanInterventions).toBe(1);
		expect(unresolvedReport.controls[0]?.requiredHumanIntervention).toBe(true);
		expect(unresolvedReport.allWithinCeilings).toBe(false);

		// 3) Extraction fault + clean transformation + packaging regression MUST NOT be masked as resolved!
		const cleanNotes = await controlRun('notes');
		const deleteSentExt = scenarios.find(
			s => s.fault === 'delete-sentence' && s.checkpoint === 'extraction',
		);
		const deleteSentPkg = scenarios.find(
			s => s.fault === 'delete-sentence' && s.checkpoint === 'packaging',
		);
		if (!deleteSentExt || !deleteSentPkg) throw new Error('expected delete-sentence scenarios');
		const extFaultRun = await exercise(deleteSentExt);
		const pkgFaultRun = await exercise(deleteSentPkg);

		const unmaskedPkgReport = await measureFalseAlarmRates([
			{
				name: 'extraction-fault-plus-packaging-regression',
				inventory: notesInv,
				extraction: extractionInputFromSample(extFaultRun.extraction),
				transformation: transformationInputFromRun(cleanNotes),
				packagingEpub: pkgFaultRun.packaging,
				packagingExclusions: exclusionsFromSample(cleanNotes.extraction),
			},
		]);
		const proseRow = unmaskedPkgReport.perKind.find(r => r.kind === 'prose');
		expect(proseRow?.incorrectlyUnresolved).toBe(1);
		expect(unmaskedPkgReport.unnecessaryHumanInterventions).toBe(1);
		expect(unmaskedPkgReport.controls[0]?.requiredHumanIntervention).toBe(true);
	});

	it('reports critical misses on missed reference annotations, undetected faults, and wrong earliest checkpoints', async () => {
		// 1) Missed annotation in inventory audit increments observedCriticalMisses
		const notesMeta = annotationsForBook('notes');
		const auditWithPhantom = await auditInventoryAgainstReferences([
			{
				book: 'notes',
				pdfPath: resolve(FIXTURES_DIR, 'notes.pdf'),
				annotations: [
					...notesMeta.annotations,
					{
						id: 'phantom-missing-region',
						page: 5,
						kind: 'equation',
						bbox: { x: 0.7, y: 0.7, width: 0.2, height: 0.1 },
					},
				],
				excludedNoiseCount: notesMeta.excludedNoiseCount,
			},
		]);
		expect(auditWithPhantom.observedCriticalMisses).toBe(1);

		// 2) Undetected fault (clean control expected to have a fault) & wrong earliest checkpoint
		const cleanNotes = await controlRun('notes');
		const deleteLineAtExtraction = scenarios.find(
			s => s.fault === 'delete-line' && s.checkpoint === 'extraction',
		);
		if (!deleteLineAtExtraction) throw new Error('expected delete-line extraction scenario');
		const extBroken = await exercise(deleteLineAtExtraction);

		const missReport = await evaluateInjectedFailureScenarios([
			{
				fault: 'undetected-probe',
				book: 'notes',
				checkpoint: 'transformation',
				inventory: fixtureSourceInventory('notes'),
				extraction: extractionInputFromSample(cleanNotes.extraction),
				transformation: transformationInputFromRun(cleanNotes),
				packagingEpub: cleanNotes.packaging,
				expected: { page: 1, region: 'left', category: 'missing' },
			},
			{
				fault: 'wrong-stage-probe',
				book: 'notes',
				checkpoint: 'transformation', // fault was actually injected at extraction!
				inventory: fixtureSourceInventory('notes'),
				extraction: extractionInputFromSample(extBroken.extraction),
				transformation: transformationInputFromRun(extBroken),
				packagingEpub: extBroken.packaging,
				expected: { page: 4, region: 'middle', category: 'missing' },
			},
		]);

		expect(missReport.observedCriticalMisses).toBe(2);
		expect(missReport.missedScenarios).toHaveLength(2);
		expect(missReport.missedScenarios[0]?.failureReason).toContain('not found');
		expect(missReport.missedScenarios[1]?.actualEarliestCheckpoint).toBe('extraction');
	});

	it('marks renderBuffersBounded as null when unmeasured and distinguishes memory by phase', async () => {
		const res = await benchmarkCoverageOverhead({
			workloadName: 'unmeasured-buffer-probe',
			iterations: 2,
			warmupIterations: 0,
			runBaseline: () => undefined,
			runOrdinaryChecks: () => ({}),
		});
		expect(res.peakRenderBufferBytes).toBeNull();
		expect(res.renderBuffersBounded).toBeNull();
		expect(res.memoryByPhase.baseline.peakRssBytes).toBeGreaterThan(0);
		expect(res.memoryByPhase.verificationOn.peakRssBytes).toBeGreaterThan(0);
	});
});
