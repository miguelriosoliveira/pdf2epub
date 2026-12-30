const SensitiveTextPatterns = [
	/AKIA[A-Z0-9]{16}/u,
	/AIZA[A-Z0-9_-]{35}/u,
	/(?:^|[^A-Z0-9])SK-[A-Z0-9_-]{16,}/u,
	/(?:^|[^A-Z0-9])(?:GHP|GHO|GHU|GHS|GHR)_[A-Z0-9]{20,}/u,
	/(?:^|[^A-Z0-9])GITHUB_PAT_[A-Z0-9_]{20,}/u,
	/BEARER\s+\S+/u,
	/[A-Z]:\\USERS\\/u,
	/~(?:[A-Z0-9._-]+)?[\\/]/u,
	/(?:^|[^A-Z0-9])FILE:\/+/u,
] as const;

const PrivateKeyHeaders = [
	'-----BEGIN PRIVATE KEY-----',
	'-----BEGIN RSA PRIVATE KEY-----',
	'-----BEGIN EC PRIVATE KEY-----',
	'-----BEGIN OPENSSH PRIVATE KEY-----',
] as const;

export function containsSensitiveText(value: string): boolean {
	const normalized = value.toUpperCase();
	return (
		SensitiveTextPatterns.some(pattern => pattern.test(normalized)) ||
		PrivateKeyHeaders.some(header => normalized.includes(header)) ||
		normalized.includes('/USERS/') ||
		normalized.includes('/HOME/') ||
		normalized.includes('/ROOT/') ||
		containsEmailAddress(normalized)
	);
}

function containsEmailAddress(value: string): boolean {
	return /(?:^|[^\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-])(?:[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+|"[^"\r\n]+")@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}[\p{L}\p{N}-]*/u.test(
		value,
	);
}
