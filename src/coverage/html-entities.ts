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

export function stripMarkupTags(text: string, replacement = ''): string {
	let result = '';
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf('<', cursor);
		if (start === -1) return result + text.slice(cursor);
		const end = text.indexOf('>', start + 1);
		if (end === -1 || end === start + 1) {
			result += text.slice(cursor, start + 1);
			cursor = start + 1;
			continue;
		}
		result += text.slice(cursor, start) + replacement;
		cursor = end + 1;
	}
	return result;
}
