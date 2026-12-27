import { execFileSync, spawnSync } from 'node:child_process';

const GIT_EXECUTABLE = '/usr/bin/git';
const GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@{}~^:+-]*$/;

function runGit(args: readonly string[]): string {
	return runGitBuffer(args).toString('utf8').trim();
}

function runGitBuffer(args: readonly string[]): Buffer {
	return execFileSync(GIT_EXECUTABLE, [...args], {
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

export function gitRefExists(ref: string): boolean {
	assertGitRef(ref);
	const result = spawnSync(
		GIT_EXECUTABLE,
		['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
		{ stdio: 'ignore' },
	);
	return result.status === 0;
}

function assertGitRef(ref: string): void {
	if (!GIT_REF_PATTERN.test(ref) || ref.includes('..')) {
		throw new Error(`Invalid Git ref: ${ref}`);
	}
}

export function getRepositoryRoot(): string {
	return runGit(['rev-parse', '--show-toplevel']);
}

export function getHeadSha(): string {
	return runGit(['rev-parse', 'HEAD']);
}

export function getShortHeadSha(): string {
	return runGit(['rev-parse', '--short=12', 'HEAD']);
}

export function getMergeBase(baseRef: string): string {
	assertGitRef(baseRef);
	return runGit(['merge-base', '--', baseRef, 'HEAD']);
}

export function getTrackedDiff(): Buffer {
	return runGitBuffer(['diff', '--binary', '--no-ext-diff', 'HEAD', '--']);
}

export function getUntrackedFiles(): string[] {
	return runGitBuffer(['ls-files', '--others', '--exclude-standard', '-z'])
		.toString('utf8')
		.split('\0')
		.filter(Boolean);
}
