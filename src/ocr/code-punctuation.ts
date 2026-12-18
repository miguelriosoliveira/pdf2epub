import { z } from 'zod';
import { NormalizedBBoxSchema, type PageDocument, type TextBlock } from '../types/domain.ts';

export const CodeLineFindingSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('code-lines'),
	rows: z.array(
		z.object({
			index: z.number().int().nonnegative(),
			region: NormalizedBBoxSchema,
			commaSpaceAfter: z.boolean().optional(),
			binaryDigits: z.number().int().min(8).optional(),
		}),
	),
});
type CodeLineFinding = z.infer<typeof CodeLineFindingSchema>;

const RIGHT_SHIFT_ASSIGNMENT = /(?<=[\w)\]][ \t]*)>{2,3}=(?=[ \t]*[\w(])/;
const EXTRA_QUOTE = /(?<=\+[ \t]*)""([ \t]*,[ \t]*")(?=[ \t]*\+)/;
const COMMA_LITERAL = /^(?:"([ \t]*,[ \t]*)"|“([ \t]*,[ \t]*)”)$/;
const PUNCTUATION_REVIEW = 'glm-ocr:code-punctuation';

function repeatedBinary(line: string) {
	if (!/^[^/"'`]*[:=]\s*[01]{8,}\b/.test(line)) return undefined;
	const [bits, other] = line.match(/\b[01]{8,}\b/g) ?? [];
	return bits && !other && /0{6}|1{6}/.test(bits) ? bits : undefined;
}

export function unmatchedSeparatorQuote(line: string): RegExpMatchArray | null {
	// A balanced string elsewhere can legitimately contain the same punctuation.
	const quotes = line.match(/\\.|"/g)?.filter(token => token === '"').length ?? 0;
	return quotes % 2 ? line.match(EXTRA_QUOTE) : null;
}

export function needsCodeLineRead(line: string): boolean {
	return (
		RIGHT_SHIFT_ASSIGNMENT.test(line) ||
		unmatchedSeparatorQuote(line) !== null ||
		!!repeatedBinary(line)
	);
}

export function selectCodeLineProbes(documents: readonly PageDocument[]) {
	return documents.flatMap(document =>
		document.blocks.flatMap(block => {
			const { bbox } = block;
			if (block.kind !== 'code' || bbox.width <= 0 || bbox.height <= 0) return [];
			const lines = block.text.split('\n');
			const targets = lines.flatMap((line, index) => (needsCodeLineRead(line) ? [index] : []));
			if (!targets.length || targets.length > 8) return [];
			return [
				{
					id: block.id,
					page: document.frontmatter.page,
					kind: 'code-lines' as const,
					bbox,
					lineHasText: lines.map(line => !!line.trim()),
					targets,
					separators: targets.filter(index => unmatchedSeparatorQuote(lines[index] ?? '')),
					binary: targets.filter(index => repeatedBinary(lines[index] ?? '')),
				},
			];
		}),
	);
}

function cropId(blockId: string, index: number) {
	return `${blockId}-line-${index}`;
}

export function punctuationCrops(findings: readonly CodeLineFinding[]) {
	return findings.flatMap(finding =>
		finding.rows.map(({ index, region }) => ({
			id: cropId(finding.id, index),
			page: finding.page,
			crop: region,
		})),
	);
}

function verifiedLine(
	line: string,
	reading: string | null | undefined,
	commaSpaceAfter?: boolean,
	binaryDigits?: number,
): { text: string; alternative?: string } | undefined {
	const text = reading?.trim();
	if (!text || /[\r\n]/.test(text)) return undefined;
	const withoutNumber = text.replace(/^\d{1,4}[ \t]+/, '');
	const original = line.trim();
	const bits = repeatedBinary(original);
	if (bits) {
		const candidate = repeatedBinary(withoutNumber);
		if (!candidate || original.replace(bits, candidate) !== withoutNumber) return undefined;
		if (bits === candidate && (!binaryDigits || bits.length === binaryDigits))
			return { text: line };
		const alternative = line.replace(bits, candidate);
		const shorter = bits.length < candidate.length ? bits : candidate;
		const longer = bits.length < candidate.length ? candidate : bits;
		// Only change one repeated digit, never a substituted bit or surrounding syntax.
		if (
			candidate.length === binaryDigits &&
			longer.length === shorter.length + 1 &&
			[...longer.matchAll(/0{6,}|1{6,}/g)].some(
				run => longer.slice(0, run.index) + longer.slice(run.index + 1) === shorter,
			)
		)
			return { text: alternative };
		return { text: line, alternative };
	}
	const quote = unmatchedSeparatorQuote(original);
	if (quote?.index !== undefined) {
		const prefix = original.slice(0, quote.index);
		const suffix = original.slice(quote.index + quote[0].length);
		for (const candidate of [text, withoutNumber]) {
			if (!candidate.startsWith(prefix) || !candidate.endsWith(suffix)) continue;
			const printed = COMMA_LITERAL.exec(candidate.slice(prefix.length, -suffix.length));
			const interior = printed?.[1] ?? printed?.[2];
			if (interior === undefined) continue;
			const preserved = quote[1]?.slice(0, -1);
			if (
				commaSpaceAfter !== undefined &&
				/^, ?$/.test(preserved ?? '') &&
				/^, ?$/.test(interior)
			) {
				const literal = commaSpaceAfter ? '", "' : '","';
				return { text: line.replace(EXTRA_QUOTE, literal) };
			}
			const corrected = line.replace(EXTRA_QUOTE, '"$1');
			return interior === preserved
				? { text: corrected }
				: { text: corrected, alternative: line.replace(EXTRA_QUOTE, () => `"${interior}"`) };
		}
		return undefined;
	}

	if (text === original || withoutNumber === original) return { text: line };
	const shift = original.match(RIGHT_SHIFT_ASSIGNMENT)?.[0];
	if (!shift) return undefined;
	const replacement = shift === '>>=' ? '>>>=' : '>>=';
	const corrected = original.replace(RIGHT_SHIFT_ASSIGNMENT, replacement);
	if (text !== corrected && withoutNumber !== corrected) return undefined;
	return { text: line.replace(RIGHT_SHIFT_ASSIGNMENT, replacement) };
}

export function flagCodePunctuation(block: TextBlock): void {
	block.confidence = {
		...block.confidence,
		composite: Math.min(block.confidence.composite, 0.5),
		flagged: true,
		reasons: [...new Set([...block.confidence.reasons, PUNCTUATION_REVIEW])],
	};
}

export function applyCodeLineReadings(
	documents: readonly PageDocument[],
	findings: readonly CodeLineFinding[],
	readings: ReadonlyMap<string, string | null>,
): void {
	const byId = new Map(findings.map(finding => [finding.id, finding]));
	for (const document of documents) {
		for (const block of document.blocks) {
			const finding = byId.get(block.id);
			if (block.kind !== 'code' || finding?.page !== document.frontmatter.page) continue;
			const lines = block.text.split('\n');
			const alternatives = new Map<number, string>();
			let needsReview = false;
			for (const { index, commaSpaceAfter, binaryDigits } of finding.rows) {
				const line = lines[index];
				if (line === undefined) continue;
				const result = verifiedLine(
					line,
					readings.get(cropId(block.id, index)),
					commaSpaceAfter,
					binaryDigits,
				);
				if (result) lines[index] = result.text;
				if (result?.alternative !== undefined) alternatives.set(index, result.alternative);
				if (!result || result.alternative !== undefined) needsReview = true;
			}
			block.text = lines.join('\n');
			if (needsReview) flagCodePunctuation(block);
			if (alternatives.size && !block.glmOcrSuggestion) {
				block.glmOcrSuggestion = lines
					.map((line, index) => alternatives.get(index) ?? line)
					.join('\n');
			}
		}
	}
}
