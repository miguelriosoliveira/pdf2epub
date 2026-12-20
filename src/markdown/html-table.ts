const TABLE_TAGS = new Set([
	'table',
	'caption',
	'thead',
	'tbody',
	'tfoot',
	'tr',
	'th',
	'td',
	'b',
	'i',
	'u',
	'strong',
	'em',
	'sub',
	'sup',
	'p',
	'pre',
	'code',
	'eq',
	'span',
	'br',
]);

export function restoreNumberedPlaceholders(table: string): string {
	return table.replace(
		/(<(?:td|th)\b[^>]*>)([^<>]+)(<\/(?:td|th)>)/g,
		(cell, open, body: string, close) => {
			const entries = [...body.matchAll(/(\d{1,2})\.[ \t]*(?:\.{3}|…)[ \t]*/g)];
			if (
				entries.length < 2 ||
				entries
					.map(entry => entry[0])
					.join('')
					.trim() !== body.trim() ||
				entries.some((entry, index) => Number(entry[1]) !== index + 1)
			)
				return cell;
			return `${open}${entries.map(entry => entry[0].trim()).join('<br />')}${close}`;
		},
	);
}

export function codeComparisonTable(
	left: { title: string; code: string },
	right: { title: string; code: string },
): string {
	const text = (value: string) =>
		value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	return [
		'<table>',
		`<thead><tr><th>${text(left.title)}</th><th>${text(right.title)}</th></tr></thead>`,
		'<tbody><tr>',
		`<td><pre><code>${text(left.code)}</code></pre></td>`,
		`<td><pre><code>${text(right.code)}</code></pre></td>`,
		'</tr></tbody>',
		'</table>',
	].join('\n');
}

export function escapeXml(raw: string): string {
	return (
		raw
			// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these code points.
			.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '')
			.replaceAll('&', '&amp;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;')
			.replaceAll('"', '&quot;')
			.replaceAll("'", '&apos;')
	);
}

function escapeTableText(text: string): string {
	// Keep XML entities and valid numeric character references through Markdown round-trips.
	return escapeXml(text.replaceAll('&nbsp;', '\u00a0')).replace(
		/&amp;(lt|gt|amp|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/g,
		(escaped, entity: string) => {
			if (entity.startsWith('#')) {
				const code = entity.startsWith('#x')
					? Number.parseInt(entity.slice(2), 16)
					: Number.parseInt(entity.slice(1), 10);
				if (code > 0x10ffff || !escapeXml(String.fromCodePoint(code))) return escaped;
			}
			return `&${entity};`;
		},
	);
}

export interface CodeComparisonTable {
	leftHeading: string;
	rightHeading: string;
	leftCode: string;
	rightCode: string;
}

function skipWhitespace(value: string, offset: number): number {
	let cursor = offset;
	while (cursor < value.length && (value[cursor] ?? '').trim() === '') cursor += 1;
	return cursor;
}

function consumeLiteral(value: string, literal: string, offset: number): number | undefined {
	return value.startsWith(literal, offset) ? offset + literal.length : undefined;
}

function readUntil(value: string, literal: string, offset: number): [string, number] | undefined {
	const end = value.indexOf(literal, offset);
	return end < 0 ? undefined : [value.slice(offset, end), end + literal.length];
}

export function parseCodeComparisonTable(html: string): CodeComparisonTable | undefined {
	let cursor = consumeLiteral(html, '<table>', 0);
	if (cursor === undefined) return undefined;
	cursor = skipWhitespace(html, cursor);
	cursor = consumeLiteral(html, '<thead><tr><th>', cursor);
	if (cursor === undefined) return undefined;

	const leftHeading = readUntil(html, '</th><th>', cursor);
	if (!leftHeading) return undefined;
	const rightHeading = readUntil(html, '</th></tr></thead>', leftHeading[1]);
	if (!rightHeading) return undefined;
	cursor = skipWhitespace(html, rightHeading[1]);
	cursor = consumeLiteral(html, '<tbody><tr>', cursor);
	if (cursor === undefined) return undefined;
	cursor = skipWhitespace(html, cursor);
	cursor = consumeLiteral(html, '<td><pre><code>', cursor);
	if (cursor === undefined) return undefined;
	const leftCode = readUntil(html, '</code></pre></td>', cursor);
	if (!leftCode) return undefined;
	cursor = skipWhitespace(html, leftCode[1]);
	cursor = consumeLiteral(html, '<td><pre><code>', cursor);
	if (cursor === undefined) return undefined;
	const rightCode = readUntil(html, '</code></pre></td>', cursor);
	if (!rightCode) return undefined;
	cursor = skipWhitespace(html, rightCode[1]);
	cursor = consumeLiteral(html, '</tr></tbody>', cursor);
	if (cursor === undefined) return undefined;
	cursor = skipWhitespace(html, cursor);
	cursor = consumeLiteral(html, '</table>', cursor);
	if (cursor !== html.length) return undefined;

	const result = {
		leftHeading: leftHeading[0],
		rightHeading: rightHeading[0],
		leftCode: leftCode[0],
		rightCode: rightCode[0],
	};
	return Object.values(result).every(value => !value.includes('<') && !value.includes('>'))
		? result
		: undefined;
}

function tokenizeHtml(source: string): string[] {
	const tokens: string[] = [];
	let cursor = 0;
	while (cursor < source.length) {
		if (source[cursor] !== '<') {
			const end = source.indexOf('<', cursor);
			tokens.push(source.slice(cursor, end < 0 ? source.length : end));
			cursor = end < 0 ? source.length : end;
			continue;
		}
		const end = source.indexOf('>', cursor + 1);
		if (end < 0) {
			tokens.push(source.slice(cursor));
			break;
		}
		tokens.push(source.slice(cursor, end + 1));
		cursor = end + 1;
	}
	return tokens;
}

function parseHtmlTag(
	token: string,
): { closing: boolean; name: string; attributes: string } | undefined {
	if (!token.startsWith('<') || token.at(-1) !== '>') return undefined;
	let cursor = 1;
	const closing = token[cursor] === '/';
	if (closing) cursor += 1;
	const nameStart = cursor;
	while (cursor < token.length - 1) {
		const code = token.codePointAt(cursor) ?? 0;
		if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) break;
		cursor += 1;
	}
	if (cursor === nameStart) return undefined;
	return {
		closing,
		name: token.slice(nameStart, cursor).toLowerCase(),
		attributes: token.slice(cursor, -1),
	};
}

/** Convert a structured OCR table to the small XHTML subset the EPUB builder accepts. */
export function sanitizeHtmlTable(
	html: string,
	renderCellText?: (escaped: string) => string,
): string | undefined {
	const source = html.trim();
	if (!/^<table\b[^>]*>[\s\S]*<\/table>$/i.test(source)) return undefined;
	const stack: string[] = [];
	const result: string[] = [];
	let cells = 0;
	for (const token of tokenizeHtml(source)) {
		if (!token.startsWith('<')) {
			if (!stack.length && token.trim()) return undefined;
			const escaped = escapeTableText(token);
			const inCell = stack.includes('td') || stack.includes('th');
			const literal = stack.some(
				tag => tag === 'code' || tag === 'pre' || tag === 'sup' || tag === 'sub',
			);
			result.push(renderCellText && inCell && !literal ? renderCellText(escaped) : escaped);
			continue;
		}
		const tag = parseHtmlTag(token);
		const name = tag?.name;
		if (!tag || !name || !TABLE_TAGS.has(name)) return undefined;
		const parent = stack.at(-1);
		const renderedName = name === 'eq' ? 'span' : name;
		if (tag.closing) {
			if (stack.pop() !== name) return undefined;
			result.push(`</${renderedName}>`);
			continue;
		}
		if (name === 'table' ? result.length > 0 : !parent) return undefined;
		if (name === 'br') {
			result.push('<br />');
			continue;
		}
		let spans = '';
		if (name === 'td' || name === 'th') {
			if (parent !== 'tr') return undefined;
			cells += 1;
			for (const attr of ['rowspan', 'colspan']) {
				const match = new RegExp(
					String.raw`\s${attr}\s*=\s*(?:"(\d+)"|'(\d+)'|(\d+)(?=\s|$))`,
					'i',
				).exec(tag.attributes);
				const span = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
				if (Number.isSafeInteger(span) && span > 0 && span <= 1000) spans += ` ${attr}="${span}"`;
			}
		}
		stack.push(name);
		result.push(`<${renderedName}${spans}>`);
	}
	return !stack.length && cells > 0 ? result.join('') : undefined;
}
