import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TesseractOcrProvider } from '../../src/ocr/tesseract-provider.ts';

const { createWorkerMock, terminateWorkerMock } = vi.hoisted(() => ({
	createWorkerMock: vi.fn(),
	terminateWorkerMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('tesseract.js', () => ({ createWorker: createWorkerMock }));

it('uses the default Tesseract.js cache unless a benchmark cache directory is supplied', async () => {
	const cachePath = mkdtempSync(join(tmpdir(), 'pdf2epub-tesseract-cache-'));
	const originalCachePath = process.env.PDF2EPUB_TESSERACT_CACHE_PATH;
	createWorkerMock.mockImplementation(async (_language, _oem, _options) => {
		return {
			recognize: vi.fn(),
			terminate: terminateWorkerMock,
		};
	});
	const provider = new TesseractOcrProvider({
		platform: 'linux',
		runCommand: async command => {
			if (command !== 'pdfinfo') throw new Error(`unexpected command: ${command}`);
			return 'Pages: 1\\n';
		},
	});

	try {
		delete process.env.PDF2EPUB_TESSERACT_CACHE_PATH;
		await provider.recognizePages({ pdfPath: 'fixture.pdf', pages: [], language: 'en' });
		expect(createWorkerMock).toHaveBeenNthCalledWith(1, 'eng');

		process.env.PDF2EPUB_TESSERACT_CACHE_PATH = cachePath;
		await provider.recognizePages({ pdfPath: 'fixture.pdf', pages: [], language: 'en' });
		expect(createWorkerMock).toHaveBeenNthCalledWith(2, 'eng', undefined, { cachePath });
		expect(terminateWorkerMock).toHaveBeenCalledTimes(2);
	} finally {
		if (originalCachePath === undefined) delete process.env.PDF2EPUB_TESSERACT_CACHE_PATH;
		else process.env.PDF2EPUB_TESSERACT_CACHE_PATH = originalCachePath;
		rmSync(cachePath, { recursive: true, force: true });
	}
});
