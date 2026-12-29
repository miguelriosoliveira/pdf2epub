import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { RenderPageImageOptions, RenderSession } from '../ocr/provider.ts';
import type { NormalizedBBox } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { isValidMeasuredBBox } from './provenance.ts';
import {
	type FallbackHandoffRequest,
	type FallbackReplacement,
	type ImageFallbackHandler,
	SystemicRecoveryError,
} from './recovery.ts';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export type SourceImageFallbackOptions = {
	bookDir: string;
	sourcePdf: string;
	dpi?: number;
	useRenderSession?: boolean;
	provider: {
		renderPageImage(options: RenderPageImageOptions): Promise<string>;
		openRenderSession?(pdfPath: string): Promise<RenderSession>;
	};
};

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
	if (bytes.byteLength < 33) {
		throw new Error('Rendered source crop is not a complete PNG.');
	}
	for (let index = 0; index < PNG_SIGNATURE.length; index++) {
		if (bytes[index] !== PNG_SIGNATURE[index]) {
			throw new Error('Rendered source crop is not a valid PNG.');
		}
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16);
	const height = view.getUint32(20);
	const ihdr = String.fromCodePoint(...bytes.slice(12, 16));
	const expectedIhdrLength = view.getUint32(8);
	let hasIend = false;
	let hasImageData = false;
	for (let offset = 8; offset + 12 <= bytes.byteLength; ) {
		const length = view.getUint32(offset);
		const nextOffset = offset + 12 + length;
		if (nextOffset > bytes.byteLength) {
			throw new Error('Rendered source crop contains a truncated PNG chunk.');
		}
		const type = String.fromCodePoint(...bytes.slice(offset + 4, offset + 8));
		if (type === 'IDAT' && length > 0) hasImageData = true;
		if (type === 'IEND' && length === 0) hasIend = true;
		offset = nextOffset;
	}

	if (
		ihdr !== 'IHDR' ||
		expectedIhdrLength !== 13 ||
		width <= 0 ||
		height <= 0 ||
		!hasImageData ||
		!hasIend
	) {
		throw new Error('Rendered source crop has invalid PNG metadata.');
	}
	return { width, height };
}

function reserveFigurePath(
	figuresDir: string,
	page: number,
): { outputPath: string; lockPath: string } {
	mkdirSync(figuresDir, { recursive: true });
	const prefix = `page-${String(page).padStart(4, '0')}-figure-`;
	for (let index = 1; ; index++) {
		const outputPath = join(figuresDir, `${prefix}${index}.png`);
		const lockPath = `${outputPath}.lock`;
		if (existsSync(outputPath)) continue;
		try {
			writeFileSync(lockPath, '', { flag: 'wx' });
			if (existsSync(outputPath)) {
				rmSync(lockPath, { force: true });
				continue;
			}
			return { outputPath, lockPath };
		} catch (error) {
			const code =
				typeof error === 'object' && error !== null && 'code' in error
					? String(error.code)
					: undefined;
			if (code !== 'EEXIST') throw error;
		}
	}
}

function classifyRenderError(error: unknown, sourcePdf: string, page: number): Error {
	if (error instanceof SystemicRecoveryError) {
		return new SystemicRecoveryError(
			error.code,
			`${error.message} (source page ${page})`,
			error.originalCode,
		);
	}
	const code =
		typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
	if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'EROFS') {
		return new SystemicRecoveryError(
			'EXHAUSTED_STORAGE',
			`Could not persist source crop for page ${page}: storage is exhausted.`,
			code,
		);
	}
	if (code === 'EACCES' || code === 'EPERM') {
		return new SystemicRecoveryError(
			'PERMISSION_DENIED',
			`Could not persist source crop for page ${page}: permission denied.`,
			code,
		);
	}
	if (code === 'EIO') {
		return new SystemicRecoveryError(
			'IO_ERROR',
			`Could not persist source crop for page ${page}: storage I/O failed.`,
			code,
		);
	}
	return new Error(
		`Could not render source crop for ${sourcePdf}, page ${page}: ${
			error instanceof Error ? error.message : String(error)
		}`,
	);
}

function renderCropBounds(request: FallbackHandoffRequest): NormalizedBBox {
	if (!isValidMeasuredBBox(request.bbox)) {
		throw new Error(`Fallback region ${request.regionId} has invalid measured bounds.`);
	}
	return { ...request.bbox };
}

export class SourceImageFallbackHandler implements ImageFallbackHandler {
	private readonly options: SourceImageFallbackOptions;
	private session: Promise<RenderSession> | undefined;
	private closePromise: Promise<void> | undefined;

	constructor(options: SourceImageFallbackOptions) {
		this.options = options;
	}

	close(): Promise<void> {
		this.closePromise ??= this.closeSession();
		return this.closePromise;
	}

	private async closeSession(): Promise<void> {
		if (!this.session) return;
		let session: RenderSession;
		try {
			session = await this.session;
		} catch {
			return;
		}
		await session.close();
	}

	private async renderer(): Promise<Pick<RenderSession, 'renderPageImage'>> {
		if (this.closePromise) throw new Error('Source image fallback is closed');
		const open = this.options.provider.openRenderSession;
		if (!this.options.useRenderSession || !open) return this.options.provider;
		this.session ??= open.call(this.options.provider, this.options.sourcePdf);
		return this.session;
	}

	async requestFallback(request: FallbackHandoffRequest): Promise<FallbackReplacement | null> {
		if (!Number.isInteger(request.page) || request.page < 1) {
			throw new Error(`Fallback request has invalid source page ${request.page}.`);
		}
		if (!existsSync(this.options.sourcePdf)) {
			throw new SystemicRecoveryError(
				'MISSING_INPUT',
				`Source PDF is unavailable for fallback on page ${request.page}: ${this.options.sourcePdf}`,
			);
		}

		let outputPath: string | undefined;
		let lockPath: string | undefined;
		try {
			const figuresDir = resolveWorkspacePath(this.options.bookDir, 'pages', 'figures');
			({ outputPath, lockPath } = reserveFigurePath(figuresDir, request.page));
			const filename = basename(outputPath);
			const relativePath = `figures/${filename}`;
			const crop = renderCropBounds(request);
			const renderer = await this.renderer();
			const renderedPath = await renderer.renderPageImage({
				pdfPath: this.options.sourcePdf,
				page: request.page,
				outputPath,
				dpi: this.options.dpi ?? 300,
				crop,
				cropPadding: false,
			});
			if (renderedPath !== outputPath && existsSync(renderedPath)) {
				writeFileSync(outputPath, readFileSync(renderedPath));
			}
			const bytes = readFileSync(outputPath);
			const dimensions = readPngDimensions(bytes);
			return {
				bbox: crop,
				alt: `Source image fallback for ${request.kind} on page ${request.page}`,
				asset: {
					src: relativePath,
					present: true,
					bytes: new Uint8Array(bytes),
					width: dimensions.width,
					height: dimensions.height,
				},
			};
		} catch (error) {
			if (outputPath) rmSync(outputPath, { force: true });
			if (!existsSync(this.options.sourcePdf)) {
				throw new SystemicRecoveryError(
					'MISSING_INPUT',
					`Source PDF disappeared while rendering fallback on page ${request.page}: ${this.options.sourcePdf}`,
				);
			}
			throw classifyRenderError(error, this.options.sourcePdf, request.page);
		} finally {
			if (lockPath) rmSync(lockPath, { force: true });
		}
	}
}
