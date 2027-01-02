import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TesseractOcrProvider } from '../../src/ocr/tesseract-provider.ts';

const { createWorkerMock, terminateWorkerMock } = vi.hoisted(() => ({
	createWorkerMock: vi.fn(),
	terminateWorkerMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('tesseract.js', () => ({ createWorker: createWorkerMock }));

it('keeps downloaded traineddata in the system cache outside the checkout', async () => {
	let cachePathExistedBeforeWorker = false;
	createWorkerMock.mockImplementation(async (_language, _oem, options) => {
		expect(options?.cachePath).toBe(join(tmpdir(), 'pdf2epub-tesseract'));
		cachePathExistedBeforeWorker = existsSync(options.cachePath);
		return {
			recognize: vi.fn(),
			terminate: terminateWorkerMock,
		};
	});
	const provider = new TesseractOcrProvider({
		platform: 'linux',
		runCommand: async command => {
			if (command !== 'pdfinfo') throw new Error(`unexpected command: ${command}`);
			return 'Pages: 1\n';
		},
	});

	await provider.recognizePages({ pdfPath: 'fixture.pdf', pages: [], language: 'en' });

	expect(createWorkerMock).toHaveBeenCalledWith('eng', undefined, {
		cachePath: join(tmpdir(), 'pdf2epub-tesseract'),
	});
	expect(terminateWorkerMock).toHaveBeenCalledOnce();
	expect(cachePathExistedBeforeWorker).toBe(true);
});
