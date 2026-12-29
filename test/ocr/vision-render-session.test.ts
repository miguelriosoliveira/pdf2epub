import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VisionRenderSession } from '../../src/ocr/vision-render-session.ts';
import { createTempDir } from '../support/temporary-directory.ts';

function makeWorker(dir: string): string {
	const path = join(dir, 'renderer.mjs');
	writeFileSync(
		path,
		`#!${process.execPath}
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.page === 99) process.exit(0);
  if (request.page === 98) { console.log('invalid'); continue; }
  if (request.page === 97) { console.log(JSON.stringify({ error: 'bad crop' })); continue; }
  await new Promise(resolve => setTimeout(resolve, 5));
  console.log('{}');
}
`,
		{ mode: 0o755 },
	);
	return path;
}

describe('Vision render session process', () => {
	it('reports a renderer that cannot start and still closes', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'source.pdf');
		const session = new VisionRenderSession(join(dir, 'missing-executable'), pdfPath);
		await expect(
			session.renderPageImage({ pdfPath, page: 1, outputPath: join(dir, 'x.png') }),
		).rejects.toThrow();
		await session.close();
	});

	it('serializes concurrent requests, permits a local error, and waits for work on close', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'source.pdf');
		const session = new VisionRenderSession(makeWorker(dir), pdfPath);
		const request = (page: number) => ({ pdfPath, page, outputPath: join(dir, `${page}.png`) });
		const first = session.renderPageImage(request(1));
		const invalid = session.renderPageImage(request(97));
		const last = session.renderPageImage(request(2));
		const closed = session.close();
		await expect(first).resolves.toBe(request(1).outputPath);
		await expect(invalid).rejects.toThrow('bad crop');
		await expect(last).resolves.toBe(request(2).outputPath);
		await closed;
		await expect(session.renderPageImage(request(3))).rejects.toThrow('closed');
	});

	it('rejects a pending request when the renderer exits while closing', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'source.pdf');
		const session = new VisionRenderSession(makeWorker(dir), pdfPath);
		const request = session.renderPageImage({ pdfPath, page: 99, outputPath: join(dir, 'x.png') });
		const closed = session.close();
		await expect(request).rejects.toThrow('exited');
		await closed;
	});

	it('rejects malformed worker responses and refuses later work', async () => {
		const dir = createTempDir();
		const pdfPath = join(dir, 'source.pdf');
		const session = new VisionRenderSession(makeWorker(dir), pdfPath);
		try {
			await expect(
				session.renderPageImage({ pdfPath, page: 98, outputPath: join(dir, 'x.png') }),
			).rejects.toThrow();
			await expect(
				session.renderPageImage({ pdfPath, page: 1, outputPath: join(dir, 'y.png') }),
			).rejects.toThrow();
		} finally {
			await session.close();
		}
	});
});
