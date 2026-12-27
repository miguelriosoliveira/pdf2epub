import { join } from 'node:path';
import { Command } from 'commander';
import { getShortHeadSha, gitRefExists } from './git.ts';
import { type ProductVerificationEvidence, runProductVerification } from './product.ts';

interface VerificationCliDependencies {
	getShortHeadSha: typeof getShortHeadSha;
	gitRefExists: typeof gitRefExists;
	log: (message: string) => void;
	logError: (message: string) => void;
	now: () => Date;
	runVerification: typeof runProductVerification;
	setExitCode: (code: number) => void;
}

function defaultArtifactDir(
	dependencies: Pick<VerificationCliDependencies, 'getShortHeadSha' | 'now'>,
): string {
	const sha = dependencies.getShortHeadSha();
	const timestamp = dependencies
		.now()
		.toISOString()
		.replaceAll(':', '-')
		.replace(/\.\d+Z$/, 'Z');
	return join('.cache', 'verify-pdf2epub', `${timestamp}-${sha}`);
}

export function defaultBaseRef(
	hasRef: Pick<VerificationCliDependencies, 'gitRefExists'>['gitRefExists'],
): string {
	if (hasRef('refs/remotes/origin/main')) return 'origin/main';
	if (hasRef('refs/heads/main')) return 'main';
	return 'HEAD';
}

export async function runVerificationCli(
	argv: readonly string[] = process.argv,
	overrides: Partial<VerificationCliDependencies> = {},
): Promise<void> {
	const dependencies: VerificationCliDependencies = {
		getShortHeadSha,
		gitRefExists,
		log: console.log,
		logError: console.error,
		now: () => new Date(),
		runVerification: runProductVerification,
		setExitCode: code => {
			process.exitCode = code;
		},
		...overrides,
	};
	const program = new Command()
		.name('verify-pdf2epub')
		.description('Exercise deterministic pdf2epub scan, status, review and build flows')
		.option('--keep-workspace', 'Keep the generated temporary workspace for debugging', false);

	try {
		program.parse([...argv], { from: 'node' });
		const options = program.opts<{ keepWorkspace: boolean }>();
		const evidence: ProductVerificationEvidence = await dependencies.runVerification({
			artifactDir: defaultArtifactDir(dependencies),
			baseRef: defaultBaseRef(dependencies.gitRefExists),
			...(options.keepWorkspace ? { keepWorkspace: true } : {}),
		});

		dependencies.log(
			`[pdf2epub] Product verification passed ${evidence.steps.length} flow(s) at ${evidence.headSha}.`,
		);
		dependencies.log(`[pdf2epub] Evidence: ${evidence.artifacts.evidence}`);
		dependencies.log(`[pdf2epub] Run log: ${evidence.artifacts.runLog}`);
		dependencies.log(`[pdf2epub] Review artifact: ${evidence.artifacts.reviewHtml}`);
		dependencies.log(`[pdf2epub] EPUB: ${evidence.artifacts.epub}`);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		dependencies.logError(`[pdf2epub] Product verification failed: ${message}`);
		dependencies.setExitCode(1);
	}
}
