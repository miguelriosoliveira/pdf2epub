import { beforeEach, expect, it, vi } from 'vitest';
import { LocalOcrProcessError, runLocalOcr } from '../../src/ocr/local-runner.ts';
import { PDF_HELPER, prepareOcrModels } from '../../src/ocr/model-setup.ts';

vi.mock(import('../../src/ocr/local-runner.ts'), async importOriginal => ({
	...(await importOriginal()),
	runLocalOcr: vi.fn(),
}));

const run = vi.mocked(runLocalOcr);
const mineru = '/local/mineru-kit';
const glmPython = '/local/glm/python';
const verify = ['MinerU model check', mineru, ['models', 'verify', '--tier', 'standard']];
const checkGlm = ['GLM-OCR model check', glmPython, [PDF_HELPER, 'check-glm']];

beforeEach(() => {
	run.mockReset();
});

it('downloads missing weights before recognition and reuses the two caches on the next run', async () => {
	run
		.mockResolvedValueOnce('missing\n')
		.mockRejectedValueOnce(
			new LocalOcrProcessError('MinerU model check', 1, null, 'Missing weights', ''),
		)
		.mockResolvedValueOnce('MinerU downloaded')
		.mockResolvedValueOnce('MinerU cached')
		.mockResolvedValueOnce('')
		.mockResolvedValueOnce('ready\n')
		.mockResolvedValueOnce('MinerU cached');

	await prepareOcrModels(mineru, glmPython);
	await prepareOcrModels(mineru, glmPython);
	expect(run.mock.calls).toEqual([
		checkGlm,
		verify,
		[
			'MinerU model download',
			mineru,
			['models', 'download', '--tier', 'standard', '--source', 'huggingface'],
			{ showProgress: true, downloadModels: true },
		],
		verify,
		[
			'GLM-OCR model download',
			glmPython,
			[PDF_HELPER, 'download-glm'],
			{ showProgress: true, downloadModels: true },
		],
		checkGlm,
		verify,
	]);
});

it('surfaces a failed MinerU verification without treating a configuration error as missing weights', async () => {
	const failure = new LocalOcrProcessError(
		'MinerU model check',
		1,
		null,
		'',
		'Invalid configuration',
	);
	run.mockResolvedValueOnce('missing').mockRejectedValueOnce(failure);

	await expect(prepareOcrModels(mineru, glmPython)).rejects.toBe(failure);
	expect(run.mock.calls).toEqual([checkGlm, verify]);
});
