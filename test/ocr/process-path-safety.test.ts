import { describe, expect, it } from 'vitest';
import { runLocalOcr } from '../../src/ocr/local-runner.ts';
import { MineruOcrProvider } from '../../src/ocr/mineru-provider.ts';
import { TesseractOcrProvider } from '../../src/ocr/tesseract-provider.ts';

describe('OCR process and path safety', () => {
	it('runs allowlisted arguments without a shell', async () => {
		await expect(runLocalOcr('Node version', process.execPath, ['--version'])).resolves.toMatch(
			/^v\d+\.\d+\.\d+/,
		);
	});

	it('rejects shell metacharacters and control bytes before process launch', async () => {
		await expect(
			runLocalOcr('invalid command', process.execPath, ['--version;id']),
		).rejects.toThrow('unsupported characters');
		await expect(runLocalOcr('invalid command', process.execPath, ['bad\0value'])).rejects.toThrow(
			'unsupported characters',
		);
	});

	it('preserves whitespace in POSIX process arguments', async () => {
		await expect(
			runLocalOcr('POSIX filename', '/usr/bin/printf', ['book\nname.pdf']),
		).resolves.toBe('book\nname.pdf');
	});

	it('rejects unrepresentable MinerU output paths before invoking OCR', async () => {
		await expect(
			new MineruOcrProvider().renderPageImage({
				pdfPath: 'source.pdf',
				page: 1,
				outputPath: 'bad\0output.png',
			}),
		).rejects.toThrow('NUL byte');
	});

	it.runIf(process.platform !== 'darwin')(
		'rejects unrepresentable Tesseract output paths before invoking pdftoppm',
		async () => {
			await expect(
				new TesseractOcrProvider().renderPageImage({
					pdfPath: 'source.pdf',
					page: 1,
					outputPath: 'bad\0output.png',
				}),
			).rejects.toThrow('NUL byte');
		},
	);
});
