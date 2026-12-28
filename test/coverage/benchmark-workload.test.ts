import { describe, expect, it } from 'vitest';
import { runOfflineQualification } from '../../scripts/eval-coverage.ts';

const fixtureGenerator = await import('../fixtures/coverage/generate.ts');
const generateNotesPdf = (
	fixtureGenerator as typeof fixtureGenerator & {
		generateNotesPdf?: (pageCount: number) => Buffer;
	}
).generateNotesPdf;

describe('representative deterministic coverage benchmark workload', () => {
	it('generates a reproducible 50-page notes PDF with a unique page identifier and varied source content', () => {
		expect(typeof generateNotesPdf).toBe('function');
		const makePdf = generateNotesPdf as (pageCount: number) => Buffer;
		const first = makePdf(50);
		const second = makePdf(50);
		const source = first.toString('latin1');

		expect(first.equals(second)).toBe(true);
		expect(source).toMatch(/\/Count 50\b/);
		const sectionIds = [...source.matchAll(/Section (\d{3})/g)].map(match => match[1]);
		expect(sectionIds).toEqual(
			Array.from({ length: 50 }, (_, index) => String(index + 1).padStart(3, '0')),
		);
		expect(source).toContain('Open the gate');
		expect(source).toContain('Tide');
		expect(source).toContain('v = d / t');
		expect(source).toContain('def count\\(levels\\):');
	});

	it('uses the 50-page fixture and reports its real inventory and mandatory package phases', async () => {
		const report = await runOfflineQualification({ iterations: 2, warmupIterations: 0 });

		expect(report.overhead.iterations).toBe(2);
		expect(report.overhead.benchmarkContext).toMatchObject({
			fixturePages: 50,
			fixtureName: 'notes-50.pdf',
			inventoryPagesPerRun: 50,
			persistedCoveragePagesPerRun: 50,
			packageVerifiedPagesPerRun: 50,
		});
		expect(report.overhead.benchmarkContext.relationshipsPerRun).toBeGreaterThan(0);
		expect(report.overhead.benchmarkContext.verifiedRegionsPerRun).toBeGreaterThan(0);
		expect(report.overhead.phaseTimings.sourceInventory?.sampleCount).toBe(2);
		expect(report.overhead.phaseTimings.reconciliation?.sampleCount).toBe(2);
		expect(report.overhead.phaseTimings.coveragePagePersistence?.sampleCount).toBe(2);
		expect(report.overhead.phaseTimings.epubArchiveRendering?.sampleCount).toBe(2);
		expect(report.overhead.phaseTimings.mandatoryPackagedEpubVerification?.sampleCount).toBe(2);
		expect(report.injectedFailures.detectedCount).toBe(36);
		expect(report.injectedFailures.observedCriticalMisses).toBe(0);

		if (!report.overhead.wallTimeTargetMet) {
			expect(report.unmetTargets.some(target => /wall.time|overhead/i.test(target))).toBe(true);
		}
	});
});
