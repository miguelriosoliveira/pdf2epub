import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const ObservationSourceSchema = z.enum(['provider', 'harness', 'runtime', 'git', 'manual']);
const SafeTextSchema = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.refine(value => !containsControlCharacters(value), 'must not contain control characters')
	.refine(
		value => !containsSensitiveText(value),
		'contains a credential, email address, or personal path',
	);
const IdentifierSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/u)
	.refine(
		value => !containsSensitiveText(value),
		'contains a credential, email address, or personal path',
	);
const MetadataValueSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:/+@ -]*$/u)
	.refine(
		value => !containsSensitiveText(value),
		'contains a credential, email address, or personal path',
	);
const RevisionSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/u)
	.refine(
		value => !containsSensitiveText(value),
		'contains a credential, email address, or personal path',
	);
const NonNegativeNumberSchema = z.number().min(0);
const NonNegativeIntegerSchema = z.int().min(0);
const MAX_EVENT_BYTES = 64 * 1024;

function observationSchema<T extends z.ZodType>(valueSchema: T) {
	return z.discriminatedUnion('status', [
		z.strictObject({
			status: z.literal('reported'),
			value: valueSchema,
			source: ObservationSourceSchema,
		}),
		z.strictObject({
			status: z.literal('unavailable'),
			value: z.null(),
			reason: SafeTextSchema,
		}),
	]);
}

const ObservationSchema = observationSchema(MetadataValueSchema);
const IdentifierObservationSchema = observationSchema(IdentifierSchema);
const RevisionObservationSchema = observationSchema(RevisionSchema);
const NonNegativeNumberObservationSchema = observationSchema(NonNegativeNumberSchema);
const NonNegativeIntegerObservationSchema = observationSchema(NonNegativeIntegerSchema);
const TokenObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: NonNegativeIntegerSchema,
		source: z.literal('provider'),
	}),
	z.strictObject({ status: z.literal('unavailable'), value: z.null(), reason: SafeTextSchema }),
]);
const CostObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: NonNegativeNumberSchema,
		source: z.literal('provider-billed'),
	}),
	z.strictObject({ status: z.literal('unavailable'), value: z.null(), reason: SafeTextSchema }),
]);
const ResultObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: z.enum(['success', 'failure', 'cancelled', 'timed-out', 'unknown']),
		source: ObservationSourceSchema,
	}),
	z.strictObject({ status: z.literal('unavailable'), value: z.null(), reason: SafeTextSchema }),
]);
const UtcTimestampSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
	.refine(value => {
		const timestamp = new Date(value);
		return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value;
	}, 'must be a valid UTC timestamp');

export const AgentTelemetryEventSchema = z
	.strictObject({
		version: z.literal(1),
		eventId: z
			.string()
			.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
			.refine(
				value => !containsSensitiveText(value),
				'contains a credential, email address, or personal path',
			),
		sessionId: IdentifierObservationSchema,
		runId: IdentifierObservationSchema,
		harness: z.strictObject({
			name: MetadataValueSchema,
			version: ObservationSchema,
			environment: z.enum(['local', 'cloud', 'hybrid', 'unknown']),
			accountScope: z.enum(['personal', 'company', 'not-applicable', 'unknown']),
		}),
		provider: ObservationSchema,
		model: ObservationSchema,
		promptRevision: RevisionObservationSchema,
		skillRevision: RevisionObservationSchema,
		configurationRevision: RevisionObservationSchema,
		repositorySlug: observationSchema(
			z
				.string()
				.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u)
				.refine(
					value => !containsSensitiveText(value),
					'contains a credential, email address, or personal path',
				),
		),
		pullRequestNumber: observationSchema(z.number().int().positive()),
		headSha: observationSchema(z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
		baseSha: observationSchema(z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
		eventType: z.enum(['run', 'tool-call']),
		toolName: IdentifierObservationSchema,
		startedAt: UtcTimestampSchema,
		endedAt: UtcTimestampSchema,
		waitDurationMs: NonNegativeNumberObservationSchema,
		executionDurationMs: NonNegativeNumberObservationSchema,
		retryCount: NonNegativeIntegerObservationSchema,
		exitCode: observationSchema(z.number().int().min(0).max(255)),
		resultStatus: ResultObservationSchema,
		resources: z.strictObject({
			cpuUserMs: NonNegativeNumberObservationSchema,
			cpuSystemMs: NonNegativeNumberObservationSchema,
			peakMemoryBytes: NonNegativeIntegerObservationSchema,
			residentMemoryBytes: NonNegativeIntegerObservationSchema,
			concurrency: observationSchema(z.number().int().positive()),
			subprocessDurationMs: NonNegativeNumberObservationSchema,
		}),
		usage: z.strictObject({
			inputTokens: TokenObservationSchema,
			outputTokens: TokenObservationSchema,
		}),
		costUsd: CostObservationSchema,
	})
	.superRefine((event, context) => {
		if (Date.parse(event.endedAt) < Date.parse(event.startedAt)) {
			context.addIssue({
				code: 'custom',
				path: ['endedAt'],
				message: 'must be at or after startedAt',
			});
		}
		if (event.eventType === 'run' && event.toolName.status !== 'unavailable') {
			context.addIssue({
				code: 'custom',
				path: ['toolName'],
				message: 'run-level events must not name an individual tool',
			});
		}
		if (event.eventType === 'tool-call' && event.toolName.status !== 'reported') {
			context.addIssue({
				code: 'custom',
				path: ['toolName'],
				message: 'tool-call events require a reported tool name',
			});
		}
	});

const AgentFailureCaseInputSchema = z.strictObject({
	caseId: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
		.refine(
			value => !containsSensitiveText(value),
			'contains a credential, email address, or personal path',
		),
	taskSummary: SafeTextSchema,
	failureCategory: z
		.string()
		.regex(/^[a-z0-9][a-z0-9-]{0,79}$/u)
		.refine(
			value => !containsSensitiveText(value),
			'contains a credential, email address, or personal path',
		),
	verificationCommand: SafeTextSchema,
	expectedBehavior: SafeTextSchema,
});

export type AgentTelemetryEvent = z.infer<typeof AgentTelemetryEventSchema>;
export type AgentFailureCase = {
	version: 1;
	caseId: string;
	harness: string;
	sourceHeadSha: string | null;
	sourceEventType: AgentTelemetryEvent['eventType'];
	sourceEventStatus: Extract<AgentTelemetryEvent['resultStatus'], { status: 'reported' }>['value'];
	sourceExitCode: AgentTelemetryEvent['exitCode'];
	overallRunOutcome: Extract<AgentTelemetryEvent['resultStatus'], { status: 'reported' }>['value'];
	taskSummary: string;
	failureCategory: string;
	verificationCommand: string;
	expectedBehavior: string;
	redacted: true;
};

export function parseAgentTelemetryEvent(value: unknown): AgentTelemetryEvent {
	return AgentTelemetryEventSchema.parse(value);
}

export function createRedactedAgentFailureCase(
	sourceEvent: unknown,
	caseInput: unknown,
): AgentFailureCase {
	const event = parseAgentTelemetryEvent(sourceEvent);
	const input = AgentFailureCaseInputSchema.parse(caseInput);
	if (
		event.resultStatus.status !== 'reported' ||
		!['failure', 'timed-out'].includes(event.resultStatus.value)
	) {
		throw new Error('Failure case export requires a failed or timed-out event.');
	}
	const sourceEventStatus = event.resultStatus.value;
	const sourceExitCode: AgentTelemetryEvent['exitCode'] =
		event.exitCode.status === 'reported'
			? event.exitCode
			: {
					status: 'unavailable',
					value: null,
					reason: 'The source exit code was unavailable.',
				};

	return {
		version: 1,
		caseId: input.caseId,
		harness: event.harness.name,
		sourceHeadSha: event.headSha.status === 'reported' ? event.headSha.value : null,
		sourceEventType: event.eventType,
		sourceEventStatus,
		sourceExitCode,
		overallRunOutcome: event.eventType === 'run' ? sourceEventStatus : 'unknown',
		taskSummary: input.taskSummary,
		failureCategory: input.failureCategory,
		verificationCommand: input.verificationCommand,
		expectedBehavior: input.expectedBehavior,
		redacted: true,
	};
}

export function writeAgentTelemetryEvent(
	storeDirectory: string,
	repositoryRoot: string,
	inputEvent: unknown,
): void {
	const event = parseAgentTelemetryEvent(inputEvent);
	const eventsDirectory = ensurePrivateStore(storeDirectory, repositoryRoot);
	const filePath = join(eventsDirectory, `${event.eventId}.json`);
	const stagingPath = join(dirname(eventsDirectory), `.telemetry-${randomUUID()}.tmp`);
	let fileDescriptor: number | undefined;
	let operationFailed = false;
	let operationError: unknown;
	try {
		fileDescriptor = openSync(
			stagingPath,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
			0o600,
		);
		writeFileSync(fileDescriptor, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
		const fileStat = fstatSync(fileDescriptor);
		if (!fileStat.isFile() || fileStat.size > MAX_EVENT_BYTES) {
			throw new Error('Telemetry event must be a regular file no larger than 64 KiB.');
		}
		assertPrivateStat(fileStat, 'telemetry event file', 0o400, 0o600);
		fsyncSync(fileDescriptor);
		const completedDescriptor = fileDescriptor;
		fileDescriptor = undefined;
		closeSync(completedDescriptor);
		linkSync(stagingPath, filePath);
	} catch (error) {
		operationFailed = true;
		operationError = error;
	}

	let cleanupFailed = false;
	let cleanupError: unknown;
	if (fileDescriptor !== undefined) {
		try {
			closeSync(fileDescriptor);
		} catch (error) {
			cleanupFailed = true;
			cleanupError = error;
		}
	}
	try {
		unlinkSync(stagingPath);
	} catch (error) {
		if (!isMissingPath(error) && !cleanupFailed) {
			cleanupFailed = true;
			cleanupError = error;
		}
	}
	if (operationFailed) throw operationError;
	if (cleanupFailed) throw cleanupError;
}

export function readAgentTelemetryEvents(
	storeDirectory: string,
	repositoryRoot: string,
): AgentTelemetryEvent[] {
	const eventsDirectory = ensurePrivateStore(storeDirectory, repositoryRoot);
	const names = readdirSync(eventsDirectory).sort((left, right) => left.localeCompare(right));
	const events = names.map(name => {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/u.test(name)) {
			throw new Error(`Unexpected entry in telemetry event directory: ${name}`);
		}
		const filePath = join(eventsDirectory, name);
		const fileDescriptor = openSync(
			filePath,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const fileStat = fstatSync(fileDescriptor);
			assertPrivateStat(fileStat, `telemetry event file ${name}`, 0o400, 0o600);
			if (!fileStat.isFile()) throw new Error(`Telemetry event ${name} is not a regular file.`);
			if (fileStat.size > MAX_EVENT_BYTES) {
				throw new Error(`Telemetry event ${name} exceeds the 64 KiB limit.`);
			}
			const event = parseAgentTelemetryEvent(JSON.parse(readFileSync(fileDescriptor, 'utf8')));
			if (name !== `${event.eventId}.json`) {
				throw new Error(`Telemetry event filename does not match eventId: ${name}`);
			}
			return event;
		} finally {
			closeSync(fileDescriptor);
		}
	});
	return events.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
}

export function deleteAgentTelemetryEventsBefore(
	storeDirectory: string,
	repositoryRoot: string,
	cutoffTimestamp: string,
): { deleted: number; retained: number } {
	const cutoff = UtcTimestampSchema.parse(cutoffTimestamp);
	const eventsDirectory = ensurePrivateStore(storeDirectory, repositoryRoot);
	const events = readAgentTelemetryEvents(storeDirectory, repositoryRoot);
	let deleted = 0;
	for (const event of events) {
		if (event.startedAt >= cutoff) continue;
		unlinkSync(join(eventsDirectory, `${event.eventId}.json`));
		deleted += 1;
	}
	return { deleted, retained: events.length - deleted };
}

function ensurePrivateStore(storeDirectory: string, repositoryRoot: string): string {
	if (process.platform === 'win32') {
		throw new Error(
			'Agent telemetry storage is disabled on Windows until private ACL checks are verified.',
		);
	}
	if (!isAbsolute(storeDirectory)) {
		throw new Error('Telemetry store path must be absolute.');
	}
	const canonicalRepositoryRoot = realpathSync(repositoryRoot);
	const requestedStore = resolve(storeDirectory);
	const storeParent = realpathSync(dirname(requestedStore));
	const canonicalStore = join(storeParent, basename(requestedStore));
	const repositoryStat = statSync(canonicalRepositoryRoot);
	let storeStat: Stats | undefined;
	try {
		storeStat = statSync(canonicalStore);
	} catch (error) {
		if (!isMissingPath(error)) throw error;
	}
	if (
		isWithin(canonicalRepositoryRoot, canonicalStore) ||
		isWithin(canonicalStore, canonicalRepositoryRoot) ||
		hasAncestorFilesystemIdentity(storeParent, repositoryStat) ||
		(storeStat !== undefined && hasAncestorFilesystemIdentity(canonicalRepositoryRoot, storeStat))
	) {
		throw new Error('Telemetry store must be a dedicated directory outside the repository.');
	}

	ensurePrivateDirectory(canonicalStore, 'telemetry store');

	const eventsDirectory = join(canonicalStore, 'events');
	ensurePrivateDirectory(eventsDirectory, 'telemetry event directory');
	return eventsDirectory;
}

function ensurePrivateDirectory(directoryPath: string, description: string): Stats {
	let directoryStat: Stats | undefined;
	try {
		directoryStat = lstatSync(directoryPath);
	} catch (error) {
		if (!isMissingPath(error)) throw error;
	}
	if (!directoryStat) {
		try {
			mkdirSync(directoryPath, { mode: 0o700 });
		} catch (error) {
			if (!isAlreadyExists(error)) throw error;
		}
		directoryStat = lstatSync(directoryPath);
	}
	assertPrivateDirectoryStat(directoryStat, description);
	return directoryStat;
}

function assertPrivateDirectoryStat(stat: Stats, description: string): void {
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`${description} must be a real directory, not a symlink.`);
	}
	assertPrivateStat(stat, description, 0o700, 0o700);
}

function assertPrivateStat(
	stat: Stats,
	description: string,
	requiredOwnerPermissions = 0o400,
	allowedOwnerPermissions = 0o600,
): void {
	if (
		(stat.mode & 0o077) !== 0 ||
		(stat.mode & requiredOwnerPermissions) !== requiredOwnerPermissions ||
		(stat.mode & 0o700 & ~allowedOwnerPermissions) !== 0
	) {
		const expectedMode = allowedOwnerPermissions === 0o700 ? '0700' : '0600';
		throw new Error(
			`${description} must be accessible by the owner only (mode ${expectedMode} or stricter).`,
		);
	}
}

function containsControlCharacters(value: string): boolean {
	for (const character of value) {
		const codePoint = character.codePointAt(0);
		if (codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)) return true;
	}
	return false;
}

const SensitiveTextPatterns = [
	/AKIA[A-Z0-9]{16}/u,
	/AIZA[A-Z0-9_-]{35}/u,
	/(?:^|[^A-Z0-9])SK-[A-Z0-9_-]{16,}/u,
	/(?:^|[^A-Z0-9])(?:GHP|GHO|GHU|GHS|GHR)_[A-Z0-9]{20,}/u,
	/(?:^|[^A-Z0-9])GITHUB_PAT_[A-Z0-9_]{20,}/u,
	/BEARER\s+\S+/u,
	/[A-Z]:\\USERS\\/u,
	/~(?:[A-Z0-9._-]+)?[\\/]/u,
] as const;

const PrivateKeyHeaders = [
	'-----BEGIN PRIVATE KEY-----',
	'-----BEGIN RSA PRIVATE KEY-----',
	'-----BEGIN EC PRIVATE KEY-----',
	'-----BEGIN OPENSSH PRIVATE KEY-----',
] as const;

function containsSensitiveText(value: string): boolean {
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
	return /(?:^|[^\p{L}\p{N}.!#$%&'*+/=?^_`{|}~"-])(?:[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+|"[^"\r\n]+")@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}[\p{L}\p{N}-]*/u.test(
		value,
	);
}

function isWithin(parent: string, candidate: string): boolean {
	const relativePath = relative(parent, candidate);
	return (
		relativePath === '' ||
		(!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath))
	);
}

function hasAncestorFilesystemIdentity(candidatePath: string, targetStat: Stats): boolean {
	let currentPath = candidatePath;
	while (true) {
		const currentStat = statSync(currentPath);
		if (currentStat.dev === targetStat.dev && currentStat.ino === targetStat.ino) return true;
		const parentPath = dirname(currentPath);
		if (parentPath === currentPath) return false;
		currentPath = parentPath;
	}
}

function isMissingPath(error: unknown): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
