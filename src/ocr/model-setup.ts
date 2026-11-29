import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { LocalOcrProcessError, runLocalOcr } from './local-runner.ts';

export const PDF_HELPER = fileURLToPath(new URL('../../scripts/pdf-ocr.py', import.meta.url));
const modelStatusSchema = z.enum(['ready', 'missing']);
const download = { showProgress: true, downloadModels: true };

export async function prepareOcrModels(mineru: string, glmPython: string): Promise<void> {
	const glmStatus = modelStatusSchema.parse(
		(await runLocalOcr('GLM-OCR model check', glmPython, [PDF_HELPER, 'check-glm'])).trim(),
	);
	const verifyMineru = ['models', 'verify', '--tier', 'standard'];
	try {
		await runLocalOcr('MinerU model check', mineru, verifyMineru);
	} catch (error) {
		// MinerU 4.2 reports missing model files on stdout with exit code 1.
		if (!(error instanceof LocalOcrProcessError && error.exitCode === 1 && error.stdout.trim())) {
			throw error;
		}
		console.log(
			'[pdf2epub] Downloading missing MinerU Standard models. This is a first-run setup step.',
		);
		await runLocalOcr(
			'MinerU model download',
			mineru,
			['models', 'download', '--tier', 'standard', '--source', 'huggingface'],
			download,
		);
		await runLocalOcr('MinerU model check', mineru, verifyMineru);
	}

	if (glmStatus === 'missing') {
		console.log('[pdf2epub] Downloading GLM-OCR. This is a first-run setup step.');
		await runLocalOcr('GLM-OCR model download', glmPython, [PDF_HELPER, 'download-glm'], download);
	}
}
