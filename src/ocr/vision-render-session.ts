import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { formatBBox } from '../types/domain.ts';
import type { RenderPageImageOptions, RenderSession } from './provider.ts';

/** One local renderer for one recovery pass. Requests are processed in order. */
export class VisionRenderSession implements RenderSession {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pdfPath: string;
	private readonly exited: Promise<void>;
	private tail: Promise<unknown> = Promise.resolve();
	private failure: Error | undefined;
	private pending: { resolve: () => void; reject: (error: Error) => void } | undefined;
	private closing = false;
	private closePromise: Promise<void> | undefined;
	private stderr = '';

	constructor(binary: string, pdfPath: string) {
		this.pdfPath = resolve(pdfPath);
		this.child = spawn(binary, ['render-session', '--pdf', this.pdfPath]);
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-4096);
		});
		this.child.on('error', error => this.fail(error));
		this.child.stdin.on('error', error => this.fail(error));
		this.child.stdout.on('error', error => this.fail(error));
		createInterface({ input: this.child.stdout }).on('line', line => this.receive(line));
		this.exited = new Promise(done => {
			this.child.on('close', (code, signal) => {
				if (this.pending || !this.closing || code !== 0) {
					this.fail(new Error(`Vision render session exited (${code ?? signal}): ${this.stderr}`));
				}
				done();
			});
		});
	}

	renderPageImage(options: RenderPageImageOptions): Promise<string> {
		if (this.closing) return Promise.reject(new Error('Vision render session is closed'));
		const result = this.tail.then(() => this.render(options));
		this.tail = result.catch(() => undefined);
		return result;
	}

	private async render(options: RenderPageImageOptions): Promise<string> {
		if (this.failure) throw this.failure;
		if (resolve(options.pdfPath) !== this.pdfPath)
			throw new Error('Vision render session PDF mismatch');
		const outputPath = resolve(options.outputPath);
		const request = {
			page: options.page,
			dpi: options.dpi ?? 200,
			outputPath,
			...(options.crop ? { crop: formatBBox(options.crop) } : {}),
			cropPadding: options.cropPadding !== false,
			trimWhitespace: options.trimWhitespace === true,
		};
		await new Promise<void>((resolveRequest, reject) => {
			this.pending = { resolve: resolveRequest, reject };
			this.child.stdin.write(`${JSON.stringify(request)}\n`, error => {
				if (error) this.fail(error);
			});
		});
		return outputPath;
	}

	private receive(line: string): void {
		const pending = this.pending;
		if (!pending) {
			this.fail(new Error('Unexpected Vision render session response'));
			return;
		}
		this.pending = undefined;
		try {
			const response: unknown = JSON.parse(line);
			if (typeof response !== 'object' || response === null || Array.isArray(response)) {
				throw new Error('Invalid Vision render session response');
			}
			const error = 'error' in response ? response.error : undefined;
			if (error !== undefined && typeof error !== 'string') {
				throw new Error('Invalid Vision render session response');
			}
			if (error) pending.reject(new Error(error));
			else pending.resolve();
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			pending.reject(failure);
			this.fail(failure);
		}
	}

	private fail(error: Error): void {
		this.failure ??= error;
		this.pending?.reject(this.failure);
		this.pending = undefined;
	}

	close(): Promise<void> {
		this.closePromise ??= this.finish();
		return this.closePromise;
	}

	private async finish(): Promise<void> {
		this.closing = true;
		await this.tail;
		this.child.stdin.end();
		await this.exited;
	}
}
