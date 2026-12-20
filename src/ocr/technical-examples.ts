const ANNOTATED_VALUE_ROW =
	/^([ \t]*[\p{L}_][\p{L}\p{N}_]*[ \t]*=[ \t]*[+-]?\d+)( {2,})(\/\*[^\r\n]*\*\/)$/u;

interface ColumnRow {
	label: string;
	gap: string;
	content: string;
}

function digit(character: string): boolean {
	return character >= '0' && character <= '9';
}

function horizontalSpace(character: string): boolean {
	return character === ' ' || character === '\t';
}

function signedInteger(text: string, index: number): number | undefined {
	let current = text[index] === '-' ? index + 1 : index;
	const start = current;
	while (digit(text[current] ?? '')) current += 1;
	return current > start ? current : undefined;
}

function numericFlowLabelEnd(line: string): number | undefined {
	const first = String.fromCodePoint(line.codePointAt(0) ?? 0);
	if (!/\p{L}/u.test(first)) return undefined;
	let current = first.length;
	let labelLength = 1;
	while (labelLength < 25 && current < line.length && line[current] !== ':') {
		const character = String.fromCodePoint(line.codePointAt(current) ?? 0);
		if (character !== ' ' && !/[\p{L}\p{N}]/u.test(character)) return undefined;
		current += character.length;
		labelLength += 1;
	}
	return line[current] === ':' ? current + 1 : undefined;
}

function numericTransitionsEnd(line: string, initial: number): number | undefined {
	let current = initial;
	let transitions = 0;
	while (true) {
		const spaceEnd = skipHorizontalSpace(line, current);
		if (spaceEnd === current || !line.startsWith('->', spaceEnd)) break;
		const valueStart = skipHorizontalSpace(line, spaceEnd + 2);
		if (valueStart === spaceEnd + 2) return undefined;
		const valueEnd = signedInteger(line, valueStart);
		if (valueEnd === undefined) return undefined;
		current = valueEnd;
		transitions += 1;
	}
	return transitions ? current : undefined;
}

function skipHorizontalSpace(text: string, index: number): number {
	let end = index;
	while (horizontalSpace(text[end] ?? '')) end += 1;
	return end;
}

function numericFlowContentEnd(line: string, index: number): number | undefined {
	if (index === line.length) return index;
	const bracket = skipHorizontalSpace(line, index);
	if (bracket === index || line[bracket] !== '[') return undefined;
	const close = line.indexOf(']', bracket + 1);
	return close > bracket + 1 && close === line.length - 1 ? line.length : undefined;
}

function numericFlowRow(line: string): ColumnRow | undefined {
	const labelEnd = numericFlowLabelEnd(line);
	if (labelEnd === undefined) return undefined;
	const label = line.slice(0, labelEnd);
	const gapStart = labelEnd;
	const contentStart = skipHorizontalSpace(line, gapStart);
	if (contentStart === gapStart) return undefined;
	const initial = signedInteger(line, contentStart);
	if (initial === undefined) return undefined;
	const transitionsEnd = numericTransitionsEnd(line, initial);
	if (transitionsEnd === undefined) return undefined;
	const end = numericFlowContentEnd(line, transitionsEnd);
	if (end === undefined) return undefined;
	return { label, gap: line.slice(gapStart, contentStart), content: line.slice(contentStart, end) };
}

export function numericFlow(text: string): string | undefined {
	const rows = text.trimEnd().split(/\r?\n/).map(numericFlowRow);
	if (rows.length < 2 || rows.some(row => !row)) return undefined;
	return rows.map(row => `${row?.label} ${row?.content}`).join('\n');
}

function alignOneColumn(rows: ColumnRow[]): string[] | undefined {
	const columns = rows.map(row => row.label.length + row.gap.length);
	const column = Math.min(...columns);
	const widestLabel = Math.max(...rows.map(row => row.label.length));
	if (Math.max(...columns) - column > 1 || column - widestLabel < 2) return undefined;
	return rows.map(row => `${row.label}${' '.repeat(column - row.label.length)}${row.content}`);
}

export function alignTechnicalExample(text: string): string {
	const lines = text.split('\n');
	// A vertical sum has an implicit blank operator on the first row.
	const first = lines[0];
	if (
		first &&
		/^\d+$/.test(first) &&
		lines.length >= 3 &&
		lines
			.slice(1)
			.every(
				(line, index) =>
					line.length === first.length + 2 &&
					(index === lines.length - 2 ? /^= \d+$/ : /^[+-] \d+$/).test(line),
			)
	)
		return `  ${text}`;
	const flowRows = lines.map(numericFlowRow).filter(row => row !== undefined);
	// Keep aligned numeric flow diagrams as monospace examples.
	if (flowRows.length >= 2 && flowRows.length === lines.length)
		return alignOneColumn(flowRows)?.join('\n') ?? text;

	const rows = lines.map(line => ANNOTATED_VALUE_ROW.exec(line));
	const matched = rows.filter(row => row !== null);
	if (matched.length < 3 || !matched.every(row => row[3] === matched[0]?.[3])) return text;
	if (
		lines.some(
			(line, index) =>
				!rows[index] && line.trim() && !/^\s*[\p{L}_][\p{L}\p{N}_]*\s*=\s*[+-]?\d+\s*$/u.test(line),
		)
	)
		return text;
	const aligned = alignOneColumn(
		matched.map(row => ({ label: row[1] ?? '', gap: row[2] ?? '', content: row[3] ?? '' })),
	);
	if (!aligned) return text;
	let index = 0;
	return lines.map((line, row) => (rows[row] ? (aligned[index++] ?? line) : line)).join('\n');
}
