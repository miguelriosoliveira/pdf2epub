const DECIMAL_CODE_POINT_PATTERN = /&#(\d+);/g;
const HEX_CODE_POINT_PATTERN = /&#x([0-9a-fA-F]+);/g;

function decodeCodePoint(match: string, digits: string, radix: 10 | 16): string {
	const codePoint = Number.parseInt(digits, radix);
	return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
		? String.fromCodePoint(codePoint)
		: match;
}

export function decodeHtmlEntities(text: string): string {
	return text
		.replace(HEX_CODE_POINT_PATTERN, (match, digits: string) => decodeCodePoint(match, digits, 16))
		.replace(DECIMAL_CODE_POINT_PATTERN, (match, digits: string) =>
			decodeCodePoint(match, digits, 10),
		)
		.replaceAll('&nbsp;', ' ')
		.replaceAll('&mdash;', '—')
		.replaceAll('&ndash;', '–')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'")
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&amp;', '&');
}

function stripMarkupTagsWhere(
	text: string,
	replacement: string,
	accepts: (text: string, start: number, end: number) => boolean,
): string {
	let result = '';
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf('<', cursor);
		if (start === -1) return result + text.slice(cursor);
		const end = text.indexOf('>', start + 1);
		if (end === -1 || end === start + 1 || !accepts(text, start, end)) {
			result += text.slice(cursor, start + 1);
			cursor = start + 1;
			continue;
		}
		result += text.slice(cursor, start) + replacement;
		cursor = end + 1;
	}
	return result;
}

export function stripMarkupTags(text: string, replacement = ''): string {
	return stripMarkupTagsWhere(text, replacement, () => true);
}

export function stripMarkupTagsExcept(
	text: string,
	excludedTags: readonly string[],
	replacement = '',
): string {
	return stripMarkupTagsWhere(text, replacement, (input, start, end) => {
		let cursor = start + 1;
		if (input[cursor] === '/') cursor++;
		const nameStart = cursor;
		while (cursor < end && /[A-Za-z0-9:-]/.test(input[cursor] ?? '')) cursor++;
		const name = input.slice(nameStart, cursor).toLowerCase();
		const boundary = input[cursor] ?? '';
		return (
			!excludedTags.includes(name) || (boundary !== '>' && boundary !== '/' && !/\s/.test(boundary))
		);
	});
}

function isHtmlTag(text: string, start: number, end: number): boolean {
	let cursor = start + 1;
	if (text[cursor] === '/') cursor++;
	const first = text[cursor] ?? '';
	if (!/[A-Za-z]/.test(first)) return false;
	cursor++;
	while (cursor < end && /[A-Za-z0-9:-]/.test(text[cursor] ?? '')) cursor++;
	if (cursor === end) return true;
	if (text[cursor] === '/' && cursor === end - 1) return true;
	return /\s/.test(text[cursor] ?? '');
}

export function stripHtmlMarkupTags(text: string, replacement = ''): string {
	return stripMarkupTagsWhere(text, replacement, isHtmlTag);
}
