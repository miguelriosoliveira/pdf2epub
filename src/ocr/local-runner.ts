import { spawn } from 'node:child_process';

const LOCAL_MODEL_ENV = {
	MINERU_MODEL_SOURCE: 'local',
	MINERU_TELEMETRY_DISABLED: '1',
	MINERU_MODEL_VLM_SERVER_URL: '',
	MINERU_LLM_AIDED_FEATURES_TITLE_LEVELING: 'false',
	MINERU_LLM_AIDED_FEATURES_CROSS_PAGE_TABLE_CELL_MERGE: 'false',
	HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
	HF_HUB_DISABLE_TELEMETRY: '1',
	PYTHONUNBUFFERED: '1',
};

const OFFLINE_ENV = {
	HF_HUB_OFFLINE: '1',
	TRANSFORMERS_OFFLINE: '1',
};

function processArgument(value: string, label: string): string {
	if (!/^[\p{L}\p{N}\p{M}_./:@%+=,~\s-]+$/u.test(value)) {
		throw new Error(
			`${label} contains unsupported characters; use a direct alphanumeric path or option`,
		);
	}
	return value;
}

export class LocalOcrProcessError extends Error {
	readonly exitCode: number | null;
	readonly stdout: string;

	constructor(
		label: string,
		exitCode: number | null,
		signal: NodeJS.Signals | null,
		stdout: string,
		stderr: string,
	) {
		super(
			`${label} failed (${signal ?? exitCode}). See the README for local OCR setup.\n${stderr.trim() || stdout.trim()}`,
		);
		this.exitCode = exitCode;
		this.stdout = stdout;
	}
}

export function runLocalOcr(
	label: string,
	executable: string,
	args: string[],
	options: { showProgress?: boolean; downloadModels?: boolean } = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		const safeExecutable = processArgument(executable, 'Executable');
		const safeArgs = args.map((argument, index) =>
			processArgument(argument, `Argument ${index + 1}`),
		);
		const child = spawn(safeExecutable, safeArgs, {
			shell: false,
			env: {
				...process.env,
				...LOCAL_MODEL_ENV,
				...(options.downloadModels ? {} : OFFLINE_ENV),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let output = '';
		let diagnostics = '';
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			output = (output + chunk).slice(-8000);
			if (options.showProgress) process.stderr.write(chunk);
		});
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			diagnostics = (diagnostics + chunk).slice(-8000);
			if (options.showProgress) process.stderr.write(chunk);
		});
		child.once('error', error =>
			reject(
				new Error(
					`Could not start ${label} (${safeExecutable}). See the README for local OCR setup.`,
					{
						cause: error,
					},
				),
			),
		);
		child.once('close', (code, signal) => {
			if (code === 0) {
				resolve(output);
			} else {
				reject(new LocalOcrProcessError(label, code, signal, output, diagnostics));
			}
		});
	});
}
