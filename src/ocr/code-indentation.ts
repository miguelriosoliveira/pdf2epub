import { z } from 'zod';
import { codeContinuationPairs, countUnmatchedBraces } from '../nlp/code-structure.ts';
import { NormalizedBBoxSchema, type PageDocument, type TextBlock } from '../types/domain.ts';

export const CodeIndentationFindingSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('code-indentation'),
	introRegion: NormalizedBBoxSchema.optional(),
	firstLine: z.number().int().positive().optional(),
	rows: z
		.array(
			z.object({
				index: z.number().int().nonnegative(),
				x: z.number().min(0).max(1),
				width: z.number().positive().max(1),
				layer: z.string().optional(),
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

function leadingFragments(documents: readonly PageDocument[]) {
	const selected = new Set(documents.map(doc => doc.frontmatter.page));
	return documents.flatMap(({ frontmatter: { page }, blocks }) => {
		const block = blocks[0];
		if (page <= 1 || selected.has(page - 1) || block?.kind !== 'code' || block.bbox.y > 0.16)
			return [];
		const { opens, closes } = countUnmatchedBraces(block.text);
		return !opens && closes >= 2 ? [{ page, block, closes }] : [];
	});
}

function probe(page: number, block: TextBlock, checkIntro = false) {
	const lines = block.text.split('\n');
	return {
		kind: 'code-indentation' as const,
		page,
		id: block.id,
		bbox: block.bbox,
		lineHasText: lines.map(line => !!line.trim()),
		mayLeadWithProse:
			checkIntro &&
			/^\p{Lu}[\p{L}\p{N} ,'-]* \p{L}+\.$/u.test(lines[0]?.trim() ?? '') &&
			/^\s*[\w$]+\b[^;}]*\{\s*$/.test(lines[1] ?? ''),
	};
}

export function selectCodeIndentationProbes(documents: readonly PageDocument[]) {
	const continuations = [
		...leadingFragments(documents).map(({ page, block }) => ({
			...probe(page, block),
			readNumbers: true,
		})),
		...completeCodeContinuations(documents).flatMap(pair => [
			probe(pair.previous.frontmatter.page, pair.previousCode, true),
			probe(pair.current.frontmatter.page, pair.currentCode),
		]),
	];
	const selected = new Set(continuations.map(job => job.id));
	const additional = documents.flatMap(({ frontmatter, blocks }) =>
		blocks.flatMap((block, index) => {
			if (block.kind !== 'code' || selected.has(block.id)) return [];
			const verifySource = block.bbox.width >= 0.75 && block.bbox.height >= 0.5;
			const readNumbers = index === 0 && block.bbox.y <= 0.16 && block.text.includes('\n');
			return verifySource || readNumbers
				? [{ ...probe(frontmatter.page, block), verifySource, readNumbers }]
				: [];
		}),
	);
	return [...continuations, ...additional];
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
	const rows = finding.rows.flatMap(({ index, x, width, layer }, position) => {
		const line = lines[index];
		if (index !== indices[position] || line === undefined || /^ *\t/.test(line)) return [];
		const indent = line.match(/^ */)?.[0].length ?? 0;
		const text = line.slice(indent);
		return [{ index, offset: x - origin, width, indent, text, layer }];
	});
	if (rows.length !== finding.rows.length) return undefined;
	return { lines, rows, intro };
}
type MeasuredCode = NonNullable<ReturnType<typeof measuredCode>>;

function median(numbers: readonly number[]): number {
	const sorted = [...numbers].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function fitIndentation(rows: MeasuredCode['rows'], initialDepth?: number) {
	// Long rows establish that the source uses a consistent monospace font.
	const longRows = rows.filter(
		({ text }) => text.trimEnd().length >= 8 && !NUMBERED_DECLARATION.test(text),
	);
	const pitch = median(longRows.map(({ text, width }) => width / text.trimEnd().length));
	if (longRows.length < 3 || !pitch) return undefined;
	const tolerance = pitch * 0.65;
	const positive = rows.filter(({ offset, indent }) => indent >= 2 && offset > tolerance);
	if (initialDepth) {
		// Without the preceding page, anchor the scale on the printed closing
		// braces. MinerU may have removed a common indent from the fragment.
		const closers = rows.filter(row => /^}\s*;?$/.test(row.text));
		const spaces = Math.min(...positive.map(row => row.indent));
		const step = (rows[0]?.offset ?? 0) / initialDepth;
		if (
			spaces > 8 ||
			step <= 2 * tolerance ||
			closers.length !== initialDepth ||
			closers.some(
				(row, index) => Math.abs(row.offset - (initialDepth - index - 1) * step) > tolerance,
			)
		)
			return undefined;
		return { spaces, step, pitch, tolerance };
	}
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

function reconcileCodeRows(code: MeasuredCode, suggestion: string): string {
	const proposed = suggestion.split('\n');
	const lines = [...code.lines];
	if (proposed.length !== lines.length) return lines.join('\n');
	for (const [position, row] of code.rows.entries()) {
		const { index, text, layer } = row;
		const candidate = proposed[index]?.trim();
		if (!candidate) continue;
		const prior = code.rows[position - 1];
		if (
			candidate === text &&
			prior?.index === index - 1 &&
			prior.text.endsWith(',') &&
			/^\w/.test(prior.text) &&
			/\)\s*\{$/.test(text)
		) {
			// A wrapped signature aligns with the first argument, not a brace level.
			const column = prior.text.indexOf('(') + 1;
			const pitch = prior.width / prior.text.length;
			if (column && Math.abs(row.offset - prior.offset - column * pitch) <= pitch * 0.65)
				lines[index] = ' '.repeat(prior.indent + column) + text;
		}
		// Never substitute a whole GLM line. Only accept case at the same
		// identifier position in the PDF layer; the disagreement stays flagged.
		if (
			!layer ||
			candidate === text ||
			candidate.toLowerCase() !== text.toLowerCase() ||
			/['"`/]|^\*/.test(text)
		)
			continue;
		const corrected = text.replace(/\b[a-zA-Z_]\w*\b/g, (word, offset: number) => {
			const other = candidate.slice(offset, offset + word.length);
			const start = text.slice(0, offset).replace(/\s/g, '').length;
			return layer.startsWith(other, start) ? other : word;
		});
		lines[index] = ' '.repeat(row.indent) + corrected;
	}
	return lines.join('\n');
}

export function applyCodeIndentation(
	documents: readonly PageDocument[],
	findings: readonly IndentationFinding[],
) {
	const byId = new Map(findings.map(finding => [finding.id, finding]));
	for (const { frontmatter, blocks } of documents) {
		for (const block of blocks) {
			const finding = byId.get(block.id);
			if (!finding || block.kind !== 'code' || finding.introRegion) continue;
			const code = measuredCode(block, finding, frontmatter.page);
			if (!code) continue;
			if (block === blocks[0] && finding.firstLine && finding.firstLine > 1)
				frontmatter.leadingCodeLine = finding.firstLine;
			if (block.glmOcrSuggestion) block.text = reconcileCodeRows(code, block.glmOcrSuggestion);
		}
	}
	for (const { page, block, closes } of leadingFragments(documents)) {
		const finding = byId.get(block.id);
		if (!finding || finding.introRegion) continue;
		const code = measuredCode(block, finding, page);
		if (!code) continue;
		const fit = fitIndentation(code.rows, closes);
		if (fit) block.text = restoreIndentation(code, fit) ?? block.text;
	}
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
