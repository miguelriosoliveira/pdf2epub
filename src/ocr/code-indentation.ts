import { z } from 'zod';
import { codeContinuationPairs, countUnmatchedBraces } from '../nlp/code-structure.ts';
import { NormalizedBBoxSchema, type PageDocument, type TextBlock } from '../types/domain.ts';

export const CodeIndentationFindingSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('code-indentation'),
	introRegion: NormalizedBBoxSchema.optional(),
	rows: z
		.array(
			z.object({
				index: z.number().int().nonnegative(),
				x: z.number().min(0).max(1),
				width: z.number().positive().max(1),
			}),
		)
		.min(1),
});
type IndentationFinding = z.infer<typeof CodeIndentationFindingSchema>;

const NUMBERED_DECLARATION = /^\d{1,4}[ \t]+(?=(?:[\w$]+[ \t]+)+[\w$]+[ \t]*[({])/;

function completeCodeContinuations(documents: readonly PageDocument[]) {
	return codeContinuationPairs(documents).filter(({ previousCode, currentCode }) => {
		const previous = countUnmatchedBraces(previousCode.text);
		const current = countUnmatchedBraces(currentCode.text);
		return previous.closes === 0 && current.opens === 0 && current.closes === previous.opens;
	});
}

export function selectCodeIndentationProbes(documents: readonly PageDocument[]) {
	return completeCodeContinuations(documents).flatMap(pair =>
		[
			{ document: pair.previous, block: pair.previousCode },
			{ document: pair.current, block: pair.currentCode },
		].map(({ document, block }) => {
			const lines = block.text.split('\n');
			const mayLeadWithProse =
				block === pair.previousCode &&
				/^\p{Lu}[\p{L}\p{N} ,'-]* \p{L}+\.$/u.test(lines[0]?.trim() ?? '') &&
				/^\s*[\w$]+\b[^;}]*\{\s*$/.test(lines[1] ?? '');
			return {
				kind: 'code-indentation' as const,
				page: document.frontmatter.page,
				id: block.id,
				bbox: block.bbox,
				lineHasText: lines.map(line => !!line.trim()),
				mayLeadWithProse,
			};
		}),
	);
}

function measuredCode(block: TextBlock, finding: IndentationFinding, page: number) {
	if (finding.page !== page) return undefined;
	const lines = block.text.split('\n');
	const intro = finding.introRegion ? lines[0]?.trim() : undefined;
	if (finding.introRegion && (!intro || block.confidence.flagged)) return undefined;
	const indices = lines.flatMap((line, index) =>
		line.trim() && !(intro && index === 0) ? [index] : [],
	);
	if (indices.length !== finding.rows.length) return undefined;
	const origin = Math.min(...finding.rows.map(row => row.x));
	const rows = finding.rows.flatMap(({ index, x, width }, position) => {
		const line = lines[index];
		if (index !== indices[position] || line === undefined || /^ *\t/.test(line)) return [];
		const indent = line.match(/^ */)?.[0].length ?? 0;
		const text = line.slice(indent);
		return [{ index, offset: x - origin, width, indent, text }];
	});
	if (rows.length !== finding.rows.length) return undefined;
	return { lines, rows, intro };
}
type MeasuredCode = NonNullable<ReturnType<typeof measuredCode>>;

function median(numbers: readonly number[]): number {
	const sorted = [...numbers].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function fitIndentation(rows: MeasuredCode['rows']) {
	// Long rows establish that the source uses a consistent monospace font.
	const longRows = rows.filter(
		({ text }) => text.trimEnd().length >= 8 && !NUMBERED_DECLARATION.test(text),
	);
	const pitch = median(longRows.map(({ text, width }) => width / text.trimEnd().length));
	if (longRows.length < 3 || !pitch) return undefined;
	const tolerance = pitch * 0.65;
	const positive = rows.filter(({ offset, indent }) => indent >= 2 && offset > tolerance);
	const groups = positive.map(({ offset, indent }) => {
		const scale = offset / indent;
		return positive.filter(row => Math.abs(row.offset - row.indent * scale) <= tolerance);
	});
	const matches = groups.sort((a, b) => b.length - a.length)[0];
	if (!matches || matches.length < 2) return undefined;
	const spaces = Math.min(...matches.map(row => row.indent));
	const step = median(matches.map(row => row.offset / row.indent)) * spaces;
	return step > 2 * tolerance ? { spaces, step, pitch, tolerance } : undefined;
}

function restoreIndentation(
	code: MeasuredCode,
	fit: NonNullable<ReturnType<typeof fitIndentation>>,
) {
	const lines = [...code.lines];
	for (const { index, offset, width, text } of code.rows) {
		const level = Math.round(offset / fit.step);
		if (Math.abs(offset - level * fit.step) > fit.tolerance) return undefined;
		const candidate = text.replace(NUMBERED_DECLARATION, '');
		const error = (value: string) => Math.abs(width - fit.pitch * value.trimEnd().length);
		const body = error(candidate) + fit.pitch * 0.7 < error(text) ? candidate : text;
		if (body.trimEnd().length >= 8 && error(body) > width * 0.15) return undefined;
		lines[index] = `${' '.repeat(level * fit.spaces)}${body}`;
	}
	return (code.intro ? lines.slice(1) : lines).join('\n');
}

export function applyCodeIndentation(
	documents: readonly PageDocument[],
	findings: readonly IndentationFinding[],
) {
	const byId = new Map(findings.map(finding => [finding.id, finding]));
	for (const { previous, current, previousCode, currentCode } of completeCodeContinuations(
		documents,
	)) {
		const before = byId.get(previousCode.id);
		const after = byId.get(currentCode.id);
		if (!before || !after || after.introRegion) continue;
		const left = measuredCode(previousCode, before, previous.frontmatter.page);
		const right = measuredCode(currentCode, after, current.frontmatter.page);
		if (!left || !right) continue;
		const fit = fitIndentation([...left.rows, ...right.rows]);
		if (!fit) continue;
		const previousText = restoreIndentation(left, fit);
		const currentText = restoreIndentation(right, fit);
		if (!previousText || !currentText) continue;
		if (left.intro && before.introRegion) {
			previous.blocks.splice(previous.blocks.length - 1, 0, {
				...previousCode,
				id: `${previousCode.id}-intro`,
				kind: 'paragraph',
				bbox: before.introRegion,
				text: left.intro,
			});
		}
		previousCode.text = previousText;
		currentCode.text = currentText;
		current.frontmatter.codeContinuationUsesSourceIndentation = true;
	}
}
