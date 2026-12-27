#!/usr/bin/env node
import { join } from 'node:path';
import { Command } from 'commander';
import { gitRefExists, runGit } from '../src/verification/git.ts';
import { runProductVerification } from '../src/verification/product.ts';

function defaultArtifactDir(): string {
	const sha = runGit(['rev-parse', '--short=12', 'HEAD']);
	const timestamp = new Date()
		.toISOString()
		.replaceAll(':', '-')
		.replace(/\.\d+Z$/, 'Z');
	return join('.cache', 'verify-pdf2epub', `${timestamp}-${sha}`);
}

function defaultBaseRef(): string {
	if (gitRefExists('refs/remotes/origin/main')) return 'origin/main';
	if (gitRefExists('refs/heads/main')) return 'main';
	return 'HEAD';
}

const program = new Command()
	.name('verify-pdf2epub')
	.description('Exercise deterministic pdf2epub scan, status, review and build flows')
	.option('--base <ref>', 'Git ref used for the merge-base evidence binding')
	.option('--keep-workspace', 'Keep the generated temporary workspace for debugging', false);

async function main(): Promise<void> {
	program.parse();
	const options = program.opts<{
		base?: string;
		keepWorkspace: boolean;
	}>();
	const evidence = await runProductVerification({
		artifactDir: defaultArtifactDir(),
		baseRef: options.base ?? defaultBaseRef(),
		...(options.keepWorkspace ? { keepWorkspace: true } : {}),
	});

	console.log(
		`[pdf2epub] Product verification passed ${evidence.steps.length} flow(s) at ${evidence.headSha}.`,
	);
	console.log(`[pdf2epub] Evidence: ${evidence.artifacts.evidence}`);
	console.log(`[pdf2epub] Run log: ${evidence.artifacts.runLog}`);
	console.log(`[pdf2epub] Review artifact: ${evidence.artifacts.reviewHtml}`);
	console.log(`[pdf2epub] EPUB: ${evidence.artifacts.epub}`);
	if (options.keepWorkspace) {
		console.log(`[pdf2epub] Debug workspace preserved at: ${evidence.workspace.path}`);
	}
}

try {
	await main();
} catch (error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`[pdf2epub] Product verification failed: ${message}`);
	process.exitCode = 1;
}
