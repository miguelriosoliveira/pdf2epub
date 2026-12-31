#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { parse } from 'yaml';
import { z } from 'zod';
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
	type AgentRiskPolicy,
	classifyChangedPaths,
	parseAgentChangedPaths,
	parseAgentRiskPolicy,
} from '../src/agent-governance/policy.ts';
import {
	buildShadowPilotReport,
	evaluateShadowReview,
	evaluateShadowReviewAgainstGitHubState,
	parseShadowReviewRecord,
	type ShadowReviewCurrentPRState,
	type ShadowReviewRecord,
	upsertPilotRecord,
} from '../src/agent-governance/shadow-review.ts';

const GitHubRepositorySchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
const GitHubPullRequestSchema = z.object({
	state: z.enum(['open', 'closed']),
	merged_at: z.iso.datetime().nullable(),
	created_at: z.iso.datetime(),
	head: z.object({ sha: z.string(), ref: z.string().trim().min(1).optional() }),
	base: z.object({ sha: z.string() }),
	changed_files: z.number().int().nonnegative(),
});
const GitHubPullRequestFilesSchema = z.array(
	z.object({
		filename: z.string().min(1),
		previous_filename: z.string().min(1).nullable().optional(),
	}),
);
const GitHubPullRequestFilePagesSchema = z.array(GitHubPullRequestFilesSchema);
const GitHubPullRequestReviewSchema = z.object({
	state: z.string().trim().min(1),
	submitted_at: z.iso.datetime().nullable().optional(),
	user: z.object({ type: z.string().trim().min(1) }).nullable(),
});
const GitHubPullRequestReviewPagesSchema = z.array(z.array(GitHubPullRequestReviewSchema));
const HUMAN_DECISION_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
const GitHubWorkflowRunSchema = z.object({
	id: z.number().int().positive(),
	event: z.string().trim().min(1),
	path: z.string().trim().min(1),
	run_attempt: z.number().int().positive(),
	head_branch: z.string().trim().min(1).nullable().optional(),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
	pull_requests: z
		.array(z.object({ number: z.number().int().positive() }))
		.nullable()
		.optional(),
});
const GitHubWorkflowRunsPageSchema = z.object({
	total_count: z.number().int().nonnegative(),
	workflow_runs: z.array(GitHubWorkflowRunSchema),
});
const GitHubWorkflowRunPagesSchema = z.array(GitHubWorkflowRunsPageSchema);
const GitHubEnvironmentApprovalSchema = z.object({
	state: z.enum(['approved', 'rejected', 'pending']),
	environments: z.array(z.object({ name: z.string().trim().min(1) })),
});
type GitHubEnvironmentApprovalState = z.infer<typeof GitHubEnvironmentApprovalSchema>['state'];
const GitHubEnvironmentApprovalPagesSchema = z.array(GitHubEnvironmentApprovalSchema);
const GitHubIssueEventSchema = z.object({
	event: z.string().trim().min(1),
	created_at: z.iso.datetime(),
	performed_via_github_app: z
		.object({ slug: z.string().trim().min(1) })
		.nullable()
		.optional(),
});
const GitHubIssueEventPagesSchema = z.array(z.array(GitHubIssueEventSchema));
const ENVIRONMENT_NAME = 'agent-governance-review';
const GITHUB_CLI_CANDIDATES = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
const GITHUB_CLI_PATH_ENV = 'AGENT_GOVERNANCE_GH_PATH';
const GIT_CLI_PATH_ENV = 'AGENT_GOVERNANCE_GIT_PATH';
const GIT_CLI_CANDIDATES = ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
const program = new Command()
	.name('agent-governance')
	.description('Classify pull request risk and validate agent verification evidence');

function runGit(args: string[]): string {
	return execFileSync(resolveGitCLIPath(), args, { encoding: 'utf8' }).trim();
}

function changedPathsForRefs(baseRef: string, headRef: string): string[] {
	return execFileSync(resolveGitCLIPath(), [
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
	const raw = execFileSync(resolveGitCLIPath(), ['show', `${ref}:${path}`]);
	return { path, raw };
}

function evaluationCatalogShaForRef(ref: string): string {
	const raw = execFileSync(resolveGitCLIPath(), ['show', `${ref}:agent-evals/task-catalog.json`]);
	return createHash('sha256').update(raw).digest('hex');
}

export function resolveGitHubCLIPath(
	candidates: readonly string[] = GITHUB_CLI_CANDIDATES,
	override = process.env[GITHUB_CLI_PATH_ENV],
): string {
	if (override !== undefined) {
		if (!isAbsolute(override)) {
			throw new TypeError(`${GITHUB_CLI_PATH_ENV} must be an absolute path`);
		}
		try {
			accessSync(override, constants.X_OK);
			return override;
		} catch {
			throw new Error(`${GITHUB_CLI_PATH_ENV} does not point to an executable file`);
		}
	}
	for (const candidate of candidates) {
		if (!isAbsolute(candidate)) continue;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Check the next fixed system location.
		}
	}
	throw new Error('GitHub CLI was not found in a supported absolute location');
}

export function resolveGitCLIPath(
	candidates: readonly string[] = GIT_CLI_CANDIDATES,
	override = process.env[GIT_CLI_PATH_ENV],
): string {
	if (override !== undefined) {
		if (!isAbsolute(override)) {
			throw new TypeError(`${GIT_CLI_PATH_ENV} must be an absolute path`);
		}
		try {
			accessSync(override, constants.X_OK);
			return override;
		} catch {
			throw new Error(`${GIT_CLI_PATH_ENV} does not point to an executable file`);
		}
	}
	for (const candidate of candidates) {
		if (!isAbsolute(candidate)) continue;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Check the next fixed system location.
		}
	}
	throw new Error('Git was not found in a supported absolute location');
}

export function firstHumanDecisionAtFromReviews(
	reviews: readonly z.infer<typeof GitHubPullRequestReviewSchema>[],
	pullRequest: number,
): string | null {
	const decisionReviews = reviews.filter(review =>
		HUMAN_DECISION_REVIEW_STATES.has(review.state.toUpperCase()),
	);
	for (const review of decisionReviews) {
		if (review.user === null) {
			throw new Error(`decision review for PR #${pullRequest} has no identifiable author`);
		}
	}
	const humanDecisionReviews = decisionReviews.filter(review => review.user?.type === 'User');
	for (const review of humanDecisionReviews) {
		if (review.submitted_at === undefined || review.submitted_at === null) {
			throw new Error(`decision review for PR #${pullRequest} has no submission timestamp`);
		}
	}
	const firstDecisionAt = humanDecisionReviews
		.map(review => Date.parse(review.submitted_at ?? ''))
		.sort((left, right) => left - right)[0];
	return firstDecisionAt === undefined ? null : new Date(firstDecisionAt).toISOString();
}

export type GitHubEnvironmentDecisionEvidence = {
	runCreatedAt: string;
	runUpdatedAt: string;
	deployedAt: string | null;
	runAttempt: number;
	approvalStates: GitHubEnvironmentApprovalState[];
};

export function canUseEnvironmentDeploymentProxy(
	runAttempt: number,
	approvalStates: readonly GitHubEnvironmentApprovalState[],
): boolean {
	return runAttempt === 1 && !approvalStates.includes('rejected');
}

export function firstHumanDecisionEvidenceFromGitHub(
	reviews: readonly z.infer<typeof GitHubPullRequestReviewSchema>[],
	pullRequest: number,
	environmentDecisions: readonly GitHubEnvironmentDecisionEvidence[],
): {
	firstHumanDecisionAt: string | null;
	environmentDecisionTimestampUnknown: boolean;
} {
	const firstReviewAt = firstHumanDecisionAtFromReviews(reviews, pullRequest);
	const knownDecisionTimes = firstReviewAt === null ? [] : [Date.parse(firstReviewAt)];
	const unresolvedEnvironmentDecisions: GitHubEnvironmentDecisionEvidence[] = [];

	for (const decision of environmentDecisions) {
		const runCreatedAt = Date.parse(decision.runCreatedAt);
		const runUpdatedAt = Date.parse(decision.runUpdatedAt);
		if (
			!Number.isFinite(runCreatedAt) ||
			!Number.isFinite(runUpdatedAt) ||
			runUpdatedAt < runCreatedAt
		) {
			throw new Error(`invalid Environment workflow run interval for PR #${pullRequest}`);
		}
		if (
			!canUseEnvironmentDeploymentProxy(decision.runAttempt, decision.approvalStates) ||
			decision.deployedAt === null
		) {
			unresolvedEnvironmentDecisions.push(decision);
			continue;
		}
		const deployedAt = Date.parse(decision.deployedAt);
		if (!Number.isFinite(deployedAt) || deployedAt < runCreatedAt || deployedAt > runUpdatedAt) {
			unresolvedEnvironmentDecisions.push(decision);
			continue;
		}
		knownDecisionTimes.push(deployedAt);
	}

	knownDecisionTimes.sort((left, right) => left - right);
	const earliestKnownDecisionAt = knownDecisionTimes[0];
	if (
		unresolvedEnvironmentDecisions.some(
			decision =>
				earliestKnownDecisionAt === undefined ||
				Date.parse(decision.runCreatedAt) <= earliestKnownDecisionAt,
		)
	) {
		return {
			firstHumanDecisionAt: null,
			environmentDecisionTimestampUnknown: true,
		};
	}
	return {
		firstHumanDecisionAt:
			earliestKnownDecisionAt === undefined
				? null
				: new Date(earliestKnownDecisionAt).toISOString(),
		environmentDecisionTimestampUnknown: false,
	};
}

function runGitHubAPI(githubCliPath: string, args: string[]): unknown {
	return JSON.parse(
		execFileSync(githubCliPath, ['api', ...args], {
			encoding: 'utf8',
			maxBuffer: 8 * 1024 * 1024,
		}),
	) as unknown;
}

function fetchEnvironmentDecisionEvidence(
	repository: string,
	pullRequest: number,
	pullRequestCreatedAt: string,
	headBranch: string | undefined,
	githubCliPath: string,
): GitHubEnvironmentDecisionEvidence[] {
	const pullRequestCreatedAtMs = Date.parse(pullRequestCreatedAt);
	if (!Number.isFinite(pullRequestCreatedAtMs)) {
		throw new Error(`invalid creation time for PR #${pullRequest}`);
	}
	const branchQuery = headBranch === undefined ? '' : `&branch=${encodeURIComponent(headBranch)}`;
	const workflowRunPages = GitHubWorkflowRunPagesSchema.parse(
		runGitHubAPI(githubCliPath, [
			'--paginate',
			'--slurp',
			'repos/' +
				repository +
				'/actions/runs?event=pull_request_target' +
				branchQuery +
				'&per_page=100',
		]),
	);
	const workflowRuns = workflowRunPages.flatMap(page => page.workflow_runs);
	const reportedRunCount = workflowRunPages[0]?.total_count ?? 0;
	if (reportedRunCount > workflowRuns.length) {
		throw new Error(
			'GitHub returned ' +
				workflowRuns.length +
				' of ' +
				reportedRunCount +
				' workflow runs for PR #' +
				pullRequest +
				'; refusing incomplete Environment history',
		);
	}
	const runsForPullRequest = workflowRuns.filter(run => {
		if (run.event !== 'pull_request_target') return false;
		const governanceWorkflowPath = '.github/workflows/agent-governance.yaml';
		if (run.path !== governanceWorkflowPath && !run.path.startsWith(`${governanceWorkflowPath}@`)) {
			return false;
		}
		if (run.pull_requests && run.pull_requests.length > 0) {
			return run.pull_requests.some(candidate => candidate.number === pullRequest);
		}
		return (
			headBranch !== undefined &&
			run.head_branch === headBranch &&
			Date.parse(run.created_at) >= pullRequestCreatedAtMs
		);
	});
	const decisions: GitHubEnvironmentDecisionEvidence[] = [];
	for (const run of runsForPullRequest) {
		const approvals = GitHubEnvironmentApprovalPagesSchema.parse(
			runGitHubAPI(githubCliPath, [`repos/${repository}/actions/runs/${run.id}/approvals`]),
		);
		const environmentApprovals = approvals.filter(approval =>
			approval.environments.some(environment => environment.name === ENVIRONMENT_NAME),
		);
		if (!environmentApprovals.some(approval => approval.state !== 'pending')) {
			continue;
		}
		decisions.push({
			runCreatedAt: run.created_at,
			runUpdatedAt: run.updated_at,
			deployedAt: null,
			runAttempt: run.run_attempt,
			approvalStates: environmentApprovals.map(approval => approval.state),
		});
	}
	if (decisions.length === 0) return decisions;

	const issueEventPages = GitHubIssueEventPagesSchema.parse(
		runGitHubAPI(githubCliPath, [
			'--paginate',
			'--slurp',
			`repos/${repository}/issues/${pullRequest}/events?per_page=100`,
		]),
	);
	const deployedEvents = issueEventPages
		.flat()
		.filter(event => event.event === 'deployed')
		.filter(event => event.performed_via_github_app?.slug === 'github-actions')
		.map(event => Date.parse(event.created_at));
	return decisions.map(decision => {
		const runCreatedAt = Date.parse(decision.runCreatedAt);
		const runUpdatedAt = Date.parse(decision.runUpdatedAt);
		const deployedAt = canUseEnvironmentDeploymentProxy(
			decision.runAttempt,
			decision.approvalStates,
		)
			? deployedEvents
					.filter(eventAt => eventAt >= runCreatedAt && eventAt <= runUpdatedAt)
					.sort((left, right) => left - right)[0]
			: undefined;
		return {
			...decision,
			deployedAt: deployedAt === undefined ? null : new Date(deployedAt).toISOString(),
		};
	});
}

export function fetchCurrentGitHubPRStates(
	repositoryInput: string,
	records: readonly Pick<ShadowReviewRecord, 'pullRequest'>[],
	githubCliPath = resolveGitHubCLIPath(),
): ShadowReviewCurrentPRState[] {
	if (!isAbsolute(githubCliPath)) {
		throw new TypeError('GitHub CLI path must be absolute');
	}
	const repository = GitHubRepositorySchema.parse(repositoryInput);
	const pullRequests = new Map(records.map(record => [record.pullRequest, record.pullRequest]));
	return [...pullRequests.values()].map(pullRequest => {
		const endpoint = `repos/${repository}/pulls/${pullRequest}`;
		const metadata = GitHubPullRequestSchema.parse(
			JSON.parse(
				execFileSync(
					githubCliPath,
					[
						'api',
						'--jq',
						'{state, merged_at, created_at, head: {sha: .head.sha, ref: .head.ref}, base: {sha: .base.sha}, changed_files}',
						endpoint,
					],
					{ encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
				),
			),
		);
		const filePages = JSON.parse(
			execFileSync(
				githubCliPath,
				['api', '--paginate', '--slurp', `${endpoint}/files?per_page=100`],
				{ encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
			),
		);
		const files = GitHubPullRequestFilesSchema.parse(
			GitHubPullRequestFilePagesSchema.parse(filePages).flat(),
		);
		if (files.length !== metadata.changed_files) {
			throw new Error(
				`GitHub returned ${files.length} of ${metadata.changed_files} changed files for PR #${pullRequest}; refusing incomplete evidence`,
			);
		}
		const changedPaths = new Set<string>();
		for (const file of files) {
			changedPaths.add(file.filename);
			if (file.previous_filename) changedPaths.add(file.previous_filename);
		}
		const reviewPages = JSON.parse(
			execFileSync(
				githubCliPath,
				['api', '--paginate', '--slurp', `${endpoint}/reviews?per_page=100`],
				{ encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
			),
		);
		const reviews = GitHubPullRequestReviewPagesSchema.parse(reviewPages).flat();
		const environmentDecisionEvidence = fetchEnvironmentDecisionEvidence(
			repository,
			pullRequest,
			metadata.created_at,
			metadata.head.ref,
			githubCliPath,
		);
		const decisionEvidence = firstHumanDecisionEvidenceFromGitHub(
			reviews,
			pullRequest,
			environmentDecisionEvidence,
		);
		return {
			pullRequest,
			status: metadata.merged_at !== null ? 'merged' : metadata.state,
			createdAt: metadata.created_at,
			mergedAt: metadata.merged_at,
			...decisionEvidence,
			headSha: metadata.head.sha,
			baseSha: metadata.base.sha,
			changedPaths: [...changedPaths],
		};
	});
}

async function readWorkingTreeStatus(): Promise<'clean' | 'dirty'> {
	return new Promise((resolveStatus, reject) => {
		const gitStatus = spawn(
			resolveGitCLIPath(),
			['status', '--porcelain=v1', '--untracked-files=all', '-z'],
			{
				stdio: ['ignore', 'pipe', 'inherit'],
			},
		);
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
	const policy = parseAgentRiskPolicy(parse(Buffer.from(raw).toString('utf8')));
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

function readJsonFile(filePath: string): unknown {
	return JSON.parse(readFileSync(resolve(filePath), 'utf8'));
}

function readShadowReviewRecords(filePath: string): unknown[] {
	const records = readJsonFile(filePath);
	if (!Array.isArray(records)) {
		throw new TypeError('Shadow review records file must contain a JSON array');
	}
	return records;
}

type ShadowCheckOptions = {
	repository: string;
	head: string;
	records?: string;
	evaluationEvidence?: string;
};

type ShadowCheckCurrentState = {
	policy: AgentRiskPolicy;
	state: { policySha256: string };
};

type ShadowCheckDependencies = {
	fetchCurrentGitHubPRStates: typeof fetchCurrentGitHubPRStates;
	evaluationCatalogShaForRef: typeof evaluationCatalogShaForRef;
};

const DEFAULT_SHADOW_CHECK_DEPENDENCIES: ShadowCheckDependencies = {
	fetchCurrentGitHubPRStates,
	evaluationCatalogShaForRef,
};

type ShadowCheckPilotResult = {
	blockers: string[];
	report?: ReturnType<typeof buildShadowPilotReport>;
};

function getPilotAdmissionBlockers(
	isRevalidation: boolean,
	priorReport: ReturnType<typeof buildShadowPilotReport>,
): string[] {
	const blockers: string[] = [];
	if (!isRevalidation && !['ready', 'active'].includes(priorReport.pilot.status)) {
		blockers.push(`pilot is ${priorReport.pilot.status}`);
	}
	if (
		!isRevalidation &&
		priorReport.pilot.participatingPullRequests >= priorReport.pilot.maximumPullRequests
	) {
		blockers.push(`pilot already has ${priorReport.pilot.maximumPullRequests} PRs`);
	}
	return blockers;
}

function getPilotReportBlockers(report: ReturnType<typeof buildShadowPilotReport>): string[] {
	if (report.pilot.status === 'blocked') return report.pilot.blockers;
	if (report.pilot.status === 'paused') return report.pilot.pauseReasons;
	return [];
}

export function evaluatePilotShadowCheck(
	options: ShadowCheckOptions,
	record: ShadowReviewRecord,
	current: ShadowCheckCurrentState,
	dependencies: ShadowCheckDependencies = DEFAULT_SHADOW_CHECK_DEPENDENCIES,
): ShadowCheckPilotResult {
	if (record.phase !== 'pilot') return { blockers: [] };
	if (!options.records) {
		return { blockers: ['pilot checks require the current record ledger'] };
	}

	const evaluationEvidence = options.evaluationEvidence
		? readJsonFile(options.evaluationEvidence)
		: undefined;
	const priorRecords = readShadowReviewRecords(options.records);
	const update = upsertPilotRecord(priorRecords, record);
	const reportPRStates = dependencies.fetchCurrentGitHubPRStates(options.repository, [
		...priorRecords.map(parseShadowReviewRecord),
		...update.records,
	]);
	const currentCaseCatalogSha256 = dependencies.evaluationCatalogShaForRef(options.head);
	const priorReport = buildShadowPilotReport(
		current.policy,
		current.state.policySha256,
		priorRecords,
		evaluationEvidence,
		currentCaseCatalogSha256,
		reportPRStates,
	);
	const report = buildShadowPilotReport(
		current.policy,
		current.state.policySha256,
		update.records,
		evaluationEvidence,
		currentCaseCatalogSha256,
		reportPRStates,
	);
	return {
		blockers: [
			...update.blockers,
			...getPilotAdmissionBlockers(update.isRevalidation, priorReport),
			...getPilotReportBlockers(report),
		],
		report,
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
	.description('Check one prospective review against current refs, policy, and GitHub state')
	.requiredOption('--repository <owner/repo>', 'GitHub repository that owns the pull request')
	.requiredOption('--record <file>', 'Normalized shadow review record JSON file')
	.requiredOption('--base <ref>', 'Current PR base ref or commit')
	.option('--head <ref>', 'Current PR head ref or commit', 'HEAD')
	.option('--records <file>', 'Existing shadow/pilot records JSON file')
	.option('--evaluation-evidence <file>', 'Human-reviewed stable agent evaluation evidence JSON')
	.action(
		async (options: {
			repository: string;
			record: string;
			base: string;
			head: string;
			records?: string;
			evaluationEvidence?: string;
		}) => {
			const record = parseShadowReviewRecord(readJsonFile(options.record));
			const current = await currentState(options.base, options.head);
			const evaluation = evaluateShadowReview(record, {
				headSha: current.state.headSha,
				baseSha: current.state.baseSha,
				policy: current.policy,
				policySha256: current.state.policySha256,
				changedPaths: current.changedPaths,
			});
			const livePRStates = fetchCurrentGitHubPRStates(options.repository, [record]);
			const liveEvaluation = evaluateShadowReviewAgainstGitHubState(
				record,
				livePRStates[0],
				livePRStates.length !== 1,
				current.policy,
				current.state.policySha256,
			);
			const pilotResult = evaluatePilotShadowCheck(options, record, current);
			const blockers = [...evaluation.blockers, ...liveEvaluation.blockers];
			blockers.push(...pilotResult.blockers);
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
						pilot: pilotResult.report?.pilot,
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
	.description('Report shadow evidence using current GitHub PR state and enforce pilot bounds')
	.requiredOption('--repository <owner/repo>', 'GitHub repository that owns the pull requests')
	.requiredOption('--records <file>', 'JSON array of normalized shadow review records')
	.option('--head <ref>', 'Trusted ref that supplies the current agent policy', 'HEAD')
	.option('--evaluation-evidence <file>', 'Human-reviewed stable agent evaluation evidence JSON')
	.action(
		(options: {
			repository: string;
			records: string;
			head: string;
			evaluationEvidence?: string;
		}) => {
			const records = readShadowReviewRecords(options.records);
			const { raw } = readPolicyFromRef(options.head);
			const policy = parseAgentRiskPolicy(parse(Buffer.from(raw).toString('utf8')));
			const policySha256 = createHash('sha256').update(raw).digest('hex');
			const evaluationEvidence = options.evaluationEvidence
				? JSON.parse(readFileSync(resolve(options.evaluationEvidence), 'utf8'))
				: undefined;
			const currentPRStates = fetchCurrentGitHubPRStates(
				options.repository,
				records.map(parseShadowReviewRecord),
			);
			const report = buildShadowPilotReport(
				policy,
				policySha256,
				records,
				evaluationEvidence,
				evaluationCatalogShaForRef(options.head),
				currentPRStates,
			);
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			if (report.pilot.status === 'blocked' || report.pilot.status === 'paused') {
				process.exitCode = 1;
			}
		},
	);

if (
	process.argv[1] &&
	realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
	await program.parseAsync(process.argv);
}
