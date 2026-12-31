import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	type CapturedBlockProvenance,
	persistOcrProvenance,
	recordSubstitutions,
	snapshotText,
} from '../../src/coverage/provenance.ts';
import { writeBookManifest, writePageFile } from '../../src/markdown/page-serializer.ts';
import { attachMineruGlmProvenance } from '../../src/ocr/mineru-provider.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const bbox = { x: 0.1, y: 0.2, width: 0.7, height: 0.04 };

function page(text: string): PageDocument {
	return {
		frontmatter: {
			page: 1,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks: [
			{
				id: 'p1-b1',
				kind: 'paragraph',
				text,
				bbox,
				confidence: { composite: 1, ocr: 1, dictionary: 1, garble: 1, flagged: false, reasons: [] },
			},
		],
	};
}

describe('automated substitution audit', () => {
	it('records before and after text for each changed block and ignores unchanged blocks', () => {
		const document = page('The runtime is O(n).');
		const snapshot = snapshotText([document]);
		const changedBlock = document.blocks[0];
		if (!changedBlock) throw new Error('Expected test block');
		changedBlock.text = 'The runtime is O(n) exactly.';
		const unchanged = page('A stable paragraph.');
		const combined = [document, unchanged];
		const snapshotCombined = new Map(snapshot);
		snapshotCombined.set('2:p2-b1', 'A stable paragraph.');
		unchanged.frontmatter.page = 2;
		const unchangedBlock = unchanged.blocks[0];
		if (!unchangedBlock) throw new Error('Expected unchanged block');
		unchangedBlock.id = 'p2-b1';

		const substitutions = new Map();
		recordSubstitutions(
			snapshotCombined,
			combined,
			{ rule: 'test-rule', evidence: ['source-pixels'] },
			substitutions,
		);

		expect(substitutions.get('p1-b1')).toEqual([
			{
				blockId: 'p1-b1',
				priorReading: 'The runtime is O(n).',
				selectedOutput: 'The runtime is O(n) exactly.',
				rule: 'test-rule',
				evidence: ['source-pixels'],
			},
		]);
		expect(substitutions.has('p2-b1')).toBe(false);
	});

	it('persists substitutions in local workspace state with page, region, rule and evidence', async () => {
		const bookDir = createTempDir();
		const document = page('The runtime is O(n).');
		writePageFile(bookDir, document);
		const now = new Date().toISOString();
		writeBookManifest(bookDir, {
			title: 'Audit',
			author: 'Test',
			language: 'en',
			sourcePdf: '/tmp/audit.pdf',
			totalPages: 1,
			scannedPages: [1],
			threshold: 0.82,
			ocrEngine: 'mineru',
			createdAt: now,
			updatedAt: now,
			stats: { cleanPages: 1, flaggedPages: 0, reviewedPages: 0, totalFlaggedBlocks: 0 },
		});
		const substitution = {
			blockId: 'p1-b1',
			priorReading: 'The runtime is 0(n).',
			selectedOutput: 'The runtime is O(n).',
			rule: 'glm-notation-candidate',
			evidence: ['glm-ocr', 'source-crop'],
		};
		const captured: CapturedBlockProvenance = {
			blockId: 'p1-b1',
			kind: 'prose',
			bbox,
			bboxMeasured: true,
			observations: [
				{ source: 'mineru', version: '1', bbox, bboxMeasured: true, text: 'The runtime is 0(n).' },
			],
			extractedText: 'The runtime is 0(n).',
			substitutions: [substitution],
		};

		const saved = await persistOcrProvenance({
			bookDir,
			pdfSha256: 'a'.repeat(64),
			engine: 'mineru',
			configSha256: 'b'.repeat(64),
			selectedPages: [1],
			documents: [document],
			provenance: [{ page: 1, blocks: [captured] }],
		});
		expect(saved.pages).toHaveLength(1);
		const state = JSON.parse(
			readFileSync(join(bookDir, 'coverage', 'workspace-state.json'), 'utf8'),
		) as {
			pages: Record<string, { substitutions?: Array<Record<string, unknown>> }>;
		};
		expect(state.pages['1']?.substitutions).toEqual([
			{
				page: 1,
				blockId: 'p1-b1',
				regionId: 'src-p1-r1',
				priorReading: 'The runtime is 0(n).',
				selectedOutput: 'The runtime is O(n).',
				rule: 'glm-notation-candidate',
				evidence: ['glm-ocr', 'source-crop'],
			},
		]);
	});

	it('attaches MinerU substitution records to the matching block only', () => {
		const document = page('The runtime is O(n).');
		const base: CapturedBlockProvenance = {
			blockId: 'p1-b1',
			kind: 'prose',
			bbox,
			bboxMeasured: true,
			observations: [],
			extractedText: 'The runtime is 0(n).',
		};
		const other: CapturedBlockProvenance = {
			...base,
			blockId: 'p1-b2',
			extractedText: 'Unchanged.',
		};
		const attached = attachMineruGlmProvenance({
			provenance: [{ page: 1, blocks: [base, other] }],
			documents: [document],
			cropBoxes: new Map(),
			readings: new Map(),
			substitutions: new Map([
				[
					'p1-b1',
					[
						{
							blockId: 'p1-b1',
							priorReading: 'The runtime is 0(n).',
							selectedOutput: 'The runtime is O(n).',
							rule: 'glm-notation-candidate',
							evidence: ['glm-ocr'],
						},
					],
				],
			]),
		});
		expect(attached[0]?.blocks[0]?.substitutions).toHaveLength(1);
		expect(attached[0]?.blocks[1]?.substitutions).toBeUndefined();
	});
});
