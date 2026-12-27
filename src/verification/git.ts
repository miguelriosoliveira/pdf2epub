import { execFileSync, spawnSync } from 'node:child_process';

const GIT_EXECUTABLE = '/usr/bin/git';

export function runGit(args: readonly string[]): string {
	return runGitBuffer(args).toString('utf8').trim();
}

export function runGitBuffer(args: readonly string[]): Buffer {
	return execFileSync(GIT_EXECUTABLE, [...args], {
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

export function gitRefExists(ref: string): boolean {
	const result = spawnSync(
		GIT_EXECUTABLE,
		['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
		{ stdio: 'ignore' },
	);
	return result.status === 0;
}
