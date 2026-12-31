import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function readRepositoryFile(path: string): string {
	return readFileSync(resolve(repositoryRoot, path), 'utf8');
}

describe('agent implementation workflow', () => {
	it.each([
		'AGENTS.md',
		'.agents/skills/refine-user-story/SKILL.md',
		'.agents/skills/verify-pdf2epub/SKILL.md',
	])('links %s to the shared workflow', path => {
		expect(readRepositoryFile(path)).toContain('docs/agent-implementation-workflow.md');
	});

	it('keeps the shared workflow as the source for implementation steps and evidence', () => {
		const workflow = readRepositoryFile('docs/agent-implementation-workflow.md');

		for (const section of [
			'Ground the task',
			'Specify the destination',
			'Shape vertical slices',
			'Implement with TDD',
			'Verify and record delivery',
		]) {
			expect(workflow).toContain(`## ${section}`);
		}
		expect(workflow).toContain('"version": 2');
		expect(workflow).toContain('observed repeated failure');
	});

	it('documents independent review and pre-push quality gates in the shared workflow', () => {
		const workflow = readRepositoryFile('docs/agent-implementation-workflow.md');
		const normalizedWorkflow = workflow.replace(/\s+/gu, ' ').toLowerCase();
		const agents = readRepositoryFile('AGENTS.md');

		expect(workflow).toContain('## Independent review and pre-push quality gate');
		expect(workflow).toContain('reviewer separate from the implementer');
		expect(workflow).toContain('regression test');
		expect(workflow).toContain('RED');
		expect(workflow).toContain('GREEN');
		expect(workflow).toContain('first\ncoherent slice is ready');
		expect(normalizedWorkflow).toContain(
			'before the first push for a pr that will be opened ready for review',
		);
		expect(normalizedWorkflow).toContain('before the push that marks a draft pr ready for review');
		expect(normalizedWorkflow).toContain('before every later push with implementation changes');
		expect(normalizedWorkflow).toContain(
			'run `pnpm test:cov` and then the project-local `pnpm sonar:scan`',
		);
		expect(normalizedWorkflow).toContain('early draft push');
		expect(normalizedWorkflow).toContain('maximum of five review/fix rounds');
		expect(normalizedWorkflow).toContain(
			'each round reviews the net diff, fixes every actionable finding, and reruns the canonical checks',
		);
		expect(normalizedWorkflow).toContain(
			'when the checks pass or only findings that require a user decision remain',
		);
		expect(normalizedWorkflow).toContain('or only findings that require a user decision remain');
		expect(normalizedWorkflow).toContain(
			'if the checks still fail or actionable findings remain after round five, stop without starting another round',
		);
		expect(normalizedWorkflow).toContain(
			'keep the pr unready, record the remaining findings and check results in its description, and request a user decision',
		);
		expect(normalizedWorkflow).toContain(
			'do not call a change ready while actionable findings remain',
		);
		expect(workflow).toContain('sonar.pullrequest.key');
		expect(workflow).toContain('SONAR_SCANNER_JSON_PARAMS');
		expect(workflow).toContain('coderabbit review');
		expect(workflow).toContain('@coderabbitai review');
		expect(workflow).toContain('quota');
		expect(normalizedWorkflow).toContain(
			'in the current setup, the cli and pr-comment routes have separate short quotas',
		);
		expect(normalizedWorkflow).toContain('choose one route—the cli or the pr comment');
		expect(normalizedWorkflow).toContain(
			'complete this review before asking a maintainer to approve a protected environment',
		);
		expect(normalizedWorkflow).toContain(
			'wait once for the reported retry interval and then make one review attempt',
		);
		expect(normalizedWorkflow).toContain(
			'do not retry in a loop or use paid credits without explicit authorization',
		);
		expect(normalizedWorkflow).toContain(
			'keep the pr in draft and ask a maintainer whether to proceed without a coderabbit review',
		);
		expect(agents).toContain(
			'docs/agent-implementation-workflow.md#independent-review-and-pre-push-quality-gate',
		);
		expect(agents).not.toContain('## Pull request review loop');
	});

	it('keeps implementation lessons contextual until an evidence-based review promotes them', () => {
		const learning = readRepositoryFile('docs/agent-learning.md');
		const normalizedLearning = learning.replace(/[`*_]/gu, '').replace(/\s+/gu, ' ').toLowerCase();

		for (const requirement of [
			'context',
			'decision:',
			'rationale:',
			'supporting evidence',
			'scope',
			'status',
			'independent recurring evidence',
			'demonstrated structural constraint',
			'counterexamples',
			'explicitly review',
			'retained, updated, promoted, or superseded',
		]) {
			expect(normalizedLearning).toContain(requirement);
		}
		expect(learning).toContain('PR #83');
		expect(normalizedLearning).toContain('contextual');
		expect(normalizedLearning).toContain('not-promoted');
	});

	it('provides a concise PR template for review without session history', () => {
		const template = readRepositoryFile('.github/PULL_REQUEST_TEMPLATE.md');
		const normalizedTemplate = template.replace(/\s+/gu, ' ').toLowerCase();
		const workflow = readRepositoryFile('docs/agent-implementation-workflow.md');

		for (const section of [
			'one coherent change',
			'goal',
			'changes',
			'verification',
			'unresolved risks or decisions',
			'stack and dependencies',
			'why it could not be split',
			'how to review',
		]) {
			expect(normalizedTemplate).toContain(section);
		}
		expect(normalizedTemplate).toContain('keep this description concise');
		expect(normalizedTemplate).toContain('link detailed evidence');
		expect(workflow).toContain('[`agent-learning.md`]');
		expect(workflow).toContain('.github/PULL_REQUEST_TEMPLATE.md');
	});
});
