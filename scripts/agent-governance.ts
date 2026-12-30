#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { parse } from 'yaml';
import {
	buildAgentBaselineReport,
	parseAgentBaselineInput,
} from '../src/agent-governance/baseline.ts';
import {
	parseVerificationEvidence,
	verifyEvidenceCurrent,
} from '../src/agent-governance/evidence.ts';
import {
	AGENT_RISK_POLICY_PATH,
	classifyChangedPaths,
	parseAgentChangedPaths,
	parseAgentRiskPolicy,
} from '../src/agent-governance/policy.ts';
import {
	buildShadowPilotReport,
	evaluateShadowReview,
	parseShadowReviewRecord,
} from '../src/agent-governance/shadow-review.ts';

const program = new Command()
	.name('agent-governance')
	.description('Classify pull request risk and validate agent verification evidence');

function runGit(args: string[]): string {
	return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function changedPathsForRefs(baseRef: string, headRef: string): string[] {
	return execFileSync('git', [
		'diff',
		'--name-only',
		'-z',
		'--no-renames',
		`${baseRef}...${headRef}`,
	])
		.toString('utf8')
		.split('\0')
		.filter(Boolean);
}

function readPolicyFromRef(ref: string): {
	path: string;
	raw: Uint8Array;
} {
	const path = AGENT_RISK_POLICY_PATH;
	const raw = execFileSync('git', ['show', `${ref}:${path}`]);
	return { path, raw };
}

function evaluationCatalogShaForRef(ref: string): string {
	const raw = execFileSync('git', ['show', `${ref}:agent-evals/task-catalog.json`]);
	return createHash('sha256').update(raw).digest('hex');
}

async function readWorkingTreeStatus(): Promise<'clean' | 'dirty'> {
	return new Promise((resolveStatus, reject) => {
		const gitStatus = spawn('git', ['status', '--porcelain=v1', '--untracked-files=all', '-z'], {
			stdio: ['ignore', 'pipe', 'inherit'],
		});
		let dirty = false;
		gitStatus.stdout.on('data', () => {
			dirty = true;
		});
		gitStatus.once('error', reject);
		gitStatus.once('close', (code, signal) => {
			if (code === 0) {
				resolveStatus(dirty ? 'dirty' : 'clean');
				return;
			}
			reject(
				new Error(
					`git status failed${signal ? ` with signal ${signal}` : ` with exit code ${code}`}`,
				),
			);
		});
	});
}

async function currentState(baseRef: string, headRef: string) {
	const { raw } = readPolicyFromRef(headRef);
	const policy = parseAgentRiskPolicy(parse(raw.toString('utf8')));
	const changedPaths = changedPathsForRefs(baseRef, headRef);
	return {
		policy,
		changedPaths,
		state: {
			headSha: runGit(['rev-parse', headRef]),
			baseSha: runGit(['rev-parse', baseRef]),
			policyVersion: policy.version,
			policySha256: createHash('sha256').update(raw).digest('hex'),
			risk: classifyChangedPaths(policy, changedPaths).risk,
			workingTreeStatus: await readWorkingTreeStatus(),
			checkedOutHeadSha: runGit(['rev-parse', 'HEAD']),
		},
	};
}

program
	.command('classify')
	.description('Classify changed paths between two refs')
	.requiredOption('--base <ref>', 'Base ref or commit')
	.option('--head <ref>', 'Head ref or commit', 'HEAD')
	.action(async (options: { base: string; head: string }) => {
		const { changedPaths, policy } = await currentState(options.base, options.head);
		const result = classifyChangedPaths(policy, changedPaths);
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	});

program
	.command('classify-paths')
	.description('Classify a JSON array with the trusted working-tree policy')
	.requiredOption('--paths-file <file>', 'File containing a JSON array of changed paths')
	.action((options: { pathsFile: string }) => {
		const policy = parseAgentRiskPolicy(
			parse(readFileSync(resolve(AGENT_RISK_POLICY_PATH), 'utf8')),
		);
		const paths = parseAgentChangedPaths(
			JSON.parse(readFileSync(resolve(options.pathsFile), 'utf8')),
		);
		process.stdout.write(`${JSON.stringify(classifyChangedPaths(policy, paths), null, 2)}\n`);
	});

program
	.command('verify-evidence')
	.description('Reject evidence that is stale for the requested refs')
	.requiredOption('--evidence <file>', 'Verification evidence JSON file')
	.requiredOption('--base <ref>', 'Base ref or commit')
	.option('--head <ref>', 'Head ref or commit', 'HEAD')
	.action(async (options: { evidence: string; base: string; head: string }) => {
		const evidence = parseVerificationEvidence(
			JSON.parse(readFileSync(resolve(options.evidence), 'utf8')),
		);
		const { state } = await currentState(options.base, options.head);
		const result = verifyEvidenceCurrent(evidence, state);
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		if (!result.current) process.exitCode = 1;
	});

program
	.command('baseline')
	.description('Build a deterministic confidence baseline report')
	.requiredOption('--input <file>', 'YAML file with 8–12 measured tasks')
	.option('--output <file>', 'Write report to this file instead of stdout')
	.action((options: { input: string; output?: string }) => {
		const policyRaw = readFileSync(resolve(AGENT_RISK_POLICY_PATH), 'utf8');
		const policy = parseAgentRiskPolicy(parse(policyRaw));
		const tasks = parseAgentBaselineInput(parse(readFileSync(resolve(options.input), 'utf8')));
		const report = buildAgentBaselineReport(policy, tasks);
		const serialized = `${JSON.stringify(report, null, '\t')}\n`;
		if (options.output) {
			const output = resolve(options.output);
			writeFileSync(output, serialized);
			execFileSync('pnpm', ['exec', 'biome', 'format', '--write', output], {
				stdio: 'ignore',
			});
		} else {
			process.stdout.write(serialized);
		}
	});

program
	.command('shadow-check')
	.description('Check one prospective shadow review against current refs and policy')
	.requiredOption('--record <file>', 'Normalized shadow review record JSON file')
	.requiredOption('--base <ref>', 'Current PR base ref or commit')
	.option('--head <ref>', 'Current PR head ref or commit', 'HEAD')
	.option('--records <file>', 'Existing shadow/pilot records JSON file')
	.option('--evaluation-evidence <file>', 'Human-reviewed stable agent evaluation evidence JSON')
	.action(
		async (options: {
			record: string;
			base: string;
			head: string;
			records?: string;
			evaluationEvidence?: string;
		}) => {
			const record = parseShadowReviewRecord(
				JSON.parse(readFileSync(resolve(options.record), 'utf8')),
			);
			const current = await currentState(options.base, options.head);
			const evaluation = evaluateShadowReview(record, {
				headSha: current.state.headSha,
				baseSha: current.state.baseSha,
				policy: current.policy,
				policySha256: current.state.policySha256,
				changedPaths: current.changedPaths,
			});
			let pilotReport: ReturnType<typeof buildShadowPilotReport> | undefined;
			const blockers = [...evaluation.blockers];
			if (record.phase === 'pilot') {
				if (!options.records) {
					blockers.push('pilot checks require the current record ledger');
				} else {
					const evaluationEvidence = options.evaluationEvidence
						? JSON.parse(readFileSync(resolve(options.evaluationEvidence), 'utf8'))
						: undefined;
					const priorRecords = JSON.parse(readFileSync(resolve(options.records), 'utf8'));
					if (!Array.isArray(priorRecords)) {
						throw new Error('Shadow review records file must contain a JSON array');
					}
					const priorReport = buildShadowPilotReport(
						current.policy,
						current.state.policySha256,
						priorRecords,
						evaluationEvidence,
						evaluationCatalogShaForRef(options.head),
					);
					if (!['ready', 'active'].includes(priorReport.pilot.status)) {
						blockers.push(`pilot is ${priorReport.pilot.status}`);
					}
					if (priorReport.pilot.participatingPullRequests >= 10) {
						blockers.push('pilot already has ten PRs');
					}
					if (
						priorRecords.some(
							(item: { pullRequest?: number }) => item.pullRequest === record.pullRequest,
						)
					) {
						blockers.push(`PR #${record.pullRequest} is already in the pilot ledger`);
					}
					pilotReport = buildShadowPilotReport(
						current.policy,
						current.state.policySha256,
						[...priorRecords, record],
						evaluationEvidence,
						evaluationCatalogShaForRef(options.head),
					);
					if (pilotReport.pilot.status === 'paused') {
						blockers.push(...pilotReport.pilot.pauseReasons);
					}
				}
			}
			const status = blockers.length > 0 ? 'blocked' : evaluation.status;
			process.stdout.write(
				`${JSON.stringify(
					{
						pullRequest: record.pullRequest,
						phase: record.phase,
						status,
						blockers,
						falsePositives: evaluation.falsePositives,
						falseNegatives: evaluation.falseNegatives,
						criticalMisses: evaluation.criticalMisses,
						pilot: pilotReport?.pilot,
					},
					null,
					2,
				)}\n`,
			);
			if (status === 'blocked') process.exitCode = 1;
		},
	);

program
	.command('shadow-report')
	.description('Report shadow evidence and enforce the ten-PR pilot bounds')
	.requiredOption('--records <file>', 'JSON array of normalized shadow review records')
	.option('--head <ref>', 'Trusted ref that supplies the current agent policy', 'HEAD')
	.option('--evaluation-evidence <file>', 'Human-reviewed stable agent evaluation evidence JSON')
	.action((options: { records: string; head: string; evaluationEvidence?: string }) => {
		const records = JSON.parse(readFileSync(resolve(options.records), 'utf8'));
		if (!Array.isArray(records)) {
			throw new Error('Shadow review records file must contain a JSON array');
		}
		const { raw } = readPolicyFromRef(options.head);
		const policy = parseAgentRiskPolicy(parse(raw.toString('utf8')));
		const policySha256 = createHash('sha256').update(raw).digest('hex');
		const evaluationEvidence = options.evaluationEvidence
			? JSON.parse(readFileSync(resolve(options.evaluationEvidence), 'utf8'))
			: undefined;
		const report = buildShadowPilotReport(
			policy,
			policySha256,
			records,
			evaluationEvidence,
			evaluationCatalogShaForRef(options.head),
		);
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		if (report.pilot.status === 'blocked' || report.pilot.status === 'paused') {
			process.exitCode = 1;
		}
	});

await program.parseAsync(process.argv);
