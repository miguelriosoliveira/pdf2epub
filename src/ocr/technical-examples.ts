const NUMERIC_FLOW_ROW =
	/^([\p{L}][\p{L}\p{N} ]{0,24}:)([ \t]+)(-?\d+(?:[ \t]+->[ \t]+-?\d+)+(?:[ \t]+\[[^\]\r\n]+\])?)$/u;
const ANNOTATED_VALUE_ROW =
	/^([ \t]*[\p{L}_][\p{L}\p{N}_]*[ \t]*=[ \t]*[+-]?\d+)( {2,})(\/\*[^\r\n]*\*\/)$/u;

export function numericFlow(text: string): string | undefined {
	const rows = text
		.trimEnd()
		.split(/\r?\n/)
		.map(line => NUMERIC_FLOW_ROW.exec(line));
	if (rows.length < 2 || rows.some(row => !row)) return undefined;
	return rows.map(row => `${row?.[1]} ${row?.[3]}`).join('\n');
}

function alignOneColumn(rows: RegExpExecArray[]): string[] | undefined {
	const columns = rows.map(row => (row[1]?.length ?? 0) + (row[2]?.length ?? 0));
	const column = Math.min(...columns);
	const widestLabel = Math.max(...rows.map(row => row[1]?.length ?? 0));
	if (Math.max(...columns) - column > 1 || column - widestLabel < 2) return undefined;
	return rows.map(
		([, label = '', , content = '']) => `${label}${' '.repeat(column - label.length)}${content}`,
	);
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
	const flowRows = lines.map(line => NUMERIC_FLOW_ROW.exec(line)).filter(row => row !== null);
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
	const aligned = alignOneColumn(matched);
	if (!aligned) return text;
	let index = 0;
	return lines.map((line, row) => (rows[row] ? (aligned[index++] ?? line) : line)).join('\n');
}
