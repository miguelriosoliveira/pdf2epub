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

await program.parseAsync(process.argv);
