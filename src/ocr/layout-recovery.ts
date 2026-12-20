import { z } from 'zod';
import { codeComparisonTable } from '../markdown/html-table.ts';
import {
	type NormalizedBBox,
	NormalizedBBoxSchema,
	type PageDocument,
	type TextBlock,
} from '../types/domain.ts';
import { fencedBody } from './markdown-fence.ts';

type LayoutProbe = { id: string; page: number; bbox: NormalizedBBox } & (
	| { kind: 'columns' }
	| { kind: 'trailing-text'; followingTop?: number; lineHasText: boolean[] }
);

const identity = { id: z.string().regex(/^p\d+-b\d+$/), page: z.number().int().positive() };
export const LayoutFindingSchema = z.discriminatedUnion('kind', [
	z.object({
		...identity,
		kind: z.literal('columns'),
		left: NormalizedBBoxSchema,
		right: NormalizedBBoxSchema,
	}),
	z.object({ ...identity, kind: z.literal('trailing-text'), region: NormalizedBBoxSchema }),
]);
type LayoutFinding = z.infer<typeof LayoutFindingSchema>;

export function selectLayoutProbes(documents: readonly PageDocument[]): LayoutProbe[] {
	return documents.flatMap(document =>
		document.blocks.flatMap((block, index): LayoutProbe[] => {
			if (block.kind !== 'code') return [];
			const { bbox } = block;
			const identity = { id: block.id, page: document.frontmatter.page, bbox };
			if (
				bbox.width >= 0.55 &&
				bbox.height >= 0.05 &&
				bbox.height <= 0.3 &&
				block.text.split(/\r?\n/).filter(line => line.trim()).length >= 4
			) {
				return [{ ...identity, kind: 'columns' }];
			}
			const following = document.blocks[index + 1];
			// These large code blocks already receive a whole-region GLM-OCR reading.
			// Keep the tail probe near the next text block and on the same column.
			if (bbox.width < 0.75 || bbox.height < 0.5) return [];
			const lineHasText = block.text.split('\n').map(line => !!line.trim());
			if (
				!following ||
				((following.kind === 'heading' || following.kind === 'paragraph') &&
					Math.abs(following.bbox.x - bbox.x) < 0.08 &&
					Math.abs(following.bbox.y - (bbox.y + bbox.height)) < 0.05)
			)
				return [
					{
						...identity,
						kind: 'trailing-text',
						lineHasText,
						...(following ? { followingTop: following.bbox.y } : {}),
					},
				];
			return [];
		}),
	);
}

export function recoveredRegionCrops(findings: readonly LayoutFinding[]) {
	return findings.flatMap(finding =>
		finding.kind === 'columns'
			? [
					{ id: `${finding.id}-left`, page: finding.page, crop: finding.left },
					{ id: `${finding.id}-right`, page: finding.page, crop: finding.right },
				]
			: [{ id: `${finding.id}-tail`, page: finding.page, crop: finding.region }],
	);
}

const CODE_TITLE = /^\p{L}[^{};\r\n]{1,95}:[^{};\r\n]*$/u;

function readColumn(reading?: string | null) {
	const [title, ...lines] = reading?.trim().split(/\r?\n/) ?? [];
	if (!title || !CODE_TITLE.test(title.trim())) return undefined;

	const content = lines.join('\n').trimEnd();
	const body = (fencedBody(content, true) ?? content).replace(/^(?:[ \t]*\n)+/, '');
	const codeLines = body.split('\n').filter(line => line.trim());
	if (codeLines.length < 2 || !/[{};]/.test(body) || body.split('\n').some(hasFencePrefix))
		return undefined;
	const indent = Math.min(...codeLines.map(line => line.length - line.trimStart().length));
	return {
		title: title.trim(),
		code: body
			.split('\n')
			.map(line => line.slice(indent).trimEnd())
			.join('\n'),
	};
}

function codeLines(text: string): string {
	return text
		.split('\n')
		.map(line => line.trim())
		.filter(Boolean)
		.join('\n');
}

function normalizedText(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function hasFencePrefix(line: string): boolean {
	return line.trimStart().startsWith('```');
}

function flagged(block: TextBlock, reason: string): TextBlock['confidence'] {
	return { ...block.confidence, composite: 0.5, flagged: true, reasons: [reason] };
}

export function applyLayoutReadings(
	documents: readonly PageDocument[],
	findings: readonly LayoutFinding[],
	readings: ReadonlyMap<string, string | null>,
): ReadonlyMap<string, string> {
	const byId = new Map(findings.map(finding => [finding.id, finding]));
	const codeReadings = new Map<string, string>();
	for (const document of documents) {
		document.blocks = document.blocks.flatMap(block => {
			const finding = byId.get(block.id);
			if (!finding || finding.page !== document.frontmatter.page || block.kind !== 'code')
				return [block];

			if (finding.kind === 'columns') {
				const original = readColumn(block.text);
				const left = readColumn(readings.get(`${block.id}-left`));
				const rightReading = readings.get(`${block.id}-right`);
				const right = readColumn(rightReading);
				if (
					!original ||
					!left ||
					!right ||
					normalizedText(original.title) !== normalizedText(left.title) ||
					normalizedText(left.title) === normalizedText(right.title) ||
					codeLines(original.code) !== codeLines(left.code)
				)
					return [block];
				// Keep the corroborated MinerU column. Flag the newly transcribed right column.
				return [
					{
						...block,
						kind: 'table',
						bbox: finding.right,
						text: codeComparisonTable(original, right),
						confidence: flagged(block, 'glm-ocr:recovered-code-column'),
						glmOcrSuggestion: rightReading ?? undefined,
					},
				];
			}

			const sentence = normalizedText(readings.get(`${block.id}-tail`) ?? '');
			const reading = readings.get(block.id)?.trim();
			const whole = reading === undefined ? undefined : (fencedBody(reading) ?? reading);
			if (
				!sentence ||
				!whole ||
				!/^\p{Lu}[^`{};<>\r\n]+[.!?]$/u.test(sentence) ||
				sentence.split(/\s+/).length < 5 ||
				!normalizedText(whole).endsWith(sentence) ||
				document.blocks.some(candidate => normalizedText(candidate.text).includes(sentence))
			) {
				return [block];
			}
			const lines = whole.split(/\r?\n/);
			let tail = '';
			while (lines.length > 1 && tail.length < sentence.length)
				tail = normalizedText(`${lines.pop()} ${tail}`);
			if (tail !== sentence) return [block];
			const codeText = lines.join('\n').trimEnd();
			const code = fencedBody(codeText) ?? codeText;
			codeReadings.set(block.id, code);
			return [
				block,
				{
					id: `${block.id}-recovered-text`,
					kind: 'paragraph',
					bbox: finding.region,
					text: sentence,
					confidence: flagged(block, 'glm-ocr:recovered-text'),
					glmOcrSuggestion: sentence,
				},
			];
		});
	}
	return codeReadings;
}
