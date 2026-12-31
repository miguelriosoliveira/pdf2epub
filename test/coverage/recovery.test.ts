import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckpointInput, SourceInventoryInput } from '../../src/coverage/matcher.ts';
import type { CoverageManifest } from '../../src/coverage/model.ts';
import { COVERAGE_VERIFIER_VERSION } from '../../src/coverage/provenance.ts';
import {
	coordinateLocalRecovery,
	type FallbackHandoffRequest,
	type ImageFallbackHandler,
	type LocalRecoveryRequest,
	type LocalRecoveryResult,
	type LocalRecoveryStrategy,
	type LocalStrategyExecutor,
	MAX_LOCAL_STRATEGIES_PER_REGION,
	SystemicRecoveryError,
	verifyFallbackCrop,
} from '../../src/coverage/recovery.ts';
import { fingerprint, initializeCoverage, readCoveragePage } from '../../src/coverage/store.ts';

const tempDirs: string[] = [];

function createWorkspace(pages: number[]): {
	bookDir: string;
	manifest: CoverageManifest;
	pageDigests: Map<number, string>;
} {
	const bookDir = mkdtempSync(join(tmpdir(), 'pdf2epub-recovery-'));
	tempDirs.push(bookDir);
	const manifest: CoverageManifest = {
		version: 1,
		pdfSha256: fingerprint('fixture-pdf'),
		selectedPages: pages,
		engine: 'macos-vision',
		engineVersion: '1.0.0',
		configSha256: fingerprint('config'),
		verifierVersion: COVERAGE_VERIFIER_VERSION,
	};
	initializeCoverage(bookDir, manifest);
	const pageDigests = new Map(pages.map(p => [p, fingerprint(`page-content-${p}`)]));
	return { bookDir, manifest, pageDigests };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTwoRegionPage1Inventory(): SourceInventoryInput {
	return {
		selectedPages: [1],
		regions: [
			{
				id: 'p1-intro',
				page: 1,
				order: 0,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
				lines: [{ nativeText: 'Compilers verify every source region before publishing.' }],
				relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'p1-missing' }],
			},
			{
				id: 'p1-missing',
				page: 1,
				order: 1,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
				lines: [{ nativeText: 'Bounded local retries recover dropped lines cleanly.' }],
				relationships: [],
			},
		],
	};
}

function makeMissingSecondRegionInput(): CheckpointInput {
	return {
		items: [
			{
				location: 'blocks#0',
				page: 1,
				order: 0,
				kind: 'prose',
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
				bboxMeasured: true,
				lines: ['Compilers verify every source region before publishing.'],
				text: 'Compilers verify every source region before publishing.',
			},
		],
	};
}

describe('Bounded local recovery coordinator & fallback handoff (01.08)', () => {
	it('preserves a heading when one OCR block merges text from two columns', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'heading',
					page: 1,
					order: 0,
					kind: 'heading',
					bbox: { x: 0.1, y: 0.03, width: 0.35, height: 0.05 },
					lines: [{ nativeText: 'Section 006' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'left' }],
				},
				{
					id: 'left',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.2, width: 0.35, height: 0.1 },
					lines: [{ nativeText: 'Open the gate.' }, { nativeText: 'Pause. Read twice.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'right' }],
				},
				{
					id: 'right',
					page: 1,
					order: 2,
					kind: 'prose',
					bbox: { x: 0.55, y: 0.2, width: 0.35, height: 0.1 },
					lines: [{ nativeText: 'Close the gate.' }, { nativeText: 'Check the latch.' }],
					relationships: [],
				},
			],
		};
		const input: CheckpointInput = {
			items: [
				{
					location: 'heading',
					page: 1,
					order: 0,
					kind: 'heading',
					bbox: { x: 0.1, y: 0.03, width: 0.35, height: 0.05 },
					lines: ['Section 006'],
					text: 'Section 006',
				},
				{
					location: 'columns',
					page: 1,
					order: 1,
					kind: 'prose',
					lines: ['Open the gate. Close the gate. Pause. Read twice. Check the latch.'],
					text: 'Open the gate. Close the gate. Pause. Read twice. Check the latch.',
				},
			],
		};
		const requests: FallbackHandoffRequest[] = [];
		const strategyRegions: string[] = [];
		const options = {
			checkpoint: 'transformation',
			inventory,
			input,
			executor: {
				async runStrategy(request) {
					strategyRegions.push(request.region.id);
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback(req) {
					requests.push(req);
					return {
						asset: {
							src: 'fallbacks/columns.png',
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 800,
							height: 200,
						},
						bbox: req.bbox,
					};
				},
			},
		} satisfies Parameters<typeof coordinateLocalRecovery>[0];
		const result = await coordinateLocalRecovery(options);
		const accepted = result.regionReports.find(report => report.regionId === 'right');
		expect(accepted?.fallback.status).toBe('accepted-preserved');
		expect(requests).toHaveLength(1);
		expect(requests[0]?.cropScope).toBe('logical-block');
		expect(requests[0]?.coveredRegionIds?.sort()).toEqual(['left', 'right']);
		expect(requests[0]?.cause).toContain('local replacement would overwrite a shared output');
		expect(strategyRegions).not.toContain('right');
		expect(result.updatedInput.items.some(item => item.location === 'heading')).toBe(true);
		expect(result.verified.findings.filter(finding => finding.category === 'order')).toEqual([]);

		strategyRegions.length = 0;
		const protectedResult = await coordinateLocalRecovery({
			...options,
			userModifiedLocations: new Set(['columns']),
		});
		expect(protectedResult.updatedInput.items.find(item => item.location === 'columns')?.text).toBe(
			input.items[1]?.text,
		);
		expect(
			protectedResult.regionReports.find(report => report.regionId === 'right')?.finalState,
		).not.toBe('preserved');
		expect(strategyRegions).not.toContain('right');

		strategyRegions.length = 0;
		const { fallback: _fallback, ...withoutFallback } = options;
		await coordinateLocalRecovery(withoutFallback);
		expect(strategyRegions).toContain('right');
	});
	it('replaces OCR fragments inside a verified table crop without deleting neighboring output', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'heading',
					page: 1,
					order: 0,
					kind: 'heading',
					bbox: { x: 0.1, y: 0.02, width: 0.3, height: 0.05 },
					lines: [{ nativeText: 'Section 001' }],
					relationships: [],
				},
				{
					id: 'table',
					page: 1,
					order: 1,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.3 },
					lines: [{ nativeText: 'Tide|Limit' }, { nativeText: 'Low|1' }],
					relationships: [],
				},
			],
		};
		const input: CheckpointInput = {
			items: [
				{
					location: 'fragment',
					page: 1,
					order: 0,
					kind: 'prose',
					lines: ['Tide Limit'],
					text: 'Tide Limit',
				},
				{
					location: 'heading',
					page: 1,
					order: 1,
					kind: 'heading',
					bbox: { x: 0.1, y: 0.02, width: 0.3, height: 0.05 },
					bboxMeasured: true,
					lines: ['Section 001'],
					text: 'Section 001',
				},
				{
					location: 'neighbor',
					page: 1,
					order: 2,
					kind: 'prose',
					lines: ['Reader note'],
					text: 'Reader note',
				},
			],
		};
		const options = {
			checkpoint: 'transformation' as const,
			inventory,
			input,
			trustedOcrBounds: new Map([
				[
					'fragment',
					{
						bbox: { x: 0.2, y: 0.15, width: 0.3, height: 0.04 },
						text: 'Tide Limit',
						kind: 'prose' as const,
					},
				],
				[
					'neighbor',
					{
						bbox: { x: 0.2, y: 0.7, width: 0.3, height: 0.04 },
						text: 'Reader note',
						kind: 'prose' as const,
					},
				],
			]),
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback(req) {
					return {
						asset: {
							src: 'fallbacks/table.png',
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 600,
							height: 200,
						},
						bbox: req.bbox,
					};
				},
			},
		} satisfies Parameters<typeof coordinateLocalRecovery>[0];
		const result = await coordinateLocalRecovery(options);
		expect(result.updatedInput.items.some(item => item.location === 'fragment')).toBe(false);
		expect(result.updatedInput.items.some(item => item.location === 'neighbor')).toBe(true);
		const headingIndex = result.updatedInput.items.findIndex(item => item.location === 'heading');
		const fallbackIndex = result.updatedInput.items.findIndex(item =>
			item.location.startsWith('fallback:'),
		);
		expect(headingIndex).toBeGreaterThanOrEqual(0);
		expect(fallbackIndex).toBeGreaterThanOrEqual(0);
		expect(headingIndex).toBeLessThan(fallbackIndex);
		expect(result.regionReports.find(report => report.regionId === 'table')?.fallback.status).toBe(
			'accepted-preserved',
		);
		const protectedResult = await coordinateLocalRecovery({
			...options,
			userModifiedLocations: new Set(['fragment']),
		});
		expect(protectedResult.updatedInput.items.some(item => item.location === 'fragment')).toBe(
			true,
		);
		const untrustedResult = await coordinateLocalRecovery({
			...options,
			trustedOcrBounds: new Map(),
		});
		expect(untrustedResult.updatedInput.items.some(item => item.location === 'fragment')).toBe(
			true,
		);
	});
	it('synchronizes earlier mixed-kind reports when a later grouped fallback preserves them', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'equation-1',
					page: 1,
					order: 0,
					kind: 'equation',
					bbox: { x: 0.2, y: 0.25, width: 0.6, height: 0.1 },
					lines: [{ nativeText: 'x = y' }],
					relationships: [],
				},
				{
					id: 'figure-1',
					page: 1,
					order: 1,
					kind: 'figure',
					bbox: { x: 0.25, y: 0.4, width: 0.5, height: 0.1 },
					lines: [{ nativeText: 'A' }],
					relationships: [{ relation: 'caption', targetPage: 1, targetRegionId: 'equation-1' }],
				},
			],
		};

		const result = await coordinateLocalRecovery({
			checkpoint: 'transformation',
			inventory,
			input: { items: [] },
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback(request) {
					if (request.regionId === 'equation-1') return null;
					return {
						asset: {
							src: 'fallbacks/grouped.png',
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 800,
							height: 350,
						},
						bbox: { ...request.bbox },
					};
				},
			},
		});

		expect(result.regionReports).toHaveLength(2);
		const equationReport = result.regionReports.find(report => report.regionId === 'equation-1');
		const figureReport = result.regionReports.find(report => report.regionId === 'figure-1');
		expect(equationReport).toMatchObject({
			finalState: 'preserved',
			requiresHumanApproval: false,
			attempts: [{ outcome: 'no-new-evidence' }],
		});
		expect(figureReport).toMatchObject({
			finalState: 'preserved',
			requiresHumanApproval: false,
		});
		expect(result.verified.regions.map(region => region.disposition.state)).toEqual([
			'preserved',
			'preserved',
		]);
		expect(result.updatedInput.items).toHaveLength(1);
		expect(result.updatedInput.items[0]?.asset?.fallbackRegionIds).toEqual([
			'equation-1',
			'figure-1',
		]);
		expect(result.updatedInput.items[0]?.asset?.sha256).toBe(
			fingerprint(new Uint8Array([137, 80, 78, 71])),
		);
	});

	it('simulates immediate success on 1st strategy, needs no human approval, skips fallback, and persists history', async () => {
		const ws = createWorkspace([1]);
		const inventory = makeTwoRegionPage1Inventory();
		const input = makeMissingSecondRegionInput();

		const calledStrategies: LocalRecoveryStrategy[] = [];
		const calledAreas: LocalRecoveryRequest['area'][] = [];
		let fallbackCalls = 0;

		const executor: LocalStrategyExecutor = {
			async runStrategy(req) {
				calledStrategies.push(req.strategy);
				calledAreas.push(req.area);
				return {
					observations: [
						{
							source: `local:${req.strategy}`,
							version: '1.0',
							bbox: req.region.bbox,
							text: 'Bounded local retries recover dropped lines cleanly.',
						},
					],
					replacementItems: [
						{
							location: 'blocks#recovered-p1-missing',
							page: 1,
							order: 1,
							kind: 'prose',
							bbox: req.region.bbox,
							bboxMeasured: true,
							lines: ['Bounded local retries recover dropped lines cleanly.'],
							text: 'Bounded local retries recover dropped lines cleanly.',
						},
					],
				};
			},
		};

		const fallback: ImageFallbackHandler = {
			async requestFallback() {
				fallbackCalls++;
				return null;
			},
		};

		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor,
			fallback,
			persistence: ws,
		});

		expect(result.status).toBe('completed');
		expect(result.processedPages).toEqual([1]);
		expect(result.skippedPages).toEqual([]);
		expect(fallbackCalls).toBe(0);
		expect(calledStrategies).toHaveLength(1);
		// Smallest affected area first (exact region bbox, not widened!)
		expect(calledAreas[0]).toEqual(inventory.regions[1]?.bbox);

		expect(result.regionReports).toHaveLength(1);
		expect(result.regionReports[0]).toMatchObject({
			regionId: 'p1-missing',
			page: 1,
			checkpoint: 'extraction',
			initialState: 'missing',
			finalState: 'verified',
			attemptCount: 1,
			totalRecordedAttempts: 1,
			requiresHumanApproval: false,
			fallback: { status: 'not-needed' },
		});
		expect(result.verified.findings).toEqual([]);

		// Persisted history in coverage store matches!
		const persisted = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(persisted.status).toBe('current');
		if (persisted.status === 'current') {
			const reg = persisted.data.regions.find(r => r.id === 'p1-missing');
			expect(reg?.disposition.state).toBe('verified');
			expect(reg?.recovery).toHaveLength(1);
			expect(reg?.recovery[0]).toMatchObject({
				checkpoint: 'extraction',
				strategy: calledStrategies[0],
				outcome: 'verified',
			});
		}
	});

	it('discards invalid observation bounds without treating the source region as measured evidence', async () => {
		const ws = createWorkspace([1]);
		const inventory = makeTwoRegionPage1Inventory();
		const sourceBox = inventory.regions[1]?.bbox;
		expect(sourceBox).toBeDefined();
		const result = await coordinateLocalRecovery({
			checkpoint: 'transformation',
			inventory,
			input: makeMissingSecondRegionInput(),
			executor: {
				async runStrategy() {
					return {
						observations: [
							{
								source: 'invalid-local-ocr',
								version: 'unknown',
								bbox: { x: -0.1, y: 0.2, width: 0.5, height: 0.1 },
								text: 'Unmeasured attempt',
							},
						],
					};
				},
			},
			persistence: ws,
		});
		expect(result.regionReports[0]).toMatchObject({
			finalState: 'missing',
			attempts: [
				{
					outcome: 'verification-failed',
					nextAction: 'discarded-invalid-unmeasured-observations',
					observations: [],
				},
			],
		});
		const persisted = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(persisted.status).toBe('current');
		if (persisted.status === 'current') {
			const recovered = persisted.data.regions.find(region => region.id === 'p1-missing');
			expect(recovered?.observations).toEqual([]);
			expect(recovered?.recovery[0]?.observations).toEqual([]);
		}
	});

	it('simulates success on the 2nd strategy with distinct strategies, widening only on wider-context, and persists 2 attempts', async () => {
		const ws = createWorkspace([1]);
		const inventory = makeTwoRegionPage1Inventory();
		const input = makeMissingSecondRegionInput();

		const requested: LocalRecoveryRequest[] = [];
		const executor: LocalStrategyExecutor = {
			async runStrategy(req) {
				requested.push(req);
				if (requested.length === 1) {
					// 1st strategy returns new evidence that is still incomplete (fails verification)
					return {
						observations: [
							{
								source: `local:${req.strategy}`,
								version: '1.0',
								bbox: req.region.bbox,
								text: 'Bounded local retries',
							},
						],
						replacementItems: [
							{
								location: 'blocks#try1',
								page: 1,
								order: 1,
								kind: 'prose',
								bbox: req.region.bbox,
								bboxMeasured: true,
								lines: ['Bounded local retries'],
								text: 'Bounded local retries',
							},
						],
					};
				}
				// 2nd strategy (`wider-context`) recovers full text cleanly!
				return {
					observations: [
						{
							source: `local:${req.strategy}`,
							version: '1.0',
							bbox: req.area,
							text: 'Bounded local retries recover dropped lines cleanly.',
						},
					],
					replacementItems: [
						{
							location: 'blocks#try2',
							page: 1,
							order: 1,
							kind: 'prose',
							bbox: req.region.bbox,
							bboxMeasured: true,
							lines: ['Bounded local retries recover dropped lines cleanly.'],
							text: 'Bounded local retries recover dropped lines cleanly.',
						},
					],
				};
			},
		};

		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor,
			strategyOrderForRegion: () => ['higher-resolution', 'wider-context', 'secondary-reading'],
			persistence: ws,
		});

		expect(result.status).toBe('completed');
		expect(requested.map(r => r.strategy)).toEqual(['higher-resolution', 'wider-context']);
		// 1st strategy uses exact bbox; 2nd strategy (`wider-context`) widens bounds!
		expect(requested[0]?.area).toEqual(inventory.regions[1]?.bbox);
		expect(requested[1]?.area.width).toBeGreaterThan(inventory.regions[1]?.bbox.width ?? 0);

		expect(result.regionReports[0]).toMatchObject({
			regionId: 'p1-missing',
			attemptCount: 2,
			totalRecordedAttempts: 2,
			finalState: 'verified',
			requiresHumanApproval: false,
		});
		expect(result.regionReports[0]?.attempts.map(a => a.outcome)).toEqual([
			'verification-failed',
			'verified',
		]);

		const persisted = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(persisted.status).toBe('current');
		if (persisted.status === 'current') {
			const reg = persisted.data.regions.find(r => r.id === 'p1-missing');
			expect(reg?.recovery.map(r => r.strategy)).toEqual(['higher-resolution', 'wider-context']);
			expect(reg?.disposition.state).toBe('verified');
		}
	});

	it('stops early on no new evidence without wasting attempts 2 and 3, and records persisted history', async () => {
		const ws = createWorkspace([1]);
		const inventory = makeTwoRegionPage1Inventory();
		// Put a partial failing output item already present for `p1-missing`
		const input: CheckpointInput = {
			items: [
				...makeMissingSecondRegionInput().items,
				{
					location: 'blocks#1',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
					bboxMeasured: true,
					lines: ['Bounded local'],
					text: 'Bounded local',
				},
			],
		};

		let strategyCalls = 0;
		const executor: LocalStrategyExecutor = {
			async runStrategy(req) {
				strategyCalls++;
				// Returns exact same observation already seen -> NO NEW EVIDENCE!
				return {
					observations: [
						{
							source: `local:${req.strategy}`,
							version: '1.0',
							bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
							text: 'Bounded local',
						},
					],
					replacementItems: [
						{
							location: 'blocks#1',
							page: 1,
							order: 1,
							kind: 'prose',
							bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
							bboxMeasured: true,
							lines: ['Bounded local'],
							text: 'Bounded local',
						},
					],
				};
			},
		};

		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor,
			persistence: ws,
		});

		expect(result.status).toBe('completed');
		// Stopped immediately after 1st strategy yielded no new evidence!
		expect(strategyCalls).toBe(1);
		expect(result.regionReports[0]).toMatchObject({
			regionId: 'p1-missing',
			attemptCount: 1,
			totalRecordedAttempts: 1,
			requiresHumanApproval: true,
			fallback: { status: 'unavailable' },
		});
		expect(result.regionReports[0]?.attempts[0]?.outcome).toBe('no-new-evidence');

		const persisted = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(persisted.status).toBe('current');
		if (persisted.status === 'current') {
			const reg = persisted.data.regions.find(r => r.id === 'p1-missing');
			expect(reg?.recovery).toHaveLength(1);
			expect(reg?.recovery[0]?.outcome).toBe('no-new-evidence');
		}
	});

	it('keeps table fallback crops after preceding output when trusted fragments are removed', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'p1-before-table',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'The paragraph precedes the table.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'p1-table' }],
				},
				{
					id: 'p1-table',
					page: 1,
					order: 1,
					kind: 'table',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.2 },
					lines: [{ nativeText: 'Level | Count' }, { nativeText: 'Low | 1' }],
					relationships: [],
				},
			],
		};
		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input: {
				items: [
					{
						location: 'blocks#trusted-fragment',
						page: 1,
						order: 0,
						kind: 'prose',
						bbox: { x: 0.2, y: 0.4, width: 0.3, height: 0.04 },
						bboxMeasured: true,
						lines: ['Table fragment from an earlier extraction.'],
						text: 'Table fragment from an earlier extraction.',
					},
					{
						location: 'blocks#paragraph',
						page: 1,
						order: 1,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.12 },
						bboxMeasured: true,
						lines: ['The paragraph precedes the table.'],
						text: 'The paragraph precedes the table.',
					},
					{
						location: 'blocks#table',
						page: 1,
						order: 2,
						kind: 'table',
						bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.2 },
						bboxMeasured: true,
						lines: ['Level'],
						text: 'Level',
					},
				],
			},
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			strategyOrderForRegion: () => [],
			trustedOcrBounds: new Map([
				[
					'blocks#trusted-fragment',
					{
						bbox: { x: 0.2, y: 0.4, width: 0.3, height: 0.04 },
						text: 'Table fragment from an earlier extraction.',
						kind: 'prose',
					},
				],
			]),
			fallback: {
				async requestFallback(request) {
					return {
						asset: {
							src: 'fallbacks/p1-table.png',
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 600,
							height: 160,
						},
						bbox: request.contextBBox,
					};
				},
			},
		});
		expect(result.status).toBe('completed');
		expect(result.regionReports.find(report => report.regionId === 'p1-table')?.finalState).toBe(
			'preserved',
		);
		expect(result.updatedInput.items.map(item => item.location)).toEqual([
			'blocks#paragraph',
			'fallback:extraction:p1:p1-table',
		]);
	});

	it('caps retries at 3 distinct strategies across runs, hands off to fallback, verifies replacement, and accepts without approval', async () => {
		const ws = createWorkspace([1]);
		const inventory = makeTwoRegionPage1Inventory();
		const input = makeMissingSecondRegionInput();

		let attemptNum = 0;
		const seenStrategies: LocalRecoveryStrategy[] = [];
		const executor: LocalStrategyExecutor = {
			async runStrategy(req) {
				attemptNum++;
				seenStrategies.push(req.strategy);
				// Each strategy returns distinct new (but still broken) evidence so retries exhaust at 3!
				const partial = `Partial fragment attempt ${attemptNum}`;
				return {
					observations: [
						{
							source: `local:${req.strategy}`,
							version: '1.0',
							bbox: req.area,
							text: partial,
						},
					],
					replacementItems: [
						{
							location: `blocks#fail-${attemptNum}`,
							page: 1,
							order: 1,
							kind: 'prose',
							bbox: req.region.bbox,
							bboxMeasured: true,
							lines: [partial],
							text: partial,
						},
					],
				};
			},
		};

		const handoffRequests: FallbackHandoffRequest[] = [];
		const validFallback: ImageFallbackHandler = {
			async requestFallback(req) {
				handoffRequests.push(req);
				return {
					asset: {
						src: 'fallbacks/p1-missing.png',
						present: true,
						bytes: new Uint8Array([137, 80, 78, 71]),
						width: 600,
						height: 120,
					},
					bbox: req.contextBBox,
				};
			},
		};

		// Offer 5 strategies; coordinator MUST cap strictly at 3 distinct strategies!
		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor,
			fallback: validFallback,
			strategyOrderForRegion: () => [
				'native-text',
				'higher-resolution',
				'contrast-deskew',
				'wider-context',
				'secondary-reading',
			],
			persistence: ws,
		});

		expect(result.status).toBe('completed');
		expect(seenStrategies).toHaveLength(MAX_LOCAL_STRATEGIES_PER_REGION);
		expect(new Set(seenStrategies).size).toBe(3);
		expect(handoffRequests).toHaveLength(1);
		expect(handoffRequests[0]).toMatchObject({
			regionId: 'p1-missing',
			page: 1,
			bbox: inventory.regions[1]?.bbox,
			attemptedStrategies: ['native-text', 'higher-resolution', 'contrast-deskew'],
		});

		expect(result.regionReports[0]).toMatchObject({
			regionId: 'p1-missing',
			attemptCount: 3,
			totalRecordedAttempts: 3,
			finalState: 'preserved',
			requiresHumanApproval: false,
			fallback: { status: 'accepted-preserved' },
		});
		expect(
			result.updatedInput.items.find(item => item.location.startsWith('fallback:')),
		).toMatchObject({
			asset: {
				src: 'fallbacks/p1-missing.png',
				present: true,
				widthPx: 600,
				heightPx: 120,
				sourceKind: inventory.regions[1]?.kind,
				fallbackReason: expect.any(String),
			},
		});

		// Persisted history holds all 3 attempts + preserved disposition
		const persisted = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(persisted.status).toBe('current');
		if (persisted.status === 'current') {
			const reg = persisted.data.regions.find(r => r.id === 'p1-missing');
			expect(reg?.recovery).toHaveLength(3);
			expect(reg?.disposition.state).toBe('preserved');
		}

		// Re-running coordinator against the persisted store MUST NOT exceed 3 total local attempts!
		let secondRunCalls = 0;
		const secondRun = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor: {
				async runStrategy() {
					secondRunCalls++;
					return { observations: [] };
				},
			},
			persistence: ws,
		});
		expect(secondRunCalls).toBe(0);
		expect(secondRun.regionReports[0]?.attemptCount).toBe(0);
		expect(secondRun.regionReports[0]?.totalRecordedAttempts).toBe(3);
	});

	it('rejects invalid fallback crops (clipped bbox or empty bytes) and leaves region unresolved', async () => {
		const inventory = makeTwoRegionPage1Inventory();
		const input = makeMissingSecondRegionInput();

		const failingExecutor: LocalStrategyExecutor = {
			async runStrategy() {
				return { observations: [] };
			},
		};

		// Case A: Clipped bbox covering only ~25% of target region
		const clippedFallback: ImageFallbackHandler = {
			async requestFallback() {
				return {
					asset: { src: 'fallbacks/clipped.png', present: true, bytes: new Uint8Array([1, 2, 3]) },
					bbox: { x: 0.1, y: 0.35, width: 0.2, height: 0.15 },
				};
			},
		};
		const resClipped = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor: failingExecutor,
			fallback: clippedFallback,
		});
		expect(resClipped.regionReports[0]).toMatchObject({
			regionId: 'p1-missing',
			finalState: 'missing',
			requiresHumanApproval: true,
			fallback: { status: 'rejected-invalid' },
		});
		expect(resClipped.updatedInput.items).toHaveLength(1);

		// Case B: Empty 0-byte asset
		const emptyBytesFallback: ImageFallbackHandler = {
			async requestFallback(req) {
				return {
					asset: { src: 'fallbacks/empty.png', present: true, bytes: new Uint8Array(0) },
					bbox: req.bbox,
				};
			},
		};
		const resEmpty = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor: failingExecutor,
			fallback: emptyBytesFallback,
		});
		expect(resEmpty.regionReports[0]?.fallback).toMatchObject({
			status: 'rejected-invalid',
		});
		expect(resEmpty.regionReports[0]?.finalState).toBe('missing');
	});

	it('rejects a fallback crop that omits measured source marks', () => {
		const inventory = makeTwoRegionPage1Inventory();
		const target = inventory.regions[1];
		const neighbor = inventory.regions[0];
		if (!target || !neighbor) throw new Error('Expected two source regions.');
		const source = {
			...target,
			marks: [
				{
					kind: 'underline' as const,
					bbox: { x: 0.1, y: 0.63, width: 0.8, height: 0.02 },
				},
			],
		};
		const check = verifyFallbackCrop({
			source,
			replacement: {
				asset: { src: 'fallbacks/clipped-mark.png', present: true },
				bbox: source.bbox,
			},
			inventory: {
				selectedPages: [1],
				regions: [neighbor, source],
			},
			userModifiedRegionIds: new Set(),
		});

		expect(check).toMatchObject({
			ok: false,
			reason: expect.stringContaining('does not completely cover source region'),
		});
	});

	it('protects user-edited neighbors, rejects neighbor-clobbering strategies, and continues independent pages on localized failure', async () => {
		const ws = createWorkspace([1, 2]);
		const inventory: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [
				{
					id: 'p1-user-edited',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Original text before human edit.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'p1-target' }],
				},
				{
					id: 'p1-target',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Localized region on page one fails locally.' }],
					relationships: [],
				},
				{
					id: 'p2-independent',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [
						{ nativeText: 'Independent page two recovers cleanly despite page one failure.' },
					],
					relationships: [],
				},
			],
		};

		const userEditedText = 'Human-curated replacement text that must never be overwritten.';
		const input: CheckpointInput = {
			items: [
				{
					location: 'blocks#user-edit',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					bboxMeasured: true,
					lines: [userEditedText],
					text: userEditedText,
				},
			],
		};

		const executor: LocalStrategyExecutor = {
			async runStrategy(req): Promise<LocalRecoveryResult> {
				if (req.region.id === 'p1-target') {
					if (req.strategy === 'native-text') {
						// Strategy 1 illegally attempts to overwrite the user-edited neighbor's location!
						return {
							observations: [
								{
									source: 'local:native-text',
									version: '1.0',
									bbox: req.region.bbox,
									text: 'Localized region on page one fails locally.',
								},
							],
							replacementItems: [
								{
									location: 'blocks#user-edit',
									page: 1,
									order: 0,
									kind: 'prose',
									bbox: req.region.bbox,
									bboxMeasured: true,
									lines: ['Overwritten!'],
									text: 'Overwritten!',
								},
							],
						};
					}
					// Remaining strategies on page 1 suffer a localized OCR error!
					throw new Error('Localized single-crop OCR timeout');
				}
				// Independent page 2 succeeds immediately!
				return {
					observations: [
						{
							source: `local:${req.strategy}`,
							version: '1.0',
							bbox: req.region.bbox,
							text: 'Independent page two recovers cleanly despite page one failure.',
						},
					],
					replacementItems: [
						{
							location: 'blocks#p2-recovered',
							page: 2,
							order: 0,
							kind: 'prose',
							bbox: req.region.bbox,
							bboxMeasured: true,
							lines: ['Independent page two recovers cleanly despite page one failure.'],
							text: 'Independent page two recovers cleanly despite page one failure.',
						},
					],
				};
			},
		};

		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor,
			userModifiedRegionIds: new Set(['p1-user-edited']),
			userModifiedLocations: new Set(['blocks#user-edit']),
			persistence: ws,
		});

		expect(result.status).toBe('completed');
		// Both page 1 and independent page 2 were processed!
		expect(result.processedPages).toEqual([1, 2]);
		expect(result.skippedPages).toEqual([]);

		// User-edited neighbor is preserved byte-for-byte!
		const preservedNeighbor = result.updatedInput.items.find(
			it => it.location === 'blocks#user-edit',
		);
		expect(preservedNeighbor?.text).toBe(userEditedText);

		const p1Report = result.regionReports.find(r => r.regionId === 'p1-target');
		expect(p1Report?.attempts[0]?.outcome).toBe('neighbor-conflict');
		expect(p1Report?.attempts[1]?.outcome).toBe('strategy-error');
		expect(p1Report?.finalState).toBe('missing');

		// Independent page 2 recovered and verified cleanly!
		const p2Report = result.regionReports.find(r => r.regionId === 'p2-independent');
		expect(p2Report).toMatchObject({
			page: 2,
			finalState: 'verified',
			attemptCount: 1,
			requiresHumanApproval: false,
		});

		// Persisted page 1 records `user-modified` on the human-edited neighbor!
		const p1Stored = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		expect(p1Stored.status).toBe('current');
		if (p1Stored.status === 'current') {
			expect(p1Stored.data.regions.find(r => r.id === 'p1-user-edited')?.disposition.state).toBe(
				'user-modified',
			);
		}
	});

	it('stops immediately and clearly on systemic errors (missing input ENOENT / exhausted storage ENOSPC) without modal prompts', async () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [
				{
					id: 'p1-r1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Page one text.' }],
					relationships: [],
				},
				{
					id: 'p2-r1',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.15 },
					lines: [{ nativeText: 'Page two text.' }],
					relationships: [],
				},
			],
		};

		// Case 1: Missing source PDF (`ENOENT`)
		let enoentCalls = 0;
		const enoentExecutor: LocalStrategyExecutor = {
			async runStrategy() {
				enoentCalls++;
				const err = Object.assign(new Error('ENOENT: source PDF not found'), { code: 'ENOENT' });
				throw err;
			},
		};
		const enoentResult = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input: { items: [] },
			executor: enoentExecutor,
		});
		expect(enoentResult.status).toBe('stopped-systemic');
		expect(enoentCalls).toBe(1);
		expect(enoentResult.processedPages).toEqual([]);
		expect(enoentResult.skippedPages).toEqual([1, 2]);
		expect(enoentResult.systemicError).toMatchObject({
			code: 'MISSING_INPUT',
			originalCode: 'ENOENT',
			page: 1,
			regionId: 'p1-r1',
		});

		// Case 2: Exhausted storage (`ENOSPC` via SystemicRecoveryError or fs error)
		let enospcCalls = 0;
		const enospcExecutor: LocalStrategyExecutor = {
			async runStrategy() {
				enospcCalls++;
				throw new SystemicRecoveryError('EXHAUSTED_STORAGE', 'No space left on device', 'ENOSPC');
			},
		};
		const enospcResult = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input: { items: [] },
			executor: enospcExecutor,
		});
		expect(enospcResult.status).toBe('stopped-systemic');
		expect(enospcCalls).toBe(1);
		expect(enospcResult.skippedPages).toEqual([1, 2]);
		expect(enospcResult.systemicError).toMatchObject({
			code: 'EXHAUSTED_STORAGE',
			originalCode: 'ENOSPC',
			page: 1,
		});
	});

	it.each([
		{ failure: 'an interrupted recovery', failWrite: false },
		{ failure: 'an interrupted write', failWrite: true },
	])('keeps linked evidence consistent after $failure', async ({ failWrite }) => {
		const stopPage = failWrite ? 3 : 2;
		const selectedPages = failWrite ? [1, 2, 3] : [1, 2];
		const ws = createWorkspace(selectedPages);
		if (failWrite) mkdirSync(join(ws.bookDir, 'coverage', 'page-0002.json'));
		const figureBounds = { x: 0.1, y: 0.2, width: 0.8, height: 0.4 };
		const captionBounds = { x: 0.1, y: 0.1, width: 0.8, height: 0.05 };
		const caption = 'Diagram of the sorting invariant.';
		const inventory: SourceInventoryInput = {
			selectedPages,
			regions: [
				{
					id: 'figure',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: figureBounds,
					lines: [],
					relationships: [{ relation: 'caption', targetPage: 2, targetRegionId: 'caption' }],
				},
				{
					id: 'caption',
					page: 2,
					order: 0,
					kind: 'caption',
					bbox: captionBounds,
					lines: [{ nativeText: caption }],
					relationships: [],
				},
				{
					id: 'body',
					page: stopPage,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'The rest of the discussion follows the diagram.' }],
					relationships: [],
				},
			],
		};
		const input: CheckpointInput = {
			items: [
				{
					location: 'blocks#figure',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: figureBounds,
					bboxMeasured: true,
					lines: [],
					asset: { src: 'diagram.png', present: true },
				},
			],
		};
		const originalInput = structuredClone(input);
		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor: {
				async runStrategy({ region }) {
					if (region.id === 'figure') return { observations: [] };
					if (region.id === 'body') {
						throw new SystemicRecoveryError('EXHAUSTED_STORAGE', 'No space left', 'ENOSPC');
					}
					return {
						observations: [],
						replacementItems: [
							{
								location: 'blocks#caption',
								page: 2,
								order: 1,
								kind: 'caption',
								bbox: captionBounds,
								bboxMeasured: true,
								lines: [caption],
								text: caption,
							},
						],
					};
				},
			},
			persistence: ws,
		});

		expect(result.status).toBe('stopped-systemic');
		expect(readCoveragePage(ws.bookDir, ws.manifest, 2, ws.pageDigests)).toMatchObject({
			status: 'unverified',
		});
		const pageOne = readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests);
		if (failWrite) {
			expect(pageOne).not.toMatchObject({
				status: 'current',
				data: { regions: [{ id: 'figure', disposition: { state: 'preserved' } }] },
			});
			return;
		}
		expect(result).toMatchObject({
			processedPages: [1],
			skippedPages: [2],
			systemicError: { page: 2, regionId: 'body' },
		});
		expect(pageOne).toMatchObject({
			status: 'current',
			data: { regions: [{ id: 'figure', disposition: { state: 'conflicting' } }] },
		});
		expect(result.updatedInput).toEqual(originalInput);
	});

	it('reports the committed prefix when an individual coverage page write fails', async () => {
		const ws = createWorkspace([1, 2, 3]);
		mkdirSync(join(ws.bookDir, 'coverage', 'page-0002.json'));
		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory: {
				selectedPages: [1, 2, 3],
				regions: [
					{
						id: 'body',
						page: 3,
						order: 0,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 },
						lines: [{ nativeText: 'This discussion appears on the final page.' }],
						relationships: [],
					},
				],
			},
			input: { items: [] },
			executor: {
				async runStrategy() {
					throw new SystemicRecoveryError('EXHAUSTED_STORAGE', 'No space left', 'ENOSPC');
				},
			},
			persistence: ws,
		});

		expect(readCoveragePage(ws.bookDir, ws.manifest, 1, ws.pageDigests)).toMatchObject({
			status: 'current',
		});
		expect(readCoveragePage(ws.bookDir, ws.manifest, 2, ws.pageDigests)).toMatchObject({
			status: 'unverified',
		});
		expect(result).toMatchObject({
			status: 'stopped-systemic',
			processedPages: [1],
			skippedPages: [2, 3],
		});
	});

	it('handles Round 1 edge cases: subsequent recovery after accepted fallback, insertion before user-edited item, multi-page order, oversized fallback rejection, and persisted user-modified reload', async () => {
		// 1) Subsequent recovery AFTER an accepted fallback crop on a non-figure region MUST succeed cleanly!
		const multiFallbackInv: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [
				{
					id: 'p1-fb',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'Unrecoverable prose falls back to image crop.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'p1-after' }],
				},
				{
					id: 'p1-after',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'Second region on page one recovers locally after fallback.' }],
					relationships: [],
				},
				{
					id: 'p2-first',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'Page two opening paragraph stays intact.' }],
					relationships: [{ relation: 'precedes', targetPage: 2, targetRegionId: 'p2-second' }],
				},
				{
					id: 'p2-second',
					page: 2,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.35, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'Page two second region recovers in exact multi-page order.' }],
					relationships: [{ relation: 'precedes', targetPage: 2, targetRegionId: 'p2-edited' }],
				},
				{
					id: 'p2-edited',
					page: 2,
					order: 2,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.6, width: 0.8, height: 0.12 },
					lines: [{ nativeText: 'Original page two third paragraph.' }],
					relationships: [],
				},
				{
					id: 'p2-fourth',
					page: 2,
					order: 3,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.8, width: 0.8, height: 0.12 },
					lines: [
						{ nativeText: 'Page two fourth region recovers after insertion before user edit.' },
					],
					relationships: [],
				},
			],
		};

		const ws = createWorkspace([1, 2]);
		const multiRes = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory: multiFallbackInv,
			input: {
				items: [
					{
						location: 'blocks#p2-0',
						page: 2,
						order: 5,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.12 },
						bboxMeasured: true,
						lines: ['Page two opening paragraph stays intact.'],
						text: 'Page two opening paragraph stays intact.',
					},
					{
						location: 'blocks#p2-user-edit',
						page: 2,
						order: 6,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.6, width: 0.8, height: 0.12 },
						bboxMeasured: true,
						lines: ['Human-edited page two third paragraph.'],
						text: 'Human-edited page two third paragraph.',
					},
				],
			},
			userModifiedRegionIds: new Set(['p2-edited']),
			userModifiedLocations: new Set(['blocks#p2-user-edit']),
			executor: {
				async runStrategy(req) {
					if (req.region.id === 'p1-fb') {
						return { observations: [] };
					}
					const text = req.region.lines.map(l => l.nativeText ?? '').join('\n');
					return {
						observations: [
							{ source: `local:${req.strategy}`, version: '1.0', bbox: req.area, text },
						],
						replacementItems: [
							{
								location: `blocks#rec-${req.region.id}`,
								page: req.region.page,
								order: req.region.order,
								kind: req.region.kind,
								bbox: req.region.bbox,
								bboxMeasured: true,
								lines: [text],
								text,
							},
						],
					};
				},
			},
			fallback: {
				async requestFallback(req) {
					return {
						asset: {
							src: `fallbacks/${req.regionId}.png`,
							present: true,
							bytes: new Uint8Array([1, 2, 3, 4]),
							width: 400,
							height: 80,
						},
						bbox: req.contextBBox,
					};
				},
			},
			persistence: ws,
		});

		expect(multiRes.status).toBe('completed');
		expect(multiRes.regionReports.find(r => r.regionId === 'p1-fb')?.finalState).toBe('preserved');
		expect(multiRes.regionReports.find(r => r.regionId === 'p1-after')?.finalState).toBe(
			'verified',
		);
		expect(multiRes.regionReports.find(r => r.regionId === 'p2-second')?.finalState).toBe(
			'verified',
		);
		expect(multiRes.regionReports.find(r => r.regionId === 'p2-fourth')?.finalState).toBe(
			'verified',
		);
		// Verify exact reading order on page 2: p2-first -> p2-second -> p2-edited -> p2-fourth!
		const p2Locations = multiRes.updatedInput.items
			.filter(it => it.page === 2)
			.sort((a, b) => a.order - b.order)
			.map(it => it.location);
		expect(p2Locations).toEqual([
			'blocks#p2-0',
			'blocks#rec-p2-second',
			'blocks#p2-user-edit',
			'blocks#rec-p2-fourth',
		]);

		// 2) Reloading from persisted coverage store WITHOUT re-passing `userModifiedRegionIds`
		//    MUST respect persisted `user-modified` on `p2-edited` AND keep `p1-fb` `preserved` with 0 new attempts & 0 findings!
		let reloadStrategyCalls = 0;
		const reloadRes = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory: multiFallbackInv,
			input: multiRes.updatedInput,
			executor: {
				async runStrategy() {
					reloadStrategyCalls++;
					return { observations: [] };
				},
			},
			persistence: ws,
		});
		expect(reloadStrategyCalls).toBe(0);
		expect(reloadRes.regionReports).toEqual([]);
		expect(
			reloadRes.verified.findings.filter(
				f => f.regionId !== 'p2-edited' && !f.outputLocation?.startsWith('blocks#p2-user-edit'),
			),
		).toEqual([]);
		expect(reloadRes.verified.regions.find(r => r.id === 'p1-fb')?.disposition.state).toBe(
			'preserved',
		);

		// 3) Raster PNG fallback MUST work for BOTH marked `figure` (with arrow mark) AND `uncertainClassification: true` regions!
		const markedFigAndUncertainInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fig-arrow',
					page: 1,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					lines: [{ nativeText: 'A' }, { nativeText: 'B' }],
					marks: [{ kind: 'arrow', bbox: { x: 0.3, y: 0.15, width: 0.3, height: 0.05 } }],
					relationships: [],
				},
				{
					id: 'uncertain-box',
					page: 1,
					order: 1,
					kind: 'prose',
					uncertainClassification: true,
					bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.2 },
					lines: [{ nativeText: 'Ambiguous callout.' }],
					relationships: [],
				},
			],
		};
		const rasterFallbackRes = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory: markedFigAndUncertainInv,
			input: { items: [] },
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback(req) {
					return {
						asset: {
							src: `fallbacks/${req.regionId}.png`,
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 400,
							height: 150,
						},
						bbox: req.contextBBox,
					};
				},
			},
		});
		expect(rasterFallbackRes.regionReports.find(r => r.regionId === 'fig-arrow')?.finalState).toBe(
			'preserved',
		);
		expect(
			rasterFallbackRes.regionReports.find(r => r.regionId === 'uncertain-box')?.finalState,
		).toBe('preserved');

		// 4) A full page is accepted only as the last-resort crop after the region crop is rejected.
		const smallInv = makeTwoRegionPage1Inventory();
		const oversizedRes = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory: smallInv,
			input: makeMissingSecondRegionInput(),
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback() {
					return {
						asset: {
							src: 'fallbacks/fullpage.png',
							present: true,
							bytes: new Uint8Array([1, 2, 3]),
							width: 1000,
							height: 1500,
						},
						bbox: { x: 0, y: 0, width: 1, height: 1 },
					};
				},
			},
		});
		expect(oversizedRes.regionReports[0]?.fallback.status).toBe('rejected-invalid');
		expect(oversizedRes.updatedInput.items).toHaveLength(1);
		expect(oversizedRes.updatedInput.items[0]).toMatchObject({
			kind: 'prose',
			text: 'Compilers verify every source region before publishing.',
		});
	});

	it('uses a full-page crop only after smaller fallback scopes are unavailable', async () => {
		const inventory = makeTwoRegionPage1Inventory();
		const input = makeMissingSecondRegionInput();
		const scopes: Array<FallbackHandoffRequest['cropScope']> = [];
		const result = await coordinateLocalRecovery({
			checkpoint: 'extraction',
			inventory,
			input,
			executor: {
				async runStrategy() {
					return { observations: [] };
				},
			},
			fallback: {
				async requestFallback(request) {
					scopes.push(request.cropScope);
					if (request.cropScope !== 'page') return null;
					return {
						asset: {
							src: 'fallbacks/full-page.png',
							present: true,
							bytes: new Uint8Array([137, 80, 78, 71]),
							width: 1200,
							height: 1800,
						},
						bbox: { x: 0, y: 0, width: 1, height: 1 },
					};
				},
			},
		});

		expect(scopes).toEqual(['region', 'logical-block', 'page']);
		expect(result.regionReports.find(report => report.regionId === 'p1-missing')).toMatchObject({
			finalState: 'preserved',
			requiresHumanApproval: false,
			fallback: { status: 'accepted-preserved' },
		});
		expect(result.updatedInput.items).toHaveLength(1);
		expect(result.updatedInput.items[0]).toMatchObject({
			location: 'fallback:extraction:p1:p1-missing',
			kind: 'figure',
			bbox: { x: 0, y: 0, width: 1, height: 1 },
			asset: { src: 'fallbacks/full-page.png', sourceKind: 'prose' },
		});
	});
});
