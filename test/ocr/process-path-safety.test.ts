import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

	it('renders Tesseract crops with Poppler without invoking Python', async () => {
		mkdirSync('.cache', { recursive: true });
		const dir = mkdtempSync(join('.cache', 'pdf2epub-poppler-crop-'));
		const outputPath = join(dir, 'crop.png');
		const calls: Array<{ command: string; args: string[] }> = [];
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
			'base64',
		);

		try {
			const provider = new TesseractOcrProvider({
				platform: 'linux',
				runCommand: async (command, args) => {
					calls.push({ command, args });
					if (command !== 'pdftoppm') {
						throw new Error(`unexpected command: ${command}`);
					}
					const prefix = args.at(-1);
					if (!prefix) throw new Error('missing pdftoppm output prefix');
					mkdirSync(dirname(`${prefix}.png`), { recursive: true });
					writeFileSync(`${prefix}.png`, png);
					return '';
				},
			});

			await provider.renderPageImage({
				pdfPath: 'source.pdf',
				page: 3,
				outputPath,
				dpi: 300,
				crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
				trimWhitespace: true,
				cropPadding: false,
			});

			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({
				command: 'pdftoppm',
				args: expect.arrayContaining(['-f', '3', '-l', '3', '-singlefile']),
			});
			const output = readFileSync(outputPath);
			expect(output.subarray(0, 8)).toEqual(png.subarray(0, 8));
			expect(output.readUInt32BE(16)).toBe(25);
			expect(output.readUInt32BE(20)).toBe(25);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
