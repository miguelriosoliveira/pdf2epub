import { describe, expect, it } from 'vitest';
import {
	type CheckpointInput,
	parseTransformationMarkdown,
	type ReconciliationDiagnostics,
	reconcileCheckpoint,
	type SourceInventoryInput,
} from '../../src/coverage/matcher.ts';

describe('reconciliation tokenization diagnostics', () => {
	it('skips later prose when a heading matches perfectly and still reports extra output', () => {
		const heading = 'Field observations';
		const prose = 'Three swallows crossed the river at dawn.';
		const extra = 'An invented paragraph.';
		const inventory: SourceInventoryInput = {
			selectedPages: [1],
			regions: (['heading', 'prose'] as const).map((kind, order) => ({
				id: kind,
				page: 1,
				order,
				kind,
				bbox: { x: 0.1, y: 0.1 + order * 0.3, width: 0.8, height: 0.2 },
				lines: [{ nativeText: kind === 'heading' ? heading : prose }],
				relationships: [],
			})),
		};
		const input = parseTransformationMarkdown(`# ${heading}\n\n${prose}\n\n${extra}`);
		const headingTexts: string[] = [];
		const result = reconcileCheckpoint('transformation', inventory, input, {
			onTokenization(kind, text) {
				if (kind === 'heading') headingTexts.push(text);
			},
		});

		expect(result.regions.map(region => region.disposition.state)).toEqual([
			'verified',
			'verified',
		]);
		expect(result.findings).toMatchObject([{ category: 'unsupported', outputText: extra }]);
		expect(headingTexts).toContain(heading);
		expect(headingTexts).not.toContain(prose);
	});

	it('tokenizes each unique text and kind at most once within one checkpoint', () => {
		const repeatedText = 'A repeated note carries measured evidence to the next page.';
		const inventory: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [1, 2].map(page => ({
				id: `page-${page}-note`,
				page,
				order: 0,
				kind: 'prose' as const,
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
				lines: [{ nativeText: repeatedText }],
				relationships: [],
			})),
		};
		const input = parseTransformationMarkdown(`${repeatedText}\n\n${repeatedText}`);
		const observed = new Map<string, number>();
		const diagnostics: ReconciliationDiagnostics = {
			onTokenization(kind, text) {
				const key = JSON.stringify([kind, text]);
				observed.set(key, (observed.get(key) ?? 0) + 1);
			},
		};

		const result = reconcileCheckpoint('transformation', inventory, input, diagnostics);

		expect(result.findings).toEqual([]);
		expect(result.regions.every(region => region.disposition.state === 'verified')).toBe(true);
		expect(observed.size).toBeGreaterThan(0);
		expect([...observed.values()].every(count => count === 1)).toBe(true);
	});

	it('keeps raw table tokens separate from normalized table-cell tokens', () => {
		const tableText = '| North |\n| South |';
		const inventory: SourceInventoryInput = {
			selectedPages: [1, 2, 3],
			regions: [
				{
					id: 'continued-north',
					page: 1,
					order: 0,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					lines: [{ nativeText: '| North |' }],
					relationships: [
						{ relation: 'continues', targetPage: 2, targetRegionId: 'continued-south' },
					],
				},
				{
					id: 'continued-south',
					page: 2,
					order: 0,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					lines: [{ nativeText: '| South |' }],
					relationships: [],
				},
				{
					id: 'independent-row',
					page: 3,
					order: 0,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					lines: [{ nativeText: tableText }],
					relationships: [],
				},
			],
		};
		const input: CheckpointInput = {
			items: [
				{
					location: 'tables#combined',
					order: 0,
					kind: 'table',
					text: tableText,
					lines: tableText.split('\n'),
				},
				{
					location: 'tables#independent',
					page: 3,
					order: 1,
					kind: 'table',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
					bboxMeasured: true,
					text: tableText,
					lines: tableText.split('\n'),
				},
			],
		};
		const tokenizations: Array<{ kind: string; text: string }> = [];
		const result = reconcileCheckpoint('extraction', inventory, input, {
			onTokenization: (kind, text) => tokenizations.push({ kind, text }),
		});

		expect(result.findings).toEqual([]);
		expect(result.regions.map(region => region.disposition.state)).toEqual([
			'verified',
			'verified',
			'verified',
		]);
		expect(
			tokenizations.filter(event => event.kind === 'table' && event.text === tableText),
		).toHaveLength(1);
		expect(
			tokenizations.filter(event => event.kind === 'table-normalized' && event.text === tableText),
		).toHaveLength(1);
	});
});
