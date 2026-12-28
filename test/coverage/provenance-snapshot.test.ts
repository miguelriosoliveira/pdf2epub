import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { persistOcrProvenance } from '../../src/coverage/provenance.ts';
import { fingerprint } from '../../src/coverage/store.ts';
import { writePageFile } from '../../src/markdown/page-serializer.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

vi.mock(import('node:fs'), async importOriginal => {
	const fs = await importOriginal();
	return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

it.each(['snapshot', 'manifest'])(
	'retains the earlier selection when the %s rename fails during an incremental scan',
	async targetFile => {
		const bookDir = createTempDir();
		async function scan(selectedPages: number[]) {
			const documents = selectedPages.map(
				(page): PageDocument => ({
					frontmatter: {
						page,
						status: 'clean',
						confidence: 1,
						flaggedBlocks: 0,
						continuesFromPrev: false,
						continuesToNext: false,
					},
					blocks: [],
				}),
			);
			for (const document of documents) writePageFile(bookDir, document);
			return persistOcrProvenance({
				bookDir,
				pdfSha256: fingerprint('same source'),
				engine: 'mineru',
				configSha256: fingerprint('same settings'),
				selectedPages,
				documents,
				provenance: selectedPages.map(page => ({ page, blocks: [], printedLabel: `A-${page}` })),
				preserveExistingPages: true,
			});
		}

		await scan([1, 2]);
		const coverage = join(bookDir, 'coverage');
		const previousManifest = readFileSync(join(coverage, 'manifest.json'));
		const previousPages = readFileSync(join(coverage, 'pages.json'));
		const targets =
			targetFile === 'snapshot' ? ['pages.json', 'pages-alt.json'] : ['manifest.json'];
		const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
		vi.mocked(renameSync).mockImplementation((source, target) => {
			if (targets.some(name => target === join(coverage, name))) throw new Error('disk full');
			fs.renameSync(source, target);
		});
		try {
			await expect(scan([3])).rejects.toThrow('disk full');
		} finally {
			vi.mocked(renameSync).mockReset();
		}
		expect(readFileSync(join(coverage, 'manifest.json'))).toEqual(previousManifest);
		expect(readFileSync(join(coverage, 'pages.json'))).toEqual(previousPages);
		const retried = await scan([3]);
		expect(retried.pages.map(page => page.printedLabel)).toEqual(['A-1', 'A-2', 'A-3']);
		const next = await scan([4]);
		expect(next.pages.map(page => page.printedLabel)).toEqual(['A-1', 'A-2', 'A-3', 'A-4']);
	},
);
