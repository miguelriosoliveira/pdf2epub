const OCR_GREEK_SYMBOL = '(?:©|Q|2|22|Θ|Ω|<:>|<>)';

/**
 * Detects asymptotic notation that local OCR may have misread. The source text
 * is evidence, not authority: keep the reading and flag it for source review.
 */
export function hasAmbiguousAsymptoticNotation(text: string): boolean {
	const greekLabel = new RegExp(
		String.raw`(?:\bbig\s+[\p{L}\p{N}©ΘΩ<>:]+\s*\(\s*(?:theta|omega)\s*\)|(?:^|[•*\-]\s*)${OCR_GREEK_SYMBOL}\s*\(\s*big\s+(?:theta|omega)\s*\)|\b${OCR_GREEK_SYMBOL}\s+means\s+both\s+(?:0|O)\s+and\s+S|\bIn\s+academia,\s*${OCR_GREEK_SYMBOL}\s+is\s+the\s+equivalent\s+concept)`,
		'imu',
	);
	return greekLabel.test(text) || /\b[0o]\s*(?=\()/u.test(text) || /\bQ\s*(?=\()/u.test(text);
}
