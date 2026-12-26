import { describe, expect, it } from 'vitest';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	parseTransformationMarkdown,
	reconcileCheckpoint,
	type SourceInventoryInput,
	type SourceRegionInput,
} from '../../src/coverage/matcher.ts';
import {
	areTablesVisuallyEquivalent,
	reconcileAndVerifyCheckpoints,
	verifyCodeRegion,
	verifyEquationRegion,
	verifyFigureRegion,
	verifyHeadingRegion,
	verifyProseRegion,
	verifyReconciledByKind,
	verifyTableRegion,
} from '../../src/coverage/verifiers.ts';
import { type Block, type Sample, scenarios } from '../fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../fixtures/coverage/checkpoints.ts';
import {
	type Book,
	reference,
	relationships,
	type Source,
} from '../fixtures/coverage/reference.ts';

function fixtureSourceInventory(book: Book): SourceInventoryInput {
	const refs: Record<string, Source> = reference();
	const regions: SourceRegionInput[] = [];
	const pages = new Set<number>();
	const perPageOrder = new Map<number, number>();

	for (const [id, src] of Object.entries(refs)) {
		if (src.book !== book) continue;
		pages.add(src.page);
		const order = perPageOrder.get(src.page) ?? 0;
		perPageOrder.set(src.page, order + 1);
		const rels = relationships
			.filter(([from]) => from === id)
			.flatMap(([, relation, to]) => {
				const target = refs[to];
				return target ? [{ relation, targetPage: target.page, targetRegionId: to }] : [];
			});
		regions.push({
			id,
			page: src.page,
			order,
			kind: src.kind,
			bbox: src.bbox,
			lines: src.lines.map(text => ({ nativeText: text })),
			...(src.marks ? { marks: src.marks } : {}),
			relationships: rels,
			...(src.exclude ? { excluded: { reason: src.exclude } } : {}),
		});
	}

	return { selectedPages: [...pages].sort((a, b) => a - b), regions };
}

function extractionInputFromSample(sample: Sample): CheckpointInput {
	const refs: Record<string, Source> = reference();
	const items: CheckpointOutputItem[] = sample.blocks.map((block: Block, index: number) => ({
		location: `blocks#block-${index}`,
		page: block.page,
		order: index,
		kind: block.kind,
		bbox: block.bbox,
		bboxMeasured: true,
		lines: block.lines,
		text: block.lines.join('\n'),
		...(block.continues ? { continuesFromPrev: true } : {}),
		...(block.marks ? { marks: block.marks } : {}),
		...(block.kind === 'figure'
			? {
					asset: {
						src: 'path.svg',
						present: sample.asset !== undefined,
						...(sample.asset !== undefined ? { svgContent: sample.asset } : {}),
					},
				}
			: {}),
	}));

	const exclusions = sample.exclusions.map(ex => {
		const target = refs[ex.id];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return { items, exclusions };
}

function transformationInputFromRun(run: Awaited<ReturnType<typeof controlRun>>): CheckpointInput {
	const refs: Record<string, Source> = reference();
	const exclusions = run.transformation.exclusions.map(ex => {
		const target = refs[ex.id];
		return {
			page: target ? target.page : 1,
			...(target ? { bbox: target.bbox } : {}),
			reason: ex.reason,
		};
	});

	return parseTransformationMarkdown(run.transformation.markdown, {
		artifactName: 'markdown',
		assets: {
			'path.svg': {
				src: 'path.svg',
				present: run.transformation.asset !== undefined,
				...(run.transformation.asset !== undefined ? { svgContent: run.transformation.asset } : {}),
			},
		},
		exclusions,
	});
}

describe('Kind-specific structural verification (01.07)', () => {
	it('passes intact controls and catches EVERY extraction/transformation fixture defect including lose-underline at max confidence', async () => {
		for (const variant of ['notes', 'signals', 'reflowed-notes'] as const) {
			const book: Book = variant === 'signals' ? 'signals' : 'notes';
			const inv = fixtureSourceInventory(book);
			const run = await controlRun(variant);
			const verified = reconcileAndVerifyCheckpoints(inv, {
				extraction: extractionInputFromSample(run.extraction),
				transformation: transformationInputFromRun(run),
			});
			expect(verified.earliestFailingCheckpoint).toBeNull();
			expect(verified.earliestFindings).toEqual([]);
		}

		// ALL extraction and transformation scenarios (including `lose-underline`!)
		const allTargetScenarios = scenarios.filter(
			s => s.checkpoint === 'extraction' || s.checkpoint === 'transformation',
		);
		expect(allTargetScenarios.some(s => s.fault === 'lose-underline')).toBe(true);

		for (const scenario of allTargetScenarios) {
			const inv = fixtureSourceInventory(scenario.book);
			const run = await exercise(scenario);
			const verified = reconcileAndVerifyCheckpoints(inv, {
				extraction: extractionInputFromSample(run.extraction),
				transformation: transformationInputFromRun(run),
			});

			expect(
				verified.earliestFailingCheckpoint,
				`Expected earliest failing checkpoint "${scenario.checkpoint}" for ${scenario.fault}@${scenario.checkpoint}`,
			).toBe(scenario.checkpoint);

			const found = verified.earliestFindings.find(f => {
				if (f.earliestCheckpoint !== scenario.checkpoint) return false;
				if (f.category !== scenario.expected.category) return false;
				if (f.page !== scenario.expected.page) return false;
				if (scenario.expected.region === null) {
					return (
						f.regionId === null && (f.outputText ?? '').includes(scenario.expected.output.text)
					);
				}
				return f.regionId === scenario.expected.region;
			});

			expect(
				found,
				`Missing expected finding for ${scenario.fault}@${scenario.checkpoint}: got ${JSON.stringify(verified.earliestFindings)}`,
			).toBeDefined();

			// Specifically assert delete-row does NOT manufacture a spurious shifted-row `empty-cell-altered`!
			if (scenario.fault === 'delete-row') {
				expect(
					verified.earliestFindings.some(
						f => (f as { detailKind?: string }).detailKind === 'empty-cell-altered',
					),
				).toBe(false);
			}
		}
	});

	it('verifies prose: accepts legal wrapping/dehyphenation, detects missing sentence, detector-vs-OCR line shortfall, footnote anchor loss, and explanation order', () => {
		const proseSource: SourceRegionInput = {
			id: 'prose-1',
			page: 1,
			order: 0,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.25 },
			lines: [
				{ nativeText: 'Compilers parse source files into structured syn-' },
				{ nativeText: 'tax trees.[1] Keep every token intact.' },
				{ nativeText: 'Verify the resulting layout carefully.' },
			],
			relationships: [],
		};

		// Intact with legal re-wrapping and soft-hyphen join -> PASSES!
		const intact = verifyProseRegion({
			source: proseSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'prose',
					lines: [
						'Compilers parse source files into structured syntax trees.[1] Keep every token intact. Verify the resulting layout carefully.',
					],
				},
			],
			outputText:
				'Compilers parse source files into structured syntax trees.[1] Keep every token intact. Verify the resulting layout carefully.',
			checkpoint: 'transformation',
		});
		expect(intact.ok).toBe(true);

		const unicodeWrapped = verifyProseRegion({
			source: {
				...proseSource,
				id: 'prose-unicode-wrap',
				lines: [
					{ nativeText: 'International trade crosses boundaries; inter-' },
					{ nativeText: '\u00a0national exchange continues.' },
				],
			},
			outputItems: [
				{
					location: 'md#unicode-wrap',
					order: 0,
					kind: 'prose',
					lines: ['International trade crosses boundaries; international exchange continues.'],
				},
			],
			outputText: 'International trade crosses boundaries; international exchange continues.',
			checkpoint: 'transformation',
		});
		expect(unicodeWrapped.ok).toBe(true);

		// Missing middle sentence -> FAILS (`missing`, `missing-sentence`)!
		const missingSentence = verifyProseRegion({
			source: proseSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'prose', lines: [] }],
			outputText:
				'Compilers parse source files into structured syntax trees.[1] Verify the resulting layout carefully.',
			checkpoint: 'transformation',
		});
		expect(missingSentence.ok).toBe(false);
		expect(missingSentence.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-sentence',
			regionId: 'prose-1',
			page: 1,
			outputLocation: 'md#0',
		});

		// Repetitive-vocabulary paragraph with 1 deleted sentence MUST still be caught!
		const repParagraph = Array.from(
			{ length: 10 },
			(_, i) => `Sentence number ${i + 1} stays fully intact.`,
		);
		const repSource: SourceRegionInput = {
			id: 'prose-rep',
			page: 1,
			order: 1,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.25 },
			lines: [{ nativeText: repParagraph.join(' ') }],
			relationships: [],
		};
		const repMissing5 = verifyProseRegion({
			source: repSource,
			outputItems: [{ location: 'md#1', order: 1, kind: 'prose', lines: [] }],
			outputText: repParagraph.filter((_, idx) => idx !== 4).join(' '),
			checkpoint: 'transformation',
		});
		expect(repMissing5.ok).toBe(false);
		expect(repMissing5.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-sentence',
			regionId: 'prose-rep',
			page: 1,
			outputLocation: 'md#1',
		});

		// Narrow-column line that BOTH continues and begins a hyphenated word -> NO false positive!
		const hyphenSource: SourceRegionInput = {
			id: 'prose-hyph',
			page: 1,
			order: 2,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.7, width: 0.3, height: 0.2 },
			lines: [
				{ nativeText: 'Build syn-' },
				{ nativeText: 'tax and imple-' },
				{ nativeText: 'mentation trees.' },
			],
			relationships: [],
		};
		expect(
			verifyProseRegion({
				source: hyphenSource,
				outputItems: [{ location: 'md#2', order: 2, kind: 'prose', lines: [] }],
				outputText: 'Build syntax and implementation trees.',
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);

		// Multi-digit superscript (`¹²`) & Markdown footnote (`[^1]`) anchors + dropped footnote rule at extraction!
		const anchorSource: SourceRegionInput = {
			id: 'prose-anch',
			page: 1,
			order: 3,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.8, width: 0.8, height: 0.1 },
			lines: [{ nativeText: 'See appendix¹² and note[^1] for details.' }],
			relationships: [],
		};
		expect(
			verifyProseRegion({
				source: anchorSource,
				outputItems: [{ location: 'md#3', order: 3, kind: 'prose', lines: [] }],
				outputText: 'See appendix<sup>12</sup> and note[1] for details.',
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);
		const missingMultiAnchor = verifyProseRegion({
			source: anchorSource,
			outputItems: [{ location: 'md#3', order: 3, kind: 'prose', lines: [] }],
			outputText: 'See appendix and note[^1] for details.',
			checkpoint: 'transformation',
		});
		expect(missingMultiAnchor.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-footnote-anchor',
			regionId: 'prose-anch',
			page: 1,
			outputLocation: 'md#3',
		});

		const fnRuleSource: SourceRegionInput = {
			id: 'fn-rule',
			page: 1,
			order: 4,
			kind: 'footnote',
			bbox: { x: 0.1, y: 0.9, width: 0.8, height: 0.06 },
			lines: [{ nativeText: '1. Footnote detail.' }],
			marks: [{ kind: 'rule', bbox: { x: 0.1, y: 0.89, width: 0.3, height: 0.005 } }],
			relationships: [],
		};
		const droppedRuleAtExtraction = verifyProseRegion({
			source: fnRuleSource,
			outputItems: [
				{
					location: 'blocks#4',
					page: 1,
					order: 4,
					kind: 'footnote',
					lines: ['1. Footnote detail.'],
				},
			],
			outputText: '1. Footnote detail.',
			checkpoint: 'extraction',
		});
		expect(droppedRuleAtExtraction.findings[0]).toMatchObject({
			category: 'mark',
			detailKind: 'lost-visual-mark',
			regionId: 'fn-rule',
			page: 1,
			outputLocation: 'blocks#4',
		});

		// Missing footnote anchor `[1]` -> FAILS (`missing`, `missing-footnote-anchor`)!
		const missingAnchor = verifyProseRegion({
			source: proseSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'prose', lines: [] }],
			outputText:
				'Compilers parse source files into structured syntax trees. Keep every token intact. Verify the resulting layout carefully.',
			checkpoint: 'transformation',
		});
		expect(missingAnchor.ok).toBe(false);
		expect(missingAnchor.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-footnote-anchor',
			regionId: 'prose-1',
			page: 1,
			outputLocation: 'md#0',
		});

		// Detector box enclosing 12 visible lines while OCR returned only 8 (both pixel-only AND partial-native!)
		const twelveBoxSource: SourceRegionInput = {
			id: 'box-12',
			page: 2,
			order: 0,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
			expectedLineCount: 12,
			lines: Array.from({ length: 12 }, (_, idx) => ({
				...(idx < 8 ? { nativeText: `Line ${idx + 1} text.` } : {}),
				bbox: { x: 0.1, y: 0.1 + idx * 0.045, width: 0.8, height: 0.03 },
			})),
			relationships: [],
		};
		const eightLineOutput = Array.from({ length: 8 }, (_, idx) => `Line ${idx + 1} text.`).join(
			'\n',
		);
		const lineShortfall = verifyProseRegion({
			source: twelveBoxSource,
			outputItems: [
				{
					location: 'blocks#0',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: twelveBoxSource.bbox,
					bboxMeasured: true,
					lines: eightLineOutput.split('\n'),
				},
			],
			outputText: eightLineOutput,
			checkpoint: 'extraction',
		});
		expect(lineShortfall.ok).toBe(false);
		expect(lineShortfall.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-line',
			regionId: 'box-12',
			page: 2,
			outputLocation: 'blocks#0',
		});

		// Explanation order (`precedes`) and prose continuity (`continues`) via full pipeline
		const orderInv: SourceInventoryInput = {
			selectedPages: [1, 2],
			regions: [
				{
					id: 'exp-1',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Explanation introduces the sorting invariant first.' }],
					relationships: [{ relation: 'precedes', targetPage: 1, targetRegionId: 'ex-1' }],
				},
				{
					id: 'ex-1',
					page: 1,
					order: 1,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Example trace demonstrates the swap sequence.' }],
					relationships: [],
				},
				{
					id: 'cont-a',
					page: 1,
					order: 2,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.8, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Split sentence begins near the bottom of page one' }],
					relationships: [{ relation: 'continues', targetPage: 2, targetRegionId: 'cont-b' }],
				},
				{
					id: 'cont-b',
					page: 2,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'and concludes cleanly at the top of page two.' }],
					relationships: [],
				},
			],
		};
		const intactOrderMd = [
			'Explanation introduces the sorting invariant first.',
			'Example trace demonstrates the swap sequence.',
			'Split sentence begins near the bottom of page one and concludes cleanly at the top of page two.',
		].join('\n\n');
		const intactOrderInput = parseTransformationMarkdown(intactOrderMd);
		expect(
			verifyReconciledByKind({
				checkpoint: 'transformation',
				inventory: orderInv,
				input: intactOrderInput,
				reconciled: reconcileCheckpoint('transformation', orderInv, intactOrderInput),
			}).findings,
		).toEqual([]);

		const swappedMd = [
			'Split sentence begins near the bottom of page one',
			'Example trace demonstrates the swap sequence.',
			'Explanation introduces the sorting invariant first.',
			'and concludes cleanly at the top of page two.',
		].join('\n\n');
		const swappedInput = parseTransformationMarkdown(swappedMd);
		const swappedVerified = verifyReconciledByKind({
			checkpoint: 'transformation',
			inventory: orderInv,
			input: swappedInput,
			reconciled: reconcileCheckpoint('transformation', orderInv, swappedInput),
		});
		expect(
			swappedVerified.findings.some(
				f => f.category === 'order' && f.regionId === 'exp-1' && f.page === 1,
			),
		).toBe(true);
		expect(
			swappedVerified.findings.some(
				f => f.category === 'continuity' && f.regionId === 'cont-b' && f.page === 2,
			),
		).toBe(true);
	});

	it('keeps caption continuity checks active for preserved source-image figures', () => {
		const inventory: SourceInventoryInput = {
			selectedPages: [7, 8],
			regions: [
				{
					id: 'figure-7',
					page: 7,
					order: 0,
					kind: 'figure',
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.4 },
					lines: [{ nativeText: 'Diagram label' }],
					relationships: [{ relation: 'caption', targetPage: 8, targetRegionId: 'caption-8' }],
				},
				{
					id: 'caption-8',
					page: 8,
					order: 0,
					kind: 'caption',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
					lines: [{ nativeText: 'Diagram caption' }],
					relationships: [],
				},
			],
		};
		const figureSource = inventory.regions[0];
		if (!figureSource) throw new Error('Expected the figure fixture region.');
		const input: CheckpointInput = {
			items: [
				{
					location: 'pages/page-0007.md#block-1',
					page: 7,
					order: 0,
					kind: 'figure',
					bbox: figureSource.bbox,
					bboxMeasured: true,
					lines: ['Source image fallback for figure on page 7'],
					asset: {
						src: 'figures/page-0007-figure-01.png',
						present: true,
						fallbackReason: 'Diagram labels could not be transcribed safely.',
						fallbackRegionIds: ['figure-7'],
					},
				},
			],
		};
		const reconciled = reconcileCheckpoint('transformation', inventory, input);
		expect(reconciled.regions[0]?.disposition.state).toBe('preserved');

		const verified = verifyReconciledByKind({
			checkpoint: 'transformation',
			inventory,
			input,
			reconciled,
		});
		expect(verified.findings).toContainEqual(
			expect.objectContaining({
				category: 'continuity',
				detailKind: 'lost-caption-link',
				regionId: 'figure-7',
			}),
		);

		const uncertainInventory: SourceInventoryInput = {
			...inventory,
			regions: inventory.regions.map(region =>
				region.id === 'figure-7' ? { ...region, uncertainClassification: true } : region,
			),
		};
		const uncertainVerified = verifyReconciledByKind({
			checkpoint: 'transformation',
			inventory: uncertainInventory,
			input,
			reconciled: reconcileCheckpoint('transformation', uncertainInventory, input),
		});
		expect(uncertainVerified.findings).toContainEqual(
			expect.objectContaining({
				category: 'uncertain',
				detailKind: 'uncertain-classification',
				regionId: 'figure-7',
			}),
		);
		expect(uncertainVerified.findings).toContainEqual(
			expect.objectContaining({
				category: 'continuity',
				detailKind: 'lost-caption-link',
				regionId: 'figure-7',
			}),
		);
	});

	it('verifies code: checks blank rows, printed line numbering, nesting indentation, and rejects plausible syntax completion', () => {
		const codeSource: SourceRegionInput = {
			id: 'code-1',
			page: 3,
			order: 0,
			kind: 'code',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.3 },
			lines: [
				{ nativeText: '1  if (ready) {', leadingSpaces: 0 },
				{ nativeText: '2      run(task)', leadingSpaces: 4 },
				{ nativeText: '' },
				{ nativeText: '3      log(task)', leadingSpaces: 4 },
			],
			relationships: [],
		};

		const intactText = '1  if (ready) {\n2      run(task)\n\n3      log(task)';
		expect(
			verifyCodeRegion({
				source: codeSource,
				outputItems: [{ location: 'md#0', order: 0, kind: 'code', lines: intactText.split('\n') }],
				outputText: intactText,
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);

		// Missing physical code line when native text exists -> `missing` (`missing-line`)
		const droppedLine = verifyCodeRegion({
			source: codeSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'code', lines: [] }],
			outputText: '1  if (ready) {\n2      run(task)',
			checkpoint: 'transformation',
		});
		expect(droppedLine.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-line',
			page: 3,
			regionId: 'code-1',
			outputLocation: 'md#0',
		});

		// Numbered code that counts blank lines (1, 2, <blank=3>, 4) -> intact passes, losing numbering fails!
		const blankNumberedSource: SourceRegionInput = {
			id: 'code-blank-num',
			page: 3,
			order: 2,
			kind: 'code',
			bbox: { x: 0.1, y: 0.6, width: 0.8, height: 0.2 },
			lines: [
				{ nativeText: '1  let a = 1' },
				{ nativeText: '2  let b = 2' },
				{ nativeText: '' },
				{ nativeText: '4  return a + b' },
			],
			relationships: [],
		};
		expect(
			verifyCodeRegion({
				source: blankNumberedSource,
				outputItems: [{ location: 'md#2', order: 2, kind: 'code', lines: [] }],
				outputText: '1  let a = 1\n2  let b = 2\n\n4  return a + b',
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);
		expect(
			verifyCodeRegion({
				source: blankNumberedSource,
				outputItems: [{ location: 'md#2', order: 2, kind: 'code', lines: [] }],
				outputText: 'let a = 1\nlet b = 2\n\nreturn a + b',
				checkpoint: 'transformation',
			}).findings[0],
		).toMatchObject({
			category: 'missing',
			detailKind: 'line-numbering-lost',
			page: 3,
			regionId: 'code-blank-num',
			outputLocation: 'md#2',
		});

		// Missing significant blank row -> `missing` (`missing-blank-row`)
		const noBlank = verifyCodeRegion({
			source: codeSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'code', lines: [] }],
			outputText: '1  if (ready) {\n2      run(task)\n3      log(task)',
			checkpoint: 'transformation',
		});
		expect(noBlank.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-blank-row',
			page: 3,
			regionId: 'code-1',
			outputLocation: 'md#0',
		});

		// Stripped printed line numbering -> `missing` (`line-numbering-lost`)
		const noNums = verifyCodeRegion({
			source: codeSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'code', lines: [] }],
			outputText: 'if (ready) {\n    run(task)\n\n    log(task)',
			checkpoint: 'transformation',
		});
		expect(noNums.findings).toContainEqual(
			expect.objectContaining({
				category: 'missing',
				detailKind: 'line-numbering-lost',
				page: 3,
				regionId: 'code-1',
				outputLocation: 'md#0',
			}),
		);

		// Flattened indentation/nesting -> `mark` (`indentation-altered`)
		const flatSource: SourceRegionInput = {
			id: 'code-indent',
			page: 3,
			order: 1,
			kind: 'code',
			bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.2 },
			lines: [{ nativeText: 'def f():' }, { nativeText: '    return 1' }],
			relationships: [],
		};
		const flattened = verifyCodeRegion({
			source: flatSource,
			outputItems: [{ location: 'md#1', order: 1, kind: 'code', lines: [] }],
			outputText: 'def f():\nreturn 1',
			checkpoint: 'transformation',
		});
		expect(flattened.findings[0]).toMatchObject({
			category: 'mark',
			detailKind: 'indentation-altered',
			page: 3,
			regionId: 'code-indent',
			outputLocation: 'md#1',
		});

		// Synthesizing an extra closing brace `}` based on plausibility -> `contradiction` (`syntax-completed`)!
		const completedSyntax = verifyCodeRegion({
			source: codeSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'code', lines: [] }],
			outputText: '1  if (ready) {\n2      run(task)\n\n3      log(task)\n}',
			checkpoint: 'transformation',
		});
		expect(completedSyntax.findings).toContainEqual(
			expect.objectContaining({
				category: 'contradiction',
				detailKind: 'syntax-completed',
				page: 3,
				regionId: 'code-1',
				outputLocation: 'md#0',
			}),
		);
	});

	it('verifies tables: proves two visually different grids with identical cell text are NOT equivalent, plus checks spans, columns and empty cells', () => {
		// 1) Two visually different grids with IDENTICAL cell text (`Tide|Limit`, `Low|`, `High|4`)
		const markedHtml =
			'<table><tr><td>Tide</td><td>Limit</td></tr><tr><td>Low</td><td></td></tr><tr><td>High</td><td><u>4</u></td></tr></table>';
		const unmarkedHtml =
			'<table><tr><td>Tide</td><td>Limit</td></tr><tr><td>Low</td><td></td></tr><tr><td>High</td><td>4</td></tr></table>';
		const movedMarkHtml =
			'<table><tr><td>Tide</td><td>Limit</td></tr><tr><td><u>Low</u></td><td></td></tr><tr><td>High</td><td>4</td></tr></table>';
		const equiv = areTablesVisuallyEquivalent({ text: markedHtml }, { text: unmarkedHtml });
		expect(equiv.equivalent).toBe(false);
		expect(equiv.differences).toContain('Missing visual mark "underline"');
		// Moving underline to a different cell MUST also report non-equivalence!
		expect(
			areTablesVisuallyEquivalent({ text: markedHtml }, { text: movedMarkHtml }).equivalent,
		).toBe(false);
		// Changing Markdown column alignment direction (:--- vs ---:) MUST report non-equivalence!
		expect(
			areTablesVisuallyEquivalent(
				{ text: '| A | B |\n| :--- | ---: |\n| 1 | 2 |' },
				{ text: '| A | B |\n| ---: | :--- |\n| 1 | 2 |' },
			).equivalent,
		).toBe(false);

		// 2) Source table with empty cell, colspan, and underline mark
		const tableSource: SourceRegionInput = {
			id: 'tbl-1',
			page: 2,
			order: 0,
			kind: 'table',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.25 },
			lines: [{ nativeText: 'Header' }, { nativeText: 'Low|' }, { nativeText: 'High|4' }],
			tableSpans: [{ row: 0, col: 0, rowSpan: 1, colSpan: 2 }],
			marks: [{ kind: 'underline', bbox: { x: 0.5, y: 0.3, width: 0.05, height: 0.01 } }],
			relationships: [],
		};

		const intactTableHtml =
			'<table><tr><th colspan="2">Header</th></tr><tr><td>Low</td><td></td></tr><tr><td>High</td><td><u>4</u></td></tr></table>';
		expect(
			verifyTableRegion({
				source: tableSource,
				outputItems: [{ location: 'md#0', order: 0, kind: 'table', lines: [intactTableHtml] }],
				outputText: intactTableHtml,
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);

		// Valid HTML `rowspan="2"` compared against pipe source + `tableSpans` -> ZERO false positives!
		const rowspanSource: SourceRegionInput = {
			id: 'tbl-rowspan',
			page: 2,
			order: 1,
			kind: 'table',
			bbox: { x: 0.1, y: 0.5, width: 0.8, height: 0.2 },
			lines: [{ nativeText: 'Group|Val1' }, { nativeText: '|Val2' }],
			tableSpans: [{ row: 0, col: 0, rowSpan: 2, colSpan: 1 }],
			relationships: [],
		};
		const rowspanHtml =
			'<div><TABLE><tr><td rowspan="2">Group</td><td>Val1</td></tr><tr><td>Val2</td></tr></TABLE></div>';
		expect(
			verifyTableRegion({
				source: rowspanSource,
				outputItems: [{ location: 'md#1', order: 1, kind: 'table', lines: [rowspanHtml] }],
				outputText: rowspanHtml,
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);

		// Dropped cell value (`4` -> ``) -> `missing` (`missing-table-cell`)
		const droppedCellHtml = intactTableHtml.replace('<u>4</u>', '<u></u>');
		const droppedCell = verifyTableRegion({
			source: tableSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'table', lines: [droppedCellHtml] }],
			outputText: droppedCellHtml,
			checkpoint: 'transformation',
		});
		expect(droppedCell.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-table-cell',
			page: 2,
			regionId: 'tbl-1',
			outputLocation: 'md#0',
		});

		// Lost underline mark -> `mark` (`lost-visual-mark`)
		const lostMarkHtml = intactTableHtml.replace('<u>4</u>', '4');
		const lostMark = verifyTableRegion({
			source: tableSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'table', lines: [lostMarkHtml] }],
			outputText: lostMarkHtml,
			checkpoint: 'transformation',
		});
		expect(lostMark.findings[0]).toMatchObject({
			category: 'mark',
			detailKind: 'lost-visual-mark',
			page: 2,
			regionId: 'tbl-1',
			outputLocation: 'md#0',
		});

		// Filled intentionally empty cell with "N/A" -> `contradiction` (`empty-cell-altered`)
		const filledEmptyHtml = intactTableHtml.replace('<td></td>', '<td>N/A</td>');
		const filledEmpty = verifyTableRegion({
			source: tableSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'table', lines: [filledEmptyHtml] }],
			outputText: filledEmptyHtml,
			checkpoint: 'transformation',
		});
		expect(filledEmpty.findings[0]).toMatchObject({
			category: 'contradiction',
			detailKind: 'empty-cell-altered',
			page: 2,
			regionId: 'tbl-1',
			outputLocation: 'md#0',
		});

		// Lost colspan -> `contradiction` (`table-span-mismatch`)
		const lostSpanHtml = intactTableHtml.replace('colspan="2"', '');
		const lostSpan = verifyTableRegion({
			source: tableSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'table', lines: [lostSpanHtml] }],
			outputText: lostSpanHtml,
			checkpoint: 'transformation',
		});
		expect(lostSpan.findings).toContainEqual(
			expect.objectContaining({
				category: 'contradiction',
				detailKind: 'table-span-mismatch',
				page: 2,
				regionId: 'tbl-1',
				outputLocation: 'md#0',
			}),
		);
	});

	it('verifies equations: checks bounds, fractions, operators, indices, vertical grouping, and distinguishes omitted component vs misread glyph', () => {
		const eqSource: SourceRegionInput = {
			id: 'eq-1',
			page: 4,
			order: 0,
			kind: 'equation',
			bbox: { x: 0.2, y: 0.3, width: 0.6, height: 0.1 },
			lines: [{ nativeText: 'S = \\sum (x_i^2) / n' }],
			relationships: [],
		};

		// Intact equation (including Unicode/HTML rendering & split extraction boxes!) -> PASSES
		expect(
			verifyEquationRegion({
				source: eqSource,
				outputItems: [
					{
						location: 'blocks#0',
						page: 4,
						order: 0,
						kind: 'equation',
						bbox: { x: 0.2, y: 0.3, width: 0.3, height: 0.1 },
						bboxMeasured: true,
						lines: ['S = ∑ (x<sub>i</sub><sup>2</sup>)'],
					},
					{
						location: 'blocks#1',
						page: 4,
						order: 1,
						kind: 'equation',
						bbox: { x: 0.5, y: 0.3, width: 0.3, height: 0.1 },
						bboxMeasured: true,
						lines: ['/ n'],
					},
				],
				outputText: 'S = ∑ (x<sub>i</sub><sup>2</sup>) / n',
				checkpoint: 'extraction',
			}).ok,
		).toBe(true);

		// Nested LaTeX fraction `\frac{x^{2}}{n}` matches inline `x^2 / n` and catches lost fraction!
		const nestedFracSource: SourceRegionInput = {
			id: 'eq-frac',
			page: 4,
			order: 1,
			kind: 'equation',
			bbox: { x: 0.2, y: 0.5, width: 0.4, height: 0.1 },
			lines: [{ nativeText: 'y = \\frac{x^{2}}{n}' }],
			relationships: [],
		};
		expect(
			verifyEquationRegion({
				source: nestedFracSource,
				outputItems: [{ location: 'md#1', order: 1, kind: 'equation', lines: [] }],
				outputText: 'y = x² / n',
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);
		expect(
			verifyEquationRegion({
				source: nestedFracSource,
				outputItems: [{ location: 'md#1', order: 1, kind: 'equation', lines: [] }],
				outputText: 'y = x^{2} n',
				checkpoint: 'transformation',
			}).findings[0],
		).toMatchObject({
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: 4,
			regionId: 'eq-frac',
			outputLocation: 'md#1',
		});

		// Clipped equation bounds -> `clipped` (`equation-clipped`)
		const clipped = verifyEquationRegion({
			source: eqSource,
			outputItems: [
				{
					location: 'blocks#0',
					page: 4,
					order: 0,
					kind: 'equation',
					bbox: { x: 0.2, y: 0.3, width: 0.35, height: 0.1 },
					bboxMeasured: true,
					lines: ['S = \\sum (x_i^2) / n'],
				},
			],
			outputText: 'S = \\sum (x_i^2) / n',
			checkpoint: 'extraction',
		});
		expect(clipped.findings[0]).toMatchObject({
			category: 'clipped',
			detailKind: 'equation-clipped',
			page: 4,
			regionId: 'eq-1',
			outputLocation: 'blocks#0',
		});

		// Omitted exponent/index `^2` -> `missing` (`omitted-equation-component`)
		const omittedIndex = verifyEquationRegion({
			source: eqSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'equation', lines: [] }],
			outputText: 'S = \\sum (x_i) / n',
			checkpoint: 'transformation',
		});
		expect(omittedIndex.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'omitted-equation-component',
			page: 4,
			regionId: 'eq-1',
			outputLocation: 'md#0',
		});

		// Single misread glyph (`n` -> `m`) with intact skeleton -> distinctly classified as `misread-equation-glyph`!
		const misreadGlyph = verifyEquationRegion({
			source: eqSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'equation', lines: [] }],
			outputText: 'S = \\sum (x_i^2) / m',
			checkpoint: 'transformation',
		});
		expect(misreadGlyph.findings[0]).toMatchObject({
			category: 'contradiction',
			detailKind: 'misread-equation-glyph',
			page: 4,
			regionId: 'eq-1',
			outputLocation: 'md#0',
		});
	});

	it('verifies figures: detects cropped labels, missing labels, missing connectors, and lost cross-page caption links', () => {
		const figSource: SourceRegionInput = {
			id: 'fig-1',
			page: 3,
			order: 0,
			kind: 'figure',
			bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
			lines: [{ nativeText: 'A' }, { nativeText: 'B' }],
			marks: [{ kind: 'arrow', bbox: { x: 0.3, y: 0.35, width: 0.3, height: 0.05 } }],
			relationships: [{ relation: 'caption', targetPage: 4, targetRegionId: 'cap-1' }],
		};

		const intactSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 60"><path d="M60 30 H180"/><text x="22" y="39">A</text><text x="202" y="39">B</text></svg>';
		const croppedLabelSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 175 60"><path d="M60 30 H170"/><text x="22" y="39">A</text><text x="202" y="39">B</text></svg>';
		const clippedYPathSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 60"><path d="M60 30 L180 95"/><text x="22" y="39">A</text><text x="202" y="39">B</text></svg>';
		const noConnectorSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 60"><text x="22" y="39">A</text><text x="202" y="39">B</text></svg>';

		const presentCaptionMap = new Map([
			[
				'cap-1',
				{
					id: 'cap-1',
					page: 4,
					order: 0,
					kind: 'caption' as const,
					bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.05 },
					relationships: [],
					outputs: [{ location: 'md#1' }],
					observations: [],
					disposition: { state: 'verified' as const, evidence: 'ok' },
					findings: [],
				},
			],
		]);

		// Intact figure + present next-page caption -> PASSES
		expect(
			verifyFigureRegion({
				source: figSource,
				outputItems: [
					{
						location: 'md#0',
						order: 0,
						kind: 'figure',
						lines: [],
						asset: { src: 'path.svg', present: true, svgContent: intactSvg },
					},
				],
				checkpoint: 'transformation',
				allReconciled: presentCaptionMap,
			}).ok,
		).toBe(true);

		// Partial page range (page 4 excluded from selectedPages) -> NO false-positive lost-caption-link!
		expect(
			verifyFigureRegion({
				source: figSource,
				outputItems: [
					{
						location: 'md#0',
						order: 0,
						kind: 'figure',
						lines: [],
						asset: { src: 'path.svg', present: true, svgContent: intactSvg },
					},
				],
				checkpoint: 'transformation',
				allReconciled: new Map(),
				selectedPages: new Set([3]),
			}).ok,
		).toBe(true);

		// Cropped label "B" outside viewBox -> `clipped` (`cropped-figure-label`)
		const cropped = verifyFigureRegion({
			source: figSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'figure',
					lines: [],
					asset: { src: 'path.svg', present: true, svgContent: croppedLabelSvg },
				},
			],
			checkpoint: 'transformation',
			allReconciled: presentCaptionMap,
		});
		expect(cropped.findings[0]).toMatchObject({
			category: 'clipped',
			detailKind: 'cropped-figure-label',
			page: 3,
			regionId: 'fig-1',
			outputLocation: 'md#0',
		});

		// SVG `<path>` clipped along Y axis -> `clipped` (`missing-figure-connector`)
		const clippedPath = verifyFigureRegion({
			source: figSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'figure',
					lines: [],
					asset: { src: 'path.svg', present: true, svgContent: clippedYPathSvg },
				},
			],
			checkpoint: 'transformation',
			allReconciled: presentCaptionMap,
		});
		expect(clippedPath.findings[0]).toMatchObject({
			category: 'clipped',
			detailKind: 'missing-figure-connector',
			page: 3,
			regionId: 'fig-1',
			outputLocation: 'md#0',
		});

		// Missing arrow connector (both SVG & non-SVG extraction with `marks: undefined`) -> `missing`
		const noConn = verifyFigureRegion({
			source: figSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'figure',
					lines: [],
					asset: { src: 'path.svg', present: true, svgContent: noConnectorSvg },
				},
			],
			checkpoint: 'transformation',
			allReconciled: presentCaptionMap,
		});
		expect(noConn.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-figure-connector',
			page: 3,
			regionId: 'fig-1',
			outputLocation: 'md#0',
		});

		const noNonSvgConn = verifyFigureRegion({
			source: figSource,
			outputItems: [{ location: 'blocks#0', page: 3, order: 0, kind: 'figure', lines: ['A', 'B'] }],
			checkpoint: 'extraction',
			allReconciled: presentCaptionMap,
		});
		expect(noNonSvgConn.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-figure-connector',
			page: 3,
			regionId: 'fig-1',
			outputLocation: 'blocks#0',
		});

		// Lost cross-page caption link (page 4 caption missing!) -> `continuity` (`lost-caption-link`)
		const missingCaptionMap = new Map([
			[
				'cap-1',
				{
					id: 'cap-1',
					page: 4,
					order: 0,
					kind: 'caption' as const,
					bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.05 },
					relationships: [],
					outputs: [],
					observations: [],
					disposition: { state: 'missing' as const, reason: 'missing' },
					findings: [],
				},
			],
		]);
		const lostCap = verifyFigureRegion({
			source: figSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'figure',
					lines: [],
					asset: { src: 'path.svg', present: true, svgContent: intactSvg },
				},
			],
			checkpoint: 'transformation',
			allReconciled: missingCaptionMap,
			selectedPages: new Set([3, 4]),
		});
		expect(lostCap.findings[0]).toMatchObject({
			category: 'continuity',
			detailKind: 'lost-caption-link',
			page: 3,
			regionId: 'fig-1',
			outputLocation: 'md#0',
		});
	});

	it('verifies headings: checks opening numerals, hierarchy, navigation targets, anti-masking, and preserves uncertain evidence', () => {
		const chSource: SourceRegionInput = {
			id: 'h-ch3',
			page: 1,
			order: 0,
			kind: 'heading',
			headingLevel: 1,
			expectInNavigation: true,
			expectedSectionHref: 'ch3.xhtml',
			bbox: { x: 0.1, y: 0.1, width: 0.7, height: 0.06 },
			lines: [{ nativeText: 'Chapter 3: Balanced Trees' }],
			relationships: [],
		};
		const subSource: SourceRegionInput = {
			id: 'h-3-1',
			page: 1,
			order: 1,
			kind: 'heading',
			bbox: { x: 0.1, y: 0.2, width: 0.6, height: 0.05 },
			lines: [{ nativeText: '3.1 Rotations' }],
			relationships: [],
		};

		// Intact heading + valid TOC target (even with duplicate heading labels in TOC!) -> PASSES
		expect(
			verifyHeadingRegion({
				source: chSource,
				outputItems: [
					{
						location: 'md#0',
						order: 0,
						kind: 'heading',
						headingLevel: 1,
						sectionHref: 'ch3.xhtml',
						lines: ['Chapter 3: Balanced Trees'],
					},
				],
				outputText: 'Chapter 3: Balanced Trees',
				checkpoint: 'transformation',
				navigationTargets: [
					{ label: 'Chapter 3: Balanced Trees', href: 'ch1.xhtml', level: 1 },
					{ label: 'Chapter 3: Balanced Trees', href: 'ch3.xhtml', level: 1 },
				],
			}).ok,
		).toBe(true);

		// Wrong sectionHref placement OR wrong nav level -> caught!
		const wrongSection = verifyHeadingRegion({
			source: chSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'heading',
					headingLevel: 1,
					sectionHref: 'ch4.xhtml',
					lines: ['Chapter 3: Balanced Trees'],
				},
			],
			outputText: 'Chapter 3: Balanced Trees',
			checkpoint: 'transformation',
			navigationTargets: [{ label: 'Chapter 3: Balanced Trees', href: 'ch3.xhtml', level: 2 }],
		});
		expect(wrongSection.findings).toContainEqual(
			expect.objectContaining({
				category: 'contradiction',
				detailKind: 'navigation-target-mismatch',
				page: 1,
				regionId: 'h-ch3',
				outputLocation: 'md#0',
			}),
		);
		expect(wrongSection.findings).toContainEqual(
			expect.objectContaining({
				category: 'contradiction',
				detailKind: 'heading-hierarchy-invalid',
				page: 1,
				regionId: 'h-ch3',
				outputLocation: 'md#0',
			}),
		);

		// Dropped opening numeral -> `missing` (`heading-numeral-lost`)
		const droppedNum = verifyHeadingRegion({
			source: chSource,
			outputItems: [
				{ location: 'md#0', order: 0, kind: 'heading', headingLevel: 1, lines: ['Balanced Trees'] },
			],
			outputText: 'Balanced Trees',
			checkpoint: 'transformation',
			navigationTargets: [{ label: 'Balanced Trees', href: 'ch3.xhtml', level: 1 }],
		});
		expect(droppedNum.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'heading-numeral-lost',
			page: 1,
			regionId: 'h-ch3',
			outputLocation: 'md#0',
		});

		// Wrong navigation target href -> `contradiction` (`navigation-target-mismatch`)
		const wrongHref = verifyHeadingRegion({
			source: chSource,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'heading',
					headingLevel: 1,
					lines: ['Chapter 3: Balanced Trees'],
				},
			],
			outputText: 'Chapter 3: Balanced Trees',
			checkpoint: 'transformation',
			navigationTargets: [{ label: 'Chapter 3: Balanced Trees', href: 'ch9.xhtml', level: 1 }],
		});
		expect(wrongHref.findings[0]).toMatchObject({
			category: 'contradiction',
			detailKind: 'navigation-target-mismatch',
			page: 1,
			regionId: 'h-ch3',
			outputLocation: 'md#0',
		});

		// Hierarchy inversion (`3.1` subsection at H1 beneath parent `3` at H2) -> `order` (`heading-hierarchy-invalid`)
		const invertedHier = verifyHeadingRegion({
			source: subSource,
			outputItems: [
				{ location: 'md#1', order: 1, kind: 'heading', headingLevel: 1, lines: ['3.1 Rotations'] },
			],
			outputText: '3.1 Rotations',
			checkpoint: 'transformation',
			previousHeadings: [{ numeral: { raw: '3', normalized: 'num:3', depth: 1 }, level: 2 }],
		});
		expect(invertedHier.findings[0]).toMatchObject({
			category: 'order',
			detailKind: 'heading-hierarchy-invalid',
			page: 1,
			regionId: 'h-3-1',
			outputLocation: 'md#1',
		});

		// Anti-masking + uncertain classification evidence preservation across ALL kinds (including code/table!)
		// + empty `<nav>` still flags missing navigation targets!
		const bigParagraph = Array.from(
			{ length: 40 },
			(_, i) => `Sentence number ${i + 1} stays fully intact.`,
		).join(' ');
		const mixedInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'huge-prose',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.5 },
					lines: [{ nativeText: bigParagraph }],
					relationships: [],
				},
				{
					id: 'tiny-heading',
					page: 1,
					order: 1,
					kind: 'heading',
					bbox: { x: 0.1, y: 0.65, width: 0.3, height: 0.04 },
					lines: [{ nativeText: '2. Summary' }],
					relationships: [],
				},
				{
					id: 'nav-heading',
					page: 1,
					order: 2,
					kind: 'heading',
					expectInNavigation: true,
					bbox: { x: 0.1, y: 0.72, width: 0.4, height: 0.04 },
					lines: [{ nativeText: '3. Appendix' }],
					relationships: [],
				},
				{
					id: 'uncertain-code',
					page: 1,
					order: 3,
					kind: 'code',
					uncertainClassification: true,
					bbox: { x: 0.1, y: 0.85, width: 0.3, height: 0.04 },
					lines: [{ nativeText: 'x = 42' }],
					relationships: [],
				},
			],
		};
		const md = `${bigParagraph}\n\n# 3. Appendix\n\n\`\`\`\nx = 42\n\`\`\``;
		const input = parseTransformationMarkdown(md);
		input.items.push({
			location: 'nav.xhtml',
			order: 99,
			kind: 'prose',
			generatedRole: 'navigation',
			lines: ['<nav epub:type="toc"><ol></ol></nav>'],
			text: '<nav epub:type="toc"><ol></ol></nav>',
		});
		const base = reconcileCheckpoint('transformation', mixedInv, input);
		const verified = verifyReconciledByKind({
			checkpoint: 'transformation',
			inventory: mixedInv,
			input,
			reconciled: base,
		});

		expect(verified.regions.find(r => r.id === 'huge-prose')?.disposition.state).toBe('verified');
		expect(verified.regions.find(r => r.id === 'tiny-heading')?.disposition.state).toBe('missing');
		expect(verified.regions.find(r => r.id === 'uncertain-code')?.disposition.state).toBe(
			'uncertain',
		);
		expect(verified.preservedEvidence).toHaveLength(1);
		expect(verified.preservedEvidence[0]).toMatchObject({
			regionId: 'uncertain-code',
			page: 1,
			outputText: 'x = 42',
		});
		expect(verified.findings).toContainEqual(
			expect.objectContaining({
				category: 'missing',
				detailKind: 'navigation-target-missing',
				regionId: 'nav-heading',
				page: 1,
			}),
		);

		// Downstream transformation defect after an `uncertain` or `mark` extraction finding MUST NOT be swallowed!
		const downstreamInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'fn-downstream',
					page: 1,
					order: 0,
					kind: 'footnote',
					bbox: { x: 0.1, y: 0.85, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Important footnote content that later disappears.' }],
					marks: [{ kind: 'rule', bbox: { x: 0.1, y: 0.84, width: 0.3, height: 0.005 } }],
					relationships: [],
				},
			],
		};
		const multi = reconcileAndVerifyCheckpoints(downstreamInv, {
			extraction: {
				items: [
					{
						location: 'blocks#0',
						page: 1,
						order: 0,
						kind: 'footnote',
						bbox: { x: 0.1, y: 0.85, width: 0.8, height: 0.1 },
						bboxMeasured: true,
						lines: ['Important footnote content that later disappears.'],
					},
				],
			},
			transformation: { items: [] },
		});
		expect(multi.earliestFindings).toContainEqual(
			expect.objectContaining({
				earliestCheckpoint: 'extraction',
				category: 'mark',
				regionId: 'fn-downstream',
			}),
		);
		expect(multi.earliestFindings).toContainEqual(
			expect.objectContaining({
				earliestCheckpoint: 'transformation',
				category: 'missing',
				regionId: 'fn-downstream',
			}),
		);
	});

	it('handles Round 2 edge cases: OCR typo LCS alignment, footnote-terminated sentence split, table mark de-dup & HTML alignment, nested fractions & < > math, SVG Z reset, and hallucination attribution', () => {
		// 1) OCR typo on common word & first two words does NOT trigger false `missing-sentence`;
		//    sentence terminated by `[^1]` still splits before short sentence `"Pause."`.
		const typoSource: SourceRegionInput = {
			id: 'prose-typo',
			page: 1,
			order: 0,
			kind: 'prose',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
			lines: [
				{
					nativeText:
						'Alpha beta gamma the delta epsilon zeta eta theta iota. Next sentence mentions the word again.[^1] Pause.',
				},
			],
			relationships: [],
		};
		expect(
			verifyProseRegion({
				source: typoSource,
				outputItems: [{ location: 'md#0', order: 0, kind: 'prose', lines: [] }],
				outputText:
					'Alhpa btea gamma teh delta epsilon zeta eta theta iota. Next sentence mentions the word again.[^1] Pause.',
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);
		const droppedPause = verifyProseRegion({
			source: typoSource,
			outputItems: [{ location: 'md#0', order: 0, kind: 'prose', lines: [] }],
			outputText:
				'Alpha beta gamma the delta epsilon zeta eta theta iota. Next sentence mentions the word again.[^1]',
			checkpoint: 'transformation',
		});
		expect(droppedPause.findings[0]).toMatchObject({
			category: 'missing',
			detailKind: 'missing-sentence',
			regionId: 'prose-typo',
			page: 1,
		});

		// 2) Table: inline `<u>` + item.marks MUST NOT double-count 1 underline as 2, AND GFM alignment lost in HTML is caught!
		const twoMarkTable: SourceRegionInput = {
			id: 'tbl-2u',
			page: 2,
			order: 0,
			kind: 'table',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
			lines: [
				{ nativeText: '| A | B |' },
				{ nativeText: '| :--- | ---: |' },
				{ nativeText: '| 1 | 2 |' },
			],
			marks: [
				{ kind: 'underline', bbox: { x: 0.1, y: 0.1, width: 0.1, height: 0.01 } },
				{ kind: 'underline', bbox: { x: 0.5, y: 0.1, width: 0.1, height: 0.01 } },
			],
			relationships: [],
		};
		const oneUnderlineHtml =
			'<table><tr><td>A</td><td>B</td></tr><tr><td><u>1</u></td><td>2</td></tr></table>';
		const twoMarkCheck = verifyTableRegion({
			source: twoMarkTable,
			outputItems: [
				{
					location: 'md#0',
					order: 0,
					kind: 'table',
					marks: [{ kind: 'underline', bbox: { x: 0.1, y: 0.1, width: 0.1, height: 0.01 } }],
					lines: [oneUnderlineHtml],
				},
			],
			outputText: oneUnderlineHtml,
			checkpoint: 'transformation',
		});
		expect(
			twoMarkCheck.findings.filter(f => f.detailKind === 'lost-visual-mark').length,
		).toBeGreaterThanOrEqual(2);

		// 3) Equation: `< ... >` math preserved, nested `\frac{\frac{a}{b}}{c}` counted as 2, and `x_2` <-> `x^2` caught!
		const mathAngleSource: SourceRegionInput = {
			id: 'eq-angle',
			page: 4,
			order: 0,
			kind: 'equation',
			bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.1 },
			lines: [{ nativeText: 'a < b + c > d' }],
			relationships: [],
		};
		expect(
			verifyEquationRegion({
				source: mathAngleSource,
				outputItems: [{ location: 'md#0', order: 0, kind: 'equation', lines: [] }],
				outputText: 'a < d',
				checkpoint: 'transformation',
			}).ok,
		).toBe(false);

		const nestedFrac2: SourceRegionInput = {
			id: 'eq-nested2',
			page: 4,
			order: 1,
			kind: 'equation',
			bbox: { x: 0.1, y: 0.2, width: 0.6, height: 0.1 },
			lines: [{ nativeText: 'z = \\frac{\\frac{a}{b}}{c}' }],
			relationships: [],
		};
		expect(
			verifyEquationRegion({
				source: nestedFrac2,
				outputItems: [{ location: 'md#1', order: 1, kind: 'equation', lines: [] }],
				outputText: 'z = \\frac{a b}{c}',
				checkpoint: 'transformation',
			}).findings[0],
		).toMatchObject({ category: 'missing', detailKind: 'omitted-equation-component' });

		const subSupSource: SourceRegionInput = {
			id: 'eq-sub',
			page: 4,
			order: 2,
			kind: 'equation',
			bbox: { x: 0.1, y: 0.3, width: 0.4, height: 0.1 },
			lines: [{ nativeText: 'y = x_2' }],
			relationships: [],
		};
		expect(
			verifyEquationRegion({
				source: subSupSource,
				outputItems: [{ location: 'md#2', order: 2, kind: 'equation', lines: [] }],
				outputText: 'y = x^2',
				checkpoint: 'transformation',
			}).findings[0],
		).toMatchObject({ category: 'contradiction', detailKind: 'omitted-equation-component' });

		// 4) SVG `Z` resets current point to subpath start so `M 10 30 L 170 30 Z m 10 0` is NOT falsely clipped!
		const svgZSource: SourceRegionInput = {
			id: 'fig-z',
			page: 5,
			order: 0,
			kind: 'figure',
			bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
			lines: [{ nativeText: 'A' }],
			marks: [{ kind: 'arrow', bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 } }],
			relationships: [],
		};
		expect(
			verifyFigureRegion({
				source: svgZSource,
				outputItems: [
					{
						location: 'md#0',
						order: 0,
						kind: 'figure',
						lines: [],
						asset: {
							src: 'z.svg',
							present: true,
							svgContent:
								'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 175 60"><path d="M 10 30 L 170 30 Z m 10 0 l 20 0"/><text x="20" y="30">A</text></svg>',
						},
					},
				],
				checkpoint: 'transformation',
			}).ok,
		).toBe(true);

		// 5) Extraction contradiction hallucination does NOT leak as a spurious transformation `unsupported` finding!
		const hallInv: SourceInventoryInput = {
			selectedPages: [1],
			regions: [
				{
					id: 'r-real',
					page: 1,
					order: 0,
					kind: 'prose',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					lines: [{ nativeText: 'Original book text on page one.' }],
					relationships: [],
				},
			],
		};
		const hallRes = reconcileAndVerifyCheckpoints(hallInv, {
			extraction: {
				items: [
					{
						location: 'blocks#0',
						page: 1,
						order: 0,
						kind: 'prose',
						bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
						bboxMeasured: true,
						lines: ['Completely fabricated extraction hallucination text.'],
					},
				],
			},
			transformation: parseTransformationMarkdown(
				'Completely fabricated extraction hallucination text.',
			),
		});
		expect(hallRes.earliestFailingCheckpoint).toBe('extraction');
		expect(
			hallRes.earliestFindings.some(
				f => f.earliestCheckpoint === 'transformation' && f.category === 'unsupported',
			),
		).toBe(false);
	});
});
