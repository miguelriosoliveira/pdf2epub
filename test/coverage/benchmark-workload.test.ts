import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectSourceRevision, runOfflineQualification } from '../../scripts/eval-coverage.ts';
import { createTempDir } from '../support/temporary-directory.ts';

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

	it('binds dirty and untracked benchmark inputs to the checked-out commit identity', () => {
		const repository = createTempDir();
		const runGit = (...args: string[]) => {
			execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
		};
		runGit('init', '--quiet');
		runGit('config', 'user.name', 'Coverage benchmark test');
		runGit('config', 'user.email', 'coverage-benchmark@example.test');
		writeFileSync(join(repository, 'tracked.txt'), 'original\n');
		runGit('add', 'tracked.txt');
		runGit('commit', '--quiet', '-m', 'Create benchmark identity fixture');

		const clean = collectSourceRevision(repository);
		writeFileSync(join(repository, 'tracked.txt'), 'modified\n');
		writeFileSync(join(repository, 'untracked.txt'), 'untracked\n');
		const dirty = collectSourceRevision(repository);

		expect(clean.workingTreeStatus).toBe('clean');
		expect(dirty.workingTreeStatus).toBe('dirty');
		expect(dirty.headSha).toBe(clean.headSha);
		expect(dirty.workingTreeSha256).not.toBe(clean.workingTreeSha256);

		symlinkSync('missing.txt', join(repository, 'reference.txt'));
		const withSymlink = collectSourceRevision(repository);
		expect(withSymlink.workingTreeSha256).not.toBe(dirty.workingTreeSha256);

		writeFileSync(join(repository, 'tracked.txt'), 'large fixture edit\n'.repeat(70_000));
		expect(collectSourceRevision(repository).workingTreeSha256).not.toBe(
			withSymlink.workingTreeSha256,
		);
	});

	it('keeps --json output exclusive to JSON when --output is used', () => {
		const outputDir = createTempDir();
		const outputPath = join(outputDir, 'qualification.json');
		const result = spawnSync(
			process.execPath,
			[
				join(process.cwd(), 'scripts/eval-coverage.ts'),
				'--iterations',
				'1',
				'--json',
				'--output',
				outputPath,
			],
			{ cwd: process.cwd(), encoding: 'utf8' },
		);

		expect(result.stderr).toBe('');
		expect(() => JSON.parse(result.stdout)).not.toThrow();
		expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
			version: 2,
			sourceRevision: {
				headSha: expect.any(String),
				workingTreeStatus: expect.stringMatching(/^(?:clean|dirty)$/),
				workingTreeSha256: expect.any(String),
			},
		});
	});

	it.each([
		{ input: 'missing', args: ['--iterations'] },
		{ input: 'fractional', args: ['--iterations', '1.5'] },
		{ input: 'exponent notation', args: ['--iterations=1e1'] },
	])('rejects a $input iteration count before qualification', ({ args }) => {
		const result = spawnSync(
			process.execPath,
			[join(process.cwd(), 'scripts/eval-coverage.ts'), '--json', ...args],
			{ cwd: process.cwd(), encoding: 'utf8' },
		);

		expect(result.status).toBe(1);
		expect(result.stdout).toBe('');
		expect(result.stderr).toContain('--iterations must be a positive integer');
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
