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
	for (const token of source.match(/<[^>]*>|[^<]+|</g) ?? []) {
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
		const tag = /^<(\/?)([a-z]+)([\s\S]*?)>$/i.exec(token);
		const name = tag?.[2]?.toLowerCase();
		if (!tag || !name || !TABLE_TAGS.has(name)) return undefined;
		const parent = stack.at(-1);
		const renderedName = name === 'eq' ? 'span' : name;
		if (tag[1]) {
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
				).exec(tag[3] ?? '');
				const span = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
				if (Number.isSafeInteger(span) && span > 0 && span <= 1000) spans += ` ${attr}="${span}"`;
			}
		}
		stack.push(name);
		result.push(`<${renderedName}${spans}>`);
	}
	return !stack.length && cells > 0 ? result.join('') : undefined;
}
