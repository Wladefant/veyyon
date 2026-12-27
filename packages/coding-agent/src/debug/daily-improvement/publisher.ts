/**
 * Trusted deterministic publisher, single-writer lock, crash-safe atomic outbox with publication-key
 * reconciliation, exact marker deduplication, cohort-isolated issue planning, daily UTC digest
 * generation, and telemetry-store-only retention pruning (14d events / 7d extracts / 90d digests).
 */

import * as crypto from "node:crypto";
import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { atomicWriteFile } from "@veyyon/utils/atomic-write";
import type { AggregationReport, FindingGroup, OperationDenominator, ValidatedProposal } from "./aggregate";
import {
	type CohortKind,
	type ConsentRecord,
	type CredentialPersistenceGate,
	evaluateConsent,
	resolveCredentialPersistenceGate,
} from "./consent";
import {
	assertOtelContentCaptureDisabled,
	DAILY_IMPROVEMENT_PRODUCT,
	type DailyImprovementEnvironment,
	detectPrivacyCanary,
	ENVIRONMENTS,
} from "./schema";
import type { CoverageReport, IngestWatermark, UtcWindow } from "./sources";

export const PUBLISHER_STATE_VERSION = 1 as const;
export const OUTBOX_STATE_VERSION = 1 as const;
export const MAX_NEW_ISSUES_PER_DAY = 5;
export const MAX_UPDATES_PER_ISSUE_PER_DAY = 1;
export const DEFAULT_STALE_LOCK_GRACE_MS = 30_000;

export const ALLOWED_TARGET_REPOSITORIES: ReadonlySet<string> = new Set(["Wladefant/veyyon"]);
const VALID_ENVIRONMENTS: ReadonlySet<string> = new Set(ENVIRONMENTS);

export const RETENTION_CAPS_DAYS = Object.freeze({
	normalizedEvents: 14,
	intermediateExtracts: 7,
	redactedDigests: 90,
});

export const RETENTION_DIMENSIONS = Object.freeze({
	trace: "14 days maximum for normalized events in dedicated telemetry store",
	working_file: "7 days maximum for intermediate extracts in dedicated telemetry store",
	digest: "90 days maximum for redacted daily digests in dedicated telemetry store",
	issue_evidence: "non-resolving aggregate references only; no raw logs or personal identifiers",
	export: "local dry-run by default; collector export requires separate authorization and TTL",
	backup: "existing operator databases and session logs are never deleted or modified by this loop",
	provider: "zero-retention / no-training contract required before enabling live analysis model calls",
});

export const LINKED_HARNESS_WORK = Object.freeze([
	"Wladefant/superboard#837",
	"Wladefant/superboard#838",
	"Wladefant/superboard#839",
	"Wladefant/superboard#840",
	"Wladefant/superboard#841",
	"Wladefant/veyyon#617",
]);

export const EXCLUDED_SCOPES = Object.freeze([
	"Wladefant/veyyon#695 (tool-failure corpus)",
	"Wladefant/veyyon#696 (context census)",
	"Wladefant/veyyon#697 (schema compaction)",
	"Wladefant/veyyon#699 (rule ownership)",
	"Wladefant/superboard#1479 (harness scan)",
]);

export interface TrackerComment {
	readonly id: string;
	readonly body: string;
	readonly createdAt: string;
}

export interface TrackerIssue {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly state: "open" | "closed";
	readonly labels: readonly string[];
	readonly updatedAt?: string;
	readonly comments?: readonly TrackerComment[];
}

export interface IssueTrackerClient {
	listIssues(repo: string): Promise<readonly TrackerIssue[]>;
	createIssue(
		repo: string,
		input: { readonly title: string; readonly body: string; readonly labels: readonly string[] },
	): Promise<{ readonly number: number; readonly url: string }>;
	commentOnIssue(repo: string, issueNumber: number, body: string): Promise<{ readonly id: string }>;
}

export interface RestrictedIncidentRecord {
	readonly fingerprint: string;
	readonly environment: string;
	readonly cohort: CohortKind;
	readonly operation: string;
	readonly failedInvariant: string;
	readonly errorCode: string | null;
	readonly evidenceIds: readonly string[];
	readonly windowEnd: string;
}

export interface RestrictedIncidentSink {
	recordIncident(incident: RestrictedIncidentRecord): Promise<void>;
}

export type OutboxEntryKind = "create" | "update" | "regression";
export type OutboxEntryStatus = "pending" | "committed" | "conflict";

export interface OutboxEntry {
	readonly publicationKey: string;
	readonly kind: OutboxEntryKind;
	readonly cohort: CohortKind;
	readonly environment?: DailyImprovementEnvironment;
	readonly fingerprint: string;
	readonly utcDay: string;
	readonly windowEnd: string;
	readonly title: string;
	readonly body: string;
	readonly labels: readonly string[];
	readonly targetIssueNumber?: number;
	readonly status: OutboxEntryStatus;
	readonly issueNumber?: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface OutboxFile {
	readonly version: typeof OUTBOX_STATE_VERSION;
	readonly entries: readonly OutboxEntry[];
}

export interface PublisherStateFile {
	readonly version: typeof PUBLISHER_STATE_VERSION;
	readonly watermark: IngestWatermark | null;
	readonly dailyNewIssueCount: Readonly<Record<string, number>>;
	readonly lastUpdateDayByIssue: Readonly<Record<string, string>>;
	readonly analysisCallsByUtcDay: Readonly<Record<string, number>>;
	readonly mutedFingerprints: readonly string[];
}

export interface UncertainSemanticMatch {
	readonly fingerprint: string;
	readonly cohort: CohortKind;
	readonly flow: string;
	readonly step: string;
	readonly errorCode: string;
	readonly candidateIssueNumbers: readonly number[];
}

export interface PlannedActionSummary {
	readonly publicationKey: string;
	readonly kind: OutboxEntryKind;
	readonly cohort: CohortKind;
	readonly fingerprint: string;
	readonly title: string;
	readonly status:
		| "planned_dry_run"
		| "committed"
		| "reconciled"
		| "conflict"
		| "blocked"
		| "skipped_cap"
		| "skipped_daily_update_cap"
		| "skipped_muted";
	readonly issueNumber?: number;
	readonly previousClosedIssueNumber?: number;
}

export interface DigestCohortSummary {
	readonly cohort: CohortKind;
	readonly eligibleCount: number;
	readonly belowThresholdCount: number;
	readonly creates: number;
	readonly updates: number;
	readonly regressions: number;
	readonly overflow: number;
	readonly conflicts: number;
	readonly uncertainMatches: number;
}

export interface DailyDigest {
	readonly product: typeof DAILY_IMPROVEMENT_PRODUCT;
	readonly repository: string;
	readonly window: UtcWindow;
	readonly utcDay: string;
	readonly dryRun: boolean;
	readonly coverageStatus: "complete" | "unknown";
	readonly coverageReasons: readonly string[];
	readonly blockedReason: string | null;
	readonly analyzerStatus: string;
	readonly totalEvents: number;
	readonly totalSessions: number;
	readonly incompleteSessions: number;
	readonly suppressedTelemetrySuspected: boolean;
	readonly restrictedIncidentCount: number;
	readonly cohorts: readonly DigestCohortSummary[];
	readonly actions: readonly PlannedActionSummary[];
	readonly belowThresholdItems: readonly {
		readonly fingerprint: string;
		readonly cohort: CohortKind;
		readonly flow: string;
		readonly step: string;
		readonly errorCode: string | null;
		readonly affectedActors: number;
		readonly threshold: number;
		readonly failed: number;
		readonly unresolved: number;
	}[];
	readonly overflowFindings: readonly {
		readonly fingerprint: string;
		readonly cohort: CohortKind;
		readonly impact: number;
	}[];
	readonly uncertainSemanticMatches: readonly UncertainSemanticMatch[];
	readonly denominators: readonly OperationDenominator[];
	readonly proposals: readonly ValidatedProposal[];
	readonly retentionPolicy: typeof RETENTION_DIMENSIONS;
	readonly linkedHarnessWork: readonly string[];
	readonly excludedScopes: readonly string[];
	readonly markdown: string;
}

export interface PublishInput {
	readonly repository: string;
	readonly storeDir: string;
	readonly window: UtcWindow;
	readonly coverage: CoverageReport;
	readonly aggregation: AggregationReport;
	readonly proposals: readonly ValidatedProposal[];
	readonly analyzerStatus: string;
	readonly blockedReason: string | null;
	readonly nextWatermark: IngestWatermark | null;
	readonly analysisCalled?: boolean;
	readonly dryRun: boolean;
	readonly tracker?: IssueTrackerClient;
	readonly restrictedIncidentSink?: RestrictedIncidentSink;
	readonly consentReader?: () => ConsentRecord | null | undefined;
	readonly environment?: DailyImprovementEnvironment;
	readonly cohort?: CohortKind;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly staleLockGraceMs?: number;
	readonly nowIso?: string;
}

export interface PublishResult {
	readonly digest: DailyDigest;
	readonly actions: readonly PlannedActionSummary[];
	readonly state: PublisherStateFile;
	readonly outbox: OutboxFile;
	readonly digestJsonPath: string;
	readonly digestMarkdownPath: string;
	readonly watermarkAdvanced: boolean;
}

export interface RetentionPruneResult {
	readonly deletedEvents: number;
	readonly deletedExtracts: number;
	readonly deletedDigests: number;
	readonly skippedSymlinks: number;
}

export interface ReserveAnalysisCallSlotInput {
	readonly storeDir: string;
	readonly utcDay: string;
	readonly maxCallsPerUtcDay?: number;
	readonly staleLockGraceMs?: number;
}

export interface ReserveAnalysisCallSlotResult {
	readonly reserved: boolean;
	readonly callsToday: number;
}

/** Format the exact deduplication HTML marker embedded into published issues. */
export function fingerprintMarker(fingerprint: string): string {
	return `<!-- daily-improvement:fingerprint=${fingerprint} -->`;
}

/** Format the exact crash-recovery publication-key HTML marker embedded into issues and comments. */
export function publicationKeyMarker(publicationKey: string): string {
	return `<!-- daily-improvement:publication-key=${publicationKey} -->`;
}

/** Format the structured semantic key used to surface uncertain matches for human triage. */
export function semanticKeyMarker(cohort: CohortKind, flow: string, step: string, errorCode: string | null): string {
	return `<!-- daily-improvement:semantic=${cohort}:${flow}:${step}:${errorCode ?? "none"} -->`;
}

/** Compute a deterministic SHA-256 publication key for crash-safe idempotency. */
export function computePublicationKey(parts: {
	readonly repository: string;
	readonly windowEnd: string;
	readonly cohort: CohortKind;
	readonly kind: OutboxEntryKind;
	readonly fingerprint: string;
}): string {
	return crypto
		.createHash("sha256")
		.update(
			[
				DAILY_IMPROVEMENT_PRODUCT,
				parts.repository,
				parts.windowEnd,
				parts.cohort,
				parts.kind,
				parts.fingerprint,
			].join("|"),
			"utf8",
		)
		.digest("hex")
		.slice(0, 32);
}

function emptyState(): PublisherStateFile {
	return {
		version: PUBLISHER_STATE_VERSION,
		watermark: null,
		dailyNewIssueCount: {},
		lastUpdateDayByIssue: {},
		analysisCallsByUtcDay: {},
		mutedFingerprints: [],
	};
}

function emptyOutbox(): OutboxFile {
	return {
		version: OUTBOX_STATE_VERSION,
		entries: [],
	};
}

function normalizeForContainment(filePath: string): string {
	return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function isWithinCanonicalDir(parentCanonical: string, childCanonical: string): boolean {
	const rel = path.relative(normalizeForContainment(parentCanonical), normalizeForContainment(childCanonical));
	if (rel === "" || rel === ".") return false;
	return !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function ensureSafeStoreRoot(storeDir: string): Promise<string> {
	const resolvedRoot = path.resolve(storeDir);
	let rootStat: nodeFs.Stats | null = null;
	try {
		rootStat = await fs.lstat(resolvedRoot);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	if (rootStat !== null) {
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new Error("telemetry store root must be a real directory");
		}
	} else {
		await fs.mkdir(resolvedRoot, { recursive: true });
		const createdStat = await fs.lstat(resolvedRoot);
		if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
			throw new Error("telemetry store root must be a real directory");
		}
	}
	return fs.realpath(resolvedRoot);
}

async function ensureSafeStoreSubdir(canonicalRoot: string, subdir: string): Promise<string> {
	const targetDir = path.join(canonicalRoot, subdir);
	let stat: nodeFs.Stats | null = null;
	try {
		stat = await fs.lstat(targetDir);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	if (stat !== null) {
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`telemetry store subdirectory is a symlink or non-directory: ${subdir}`);
		}
	} else {
		await fs.mkdir(targetDir, { recursive: false });
		const createdStat = await fs.lstat(targetDir);
		if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
			throw new Error(`telemetry store subdirectory is a symlink or non-directory: ${subdir}`);
		}
	}
	const canonicalSubdir = await fs.realpath(targetDir);
	if (!isWithinCanonicalDir(canonicalRoot, canonicalSubdir)) {
		throw new Error(`telemetry store subdirectory escapes canonical root: ${subdir}`);
	}
	return canonicalSubdir;
}

async function writeStoreJson(canonicalRoot: string, filePath: string, payload: unknown): Promise<void> {
	const parentDir = path.dirname(filePath);
	const canonicalParent = await fs.realpath(parentDir);
	if (
		normalizeForContainment(canonicalParent) !== normalizeForContainment(canonicalRoot) &&
		!isWithinCanonicalDir(canonicalRoot, canonicalParent)
	) {
		throw new Error("store write target escapes canonical telemetry store root");
	}
	await atomicWriteFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
		mode: 0o600,
		followSymlinks: false,
	});
}

async function writeStoreText(canonicalRoot: string, filePath: string, content: string): Promise<void> {
	const parentDir = path.dirname(filePath);
	const canonicalParent = await fs.realpath(parentDir);
	if (
		normalizeForContainment(canonicalParent) !== normalizeForContainment(canonicalRoot) &&
		!isWithinCanonicalDir(canonicalRoot, canonicalParent)
	) {
		throw new Error("store write target escapes canonical telemetry store root");
	}
	await atomicWriteFile(filePath, content, {
		mode: 0o600,
		followSymlinks: false,
	});
}

export async function readPublisherState(storeDir: string): Promise<PublisherStateFile> {
	const filePath = path.join(storeDir, "state.json");
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return emptyState();
		throw error;
	}
	const parsed: unknown = JSON.parse(raw);
	if (
		parsed === null ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		(parsed as Record<string, unknown>).version !== PUBLISHER_STATE_VERSION
	) {
		throw new Error("stale or unsupported publisher state version");
	}
	const record = parsed as Record<string, unknown>;
	return {
		version: PUBLISHER_STATE_VERSION,
		watermark: (record.watermark as IngestWatermark | null) ?? null,
		dailyNewIssueCount:
			record.dailyNewIssueCount && typeof record.dailyNewIssueCount === "object"
				? { ...(record.dailyNewIssueCount as Record<string, number>) }
				: {},
		lastUpdateDayByIssue:
			record.lastUpdateDayByIssue && typeof record.lastUpdateDayByIssue === "object"
				? { ...(record.lastUpdateDayByIssue as Record<string, string>) }
				: {},
		analysisCallsByUtcDay:
			record.analysisCallsByUtcDay && typeof record.analysisCallsByUtcDay === "object"
				? { ...(record.analysisCallsByUtcDay as Record<string, number>) }
				: {},
		mutedFingerprints: Array.isArray(record.mutedFingerprints)
			? record.mutedFingerprints.filter((item): item is string => typeof item === "string")
			: [],
	};
}

export async function readOutbox(storeDir: string): Promise<OutboxFile> {
	const filePath = path.join(storeDir, "outbox.json");
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return emptyOutbox();
		throw error;
	}
	const parsed: unknown = JSON.parse(raw);
	if (
		parsed === null ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		(parsed as Record<string, unknown>).version !== OUTBOX_STATE_VERSION ||
		!Array.isArray((parsed as Record<string, unknown>).entries)
	) {
		throw new Error("stale or unsupported outbox version");
	}
	return parsed as OutboxFile;
}

interface LockMetadata {
	readonly pid: number;
	readonly token: string;
	readonly acquiredAt: string;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error !== null && typeof error === "object" && "code" in error) {
			const code = (error as { code?: unknown }).code;
			if (code === "EPERM") return true;
			if (code === "ESRCH") return false;
		}
		return false;
	}
}

function parseLockMetadata(raw: string): LockMetadata | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return null;
		const token = typeof record.token === "string" ? record.token : "";
		const acquiredAt = typeof record.acquiredAt === "string" ? record.acquiredAt : "";
		return { pid: record.pid, token, acquiredAt };
	} catch {
		return null;
	}
}

async function inspectLockStaleness(
	lockPath: string,
	staleLockGraceMs: number,
): Promise<
	| { readonly kind: "missing" }
	| { readonly kind: "symlink" }
	| { readonly kind: "live"; readonly pid: number | null }
	| { readonly kind: "stale"; readonly fingerprint: string }
> {
	let stat: nodeFs.Stats;
	try {
		stat = await fs.lstat(lockPath);
	} catch (error) {
		if (isEnoent(error)) return { kind: "missing" };
		throw error;
	}
	if (stat.isSymbolicLink()) return { kind: "symlink" };
	let raw: string;
	try {
		raw = await fs.readFile(lockPath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return { kind: "missing" };
		throw error;
	}
	const meta = parseLockMetadata(raw);
	if (meta !== null) {
		if (isProcessAlive(meta.pid)) {
			return { kind: "live", pid: meta.pid };
		}
		return { kind: "stale", fingerprint: `${meta.pid}:${meta.token}:${stat.mtimeMs}` };
	}
	// Corrupt or empty lock file (e.g., crash between O_EXCL open and write): reclaim only once
	// older than the grace window so an in-flight acquirer finishing its write is never evicted.
	if (Date.now() - stat.mtimeMs >= staleLockGraceMs) {
		return { kind: "stale", fingerprint: `corrupt:${stat.size}:${stat.mtimeMs}` };
	}
	return { kind: "live", pid: null };
}

async function tryReclaimStaleLock(
	canonicalRoot: string,
	lockPath: string,
	expectedFingerprint: string,
	staleLockGraceMs: number,
): Promise<boolean> {
	const reclaimPath = path.join(canonicalRoot, "publisher.lock.reclaim");
	let reclaimHandle: fs.FileHandle | null = null;
	for (let reclaimAttempt = 0; reclaimAttempt < 2; reclaimAttempt += 1) {
		try {
			reclaimHandle = await fs.open(reclaimPath, "wx", 0o600);
			break;
		} catch (error) {
			if (!isEexist(error)) throw error;
			const reclaimState = await inspectLockStaleness(reclaimPath, staleLockGraceMs);
			if (reclaimState.kind === "stale") {
				await fs.unlink(reclaimPath).catch(() => {});
				continue;
			}
			return false;
		}
	}
	if (reclaimHandle === null) return false;
	const reclaimToken = crypto.randomBytes(12).toString("hex");
	try {
		await reclaimHandle.writeFile(
			JSON.stringify({ pid: process.pid, token: reclaimToken, acquiredAt: new Date().toISOString() }),
			"utf8",
		);
		await reclaimHandle.close();
		reclaimHandle = null;

		const current = await inspectLockStaleness(lockPath, staleLockGraceMs);
		if (current.kind === "missing") return true;
		if (current.kind === "symlink") {
			throw new Error("daily-improvement publisher lock path is a symlink");
		}
		if (current.kind !== "stale" || current.fingerprint !== expectedFingerprint) {
			return false;
		}
		await fs.unlink(lockPath).catch(err => {
			if (!isEnoent(err)) throw err;
		});
		return true;
	} finally {
		if (reclaimHandle !== null) {
			await reclaimHandle.close().catch(() => {});
		}
		await fs.unlink(reclaimPath).catch(() => {});
	}
}

async function acquireLock(
	canonicalRoot: string,
	staleLockGraceMs = DEFAULT_STALE_LOCK_GRACE_MS,
): Promise<() => Promise<void>> {
	const lockPath = path.join(canonicalRoot, "publisher.lock");
	const token = crypto.randomBytes(16).toString("hex");

	let handle: fs.FileHandle | null = null;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		try {
			handle = await fs.open(lockPath, "wx", 0o600);
			break;
		} catch (error) {
			if (!isEexist(error)) throw error;
			const state = await inspectLockStaleness(lockPath, staleLockGraceMs);
			if (state.kind === "missing") continue;
			if (state.kind === "symlink") {
				throw new Error("daily-improvement publisher lock path is a symlink");
			}
			if (state.kind === "live") {
				throw new Error("daily-improvement publisher lock already held");
			}
			const reclaimed = await tryReclaimStaleLock(canonicalRoot, lockPath, state.fingerprint, staleLockGraceMs);
			if (!reclaimed) {
				throw new Error("daily-improvement publisher lock already held");
			}
		}
	}
	if (handle === null) {
		throw new Error("daily-improvement publisher lock already held");
	}
	try {
		await handle.writeFile(JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }), "utf8");
	} finally {
		await handle.close();
	}
	return async () => {
		try {
			const stat = await fs.lstat(lockPath);
			if (stat.isSymbolicLink()) return;
			const raw = await fs.readFile(lockPath, "utf8");
			const meta = parseLockMetadata(raw);
			if (meta && meta.token === token && meta.pid === process.pid) {
				await fs.unlink(lockPath);
			}
		} catch {}
	};
}

function isEnoent(error: unknown): boolean {
	return (
		error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

function isEexist(error: unknown): boolean {
	return (
		error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "EEXIST"
	);
}

export interface IssueMatchResult {
	readonly exactOpen: readonly TrackerIssue[];
	readonly exactClosed: readonly TrackerIssue[];
	readonly semanticOverlapOpen: readonly TrackerIssue[];
}

/**
 * Extract ONLY the leading consecutive `<!-- daily-improvement:... -->` header marker lines
 * from an issue or comment body. Ignoring markers that appear later in body prose prevents
 * untrusted model output or edited prose from forging deduplication or publication-key markers.
 */
function extractLeadingMarkerLines(body: string): ReadonlySet<string> {
	const markers = new Set<string>();
	const lines = body.split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.startsWith("<!-- daily-improvement:") && trimmed.endsWith("-->")) {
			markers.add(trimmed);
		} else {
			break;
		}
	}
	return markers;
}

/** Match a finding group against tracker issues by exact fingerprint marker and semantic overlap. */
export function matchIssuesForGroup(issues: readonly TrackerIssue[], group: FindingGroup): IssueMatchResult {
	const exactNeedle = fingerprintMarker(group.fingerprint);
	const semanticNeedle = semanticKeyMarker(group.cohort, group.flow, group.step, group.errorCode);
	const exactOpen: TrackerIssue[] = [];
	const exactClosed: TrackerIssue[] = [];
	const semanticOverlapOpen: TrackerIssue[] = [];

	for (const issue of issues) {
		const headerMarkers = extractLeadingMarkerLines(issue.body);
		const hasExact = headerMarkers.has(exactNeedle);
		if (hasExact) {
			if (issue.state === "open") exactOpen.push(issue);
			else exactClosed.push(issue);
			continue;
		}
		if (issue.state === "open" && headerMarkers.has(semanticNeedle)) {
			semanticOverlapOpen.push(issue);
		}
	}

	return { exactOpen, exactClosed, semanticOverlapOpen };
}

function countPublicationKeyMatches(
	issues: readonly TrackerIssue[],
	publicationKey: string,
	kind: OutboxEntryKind,
): readonly number[] {
	const needle = publicationKeyMarker(publicationKey);
	const matchedNumbers: number[] = [];
	for (const issue of issues) {
		if (kind === "update") {
			for (const comment of issue.comments ?? []) {
				if (extractLeadingMarkerLines(comment.body).has(needle)) {
					matchedNumbers.push(issue.number);
				}
			}
		} else if (extractLeadingMarkerLines(issue.body).has(needle)) {
			matchedNumbers.push(issue.number);
		}
	}
	return matchedNumbers;
}

function assertZeroCanaries(text: string, label: string): void {
	const hit = detectPrivacyCanary(text);
	if (hit !== null) {
		throw new Error(`privacy canary (${hit}) blocked before publishing ${label}`);
	}
}

function cohortTitlePrefix(cohort: CohortKind): string {
	switch (cohort) {
		case "qa":
			return "[FLOW-QA]";
		case "operator":
			return "[operator]";
		case "synthetic":
			return "[synthetic]";
		case "real_user":
			return "[telemetry]";
		case "unknown":
			return "[unknown]";
	}
}

function renderIssueTitle(group: FindingGroup, isRegression: boolean): string {
	const prefix = cohortTitlePrefix(group.cohort);
	const regTag = isRegression ? "Regression: " : "";
	const errorPart = group.errorCode ?? group.outcome;
	const raw = `${prefix} ${regTag}${group.flow} ${group.step} ${errorPart} (${group.dependency})`.slice(0, 140);
	return raw.replaceAll("@", "");
}

function sanitizeRenderedProposalLine(text: string): string {
	// Defense in depth: guarantee rendered untrusted proposal lines are single-line plain text
	// with zero HTML tags/comments, HTML entities (`&`), mentions, or markdown links even if a caller bypasses validation.
	let out = "";
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code < 32 || code === 127) {
			out += " ";
		} else if (code === 38 || code === 60 || code === 62 || code === 91 || code === 93) {
			out += "";
		} else {
			out += text[index]!;
		}
	}
	return out
		.replace(/<!--|-->/g, "")
		.replace(/daily-improvement:/gi, "")
		.replace(/@(?=[A-Za-z0-9_])/g, "")
		.replace(/!?\[([^\]]*)\]\s*(?:\([^)]*\)|\[[^\]]*\])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

function renderIssueBody(
	group: FindingGroup,
	window: UtcWindow,
	publicationKey: string,
	proposals: readonly ValidatedProposal[],
	previousClosedIssue?: number,
): string {
	const matchingProposals = proposals.filter(p => p.evidence_ids.some(ref => group.evidenceIds.includes(ref)));
	const lines: string[] = [
		fingerprintMarker(group.fingerprint),
		publicationKeyMarker(publicationKey),
		semanticKeyMarker(group.cohort, group.flow, group.step, group.errorCode),
		"",
		"## Deterministic Telemetry Finding",
		"",
		`- Product: \`${group.product}\``,
		`- Environment: \`${group.environment}\``,
		`- Cohort: \`${group.cohort}\` (isolated threshold: ${group.threshold})`,
		`- Flow / Step / Operation: \`${group.flow}\` / \`${group.step}\` / \`${group.operation}\``,
		`- Dependency / Boundary: \`${group.dependency}\` / \`${group.boundary}\``,
		`- Outcome / Error code: \`${group.outcome}\` / \`${group.errorCode ?? "none"}\``,
		`- Window (UTC): \`${window.start}\` to \`${window.end}\``,
		`- Exposed attempts: ${group.attempted} | Failed: ${group.failed} | Unresolved: ${group.unresolved}`,
		`- Affected ${group.identityUnit}: ${group.affectedActors} (exposed: ${group.exposedActors})`,
		`- Builds observed (regression evidence only): ${group.builds.join(", ") || "unknown"}`,
		`- Opaque evidence references: ${group.evidenceIds.join(", ") || "none"}`,
		`- Coverage status: \`${group.coverageStatus}\``,
	];
	if (previousClosedIssue !== undefined) {
		lines.push(`- Previous closed issue (not auto-reopened): #${previousClosedIssue}`);
	}
	if (matchingProposals.length > 0) {
		lines.push("", "## Model Hypotheses (Untrusted Advisory)", "");
		for (const proposal of matchingProposals) {
			lines.push(`### Hypothesis: ${sanitizeRenderedProposalLine(proposal.title)}`);
			lines.push(`- Status: \`${proposal.kind}\` (reproduction: \`${proposal.reproduction_status}\`)`);
			lines.push(`- Hypothesis: ${sanitizeRenderedProposalLine(proposal.hypothesis)}`);
			lines.push(`- Uncertainty: \`${proposal.uncertainty}\` | Impact estimate: \`${proposal.impact_estimate}\``);
			lines.push(`- Proposed validation: ${sanitizeRenderedProposalLine(proposal.proposed_validation)}`);
			lines.push(`- Evidence references: ${proposal.evidence_ids.join(", ")}`);
		}
	}
	lines.push("", "_Refs #700. Automated diagnosis only — no automatic edits, PRs, or merges._");
	return lines.join("\n");
}

function renderUpdateComment(group: FindingGroup, window: UtcWindow, publicationKey: string): string {
	return [
		publicationKeyMarker(publicationKey),
		`Daily telemetry update for window \`${window.start}\` to \`${window.end}\` (cohort \`${group.cohort}\`):`,
		`- Failed: ${group.failed}, Unresolved: ${group.unresolved}, Affected ${group.identityUnit}: ${group.affectedActors}/${group.exposedActors}`,
		`- Builds: ${group.builds.join(", ") || "unknown"}`,
		`- Evidence references: ${group.evidenceIds.join(", ") || "none"}`,
		"_Refs #700._",
	].join("\n");
}

function renderDigestMarkdown(digest: Omit<DailyDigest, "markdown">): string {
	const lines: string[] = [
		`# Daily Improvement Digest (${digest.utcDay})`,
		"",
		`- Product: \`${digest.product}\` (${digest.repository})`,
		`- Window (UTC): \`${digest.window.start}\` to \`${digest.window.end}\``,
		`- Mode: \`${digest.dryRun ? "dry-run" : "publish"}\``,
		`- Coverage: \`${digest.coverageStatus}\`${digest.coverageReasons.length > 0 ? ` (${digest.coverageReasons.join(", ")})` : ""}`,
		`- Blocked reason: \`${digest.blockedReason ?? "none"}\``,
		`- Analyzer status: \`${digest.analyzerStatus}\``,
		`- Totals: ${digest.totalEvents} events, ${digest.totalSessions} sessions, ${digest.incompleteSessions} incomplete sessions`,
		`- Restricted severe incidents routed separately: ${digest.restrictedIncidentCount}`,
		"",
		"## Cohort Summary",
		"",
		"| Cohort | Eligible | Below Threshold | Creates | Updates | Regressions | Overflow | Conflicts | Uncertain Matches |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
	];
	for (const row of digest.cohorts) {
		lines.push(
			`| ${row.cohort} | ${row.eligibleCount} | ${row.belowThresholdCount} | ${row.creates} | ${row.updates} | ${row.regressions} | ${row.overflow} | ${row.conflicts} | ${row.uncertainMatches} |`,
		);
	}
	lines.push("", "## Below-Threshold Items", "");
	if (digest.belowThresholdItems.length === 0) {
		lines.push("None.");
	} else {
		for (const item of digest.belowThresholdItems) {
			lines.push(
				`- \`${item.fingerprint}\` (cohort \`${item.cohort}\`, ${item.flow}/${item.step}, error \`${item.errorCode ?? "none"}\`): affected ${item.affectedActors}/${item.threshold}, failed ${item.failed}, unresolved ${item.unresolved}`,
			);
		}
	}
	lines.push("", "## Overflow Findings (Daily Cap Reached)", "");
	if (digest.overflowFindings.length === 0) {
		lines.push("None.");
	} else {
		for (const item of digest.overflowFindings) {
			lines.push(`- \`${item.fingerprint}\` (cohort \`${item.cohort}\`, impact ${item.impact})`);
		}
	}
	lines.push("", "## Uncertain Semantic Matches (Human Triage)", "");
	if (digest.uncertainSemanticMatches.length === 0) {
		lines.push("None.");
	} else {
		for (const match of digest.uncertainSemanticMatches) {
			lines.push(
				`- \`${match.fingerprint}\` overlaps open issue(s) ${match.candidateIssueNumbers.map(n => `#${n}`).join(", ")} (${match.cohort}/${match.flow}/${match.step}/${match.errorCode})`,
			);
		}
	}
	lines.push("", "## Linked Harness Work & Exclusions", "");
	lines.push(`- Linked: ${digest.linkedHarnessWork.join(", ")}`);
	lines.push(`- Excluded: ${digest.excludedScopes.join(", ")}`);
	return `${lines.join("\n")}\n`;
}

/**
 * Atomically check and reserve the per-UTC-day analyzer call cap under `publisher.lock` BEFORE
 * invoking an external analyzer. Persisting `analysisCallsByUtcDay` prior to invocation guarantees
 * that throwing tracker writes or concurrent same-day runs can never bypass the 1/day cap.
 */
export async function reserveAnalysisCallSlot(
	input: ReserveAnalysisCallSlotInput,
): Promise<ReserveAnalysisCallSlotResult> {
	const maxCalls = input.maxCallsPerUtcDay ?? 1;
	const canonicalRoot = await ensureSafeStoreRoot(input.storeDir);
	const releaseLock = await acquireLock(canonicalRoot, input.staleLockGraceMs ?? DEFAULT_STALE_LOCK_GRACE_MS);
	try {
		const state = await readPublisherState(canonicalRoot);
		const current = state.analysisCallsByUtcDay[input.utcDay] ?? 0;
		if (current >= maxCalls) {
			return { reserved: false, callsToday: current };
		}
		const nextCount = current + 1;
		const nextState: PublisherStateFile = {
			...state,
			analysisCallsByUtcDay: {
				...state.analysisCallsByUtcDay,
				[input.utcDay]: nextCount,
			},
		};
		await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "state.json"), nextState);
		return { reserved: true, callsToday: nextCount };
	} finally {
		await releaseLock();
	}
}

/**
 * Plan, crash-reconcile, and (when `dryRun: false`) publish deduplicated issues and the
 * consolidated UTC daily digest under a single-writer lock.
 */
export async function planAndPublish(input: PublishInput): Promise<PublishResult> {
	if (!ALLOWED_TARGET_REPOSITORIES.has(input.repository)) {
		throw new Error(`repository not allowlisted for daily improvement publisher: ${input.repository}`);
	}

	const canonicalRoot = await ensureSafeStoreRoot(input.storeDir);
	const releaseLock = await acquireLock(canonicalRoot, input.staleLockGraceMs ?? DEFAULT_STALE_LOCK_GRACE_MS);
	try {
		const nowIso = input.nowIso ?? new Date().toISOString();
		const utcDay = input.window.end.slice(0, 10);
		const state = await readPublisherState(canonicalRoot);
		const outbox = await readOutbox(canonicalRoot);

		let effectiveBlockedReason: string | null = input.blockedReason;
		const checkPublishBlocked = (): string | null => {
			if (effectiveBlockedReason !== null) return effectiveBlockedReason;
			const gate = resolveCredentialPersistenceGate(input.gate);
			if (gate.rawPersistenceHold === true || !gate.issue682Resolved) {
				effectiveBlockedReason = "raw_persistence_hold_issue_682";
				return effectiveBlockedReason;
			}
			if (input.env !== undefined) {
				const captureCheck = assertOtelContentCaptureDisabled(input.env);
				if (!captureCheck.ok) {
					effectiveBlockedReason = "otel_content_capture_enabled";
					return effectiveBlockedReason;
				}
			}
			if (input.consentReader !== undefined) {
				const liveConsent = evaluateConsent(input.consentReader(), {
					environment: input.environment,
					cohort: input.cohort,
					gate: input.gate,
				});
				if (!liveConsent.allowed) {
					effectiveBlockedReason = liveConsent.reason;
					return effectiveBlockedReason;
				}
			}
			return null;
		};

		const checkScopePublishAllowed = (
			cohort: CohortKind,
			environment: DailyImprovementEnvironment | undefined,
		): string | null => {
			const generalBlock = checkPublishBlocked();
			if (generalBlock !== null) return generalBlock;
			if (typeof environment !== "string" || !VALID_ENVIRONMENTS.has(environment)) {
				return "outbox_entry_environment_missing";
			}
			if (input.environment !== undefined && environment !== input.environment) {
				return "outbox_entry_environment_mismatch";
			}
			if (input.cohort !== undefined && cohort !== input.cohort) {
				return "outbox_entry_cohort_mismatch";
			}
			if (input.consentReader !== undefined) {
				const scopedConsent = evaluateConsent(input.consentReader(), {
					environment,
					cohort,
					gate: input.gate,
				});
				if (!scopedConsent.allowed) {
					return scopedConsent.reason;
				}
			} else if (environment === "production") {
				return "production_activation_gate_closed";
			} else if (cohort === "real_user") {
				return "real_user_activation_gate_closed";
			}
			return null;
		};

		const dailyNewIssueCount: Record<string, number> = { ...state.dailyNewIssueCount };
		const lastUpdateDayByIssue: Record<string, string> = { ...state.lastUpdateDayByIssue };
		const analysisCallsByUtcDay: Record<string, number> = { ...state.analysisCallsByUtcDay };
		const mutedSet = new Set(state.mutedFingerprints);
		const outboxEntries: OutboxEntry[] = [...outbox.entries];
		const actions: PlannedActionSummary[] = [];
		const overflowFindings: Array<{
			readonly fingerprint: string;
			readonly cohort: CohortKind;
			readonly impact: number;
		}> = [];
		const uncertainSemanticMatches: UncertainSemanticMatch[] = [];

		// Route restricted privacy/integrity incidents strictly away from normal product issues,
		// gated on dryRun === false and live consent / #682 / content-capture checks.
		if (!input.dryRun && input.restrictedIncidentSink && input.aggregation.restrictedIncidents.length > 0) {
			for (const incident of input.aggregation.restrictedIncidents) {
				if (checkPublishBlocked() !== null) break;
				await input.restrictedIncidentSink.recordIncident({
					fingerprint: incident.fingerprint,
					environment: incident.environment,
					cohort: incident.cohort,
					operation: incident.operation,
					failedInvariant: incident.failedInvariant ?? "privacy",
					errorCode: incident.errorCode,
					evidenceIds: incident.evidenceIds,
					windowEnd: input.window.end,
				});
			}
		}

		const initialPublishBlock = checkPublishBlocked();
		const existingIssues: readonly TrackerIssue[] =
			input.tracker && initialPublishBlock === null ? await input.tracker.listIssues(input.repository) : [];

		// Count already committed OR still-pending create/regression entries for today so retries never exceed 5/day.
		let todayCreatesUsed = Math.max(
			dailyNewIssueCount[utcDay] ?? 0,
			outboxEntries.filter(
				entry =>
					entry.utcDay === utcDay &&
					(entry.kind === "create" || entry.kind === "regression") &&
					(entry.status === "committed" || entry.status === "pending"),
			).length,
		);

		// Step 1: Crash-safe reconciliation of any pending outbox entries from an interrupted run.
		const reconciledFingerprints = new Set<string>();
		for (let index = 0; index < outboxEntries.length; index += 1) {
			const entry = outboxEntries[index]!;
			if (entry.status !== "pending") {
				if (entry.windowEnd === input.window.end && entry.status === "committed") {
					reconciledFingerprints.add(entry.fingerprint);
				}
				continue;
			}
			const entryBlock = checkScopePublishAllowed(entry.cohort, entry.environment);
			if (entryBlock !== null) {
				reconciledFingerprints.add(entry.fingerprint);
				actions.push({
					publicationKey: entry.publicationKey,
					kind: entry.kind,
					cohort: entry.cohort,
					fingerprint: entry.fingerprint,
					title: entry.title,
					status: "blocked",
				});
				continue;
			}
			const matches = countPublicationKeyMatches(existingIssues, entry.publicationKey, entry.kind);
			if (matches.length === 1) {
				const matchedIssueNumber = matches[0]!;
				if (!input.dryRun) {
					outboxEntries[index] = {
						...entry,
						status: "committed",
						issueNumber: matchedIssueNumber,
						updatedAt: nowIso,
					};
					if (entry.kind === "update" || entry.kind === "create" || entry.kind === "regression") {
						lastUpdateDayByIssue[String(matchedIssueNumber)] = entry.utcDay;
					}
				}
				reconciledFingerprints.add(entry.fingerprint);
				actions.push({
					publicationKey: entry.publicationKey,
					kind: entry.kind,
					cohort: entry.cohort,
					fingerprint: entry.fingerprint,
					title: entry.title,
					status: "reconciled",
					issueNumber: matchedIssueNumber,
				});
				continue;
			}
			if (matches.length > 1) {
				if (!input.dryRun) {
					outboxEntries[index] = {
						...entry,
						status: "conflict",
						updatedAt: nowIso,
					};
				}
				reconciledFingerprints.add(entry.fingerprint);
				actions.push({
					publicationKey: entry.publicationKey,
					kind: entry.kind,
					cohort: entry.cohort,
					fingerprint: entry.fingerprint,
					title: entry.title,
					status: "conflict",
				});
				continue;
			}
			// Zero remote matches: safe to complete the pending write once when not dry-run and unblocked.
			if (!input.dryRun && input.tracker && checkScopePublishAllowed(entry.cohort, entry.environment) === null) {
				assertZeroCanaries(entry.title, "pending outbox title");
				assertZeroCanaries(entry.body, "pending outbox body");
				if (entry.kind === "update" && entry.targetIssueNumber !== undefined) {
					await input.tracker.commentOnIssue(input.repository, entry.targetIssueNumber, entry.body);
					outboxEntries[index] = {
						...entry,
						status: "committed",
						issueNumber: entry.targetIssueNumber,
						updatedAt: nowIso,
					};
					lastUpdateDayByIssue[String(entry.targetIssueNumber)] = entry.utcDay;
					reconciledFingerprints.add(entry.fingerprint);
					actions.push({
						publicationKey: entry.publicationKey,
						kind: entry.kind,
						cohort: entry.cohort,
						fingerprint: entry.fingerprint,
						title: entry.title,
						status: "committed",
						issueNumber: entry.targetIssueNumber,
					});
				} else {
					const created = await input.tracker.createIssue(input.repository, {
						title: entry.title,
						body: entry.body,
						labels: entry.labels,
					});
					outboxEntries[index] = {
						...entry,
						status: "committed",
						issueNumber: created.number,
						updatedAt: nowIso,
					};
					lastUpdateDayByIssue[String(created.number)] = entry.utcDay;
					reconciledFingerprints.add(entry.fingerprint);
					actions.push({
						publicationKey: entry.publicationKey,
						kind: entry.kind,
						cohort: entry.cohort,
						fingerprint: entry.fingerprint,
						title: entry.title,
						status: "committed",
						issueNumber: created.number,
					});
				}
			} else {
				reconciledFingerprints.add(entry.fingerprint);
				actions.push({
					publicationKey: entry.publicationKey,
					kind: entry.kind,
					cohort: entry.cohort,
					fingerprint: entry.fingerprint,
					title: entry.title,
					status:
						checkScopePublishAllowed(entry.cohort, entry.environment) !== null ? "blocked" : "planned_dry_run",
				});
			}
		}

		// Step 2: Plan and publish newly eligible routine groups when coverage is complete and unblocked.
		if (input.coverage.status === "complete" && checkPublishBlocked() === null) {
			for (const group of input.aggregation.eligibleGroups) {
				if (reconciledFingerprints.has(group.fingerprint)) continue;
				if (checkScopePublishAllowed(group.cohort, group.environment) !== null) {
					actions.push({
						publicationKey: computePublicationKey({
							repository: input.repository,
							windowEnd: input.window.end,
							cohort: group.cohort,
							kind: "create",
							fingerprint: group.fingerprint,
						}),
						kind: "create",
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title: renderIssueTitle(group, false),
						status: "blocked",
					});
					continue;
				}
				if (mutedSet.has(group.fingerprint)) {
					actions.push({
						publicationKey: computePublicationKey({
							repository: input.repository,
							windowEnd: input.window.end,
							cohort: group.cohort,
							kind: "create",
							fingerprint: group.fingerprint,
						}),
						kind: "create",
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title: renderIssueTitle(group, false),
						status: "skipped_muted",
					});
					continue;
				}

				const match = matchIssuesForGroup(existingIssues, group);
				if (match.semanticOverlapOpen.length > 0 && match.exactOpen.length === 0) {
					uncertainSemanticMatches.push({
						fingerprint: group.fingerprint,
						cohort: group.cohort,
						flow: group.flow,
						step: group.step,
						errorCode: group.errorCode ?? "none",
						candidateIssueNumbers: match.semanticOverlapOpen.map(issue => issue.number).sort((a, b) => a - b),
					});
				}

				if (match.exactOpen.length > 1) {
					actions.push({
						publicationKey: computePublicationKey({
							repository: input.repository,
							windowEnd: input.window.end,
							cohort: group.cohort,
							kind: "update",
							fingerprint: group.fingerprint,
						}),
						kind: "update",
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title: renderIssueTitle(group, false),
						status: "conflict",
					});
					continue;
				}

				if (match.exactOpen.length === 1) {
					const openIssue = match.exactOpen[0]!;
					const publicationKey = computePublicationKey({
						repository: input.repository,
						windowEnd: input.window.end,
						cohort: group.cohort,
						kind: "update",
						fingerprint: group.fingerprint,
					});
					if (lastUpdateDayByIssue[String(openIssue.number)] === utcDay) {
						actions.push({
							publicationKey,
							kind: "update",
							cohort: group.cohort,
							fingerprint: group.fingerprint,
							title: openIssue.title,
							status: "skipped_daily_update_cap",
							issueNumber: openIssue.number,
						});
						continue;
					}
					const commentBody = renderUpdateComment(group, input.window, publicationKey);
					assertZeroCanaries(commentBody, "issue update comment");
					if (input.dryRun || !input.tracker) {
						actions.push({
							publicationKey,
							kind: "update",
							cohort: group.cohort,
							fingerprint: group.fingerprint,
							title: openIssue.title,
							status: "planned_dry_run",
							issueNumber: openIssue.number,
						});
						continue;
					}
					if (checkScopePublishAllowed(group.cohort, group.environment) !== null) {
						actions.push({
							publicationKey,
							kind: "update",
							cohort: group.cohort,
							fingerprint: group.fingerprint,
							title: openIssue.title,
							status: "blocked",
							issueNumber: openIssue.number,
						});
						continue;
					}
					const pendingEntry: OutboxEntry = {
						publicationKey,
						kind: "update",
						cohort: group.cohort,
						environment: group.environment,
						fingerprint: group.fingerprint,
						utcDay,
						windowEnd: input.window.end,
						title: openIssue.title,
						body: commentBody,
						labels: [],
						targetIssueNumber: openIssue.number,
						status: "pending",
						createdAt: nowIso,
						updatedAt: nowIso,
					};
					outboxEntries.push(pendingEntry);
					await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "outbox.json"), {
						version: OUTBOX_STATE_VERSION,
						entries: outboxEntries,
					});
					await input.tracker.commentOnIssue(input.repository, openIssue.number, commentBody);
					outboxEntries[outboxEntries.length - 1] = {
						...pendingEntry,
						status: "committed",
						issueNumber: openIssue.number,
						updatedAt: nowIso,
					};
					lastUpdateDayByIssue[String(openIssue.number)] = utcDay;
					actions.push({
						publicationKey,
						kind: "update",
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title: openIssue.title,
						status: "committed",
						issueNumber: openIssue.number,
					});
					continue;
				}

				// New issue or fresh regression issue (never auto-reopening closed issues).
				const isRegression = match.exactClosed.length > 0;
				const previousClosedNumber = isRegression ? match.exactClosed[0]!.number : undefined;
				const kind: OutboxEntryKind = isRegression ? "regression" : "create";
				const publicationKey = computePublicationKey({
					repository: input.repository,
					windowEnd: input.window.end,
					cohort: group.cohort,
					kind,
					fingerprint: group.fingerprint,
				});
				const title = renderIssueTitle(group, isRegression);
				if (todayCreatesUsed >= MAX_NEW_ISSUES_PER_DAY) {
					overflowFindings.push({
						fingerprint: group.fingerprint,
						cohort: group.cohort,
						impact: group.impact,
					});
					actions.push({
						publicationKey,
						kind,
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title,
						status: "skipped_cap",
						previousClosedIssueNumber: previousClosedNumber,
					});
					continue;
				}

				const labels = [
					"daily-improvement",
					`cohort:${group.cohort}`,
					...(group.cohort === "qa" ? ["flow:qa"] : []),
					...(isRegression ? ["regression"] : []),
				];
				const body = renderIssueBody(group, input.window, publicationKey, input.proposals, previousClosedNumber);
				assertZeroCanaries(title, "issue title");
				assertZeroCanaries(body, "issue body");

				todayCreatesUsed += 1;
				if (input.dryRun || !input.tracker) {
					actions.push({
						publicationKey,
						kind,
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title,
						status: "planned_dry_run",
						previousClosedIssueNumber: previousClosedNumber,
					});
					continue;
				}
				if (checkScopePublishAllowed(group.cohort, group.environment) !== null) {
					todayCreatesUsed -= 1;
					actions.push({
						publicationKey,
						kind,
						cohort: group.cohort,
						fingerprint: group.fingerprint,
						title,
						status: "blocked",
						previousClosedIssueNumber: previousClosedNumber,
					});
					continue;
				}

				const pendingEntry: OutboxEntry = {
					publicationKey,
					kind,
					cohort: group.cohort,
					environment: group.environment,
					fingerprint: group.fingerprint,
					utcDay,
					windowEnd: input.window.end,
					title,
					body,
					labels,
					status: "pending",
					createdAt: nowIso,
					updatedAt: nowIso,
				};
				outboxEntries.push(pendingEntry);
				await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "outbox.json"), {
					version: OUTBOX_STATE_VERSION,
					entries: outboxEntries,
				});
				const created = await input.tracker.createIssue(input.repository, { title, body, labels });
				outboxEntries[outboxEntries.length - 1] = {
					...pendingEntry,
					status: "committed",
					issueNumber: created.number,
					updatedAt: nowIso,
				};
				lastUpdateDayByIssue[String(created.number)] = utcDay;
				actions.push({
					publicationKey,
					kind,
					cohort: group.cohort,
					fingerprint: group.fingerprint,
					title,
					status: "committed",
					issueNumber: created.number,
					previousClosedIssueNumber: previousClosedNumber,
				});
			}
		}

		if (!input.dryRun && input.tracker !== undefined) {
			dailyNewIssueCount[utcDay] = todayCreatesUsed;
		}
		if (input.analysisCalled === true) {
			analysisCallsByUtcDay[utcDay] = (analysisCallsByUtcDay[utcDay] ?? 0) + 1;
		}

		// Build per-cohort digest summary.
		const cohortOrder: readonly CohortKind[] = ["qa", "operator", "synthetic", "real_user", "unknown"];
		const cohorts: DigestCohortSummary[] = [];
		for (const cohort of cohortOrder) {
			const eligibleCount = input.aggregation.eligibleGroups.filter(g => g.cohort === cohort).length;
			const belowThresholdCount = input.aggregation.belowThresholdGroups.filter(g => g.cohort === cohort).length;
			const cohortActions = actions.filter(a => a.cohort === cohort);
			const creates = cohortActions.filter(
				a =>
					a.kind === "create" &&
					(a.status === "committed" || a.status === "reconciled" || a.status === "planned_dry_run"),
			).length;
			const updates = cohortActions.filter(
				a =>
					a.kind === "update" &&
					(a.status === "committed" || a.status === "reconciled" || a.status === "planned_dry_run"),
			).length;
			const regressions = cohortActions.filter(
				a =>
					a.kind === "regression" &&
					(a.status === "committed" || a.status === "reconciled" || a.status === "planned_dry_run"),
			).length;
			const overflow = overflowFindings.filter(o => o.cohort === cohort).length;
			const conflicts = cohortActions.filter(a => a.status === "conflict").length;
			const uncertainMatches = uncertainSemanticMatches.filter(m => m.cohort === cohort).length;
			if (
				eligibleCount > 0 ||
				belowThresholdCount > 0 ||
				cohortActions.length > 0 ||
				overflow > 0 ||
				uncertainMatches > 0
			) {
				cohorts.push({
					cohort,
					eligibleCount,
					belowThresholdCount,
					creates,
					updates,
					regressions,
					overflow,
					conflicts,
					uncertainMatches,
				});
			}
		}

		const digestWithoutMarkdown: Omit<DailyDigest, "markdown"> = {
			product: DAILY_IMPROVEMENT_PRODUCT,
			repository: input.repository,
			window: input.window,
			utcDay,
			dryRun: input.dryRun,
			coverageStatus: input.coverage.status,
			coverageReasons: input.coverage.reasons,
			blockedReason: effectiveBlockedReason,
			analyzerStatus: input.analyzerStatus,
			totalEvents: input.aggregation.totalEvents,
			totalSessions: input.aggregation.totalSessions,
			incompleteSessions: input.aggregation.incompleteSessions,
			suppressedTelemetrySuspected: input.aggregation.suppressedTelemetrySuspected,
			restrictedIncidentCount: input.aggregation.restrictedIncidents.length,
			cohorts,
			actions,
			belowThresholdItems: input.aggregation.belowThresholdGroups.map(group => ({
				fingerprint: group.fingerprint,
				cohort: group.cohort,
				flow: group.flow,
				step: group.step,
				errorCode: group.errorCode,
				affectedActors: group.affectedActors,
				threshold: group.threshold,
				failed: group.failed,
				unresolved: group.unresolved,
			})),
			overflowFindings,
			uncertainSemanticMatches,
			denominators: input.aggregation.denominators,
			proposals: input.proposals,
			retentionPolicy: RETENTION_DIMENSIONS,
			linkedHarnessWork: LINKED_HARNESS_WORK,
			excludedScopes: EXCLUDED_SCOPES,
		};
		const markdown = renderDigestMarkdown(digestWithoutMarkdown);
		assertZeroCanaries(markdown, "daily digest markdown");
		const digest: DailyDigest = {
			...digestWithoutMarkdown,
			markdown,
		};

		const digestDir = await ensureSafeStoreSubdir(canonicalRoot, "digests");
		const digestBasename = input.dryRun ? `${utcDay}.dry-run` : utcDay;
		const digestJsonPath = path.join(digestDir, `${digestBasename}.json`);
		const digestMarkdownPath = path.join(digestDir, `${digestBasename}.md`);
		await writeStoreJson(canonicalRoot, digestJsonPath, digest);
		await writeStoreText(canonicalRoot, digestMarkdownPath, markdown);

		// Dry runs and tracker-less runs MUST NOT advance or persist watermarks, mutate outbox state,
		// or alter publish counters (preserving only analyzer daily call-budget accounting).
		const watermarkAdvanced =
			!input.dryRun &&
			input.tracker !== undefined &&
			input.coverage.status === "complete" &&
			effectiveBlockedReason === null &&
			input.nextWatermark !== null;
		const nextState: PublisherStateFile = input.dryRun
			? {
					...state,
					analysisCallsByUtcDay,
				}
			: {
					version: PUBLISHER_STATE_VERSION,
					watermark: watermarkAdvanced ? input.nextWatermark : state.watermark,
					dailyNewIssueCount,
					lastUpdateDayByIssue,
					analysisCallsByUtcDay,
					mutedFingerprints: state.mutedFingerprints,
				};
		const nextOutbox: OutboxFile = input.dryRun
			? outbox
			: {
					version: OUTBOX_STATE_VERSION,
					entries: outboxEntries,
				};
		if (!input.dryRun) {
			await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "outbox.json"), nextOutbox);
			await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "state.json"), nextState);
		} else if (input.analysisCalled === true) {
			await writeStoreJson(canonicalRoot, path.join(canonicalRoot, "state.json"), nextState);
		}

		return {
			digest,
			actions,
			state: nextState,
			outbox: nextOutbox,
			digestJsonPath,
			digestMarkdownPath,
			watermarkAdvanced,
		};
	} finally {
		await releaseLock();
	}
}

/**
 * Enforce retention limits strictly inside the dedicated telemetry store:
 * - `events/`: 14 days maximum
 * - `extracts/`: 7 days maximum
 * - `digests/`: 90 days maximum
 *
 * Refuses symlinks and Windows junctions at root, subdirectory, and file levels using both
 * `lstat` and canonical `realpath` containment before enumerating or unlinking any entry.
 */
export async function pruneTelemetryStore(storeDir: string, nowMs = Date.now()): Promise<RetentionPruneResult> {
	const resolvedRoot = path.resolve(storeDir);
	let rootStat: nodeFs.Stats;
	try {
		rootStat = await fs.lstat(resolvedRoot);
	} catch (error) {
		if (isEnoent(error)) {
			return { deletedEvents: 0, deletedExtracts: 0, deletedDigests: 0, skippedSymlinks: 0 };
		}
		throw error;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error("telemetry store root must be a real directory");
	}
	const canonicalRoot = await fs.realpath(resolvedRoot);
	let deletedEvents = 0;
	let deletedExtracts = 0;
	let deletedDigests = 0;
	let skippedSymlinks = 0;

	const pruneSubdir = async (subdir: "events" | "extracts" | "digests", maxAgeDays: number): Promise<number> => {
		const targetDir = path.join(canonicalRoot, subdir);
		let dirStat: nodeFs.Stats;
		try {
			dirStat = await fs.lstat(targetDir);
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
		if (dirStat.isSymbolicLink()) {
			skippedSymlinks += 1;
			return 0;
		}
		if (!dirStat.isDirectory()) return 0;
		const canonicalSubdir = await fs.realpath(targetDir);
		if (!isWithinCanonicalDir(canonicalRoot, canonicalSubdir)) {
			skippedSymlinks += 1;
			return 0;
		}

		let entries: Array<{ name: string; isFile: () => boolean; isSymbolicLink: () => boolean }>;
		try {
			entries = await fs.readdir(canonicalSubdir, { withFileTypes: true });
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
		const cutoffMs = nowMs - maxAgeDays * 86_400_000;
		let deleted = 0;
		for (const entry of entries) {
			if (entry.isSymbolicLink()) {
				skippedSymlinks += 1;
				continue;
			}
			if (!entry.isFile()) continue;
			const fullPath = path.join(canonicalSubdir, entry.name);
			let fileStat: nodeFs.Stats;
			try {
				fileStat = await fs.lstat(fullPath);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
				skippedSymlinks += 1;
				continue;
			}
			const canonicalFile = await fs.realpath(fullPath);
			if (!isWithinCanonicalDir(canonicalSubdir, canonicalFile)) {
				skippedSymlinks += 1;
				continue;
			}
			if (fileStat.mtimeMs < cutoffMs) {
				await fs.unlink(canonicalFile);
				deleted += 1;
			}
		}
		return deleted;
	};

	deletedEvents = await pruneSubdir("events", RETENTION_CAPS_DAYS.normalizedEvents);
	deletedExtracts = await pruneSubdir("extracts", RETENTION_CAPS_DAYS.intermediateExtracts);
	deletedDigests = await pruneSubdir("digests", RETENTION_CAPS_DAYS.redactedDigests);

	return {
		deletedEvents,
		deletedExtracts,
		deletedDigests,
		skippedSymlinks,
	};
}
