import { expect, it, vi } from 'vitest';
import { VisionOcrProvider } from '../../src/ocr/vision-provider.ts';

const { runHelper } = vi.hoisted(() => ({
	runHelper: vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
}));

vi.mock('node:child_process', async () => {
	const { promisify } = await import('node:util');
	return {
		execFile: Object.assign(() => undefined, { [promisify.custom]: runHelper }),
	};
});

const blankPage = { page: 1, widthPx: 100, heightPx: 100, lines: [] };
const selection = { pdfPath: 'fixture.pdf', pages: [1, 2] };

it.each([
	{ pages: [], missing: '1, 2', stderr: 'Error on page 1: nilError\nError on page 2: nilError' },
	{ pages: [blankPage], missing: '2', stderr: 'Error on page 2: nilError' },
	{ pages: [blankPage], missing: '2', stderr: '' },
])('rejects a Vision batch missing pages $missing with the helper diagnostic', async row => {
	runHelper.mockImplementation(async (_file, [command]) => ({
		stdout: JSON.stringify({ totalPages: 2, pages: command === 'ocr' ? row.pages : [] }),
		stderr: command === 'ocr' ? row.stderr : '',
	}));
	const onPageProgress = vi.fn();
	const message = `Apple Vision OCR returned no result for page(s) ${row.missing}`;

	await expect(
		new VisionOcrProvider().recognizePages({ ...selection, onPageProgress }),
	).rejects.toThrow(row.stderr ? `${message}:\n${row.stderr}` : `${message}.`);
	expect(onPageProgress).not.toHaveBeenCalled();
});

it('accepts a returned page with no recognized text', async () => {
	runHelper.mockImplementation(async (_file, [command]) => ({
		stdout: JSON.stringify({ totalPages: 1, pages: command === 'ocr' ? [blankPage] : [] }),
		stderr: '',
	}));

	await expect(
		new VisionOcrProvider().recognizePages({ ...selection, pages: [1] }),
	).resolves.toEqual({ totalPages: 1, pages: [blankPage] });
});
