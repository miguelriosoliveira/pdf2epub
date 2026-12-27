import { execFileSync } from 'node:child_process';

const GIT_EXECUTABLE = '/usr/bin/git';

export function runGit(args: readonly string[]): string {
	return execFileSync(GIT_EXECUTABLE, [...args], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}
