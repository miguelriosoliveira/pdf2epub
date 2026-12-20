export function fencedBody(text: string, allowLeadingWhitespace = false): string | undefined {
	const content = allowLeadingWhitespace ? text.trimStart() : text;
	if (!content.startsWith('```')) return undefined;

	let openingEnd = 3;
	while (content[openingEnd] === '`') openingEnd += 1;
	let newline = openingEnd;
	while (newline < content.length && content[newline] !== '\n' && content[newline] !== '\r')
		newline += 1;
	const carriageReturn = content[newline] === '\r';
	if (newline >= content.length || (carriageReturn && content[newline + 1] !== '\n'))
		return undefined;
	const bodyStart = newline + (carriageReturn ? 2 : 1);
	const closingLineBreak = content.lastIndexOf('\n');
	if (closingLineBreak < bodyStart) return undefined;

	const closing = content.slice(closingLineBreak + 1);
	if (
		closing.length < 3 ||
		closing.length < openingEnd ||
		[...closing].some(character => character !== '`')
	)
		return undefined;
	const bodyEnd = content[closingLineBreak - 1] === '\r' ? closingLineBreak - 1 : closingLineBreak;
	return content.slice(bodyStart, bodyEnd);
}
