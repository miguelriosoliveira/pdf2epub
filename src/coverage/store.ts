import { createHash, randomUUID } from 'node:crypto';
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { z } from 'zod';
import { resolveFilePath, resolveWorkspacePath } from '../workspace-path.ts';
import {
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	CoveragePageSchema,
	type SourceInventoryInput,
	type StoredSourceInventory,
	StoredSourceInventorySchema,
} from './model.ts';

// Freshness is not a verdict: a current page can still contain missing regions.
type Evidence<T> =
	| { status: 'current'; data: T }
	| { status: 'unverified'; reason: 'legacy' | 'missing' | 'invalid' | 'stale' };

type SnapshotDocument = {
	version: 1;
	manifestSha256: string;
	pages: readonly unknown[];
};

type SnapshotData = {
	records: Map<number, CoveragePage>;
	invalidPages: Set<number>;
	stalePages: Set<number>;
	rawPages: readonly unknown[];
};

type SnapshotHeader = { manifestSha256: string; pages: readonly unknown[] };

type SnapshotAccumulator = SnapshotData & { seenPages: Set<number> };

/** Hash the canonical settings or contributing content (including any referenced assets). */
export function fingerprint(content: string | Uint8Array): string {
	return createHash('sha256').update(content).digest('hex');
}

export async function fingerprintPdf(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest('hex');
}

export function manifestFingerprint(manifest: CoverageManifest): string {
	// A storage migration must preserve inventory, workspace-state and page fingerprints.
	const parsed = CoverageManifestSchema.parse(manifest);
	delete parsed.pageStorage;
	return fingerprint(JSON.stringify(parsed));
}

function pagePath(bookDir: string, page: number): string {
	return resolveWorkspacePath(bookDir, 'coverage', `page-${String(page).padStart(4, '0')}.json`);
}

function writeJson(
	path: string,
	data: CoverageManifest | CoveragePage | SnapshotDocument | StoredSourceInventory,
): void {
	const target = resolveFilePath(path);
	const temporary = resolveWorkspacePath(dirname(target), `.${randomUUID()}.tmp`);
	let cleanupNeeded = true;
	try {
		writeFileSync(
			temporary,
			`${JSON.stringify(data, null, 'pages' in data ? undefined : '\t')}\n`,
			{ flag: 'wx' },
		);
		renameSync(temporary, target);
		cleanupNeeded = false;
	} finally {
		if (cleanupNeeded) rmSync(temporary, { force: true });
	}
}

function readRawJson(path: string): Evidence<unknown> {
	try {
		const raw: unknown = JSON.parse(readFileSync(resolveFilePath(path), 'utf8'));
		return { status: 'current', data: raw };
	} catch (error) {
		if (error instanceof SyntaxError) return { status: 'unverified', reason: 'invalid' };
		if (error instanceof Error && 'code' in error) {
			if (error.code === 'ENOENT') return { status: 'unverified', reason: 'missing' };
			if (error.code === 'EISDIR' || error.code === 'ENOTDIR') {
				return { status: 'unverified', reason: 'invalid' };
			}
		}
		throw error;
	}
}

function readJson<T>(path: string, schema: z.ZodType<T>): Evidence<T> {
	const raw = readRawJson(path);
	if (raw.status === 'unverified') return raw;
	const result = schema.safeParse(raw.data);
	return result.success
		? { status: 'current', data: result.data }
		: { status: 'unverified', reason: 'invalid' };
}

// Outside coverage/ so deleting all evidence cannot restore the legacy exemption.
const MARKER = '.coverage-enabled';

function retainSnapshotSelection(
	manifest: CoverageManifest,
	existing: Evidence<CoverageManifest>,
	marker: string,
): void {
	if (existing.status === 'current') {
		if (existing.data.pageStorage) manifest.pageStorage = existing.data.pageStorage;
	} else if (existsSync(marker)) {
		manifest.pageStorage = 'snapshot-v1';
	}
}

export function initializeCoverage(
	bookDir: string,
	manifest: CoverageManifest,
	pages?: readonly CoveragePage[],
): CoveragePage[] {
	const parsed = CoverageManifestSchema.parse(manifest);
	const directory = resolveWorkspacePath(bookDir, 'coverage');
	const path = resolveWorkspacePath(directory, 'manifest.json');
	const existing = readJson(path, CoverageManifestSchema);
	if (existing.status === 'unverified' && existing.reason === 'invalid') {
		throw new Error('Cannot replace an invalid or unsupported coverage manifest');
	}
	// Never switch a migrated workspace back to superseded individual records.
	const marker = resolveWorkspacePath(bookDir, MARKER);
	retainSnapshotSelection(parsed, existing, marker);
	mkdirSync(directory, { recursive: true });
	writeFileSync(marker, '', { flag: 'a' });
	if (!pages) {
		writeJson(path, parsed);
		return [];
	}

	const manifestSha256 = manifestFingerprint(parsed);
	if (existing.status === 'current' && manifestFingerprint(existing.data) === manifestSha256) {
		return writeCoveragePages(bookDir, parsed, pages);
	}

	const selected = new Set(parsed.selectedPages);
	const records = validatedCoveragePages(pages, manifestSha256, selected);
	if (records.size !== selected.size) throw new Error('Incomplete coverage selection');
	const validated = [...records.values()];
	const singlePage = validated.length === 1 ? validated[0] : undefined;
	if (existing.status !== 'current' && !parsed.pageStorage && singlePage) {
		writeJson(pagePath(bookDir, singlePage.page), singlePage);
	} else {
		// A changed selection must not replace the active snapshot until its manifest commits.
		parsed.pageStorage = parsed.pageStorage === 'snapshot-v1' ? 'snapshot-v1-alt' : 'snapshot-v1';
		writeSnapshot(snapshotPath(bookDir, parsed.pageStorage), manifestSha256, validated);
	}
	writeJson(path, parsed);
	return validated;
}

export function writeSourceInventory(
	bookDir: string,
	manifest: CoverageManifest,
	inventory: SourceInventoryInput,
): void {
	const storedManifest = readCoverageManifest(bookDir, manifest);
	if (storedManifest.status !== 'current') {
		throw new Error('Cannot write a source inventory for an absent or mismatched manifest');
	}
	const stored = StoredSourceInventorySchema.parse({
		version: 1,
		manifestSha256: manifestFingerprint(storedManifest.data),
		inventory,
	});
	writeJson(resolveWorkspacePath(bookDir, 'coverage', 'source-inventory.json'), stored);
}

export function readSourceInventory(
	bookDir: string,
	manifest: CoverageManifest,
): Evidence<SourceInventoryInput> {
	const storedManifest = readCoverageManifest(bookDir, manifest);
	if (storedManifest.status !== 'current') return storedManifest;
	const result = readJson(
		resolveWorkspacePath(bookDir, 'coverage', 'source-inventory.json'),
		StoredSourceInventorySchema,
	);
	if (result.status !== 'current') return result;
	if (result.data.manifestSha256 !== manifestFingerprint(storedManifest.data)) {
		return { status: 'unverified', reason: 'stale' };
	}
	return { status: 'current', data: result.data.inventory };
}

export function readCoverageManifest(
	bookDir: string,
	expected: CoverageManifest,
): Evidence<CoverageManifest> {
	const directory = resolveWorkspacePath(bookDir, 'coverage');
	const result = readJson(resolveWorkspacePath(directory, 'manifest.json'), CoverageManifestSchema);
	if (result.status === 'unverified') {
		if (
			result.reason === 'missing' &&
			!existsSync(directory) &&
			!existsSync(resolveWorkspacePath(bookDir, MARKER))
		) {
			return { status: 'unverified', reason: 'legacy' };
		}
		return result;
	}
	if (manifestFingerprint(result.data) !== manifestFingerprint(expected)) {
		return { status: 'unverified', reason: 'stale' };
	}
	return result;
}

function matchesSelection(record: CoveragePage, selected: ReadonlySet<number>): boolean {
	return record.contributors.every(c => selected.has(c.page));
}

function snapshotPath(bookDir: string, storage: CoverageManifest['pageStorage']): string {
	const name = storage === 'snapshot-v1-alt' ? 'pages-alt.json' : 'pages.json';
	return resolveWorkspacePath(bookDir, 'coverage', name);
}

function writeSnapshot(path: string, manifestSha256: string, pages: readonly unknown[]): void {
	writeJson(path, {
		version: 1,
		manifestSha256,
		pages: pages.toSorted(
			(a, b) =>
				(snapshotPageNumber(a) ?? Number.POSITIVE_INFINITY) -
				(snapshotPageNumber(b) ?? Number.POSITIVE_INFINITY),
		),
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function snapshotPageNumber(value: unknown): number | undefined {
	if (!isRecord(value) || typeof value.page !== 'number' || !Number.isInteger(value.page)) {
		return undefined;
	}
	return value.page;
}

function readSnapshotHeader(value: unknown): Evidence<SnapshotHeader> {
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 3 ||
		value.version !== 1 ||
		typeof value.manifestSha256 !== 'string' ||
		!/^[a-f0-9]{64}$/.test(value.manifestSha256) ||
		!Array.isArray(value.pages)
	) {
		return { status: 'unverified', reason: 'invalid' };
	}
	return {
		status: 'current',
		data: { manifestSha256: value.manifestSha256, pages: value.pages },
	};
}

function addSnapshotPage(
	rawPage: unknown,
	manifestSha256: string,
	selected: ReadonlySet<number>,
	data: SnapshotAccumulator,
): boolean {
	const page = snapshotPageNumber(rawPage);
	if (page === undefined) return false;
	if (data.seenPages.has(page)) {
		data.records.delete(page);
		data.invalidPages.add(page);
		data.stalePages.delete(page);
		return true;
	}
	data.seenPages.add(page);
	if (!selected.has(page)) return false;

	const parsed = CoveragePageSchema.safeParse(rawPage);
	if (!parsed.success) {
		data.invalidPages.add(page);
		return true;
	}
	if (parsed.data.manifestSha256 !== manifestSha256) {
		data.stalePages.add(page);
		return true;
	}
	if (!matchesSelection(parsed.data, selected)) {
		data.invalidPages.add(page);
		return true;
	}
	data.records.set(page, parsed.data);
	return true;
}

function readSnapshot(
	path: string,
	manifestSha256: string,
	selected: ReadonlySet<number>,
): Evidence<SnapshotData> {
	const result = readRawJson(path);
	if (result.status !== 'current') return result;
	const header = readSnapshotHeader(result.data);
	if (header.status !== 'current') return header;
	if (header.data.manifestSha256 !== manifestSha256) {
		return { status: 'unverified', reason: 'stale' };
	}
	const data: SnapshotAccumulator = {
		records: new Map(),
		invalidPages: new Set(),
		stalePages: new Set(),
		rawPages: header.data.pages,
		seenPages: new Set(),
	};
	for (const rawPage of header.data.pages) {
		if (!addSnapshotPage(rawPage, manifestSha256, selected, data)) {
			return { status: 'unverified', reason: 'invalid' };
		}
	}
	const { seenPages: _seenPages, ...snapshotData } = data;
	return { status: 'current', data: snapshotData };
}

function validatedCoveragePages(
	pages: readonly CoveragePage[],
	manifestSha256: string,
	selected: ReadonlySet<number>,
): Map<number, CoveragePage> {
	const records = new Map<number, CoveragePage>();
	for (const input of pages) {
		const page = CoveragePageSchema.parse(input);
		if (page.manifestSha256 !== manifestSha256) {
			throw new Error('Cannot write coverage for an absent or mismatched manifest');
		}
		if (!matchesSelection(page, selected)) {
			throw new Error('Coverage references an unselected page');
		}
		if (records.has(page.page)) throw new Error('Duplicate coverage page');
		records.set(page.page, page);
	}
	return records;
}

export function writeCoveragePage(
	bookDir: string,
	manifest: CoverageManifest,
	page: CoveragePage,
): void {
	writeCoveragePages(bookDir, manifest, [page]);
}

function mergeSnapshotPages(
	path: string,
	manifestSha256: string,
	selected: ReadonlySet<number>,
	updates: Map<number, CoveragePage>,
): unknown[] {
	const prior = readSnapshot(path, manifestSha256, selected);
	if (prior.status !== 'current') {
		throw new Error(`Cannot update ${prior.reason} coverage snapshot`);
	}
	const merged: unknown[] = [];
	const writtenPages = new Set<number>();
	for (const rawPage of prior.data.rawPages) {
		const page = snapshotPageNumber(rawPage);
		const update = page === undefined ? undefined : updates.get(page);
		if (page !== undefined && update) {
			if (!writtenPages.has(page)) {
				merged.push(update);
				writtenPages.add(page);
			}
			continue;
		}
		merged.push(rawPage);
	}
	for (const [page, record] of updates) {
		if (!writtenPages.has(page)) merged.push(record);
	}
	return merged;
}

/** A complete multi-page batch migrates the workspace. Legacy writes can commit individually. */
export function writeCoveragePages(
	bookDir: string,
	manifest: CoverageManifest,
	pages: readonly CoveragePage[],
	onLegacyPageCommitted?: () => void,
): CoveragePage[] {
	if (!pages.length) return [];
	const stored = readCoverageManifest(bookDir, manifest);
	if (stored.status !== 'current') {
		throw new Error('Cannot write coverage for an absent or mismatched manifest');
	}
	const manifestSha256 = manifestFingerprint(stored.data);
	const selected = new Set(stored.data.selectedPages);
	const records = validatedCoveragePages(pages, manifestSha256, selected);
	const parsed = [...records.values()];
	const complete = records.size === selected.size;
	if (!stored.data.pageStorage && (!complete || selected.size === 1)) {
		for (const page of parsed) {
			writeJson(pagePath(bookDir, page.page), page);
			onLegacyPageCommitted?.();
		}
		return parsed;
	}
	const path = snapshotPath(bookDir, stored.data.pageStorage);
	const snapshotPages = complete
		? parsed
		: mergeSnapshotPages(path, manifestSha256, selected, records);
	writeSnapshot(path, manifestSha256, snapshotPages);
	if (!stored.data.pageStorage) {
		writeJson(resolveWorkspacePath(bookDir, 'coverage', 'manifest.json'), {
			...stored.data,
			pageStorage: 'snapshot-v1',
		});
	}
	return parsed;
}

function readIndividualPage(
	bookDir: string,
	page: number,
	manifestSha256: string,
	selected: ReadonlySet<number>,
): Evidence<CoveragePage> {
	const result = readJson(pagePath(bookDir, page), CoveragePageSchema);
	if (result.status !== 'current') return result;
	if (result.data.page !== page || !matchesSelection(result.data, selected)) {
		return { status: 'unverified', reason: 'invalid' };
	}
	if (result.data.manifestSha256 !== manifestSha256) {
		return { status: 'unverified', reason: 'stale' };
	}
	return result;
}

/** Read one manifest and snapshot per operation. Only edit reconciliation may omit content checks. */
export function openCoveragePages(
	bookDir: string,
	manifest: CoverageManifest,
	currentContent: ReadonlyMap<number, string> | 'reconcile',
): (page: number) => Evidence<CoveragePage> {
	const stored = readCoverageManifest(bookDir, manifest);
	if (stored.status === 'unverified') return () => stored;
	const selected = new Set(stored.data.selectedPages);
	const manifestSha256 = manifestFingerprint(stored.data);
	const snapshot = stored.data.pageStorage
		? readSnapshot(snapshotPath(bookDir, stored.data.pageStorage), manifestSha256, selected)
		: undefined;
	return page => {
		if (!selected.has(page)) return { status: 'unverified', reason: 'invalid' };
		if (snapshot?.status === 'unverified') return snapshot;
		let record: CoveragePage;
		if (snapshot) {
			if (snapshot.data.stalePages.has(page)) {
				return { status: 'unverified', reason: 'stale' };
			}
			if (snapshot.data.invalidPages.has(page)) {
				return { status: 'unverified', reason: 'invalid' };
			}
			const entry = snapshot.data.records.get(page);
			if (!entry) return { status: 'unverified', reason: 'missing' };
			record = entry;
		} else {
			const result = readIndividualPage(bookDir, page, manifestSha256, selected);
			if (result.status !== 'current') return result;
			record = result.data;
		}
		if (
			currentContent !== 'reconcile' &&
			record.contributors.some(c => currentContent.get(c.page) !== c.contentSha256)
		) {
			return { status: 'unverified', reason: 'stale' };
		}
		return { status: 'current', data: record };
	};
}

/** Supply fresh content digests for this page and any dependencies. Unrelated entries are ignored. */
export function readCoveragePage(
	bookDir: string,
	manifest: CoverageManifest,
	page: number,
	currentContent: ReadonlyMap<number, string>,
): Evidence<CoveragePage> {
	return openCoveragePages(bookDir, manifest, currentContent)(page);
}
