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
});
