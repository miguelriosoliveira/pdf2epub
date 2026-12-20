import { z } from 'zod';
import {
	adjacentCodePairs,
	codeContinuationPairs,
	countUnmatchedBraces,
} from '../nlp/code-structure.ts';
import { NormalizedBBoxSchema, type PageDocument, type TextBlock } from '../types/domain.ts';

export const CodeIndentationFindingSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('code-indentation'),
	introRegion: NormalizedBBoxSchema.optional(),
	firstLine: z.number().int().positive().optional(),
	lastLine: z.number().int().positive().optional(),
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

const FLATTENED_TAIL = /\n}\n\w[^;\n]*;\n}$/;

function declarationPrefix(text: string): number | undefined {
	const lineNumberEnd = declarationLineNumberEnd(text);
	if (
		lineNumberEnd === 0 ||
		lineNumberEnd === text.length ||
		!horizontalSpace(text[lineNumberEnd] ?? '')
	)
		return undefined;
	let current = skipHorizontalSpace(text, lineNumberEnd);
	const prefixEnd = current;
	let words = 0;
	while (true) {
		const wordEnd = declarationWordEnd(text, current);
		if (wordEnd === current) return undefined;
		current = wordEnd;
		words += 1;
		const spaceEnd = skipHorizontalSpace(text, current);
		if ((text[spaceEnd] === '(' || text[spaceEnd] === '{') && words >= 2) return prefixEnd;
		if (spaceEnd === current) return undefined;
		current = spaceEnd;
	}
}

function horizontalSpace(character: string): boolean {
	return character === ' ' || character === '\t';
}

function declarationLineNumberEnd(text: string): number {
	let end = 0;
	while (end < 4 && digit(text[end] ?? '')) end += 1;
	return end;
}

function digit(character: string): boolean {
	return character >= '0' && character <= '9';
}

function skipHorizontalSpace(text: string, index: number): number {
	let end = index;
	while (horizontalSpace(text[end] ?? '')) end += 1;
	return end;
}

function declarationWordEnd(text: string, index: number): number {
	let end = index;
	while (declarationWord(text[end] ?? '')) end += 1;
	return end;
}

function declarationWord(character: string): boolean {
	const code = character.codePointAt(0) ?? -1;
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		character === '_' ||
		character === '$'
	);
}

function isNumberedDeclaration(text: string): boolean {
	return declarationPrefix(text) !== undefined;
}

function stripNumberedDeclaration(text: string): string {
	const end = declarationPrefix(text);
	return end === undefined ? text : text.slice(end);
}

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
		return !opens && closes ? [{ page, block, closes }] : [];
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
	const boundaries = new Set(
		adjacentCodePairs(documents).flatMap(({ previousCode, currentCode }) =>
			countUnmatchedBraces(currentCode.text).closes ? [previousCode.id] : [],
		),
	);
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
			const verifySource =
				boundaries.has(block.id) || (block.bbox.width >= 0.75 && block.bbox.height >= 0.5);
			const readNumbers =
				verifySource ||
				(index === 0 && block.bbox.y <= 0.16 && block.text.includes('\n')) ||
				FLATTENED_TAIL.test(block.text);
			return readNumbers ? [{ ...probe(frontmatter.page, block), verifySource, readNumbers }] : [];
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
		const indent = /^ */.exec(line)?.[0].length ?? 0;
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
		({ text }) => text.trimEnd().length >= 8 && !isNumberedDeclaration(text),
	);
	const pitch = median(longRows.map(({ text, width }) => width / text.trimEnd().length));
	if (longRows.length < 3 || !pitch) return undefined;
	const tolerance = pitch * 0.65;
	const positive = rows.filter(({ offset, indent }) => indent >= 2 && offset > tolerance);
	if (initialDepth) {
		// Without the preceding page, anchor the scale on the printed closing
		// braces. MinerU may have removed a common indent from the fragment.
		const closers = (initialDepth === 1 ? rows.slice(-1) : rows).filter(row =>
			/^}\s*;?$/.test(row.text),
		);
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
		const candidate = stripNumberedDeclaration(text);
		const error = (value: string) => Math.abs(width - fit.pitch * value.trimEnd().length);
		const body = error(candidate) + fit.pitch * 0.7 < error(text) ? candidate : text;
		if (body.trimEnd().length >= 8 && error(body) > width * 0.15) return undefined;
		// Wrapped signatures and expressions align to arguments, not brace levels.
		const previousLine = lines[index - 1] ?? '';
		if (previousLine.endsWith(',') || previousLine.endsWith('&&') || previousLine.endsWith('||'))
			continue;
		const comment = text.startsWith('* ') ? 1 : 0;
		const column = offset - comment * fit.pitch;
		const level = Math.round(column / fit.step);
		if (level < 0 || Math.abs(column - level * fit.step) > fit.tolerance) return undefined;
		lines[index] = `${' '.repeat(level * fit.spaces + comment)}${body}`;
	}
	return (code.intro ? lines.slice(1) : lines).join('\n');
}

function reconcileCodeRows(code: MeasuredCode, suggestion: string): string {
	const proposed = suggestion.split('\n');
	const lines = [...code.lines];
	if (
		proposed.length === lines.length + 1 &&
		proposed.at(-1)?.trim() === '}' &&
		code.rows.at(-1)?.layer === '}'
	)
		proposed.pop();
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
		if (!layer || candidate === text || /['"`/]|^\*/.test(text)) continue;
		const identifier = /\b[a-zA-Z_]\w*\b/g;
		// Beyond casing require the entire compact PDF row, with only identifier
		// spellings differing between models. Leave the disagreement flagged.
		if (candidate.toLowerCase() !== text.toLowerCase()) {
			if (layer !== candidate.replace(/\s/g, '')) continue;
			const words = candidate.match(identifier) ?? [];
			let i = 0;
			const corrected = text.replace(identifier, word => words[i++] ?? word);
			if (corrected === candidate) lines[index] = ' '.repeat(row.indent) + corrected;
			continue;
		}
		const corrected = text.replace(identifier, (word, offset: number) => {
			const other = candidate.slice(offset, offset + word.length);
			const start = text.slice(0, offset).replace(/\s/g, '').length;
			return layer.startsWith(other, start) ? other : word;
		});
		lines[index] = ' '.repeat(row.indent) + corrected;
	}
	return lines.join('\n');
}

function repairNumberedBreaks(
	documents: readonly PageDocument[],
	byId: ReadonlyMap<string, IndentationFinding>,
) {
	const pairs = adjacentCodePairs(documents);
	for (const { previous, previousCode, current, currentCode } of pairs) {
		const before = byId.get(previousCode.id);
		const after = byId.get(currentCode.id);
		if (
			!before?.firstLine ||
			!before.lastLine ||
			after?.firstLine !== before.lastLine + 1 ||
			!previousCode.confidence.flagged ||
			!previousCode.glmOcrSuggestion ||
			countUnmatchedBraces(currentCode.text).closes !== 1
		)
			continue;
		const lines = previousCode.text.split('\n');
		const printed = before.lastLine - before.firstLine + 1;
		const moved = printed === lines.length + 1;
		if (lines.pop()?.trim() !== '}') continue;
		if (moved) {
			// The second model must put the missing brace on an actual PDF
			// brace row, with the rest unchanged apart from case and indentation.
			const proposed = previousCode.glmOcrSuggestion.split('\n');
			const normalized = (line?: string) => line?.trim().toLowerCase();
			const index = proposed.findIndex((line, i) => normalized(line) !== normalized(lines[i]));
			if (
				proposed[index]?.trim() !== '}' ||
				!before.rows.some(row => row.index === index && row.layer === '}') ||
				before.rows.at(-1)?.index !== printed - 2
			)
				continue;
			lines.splice(index, 0, '}');
			if (
				proposed.length !== lines.length ||
				lines.some((line, i) => normalized(line) !== normalized(proposed[i]))
			)
				continue;
		} else if (
			printed !== lines.length ||
			lines.at(-1)?.trim() !== '}' ||
			before.rows.at(-1)?.layer !== '}'
		)
			continue;
		const text = lines.join('\n');
		const braces = countUnmatchedBraces(text);
		const left = measuredCode({ ...previousCode, text }, before, previous.frontmatter.page);
		const right = measuredCode(currentCode, after, current.frontmatter.page);
		if (!left || !right || braces.opens !== 1) continue;
		if (!moved) {
			if (!braces.closes) previousCode.text = text;
			continue;
		}
		const prior = pairs.find(pair => pair.currentCode === previousCode);
		if (
			!prior ||
			!braces.closes ||
			prior.previousCode.text.split('\n').length + 1 !== before.firstLine ||
			countUnmatchedBraces(prior.previousCode.text).opens !== braces.closes
		)
			continue;
		const fit = fitIndentation([...left.rows, ...right.rows]);
		if (!fit) continue;
		const middle = restoreIndentation(left, fit);
		const end = restoreIndentation(right, fit);
		if (!middle || !end) continue;
		previousCode.text = middle;
		previous.frontmatter.codeContinuationUsesSourceIndentation = true;
		// Fences trim trailing whitespace. Carry the verified blank on the
		// following fragment so the printed line survives serialization.
		currentCode.text = `\n${end}`;
		current.frontmatter.leadingCodeLine = before.lastLine;
		current.frontmatter.codeContinuationUsesSourceIndentation = true;
	}
}

export function applyCodeIndentation(
	documents: readonly PageDocument[],
	findings: readonly IndentationFinding[],
) {
	const byId = new Map(findings.map(finding => [finding.id, finding]));
	repairNumberedBreaks(documents, byId);
	for (const { frontmatter, blocks } of documents) {
		for (const block of blocks) {
			const finding = byId.get(block.id);
			if (!finding || block.kind !== 'code' || finding.introRegion) continue;
			const code = measuredCode(block, finding, frontmatter.page);
			if (!code) continue;
			if (block === blocks[0] && finding.firstLine && finding.firstLine > 1)
				frontmatter.leadingCodeLine = finding.firstLine;
			if (block.glmOcrSuggestion || finding.firstLine === 1)
				block.text = reconcileCodeRows(code, block.glmOcrSuggestion ?? block.text);
			if (finding.firstLine === 1 && FLATTENED_TAIL.test(block.text) && !block.glmOcrSuggestion) {
				const fit = fitIndentation(code.rows);
				if (fit) block.text = restoreIndentation(code, fit) ?? block.text;
			}
		}
	}
	for (const { page, block, closes } of leadingFragments(documents)) {
		const finding = byId.get(block.id);
		if (!finding || finding.introRegion || (closes === 1 && (finding.firstLine ?? 1) <= 1))
			continue;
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
			previous.blocks.splice(-1, 0, {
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
