import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	type CoverageDisposition,
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	CoveragePageSchema,
	type CoverageRegion,
} from '../../src/coverage/model.ts';
import {
	fingerprint,
	fingerprintPdf,
	initializeCoverage,
	manifestFingerprint,
	readCoverageManifest,
	readCoveragePage,
	writeCoveragePage,
	writeCoveragePages,
} from '../../src/coverage/store.ts';
import { createTempDir } from '../support/temporary-directory.ts';

vi.mock(import('node:fs'), async importOriginal => {
	const fs = await importOriginal();
	return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const manifest: CoverageManifest = {
	version: 1,
	pdfSha256: fingerprint('original PDF'),
	selectedPages: [2, 3, 4],
	engine: 'mineru',
	engineVersion: '1.0',
	configSha256: fingerprint('technical/en'),
	verifierVersion: '1.1',
};
const content = new Map([
	[2, fingerprint('  if (x =')],
	[3, fingerprint('= 1)')],
	[4, fingerprint('')],
]);
const bbox = { x: 0.1, y: 0.8, width: 0.8, height: 0.2 };
const region: CoverageRegion = {
	id: 'listing',
	bbox,
	order: 0,
	kind: 'code',
	relationships: [{ page: 3, regionId: 'continued', relation: 'continues-to' }],
	outputs: [
		{
			location: 'chapter.xhtml#code',
			sourceRange: { start: 0, end: 9 },
			outputRange: { start: 0, end: 9 },
		},
	],
	observations: [{ source: 'mineru', version: '1.0', text: '  if (x =', bbox }],
	recovery: [
		{
			strategy: 'wider crop',
			checkpoint: 'extraction',
			reason: 'possible clipping',
			observations: [{ source: 'glm-ocr', version: '2', text: '  if (x =', bbox }],
			outcome: 'consistent',
			nextAction: 'check join',
		},
	],
	disposition: { state: 'verified', evidence: 'both halves accounted for' },
};
const record: CoveragePage = {
	version: 1,
	manifestSha256: manifestFingerprint(manifest),
	page: 2,
	printedLabel: 'i',
	checkpoint: 'packaging',
	contributors: [
		{ page: 2, contentSha256: fingerprint('  if (x =') },
		{ page: 3, contentSha256: fingerprint('= 1)') },
	],
	regions: [region],
	outputFindings: [],
};

const page3: CoveragePage = {
	...record,
	page: 3,
	contributors: [{ page: 3, contentSha256: fingerprint('= 1)') }],
	regions: [],
};
const page4: CoveragePage = {
	...record,
	page: 4,
	contributors: [{ page: 4, contentSha256: fingerprint('') }],
	regions: [],
};
const updated = { ...record, printedLabel: 'ii' };

function workspace(): string {
	const dir = createTempDir();
	initializeCoverage(dir, manifest);
	writeCoveragePage(dir, manifest, record);
	return dir;
}

describe('coverage evidence', () => {
	it('validates a batch before writing any page and round-trips the records', () => {
		const dir = workspace();
		expect(() =>
			writeCoveragePages(dir, manifest, [
				page3,
				{ ...page4, page: 9, contributors: [{ page: 9, contentSha256: fingerprint('') }] },
			]),
		).toThrow(/unselected page/);
		expect(readCoveragePage(dir, manifest, 3, content)).toEqual({
			status: 'unverified',
			reason: 'missing',
		});

		writeCoveragePages(dir, manifest, [page3, page4]);
		expect(readCoveragePage(dir, manifest, 3, content)).toEqual({ status: 'current', data: page3 });
		expect(readCoveragePage(dir, manifest, 4, content)).toEqual({ status: 'current', data: page4 });
	});

	it('atomically writes a complete snapshot before switching the manifest to the new format', () => {
		const dir = workspace();
		const coverage = join(dir, 'coverage');
		expect(readdirSync(coverage).sort()).toEqual(['manifest.json', 'page-0002.json']);
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: record,
		});

		vi.mocked(renameSync).mockClear();
		writeCoveragePages(dir, manifest, [updated, page3, page4]);
		expect(vi.mocked(renameSync).mock.calls.map(([, target]) => target)).toEqual([
			join(coverage, 'pages.json'),
			join(coverage, 'manifest.json'),
		]);
		const stored: unknown = JSON.parse(readFileSync(join(coverage, 'manifest.json'), 'utf8'));
		expect(stored).toMatchObject({ pageStorage: 'snapshot-v1' });
		for (const data of [updated, page3, page4]) {
			expect(readCoveragePage(dir, manifest, data.page, content)).toEqual({
				status: 'current',
				data,
			});
		}
	});

	it('keeps every previous record if replacing a snapshot fails', () => {
		const dir = workspace();
		writeCoveragePages(dir, manifest, [record, page3, page4]);
		const path = join(dir, 'coverage', 'pages.json');
		const previous = readFileSync(path);
		vi.mocked(renameSync).mockImplementationOnce(() => {
			throw new Error('rename failed');
		});
		expect(() => writeCoveragePages(dir, manifest, [updated, page3, page4])).toThrow(
			'rename failed',
		);
		expect(readFileSync(path)).toEqual(previous);
		for (const data of [record, page3, page4]) {
			expect(readCoveragePage(dir, manifest, data.page, content)).toEqual({
				status: 'current',
				data,
			});
		}
	});

	it('does not revive individual records when returning to an earlier selection after migration', () => {
		const dir = workspace();
		const narrowed = { ...manifest, selectedPages: [3, 4] };
		const manifestSha256 = manifestFingerprint(narrowed);
		initializeCoverage(dir, narrowed);
		writeCoveragePages(dir, narrowed, [
			{ ...page3, manifestSha256 },
			{ ...page4, manifestSha256 },
		]);
		initializeCoverage(dir, manifest);
		expect(readCoveragePage(dir, manifest, 2, content).status).toBe('unverified');
	});

	it('preserves the rest of the snapshot when editing one page', () => {
		const dir = workspace();
		writeCoveragePages(dir, manifest, [record, page3, page4]);
		vi.mocked(renameSync).mockClear();
		writeCoveragePage(dir, manifest, updated);
		expect(vi.mocked(renameSync).mock.calls.map(([, target]) => target)).toEqual([
			join(dir, 'coverage', 'pages.json'),
		]);
		for (const data of [updated, page3, page4]) {
			expect(readCoveragePage(dir, manifest, data.page, content)).toEqual({
				status: 'current',
				data,
			});
		}
	});

	it('never revives individual records when the snapshot is stale, corrupt or missing', () => {
		const dir = workspace();
		const path = join(dir, 'coverage', 'pages.json');
		const contributors = [{ page: 2, contentSha256: fingerprint('changed') }];
		writeCoveragePages(dir, manifest, [{ ...updated, contributors, regions: [] }, page3, page4]);
		const read = () => readCoveragePage(dir, manifest, 2, content);
		expect(read()).toEqual({ status: 'unverified', reason: 'stale' });
		writeFileSync(path, '{');
		expect(read()).toEqual({ status: 'unverified', reason: 'invalid' });
		rmSync(path);
		expect(read()).toEqual({ status: 'unverified', reason: 'missing' });
	});

	it('keeps independent snapshot pages usable while one selected record remains damaged', () => {
		const dir = workspace();
		writeCoveragePage(dir, manifest, page3);
		writeCoveragePage(dir, manifest, page4);
		writeCoveragePages(dir, manifest, [record, page3, page4]);

		const coverage = join(dir, 'coverage');
		const snapshotPath = join(coverage, 'pages.json');
		const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
			pages: Array<Record<string, unknown>>;
		};
		const damagedRecord = { ...page4, regions: 'corrupt page payload' };
		snapshot.pages = snapshot.pages.map(page => (page.page === 4 ? damagedRecord : page));
		writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, '\t')}\n`);

		// A valid legacy individual file remains on disk but must not replace the damaged snapshot record.
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: record,
		});
		expect(readCoveragePage(dir, manifest, 3, content)).toEqual({ status: 'current', data: page3 });
		expect(readCoveragePage(dir, manifest, 4, content)).toEqual({
			status: 'unverified',
			reason: 'invalid',
		});

		expect(() => writeCoveragePage(dir, manifest, updated)).not.toThrow();
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: updated,
		});
		expect(readCoveragePage(dir, manifest, 3, content)).toEqual({ status: 'current', data: page3 });
		expect(readCoveragePage(dir, manifest, 4, content)).toEqual({
			status: 'unverified',
			reason: 'invalid',
		});
		const stored = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
			pages: Array<Record<string, unknown>>;
		};
		expect(stored.pages.find(page => page.page === 4)).toEqual(damagedRecord);
	});

	it.each([
		{
			name: 'invalid snapshot header',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.version = 2;
			},
			page2: { status: 'unverified', reason: 'invalid' },
			page4: { status: 'unverified', reason: 'invalid' },
		},
		{
			name: 'duplicate record',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.pages.push({ ...page4 });
			},
			page2: { status: 'current', data: record },
			page4: { status: 'unverified', reason: 'invalid' },
		},
		{
			name: 'stale record',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.pages = snapshot.pages.map(page =>
					page.page === 4 ? { ...page, manifestSha256: fingerprint('other manifest') } : page,
				);
			},
			page2: { status: 'current', data: record },
			page4: { status: 'unverified', reason: 'stale' },
		},
		{
			name: 'selection-mismatched record',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.pages = snapshot.pages.map(page =>
					page.page === 4
						? {
								...page,
								contributors: [
									...page4.contributors,
									{ page: 5, contentSha256: fingerprint('other') },
								],
							}
						: page,
				);
			},
			page2: { status: 'current', data: record },
			page4: { status: 'unverified', reason: 'invalid' },
		},
		{
			name: 'unidentifiable record',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.pages = snapshot.pages.map(page =>
					page.page === 4 ? { ...page, page: '4' } : page,
				);
			},
			page2: { status: 'unverified', reason: 'invalid' },
			page4: { status: 'unverified', reason: 'invalid' },
		},
		{
			name: 'record outside the selected page set',
			mutate(snapshot: { version: number; pages: Array<Record<string, unknown>> }) {
				snapshot.pages.push({ page: 5 });
			},
			page2: { status: 'unverified', reason: 'invalid' },
			page4: { status: 'unverified', reason: 'invalid' },
		},
	])(
		'handles $name without reviving unrelated records',
		({ mutate, page2, page4: expectedPage4 }) => {
			const dir = workspace();
			writeCoveragePage(dir, manifest, page3);
			writeCoveragePage(dir, manifest, page4);
			writeCoveragePages(dir, manifest, [record, page3, page4]);

			const snapshotPath = join(dir, 'coverage', 'pages.json');
			const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
				version: number;
				pages: Array<Record<string, unknown>>;
			};
			mutate(snapshot);
			writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, '\t')}\n`);

			expect(readCoveragePage(dir, manifest, 2, content)).toEqual(page2);
			expect(readCoveragePage(dir, manifest, 4, content)).toEqual(expectedPage4);
		},
	);

	it('rejects duplicate and mismatched records before replacing the snapshot', () => {
		const dir = workspace();
		writeCoveragePages(dir, manifest, [record, page3, page4]);
		vi.mocked(renameSync).mockClear();
		for (const invalid of [page3, { ...page4, manifestSha256: fingerprint('other') }]) {
			expect(() => writeCoveragePages(dir, manifest, [updated, page3, invalid])).toThrow();
		}
		expect(renameSync).not.toHaveBeenCalled();
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: record,
		});
	});

	it('round-trips original readings, links, recovery and all eight dispositions independently of review', () => {
		const dispositions: CoverageDisposition[] = [
			region.disposition,
			{ state: 'preserved', evidence: 'crop boundaries checked' },
			{ state: 'excluded', reason: 'running folio' },
			{ state: 'user-modified', acknowledged: true, reason: 'intentional deletion' },
			{ state: 'uncertain', reason: 'faint ink' },
			{ state: 'missing', reason: 'unmatched' },
			{ state: 'conflicting', reason: 'reversed order' },
			{ state: 'unverified' },
		];
		const page = {
			...record,
			regions: dispositions.map((disposition, order) => ({
				...region,
				id: `original-${order}`,
				order,
				disposition,
				outputs: order < 2 ? region.outputs : [],
			})),
		};
		const dir = workspace();
		writeCoveragePage(dir, manifest, page);
		expect(readCoveragePage(dir, { ...manifest, selectedPages: [4, 2, 3] }, 2, content)).toEqual({
			status: 'current',
			data: page,
		});
	});

	it('retains unsupported output on a blank page without fabricating a source box', () => {
		const dir = workspace();
		const blank: CoveragePage = {
			...record,
			page: 4,
			regions: [],
			contributors: [{ page: 4, contentSha256: fingerprint('') }],
			outputFindings: [
				{ location: 'chapter.xhtml#unexpected', checkpoint: 'packaging', reason: 'no source' },
			],
		};
		writeCoveragePage(dir, manifest, blank);
		expect(readCoveragePage(dir, manifest, 4, content)).toEqual({ status: 'current', data: blank });
	});

	it('rejects invalid selections, duplicate IDs, missing contributors and unmeasured bounds', () => {
		for (const selectedPages of [[], [0], [1.5], [2, 2]]) {
			expect(CoverageManifestSchema.safeParse({ ...manifest, selectedPages }).success).toBe(false);
		}
		for (const patch of [
			{ regions: [region, region] },
			{ contributors: record.contributors.slice(0, 1) },
			{ contributors: record.contributors.slice(1) },
			{ contributors: record.contributors.concat(record.contributors) },
		]) {
			expect(CoveragePageSchema.safeParse({ ...record, ...patch }).success).toBe(false);
		}
		for (const patch of [{ x: -0.1 }, { width: 0 }, { height: 0 }, { width: 1 }, { y: 0.9 }]) {
			const regions = [{ ...region, bbox: { ...bbox, ...patch } }];
			expect(CoveragePageSchema.safeParse({ ...record, regions }).success).toBe(false);
		}
	});

	it('rejects unsupported decisions, review flags, implicit acknowledgements and unlinked claims', () => {
		for (const disposition of [
			{ state: 'excluded', reason: ' ' },
			{ state: 'user-modified', reason: 'edited' },
			{ state: 'user-modified', reason: 'edited', acknowledged: false },
			{ state: 'reviewed' },
			{ state: 'verified', evidence: 'match' },
			{ state: 'preserved', evidence: 'crop' },
		]) {
			const regions = [{ ...region, disposition, outputs: [] }];
			expect(CoveragePageSchema.safeParse({ ...record, regions }).success).toBe(false);
		}
	});

	it('rejects empty correspondence ranges and recovery beyond the attempt limit', () => {
		for (const patch of [
			{ outputs: [{ location: 'chapter.xhtml#code', outputRange: { start: 3, end: 3 } }] },
			{ recovery: Array.from({ length: 4 }, () => region.recovery).flat() },
		]) {
			const regions = [{ ...region, ...patch }];
			expect(CoveragePageSchema.safeParse({ ...record, regions }).success).toBe(false);
		}
	});

	it('distinguishes legacy absence from lost evidence even after deletion of coverage/', () => {
		const dir = createTempDir();
		writeFileSync(join(dir, 'book.json'), '{"title":"Legacy"}\n');
		const read = () => readCoveragePage(dir, manifest, 2, content);
		expect(read()).toEqual({ status: 'unverified', reason: 'legacy' });
		expect(readdirSync(dir)).toEqual(['book.json']);
		initializeCoverage(dir, manifest);
		expect(read()).toEqual({ status: 'unverified', reason: 'missing' });
		rmSync(join(dir, 'coverage'), { recursive: true });
		expect(read()).toEqual({ status: 'unverified', reason: 'missing' });
		expect(readFileSync(join(dir, 'book.json'), 'utf8')).toBe('{"title":"Legacy"}\n');
	});

	it('fails closed on corrupt, future-version and misplaced evidence', () => {
		const dir = workspace();
		const invalid = { status: 'unverified', reason: 'invalid' };
		for (const raw of [
			'{',
			JSON.stringify({ ...record, version: 2 }),
			JSON.stringify({ ...record, page: 3 }),
		]) {
			writeFileSync(join(dir, 'coverage', 'page-0002.json'), raw);
			expect(readCoveragePage(dir, manifest, 2, content)).toEqual(invalid);
		}
		for (const raw of ['null', JSON.stringify({ ...manifest, version: 2 })]) {
			const path = join(dir, 'coverage', 'manifest.json');
			writeFileSync(path, raw);
			expect(readCoverageManifest(dir, manifest)).toEqual(invalid);
			expect(() => initializeCoverage(dir, manifest)).toThrow(/invalid or unsupported/);
			expect(readFileSync(path, 'utf8')).toBe(raw);
		}
	});

	it('invalidates evidence after replacing PDF bytes at the same path', async () => {
		const dir = workspace();
		const pdf = join(dir, 'book.pdf');
		writeFileSync(pdf, 'original PDF');
		expect(await fingerprintPdf(pdf)).toBe(manifest.pdfSha256);
		const replacement = Buffer.alloc(256 * 1024, 17);
		writeFileSync(pdf, replacement);
		const pdfSha256 = await fingerprintPdf(pdf);
		expect(pdfSha256).toBe(fingerprint(replacement));
		expect(readCoveragePage(dir, { ...manifest, pdfSha256 }, 2, content)).toEqual({
			status: 'unverified',
			reason: 'stale',
		});
	});

	it('does not revive old page records when replacing the manifest', () => {
		const dir = workspace();
		for (const delta of [
			{ engine: 'macos-vision' as const },
			{ engineVersion: '2' },
			{ configSha256: fingerprint('300dpi') },
			{ verifierVersion: '2' },
			{ selectedPages: [2, 3] },
		]) {
			const changed = { ...manifest, ...delta };
			const stale = { status: 'unverified', reason: 'stale' };
			expect(readCoveragePage(dir, changed, 2, content)).toEqual(stale);
			initializeCoverage(dir, changed);
			expect(readCoveragePage(dir, changed, 2, content)).toEqual(stale);
			expect(() => writeCoveragePage(dir, changed, record)).toThrow(/mismatched/);
			initializeCoverage(dir, manifest);
		}
	});

	it('invalidates both halves of a join, preserves unrelated evidence and never rewrites edits', () => {
		const dir = workspace();
		const pages = join(dir, 'pages');
		mkdirSync(pages);
		const markdown = join(pages, 'page-0003.md');
		const asset = join(pages, 'figure.png');
		writeFileSync(markdown, '  user edit\n');
		writeFileSync(asset, Buffer.from([11, 22]));
		writeCoveragePage(dir, manifest, {
			...record,
			page: 3,
			regions: [
				{
					...region,
					id: 'continued',
					relationships: [{ page: 2, regionId: 'listing', relation: 'continues-from' }],
				},
			],
		});
		writeCoveragePage(dir, manifest, {
			...record,
			page: 4,
			regions: [],
			contributors: [{ page: 4, contentSha256: fingerprint('') }],
		});
		const edited = new Map(content).set(3, fingerprint(readFileSync(markdown)));
		for (const page of [2, 3]) {
			expect(readCoveragePage(dir, manifest, page, edited)).toEqual({
				status: 'unverified',
				reason: 'stale',
			});
		}
		expect(readCoveragePage(dir, manifest, 4, edited).status).toBe('current');
		edited.delete(3);
		expect(readCoveragePage(dir, manifest, 2, edited).status).toBe('unverified');
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: record,
		});
		expect(readFileSync(markdown, 'utf8')).toBe('  user edit\n');
		expect(readFileSync(asset)).toEqual(Buffer.from([11, 22]));
	});

	it('keeps the previous evidence on invalid input or a failed atomic replacement', () => {
		const dir = workspace();
		expect(() =>
			writeCoveragePage(dir, manifest, { ...record, regions: [region, region] }),
		).toThrow();
		expect(() =>
			writeCoveragePage(dir, manifest, {
				...record,
				contributors: [...record.contributors, { page: 5, contentSha256: fingerprint('') }],
			}),
		).toThrow(/unselected/);
		vi.mocked(renameSync).mockImplementationOnce(() => {
			throw new Error('rename failed');
		});
		expect(() => writeCoveragePage(dir, manifest, { ...record, regions: [] })).toThrow(
			'rename failed',
		);
		expect(readCoveragePage(dir, manifest, 2, content)).toEqual({
			status: 'current',
			data: record,
		});
		expect(readdirSync(join(dir, 'coverage')).sort()).toEqual(['manifest.json', 'page-0002.json']);
	});
});
