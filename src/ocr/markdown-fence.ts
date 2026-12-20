function repeatedCharacterEnd(text: string, start: number, character: string): number {
	let end = start;
	while (text[end] === character) end += 1;
	return end;
}

function openingLineEnd(content: string, openingEnd: number): number | undefined {
	let newline = openingEnd;
	while (newline < content.length && content[newline] !== '\n' && content[newline] !== '\r')
		newline += 1;
	if (newline >= content.length) return undefined;
	return content[newline] === '\r' && content[newline + 1] !== '\n' ? undefined : newline;
}

function validClosingFence(line: string, openingLength: number): boolean {
	let markerStart = 0;
	while (markerStart < 3 && line[markerStart] === ' ') markerStart += 1;
	const markerEnd = repeatedCharacterEnd(line, markerStart, '`');
	if (markerEnd - markerStart < openingLength) return false;
	for (let cursor = markerEnd; cursor < line.length; cursor += 1) {
		const character = line[cursor];
		if (character !== ' ' && character !== '\t') return false;
	}
	return true;
}

export function fencedBody(text: string, allowLeadingWhitespace = false): string | undefined {
	const content = allowLeadingWhitespace ? text.trimStart() : text;
	if (!content.startsWith('```')) return undefined;

	const openingEnd = repeatedCharacterEnd(content, 3, '`');
	const newline = openingLineEnd(content, openingEnd);
	if (newline === undefined) return undefined;
	const carriageReturn = content[newline] === '\r';
	const bodyStart = newline + (carriageReturn ? 2 : 1);
	const closingLineBreak = content.lastIndexOf('\n');
	if (closingLineBreak < bodyStart) return undefined;

	const closingLine = content.slice(closingLineBreak + 1);
	if (!validClosingFence(closingLine, openingEnd)) return undefined;
	const bodyEnd = content[closingLineBreak - 1] === '\r' ? closingLineBreak - 1 : closingLineBreak;
	return content.slice(bodyStart, bodyEnd);
}
