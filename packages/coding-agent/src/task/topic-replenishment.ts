/**
 * packages/coding-agent/src/task/topic-replenishment.ts
 *
 * Native Veyyon task executor completion, recovery reconciliation, and automatic
 * topic replenishment engine.
 *
 * Shared runtime contract:
 * 1. On subagent completion or session recovery, reconcile actual running native workers
 *    per eligible topic. Idle, parked, prepared, or simulated daemons are strictly INACTIVE.
 * 2. Maintain active worker targets up to configured bounds.
 * 3. Enforce optional pre-spawn memory admission when configured.
 *    (Pre-admission check does not guarantee runtime processes will not subsequently spike).
 * 4. Claim next ready authorized ticket atomically with file locking.
 * 5. Fail-closed authorization: unauthorized requests (including empty `{}` authorization),
 *    forbidden production targets, ungranted merge authorizations, and pending decision blockers
 *    never dispatch. Blocked topics stay tracked with exact reasons.
 * 6. Dispatch next native task using native TaskTool/executor (configured model role, no agent CLI).
 *    Missing executor fails immediately before claiming or incrementing counts.
 * 7. On worker dispatch error, claimed tickets are rolled back to pending with audit history.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, errorMessage, getAgentDir, isRecord, logger } from "@veyyon/utils";
import { atomicWriteFileSync } from "@veyyon/utils/atomic-write";
import { normalizeModelPatternList } from "../config/model-pattern-list";
import { isSettingsInitialized, Settings } from "../config/settings";
import { resolveAgentModel } from "./agent-settings";
import nativeLedgerBridgeAssetPath from "./native-ledger-bridge.py" with { type: "file" };
// --- Functional Topics & Keyword Mapping ---

export const TOPIC_KEYWORDS_MAP: Readonly<Record<string, string>> = {
	gui: "Desktop GUI",
	desktop: "Desktop GUI",
	webprovider: "Desktop GUI",
	chatgpt: "Desktop GUI",
	design: "UX/design",
	conversion: "UX/design",
	motion: "Motion",
	workflow: "Workflow",
	gate: "Workflow",
	concurrent: "Workflow",
	todo: "Workflow",
	scheduler: "Workflow",
	agent: "Agent system change",
	replenish: "Agent system change",
	system: "Agent system change",
};

export const RUNNABLE_TOPIC_NAMES: readonly string[] = [
	"Desktop GUI",
	"UX/design",
	"Motion",
	"Workflow",
	"Agent system change",
] as const;

export const INACTIVE_STATUSES: ReadonlySet<string> = new Set([
	"idle",
	"parked",
	"completed",
	"stopped",
	"terminated",
	"prepared",
	"prepared_ticket",
	"reminder_daemon",
	"simulated_active",
	"fake",
	"cancelled",
]);

export const FORBIDDEN_TARGETS: readonly string[] = (
	process.env.VEYYON_FORBIDDEN_TARGETS
		? process.env.VEYYON_FORBIDDEN_TARGETS.split(",")
				.map(t => t.trim().toLowerCase())
				.filter(Boolean)
		: []
) as readonly string[];

export const EXPLICITLY_CANCELLED_TASKS: Readonly<Record<string, string>> = {};

export function resolveTopicWorkerModel(options?: {
	settings?: Settings;
	agentRole?: string;
	requestModel?: string;
}): string {
	if (options?.requestModel?.trim()) {
		return options.requestModel.trim();
	}
	const settings = options?.settings ?? (isSettingsInitialized() ? Settings.instance : undefined);
	if (settings) {
		const role = options?.agentRole ?? "task";
		const agentResolved = resolveAgentModel({ settings, agentName: role });
		if (agentResolved.patterns.length > 0) {
			return agentResolved.patterns[0];
		}
		const defaultModel = normalizeModelPatternList(settings.get("defaultModel"))[0];
		if (defaultModel) {
			return defaultModel;
		}
	}
	return process.env.VEYYON_DEFAULT_MODEL?.trim() ?? "";
}

export function isForbiddenTarget(
	req: {
		target?: string;
		target_branch?: string;
		branch?: string;
		base?: string;
		environment?: string;
		prompt?: string;
		forbidden_targets?: readonly string[] | Set<string>;
		forbidden_environments?: readonly string[] | Set<string>;
	},
	configuredForbidden?: readonly string[] | Set<string>,
): boolean {
	const target = (req.target ?? req.target_branch ?? req.branch ?? req.base ?? "").trim().toLowerCase();
	const env = (req.environment ?? "").trim().toLowerCase();
	let resolvedTarget = target;
	if (!resolvedTarget && req.prompt) {
		const mTarget = req.prompt.match(/\btarget:\s*(\S+)/i);
		if (mTarget) {
			resolvedTarget = mTarget[1].toLowerCase();
		} else {
			const mBranch = req.prompt.match(/\bbranch\s+(\S+)/i);
			if (mBranch) {
				resolvedTarget = mBranch[1].toLowerCase();
			}
		}
	}

	const forbiddenTargets = new Set<string>();
	const forbiddenEnvs = new Set<string>();

	for (const t of FORBIDDEN_TARGETS) {
		forbiddenTargets.add(t.toLowerCase());
		forbiddenEnvs.add(t.toLowerCase());
	}
	if (process.env.VEYYON_FORBIDDEN_ENVIRONMENTS) {
		for (const e of process.env.VEYYON_FORBIDDEN_ENVIRONMENTS.split(",")) {
			const trimmed = e.trim().toLowerCase();
			if (trimmed) forbiddenEnvs.add(trimmed);
		}
	}
	if (configuredForbidden) {
		for (const t of configuredForbidden) {
			const trimmed = t.trim().toLowerCase();
			if (trimmed) {
				forbiddenTargets.add(trimmed);
				forbiddenEnvs.add(trimmed);
			}
		}
	}
	if (req.forbidden_targets) {
		for (const t of req.forbidden_targets) {
			const trimmed = t.trim().toLowerCase();
			if (trimmed) forbiddenTargets.add(trimmed);
		}
	}
	if (req.forbidden_environments) {
		for (const e of req.forbidden_environments) {
			const trimmed = e.trim().toLowerCase();
			if (trimmed) forbiddenEnvs.add(trimmed);
		}
	}

	if (env && (forbiddenEnvs.has(env) || forbiddenTargets.has(env))) {
		return true;
	}
	if (resolvedTarget && forbiddenTargets.has(resolvedTarget)) {
		return true;
	}

	return false;
}
export const DEFAULT_MIN_FLOOR = Number(process.env.VEYYON_WORKER_MIN_FLOOR) || 0;
export const DEFAULT_TARGET_COUNT = Number(process.env.VEYYON_WORKER_TARGET) || 1;
export const DEFAULT_MAX_CEILING = Number(process.env.VEYYON_WORKER_MAX_CEILING) || 4;
export const HARD_RAM_CEILING_PCT = Number(process.env.VEYYON_HARD_RAM_CEILING_PCT) || 100.0;
export const CLEANUP_RAM_PCT = Number(process.env.VEYYON_CLEANUP_RAM_PCT) || 100.0;

// --- Interfaces ---

export interface NativeActorSnapshot {
	id: string;
	status: string;
	role?: string; // "main" = orchestrator; "sub" / "task" = worker
	agentName?: string;
	topic?: string;
	task?: string;
	metadata?: Record<string, unknown>;
}

export interface TopicReconciliationResult {
	activeWorkers: NativeActorSnapshot[];
	activeUsefulCount: number;
	idleWorkers: NativeActorSnapshot[];
	parkedWorkers: NativeActorSnapshot[];
	otherInactiveWorkers: NativeActorSnapshot[];
	fakeWorkersRejected: NativeActorSnapshot[];
	coveredTopics: string[];
	uncoveredTopics: string[];
	runningWorkersByTopic: Record<string, string[]>;
	floorDeficit: number;
	targetDeficit: number;
	eligibleTopicCount: number;
}

export interface MemoryAdmissionResult {
	admitted: boolean;
	usedPct: number;
	freeMb: number;
	totalMb: number;
	cleanedUp?: boolean;
	capacityException?: boolean;
	reason?: string;
}

export interface LedgerRequestHistoryItem {
	timestamp: string;
	from_state: string;
	to_state: string;
	actor: string;
	reason: string;
}

export type NativeClaim =
	| {
			version: 1;
			state: "active";
			worker_id: string;
			run_id: string;
			task_handle: string | null;
			host?: { name: string; pid: number; started?: string };
	  }
	| { version: 1; state: "retryable"; worker_id: null; run_id: null; task_handle: null };

export interface LedgerRequestItem {
	id?: string;
	prompt?: string;
	session?: string;
	project?: string;
	criteria?: string[];
	owner?: string;
	native_claim?: NativeClaim;
	dependencies?: string[];
	head?: string;
	evidence?: unknown[];
	authorization?: string | { timestamp?: string; scope?: string; authorized_by?: string; [k: string]: unknown };
	state?: string;
	blocker?: string;
	blocker_reason?: string;
	decision_blockers?: string[];
	next_action?: string;
	topic?: string;
	history?: LedgerRequestHistoryItem[];
	metadata?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface LedgerFileShape {
	version?: number | string;
	role?: string;
	authority?: string;
	created_at?: string;
	updated_at?: string;
	requests: Record<string, LedgerRequestItem>;
	[key: string]: unknown;
}

export interface ClaimTicketOptions {
	coveredTopics?: readonly string[];
	activeUsefulCount?: number;
	targetCapacity?: number;
	authorizedProject?: string;
	lockTimeoutMs?: number;
	workerId?: string;
	/** PID of the deploying SDK process; recovery treats its live state as keep-live evidence on this host. */
	hostPid?: number;
	claimId?: string;
	customFilter?: (ticket: LedgerRequestItem) => boolean;
}

export interface ClaimedTicket {
	id: string;
	topic: string;
	prompt: string;
	task: string;
	state: string;
	previousState: string;
	owner: string;
	role: string;
	criteria: string[];
	dependencies: string[];
	head?: string;
	authorization: string;
	claimedAt: string;
	runId: string;
	resultSchema?: Record<string, unknown>;
	stage?: string;
	repoRoot?: string;
	ledgerPath?: string;
	headSha?: string;
}

export interface VerificationWorkerStart {
	agentId: string;
	agentName: string;
	runId?: string;
	ticketId?: string;
	taskHandle?: string;
	reason?: string;
}

export interface ReplenishmentCycleOptions {
	onCleanup?: () => Promise<void> | void;
	dispatchWorker?: (ticket: ClaimedTicket) => Promise<unknown>;
	memoryProvider?: MemoryMeasurementProvider;
}

export interface WorkerCompleteOptions extends ReplenishmentCycleOptions {
	/** Skip synchronous replenishment while an outer async-manager job slot is still held. */
	deferReplenish?: boolean;
}

export interface BlockedTopicInfo {
	topic: string;
	ticketId: string;
	reason: string;
	dependencies?: string[];
}

export interface ClaimTicketResult {
	claimed: boolean;
	ticket?: ClaimedTicket;
	reason?: string;
	replyUnconfirmed?: boolean;
	blockedTopics?: BlockedTopicInfo[];
	uncoveredTopics?: string[];
}

export type MemoryMeasurement = {
	total: number;
	free: number;
};

export type MemoryMeasurementProvider = () => MemoryMeasurement | Promise<MemoryMeasurement>;

export interface MemoryAdmissionOptions {
	maxPct?: number;
	cleanupPct?: number;
	onCleanup?: () => Promise<void> | void;
	memoryProvider?: MemoryMeasurementProvider;
}

export interface TopicReplenishmentEngineOptions {
	ledgerPath?: string;
	executor?: (ticket: ClaimedTicket) => Promise<unknown>;
	minFloor?: number;
	targetCount?: number;
	maxCeiling?: number;
	maxRamPct?: number;
	cleanupRamPct?: number;
	memoryProvider?: MemoryMeasurementProvider;
}

export interface ReplenishmentDispatchOptions {
	ledgerPath?: string;
	minFloor?: number;
	targetCount?: number;
	maxCeiling?: number;
	maxRamPct?: number;
	cleanupRamPct?: number;
	onCleanup?: () => Promise<void> | void;
	dispatchWorker?: (ticket: ClaimedTicket) => Promise<unknown>;
	memoryProvider?: MemoryMeasurementProvider;
}

export interface ReplenishmentOutcome {
	reconciliation: TopicReconciliationResult;
	memoryAdmission: MemoryAdmissionResult;
	dispatchedTickets: ClaimedTicket[];
	dispatchedCount: number;
	blockedTopics: BlockedTopicInfo[];
	status: "replenished" | "floor_satisfied" | "memory_limited" | "no_eligible_work" | "verification_blocked" | "error";
	reason?: string;
}

const VERIFICATION_AGENT_NAMES: ReadonlySet<string> = new Set(["qa-verifier", "reviewer", "codex-reviewer"]);

export interface SubagentCompleteEvent {
	agentId: string;
	agentName: string;
	task: string;
	status: "completed" | "failed" | "cancelled";
	exitCode?: number;
	durationMs?: number;
	error?: string;
	ticketId?: string;
	runId?: string;
	structuredResult?: Record<string, unknown>;
}

// --- Topic Resolution Helper ---

export function resolveTopicName(worker: Partial<NativeActorSnapshot>): string {
	if (worker.topic && (RUNNABLE_TOPIC_NAMES as readonly string[]).includes(worker.topic)) {
		return worker.topic;
	}

	const searchSpace = `${worker.id || ""} ${worker.task || ""} ${JSON.stringify(worker.metadata || {})}`.toLowerCase();

	for (const [kw, topic] of Object.entries(TOPIC_KEYWORDS_MAP)) {
		const wordPattern = new RegExp(`\\b${kw}\\b`, "i");
		if (wordPattern.test(searchSpace)) {
			return topic;
		}
	}

	for (const [kw, topic] of Object.entries(TOPIC_KEYWORDS_MAP)) {
		if (searchSpace.includes(kw)) {
			return topic;
		}
	}

	return "Workflow";
}

// --- Authorization Validation Helper ---

/**
 * Accept only complete structured authorization records.
 * Every field is required so an incidental timestamp, actor, scope, or
 * free-form string can never be mistaken for permission.
 */
export function isValidAuthorization(auth: unknown): boolean {
	if (!isRecord(auth)) return false;
	const record = auth;
	if (record.status !== "authorized") return false;
	if (typeof record.timestamp !== "string" || Number.isNaN(Date.parse(record.timestamp))) return false;
	if (typeof record.scope !== "string" || record.scope.trim() === "") return false;
	if (typeof record.authorized_by !== "string" || record.authorized_by.trim() === "") return false;
	return true;
}

// --- Topic Reconciliation ---

/**
 * Reconcile actual running native workers per eligible topic.
 *
 * Rules:
 * - Only status === "running" counts as active.
 * - Idle, parked, prepared, simulated daemons are strictly inactive.
 * - Role "main" is an orchestrator, not a useful worker.
 */
export function reconcileRunningTopics(
	roster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
	options?: { minFloor?: number; targetCount?: number; eligibleTopics?: readonly string[] },
): TopicReconciliationResult {
	const minFloor = options?.minFloor ?? DEFAULT_MIN_FLOOR;
	const targetCount = options?.targetCount ?? DEFAULT_TARGET_COUNT;
	const eligibleTopics = options?.eligibleTopics ?? RUNNABLE_TOPIC_NAMES;

	const activeWorkers: NativeActorSnapshot[] = [];
	const idleWorkers: NativeActorSnapshot[] = [];
	const parkedWorkers: NativeActorSnapshot[] = [];
	const otherInactiveWorkers: NativeActorSnapshot[] = [];
	const fakeWorkersRejected: NativeActorSnapshot[] = [];

	const runningWorkersByTopic: Record<string, string[]> = {};
	for (const t of eligibleTopics) {
		runningWorkersByTopic[t] = [];
	}

	for (const raw of roster) {
		const item: NativeActorSnapshot = {
			id: String(raw.id || "unknown"),
			status: String(raw.status || "idle").toLowerCase(),
			role: raw.role ? String(raw.role).toLowerCase() : "sub",
			topic: raw.topic ? String(raw.topic) : undefined,
			task: raw.task ? String(raw.task) : undefined,
			metadata: (raw.metadata as Record<string, unknown>) || undefined,
		};

		// Filter out fake or simulated active workers
		if (
			item.status === "simulated_active" ||
			item.status === "fake" ||
			item.id.startsWith("fake-") ||
			item.id.startsWith("simulated-")
		) {
			fakeWorkersRejected.push(item);
			continue;
		}

		if (item.status === "idle") {
			idleWorkers.push(item);
			continue;
		}

		if (item.status === "parked") {
			parkedWorkers.push(item);
			continue;
		}

		if (INACTIVE_STATUSES.has(item.status)) {
			otherInactiveWorkers.push(item);
			continue;
		}

		if (item.status === "running") {
			// Main orchestrator does not count as a subagent worker
			if (item.role === "main" || item.id === "Main" || item.id.startsWith("main:")) {
				continue;
			}
			activeWorkers.push(item);
			const topic = resolveTopicName(item);
			if (!runningWorkersByTopic[topic]) {
				runningWorkersByTopic[topic] = [];
			}
			runningWorkersByTopic[topic].push(item.id);
		} else {
			otherInactiveWorkers.push(item);
		}
	}

	const activeUsefulCount = activeWorkers.length;
	const coveredTopics = Object.entries(runningWorkersByTopic)
		.filter(([, workers]) => workers.length > 0)
		.map(([topic]) => topic);

	const uncoveredTopics = eligibleTopics.filter(t => !coveredTopics.includes(t));
	const eligibleTopicCount = eligibleTopics.length;

	const floorDeficit = Math.max(0, minFloor - activeUsefulCount);
	const targetDeficit = Math.max(0, targetCount - activeUsefulCount);

	return {
		activeWorkers,
		activeUsefulCount,
		idleWorkers,
		parkedWorkers,
		otherInactiveWorkers,
		fakeWorkersRejected,
		coveredTopics,
		uncoveredTopics,
		runningWorkersByTopic,
		floorDeficit,
		targetDeficit,
		eligibleTopicCount,
	};
}

// --- Memory Admission Check ---

/**
 * Enforce system memory admission:
 * - Hard ceiling (default 100%, disabled): spawn no new workers when threshold exceeded.
 * - Cleanup threshold (default 100%, disabled): trigger cleanup callback before re-evaluation.
 *
 * NOTE: This is an advisory pre-spawn check. It guarantees pre-admission bounds,
 * but cannot guarantee that running processes will not subsequently spike memory.
 */
export function getSystemMemory(): MemoryMeasurement {
	return {
		total: os.totalmem(),
		free: os.freemem(),
	};
}

let activeSystemMemoryProvider: MemoryMeasurementProvider = getSystemMemory;

export function setSystemMemoryProviderForTesting(provider: MemoryMeasurementProvider | null): void {
	activeSystemMemoryProvider = provider ?? getSystemMemory;
}

export async function checkMemoryAdmission(options?: MemoryAdmissionOptions): Promise<MemoryAdmissionResult> {
	const maxPct = options?.maxPct ?? HARD_RAM_CEILING_PCT;
	const cleanupPct = options?.cleanupPct ?? CLEANUP_RAM_PCT;
	const measure = options?.memoryProvider ?? activeSystemMemoryProvider;

	const initial = await measure();
	const total = initial.total;
	let free = initial.free;
	let used = total - free;
	let usedPct = total > 0 ? (used / total) * 100 : 0;
	const totalMb = Math.round(total / (1024 * 1024));
	let freeMb = Math.round(free / (1024 * 1024));

	if (usedPct >= maxPct) {
		return {
			admitted: false,
			usedPct: Number(usedPct.toFixed(2)),
			freeMb,
			totalMb,
			capacityException: true,
			reason: `System RAM (${usedPct.toFixed(1)}%) exceeds hard ceiling of ${maxPct}%. No new workers permitted.`,
		};
	}

	let cleanedUp = false;
	if (usedPct >= cleanupPct && options?.onCleanup) {
		try {
			await options.onCleanup();
			cleanedUp = true;
			const after = await measure();
			free = after.free;
			used = total - free;
			usedPct = total > 0 ? (used / total) * 100 : 0;
			freeMb = Math.round(free / (1024 * 1024));
		} catch {
			// On cleanup error, continue with fresh measurement
		}

		if (usedPct >= maxPct) {
			return {
				admitted: false,
				usedPct: Number(usedPct.toFixed(2)),
				freeMb,
				totalMb,
				cleanedUp,
				capacityException: true,
				reason: `System RAM (${usedPct.toFixed(1)}%) exceeds hard ceiling of ${maxPct}% even after cleanup.`,
			};
		}
	}

	return {
		admitted: true,
		usedPct: Number(usedPct.toFixed(2)),
		freeMb,
		totalMb,
		cleanedUp,
	};
}

// --- Cross-Platform File Locking Backed by Python native-ledger-bridge ---
/** Whether the cache file at `target` is byte-for-byte the asset it stands in for. */
function cachedFileMatches(target: string, bytes: Buffer): boolean {
	let existing: Buffer;
	try {
		existing = fs.readFileSync(target);
	} catch {
		return false;
	}
	return existing.length === bytes.length && existing.equals(bytes);
}

/** Get the cache directory where the bridge script is materialized. */
export function getBridgeCacheDir(): string {
	try {
		return path.join(getAgentDir(), "cache", "bridge");
	} catch {
		return path.join(os.tmpdir(), "veyyon-cache", "bridge");
	}
}

/** Check whether a path resides inside Bun's internal virtual filesystem (bunfs). */
function isVirtualBunfsPath(filePath: string): boolean {
	if (
		filePath.includes("~BUN") ||
		filePath.includes("$bunfs") ||
		filePath.startsWith("B:\\") ||
		filePath.startsWith("B:/")
	) {
		return true;
	}
	try {
		fs.realpathSync(filePath);
		return false;
	} catch {
		return true;
	}
}

/**
 * Interpreter candidates tried in PATH order when no explicit override is given.
 * Windows ships `python`/`py`; most Linux and macOS images ship only `python3`,
 * so a bare `"python"` is not a usable default on a CI runner.
 */
const PYTHON_CANDIDATES: readonly string[] =
	process.platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"];

/**
 * Resolve the Python interpreter that runs the native ledger bridge.
 *
 * Explicit overrides win in order: call-site path, `PYTHON_EXECUTABLE`, `PYTHON`.
 * Otherwise the candidates above are looked up on PATH, so a host with only
 * `python3` resolves instead of failing with `Executable not found in $PATH: "python"`.
 */
export function resolvePythonExecutable(pythonPath?: string): string {
	const override = pythonPath || process.env.PYTHON_EXECUTABLE || process.env.PYTHON;
	if (override) return override;
	for (const candidate of PYTHON_CANDIDATES) {
		const resolved = $which(candidate);
		if (resolved) return resolved;
	}
	throw new Error(
		`No Python interpreter found: none of ${PYTHON_CANDIDATES.join(", ")} is on PATH. Set PYTHON_EXECUTABLE to one.`,
	);
}

/**
 * Safely resolve and materialize the native ledger bridge script path.
 *
 * In a development checkout, the script is a normal on-disk source file that external
 * python.exe can execute directly.
 *
 * In a compiled standalone binary, native-ledger-bridge.py is bundled as an embedded asset
 * via static `with { type: "file" }` inclusion. Because external processes cannot access
 * Bun's virtual bunfs paths (e.g. B:\~BUN\root\... or /$bunfs/...), this function extracts
 * and verifies the script bytes into an OS-readable file in the agent cache directory,
 * using atomic writes (atomicWriteFileSync) to ensure concurrent safety and content-verified
 * integrity.
 *
 * Fails explicitly if the asset is missing, empty, or cannot be materialized. Never falls back
 * to an unresolvable virtual bunfs path.
 */
export function resolveBridgeScriptPath(): string {
	let assetBytes: Buffer;
	try {
		assetBytes = fs.readFileSync(nativeLedgerBridgeAssetPath);
	} catch (err) {
		throw new Error(`Native ledger bridge asset is missing or unreadable at ${nativeLedgerBridgeAssetPath}`, {
			cause: err,
		});
	}

	if (!assetBytes || assetBytes.length === 0) {
		throw new Error(`Native ledger bridge asset is empty at ${nativeLedgerBridgeAssetPath}`);
	}

	if (!isVirtualBunfsPath(nativeLedgerBridgeAssetPath)) {
		return nativeLedgerBridgeAssetPath;
	}

	const cacheDir = getBridgeCacheDir();
	const targetPath = path.join(cacheDir, "native-ledger-bridge.py");

	if (!cachedFileMatches(targetPath, assetBytes)) {
		atomicWriteFileSync(targetPath, assetBytes);
	}

	if (!cachedFileMatches(targetPath, assetBytes)) {
		throw new Error(`Failed to materialize content-verified bridge script at ${targetPath}`);
	}

	return targetPath;
}

/**
 * Execute the isolated Python ledger bridge module under OS-level FileLock.
 * All ledger claims, rollbacks, and completions are routed through this bridge
 * to guarantee cross-process mutual exclusion with msvcrt/fcntl locking.
 */
export async function runLedgerBridge<T = unknown>(
	args: string[],
	options?: { timeoutMs?: number; pythonPath?: string; cwd?: string },
): Promise<T> {
	const python = resolvePythonExecutable(options?.pythonPath);
	const bridgeScript = resolveBridgeScriptPath();
	const timeout = options?.timeoutMs ?? 30000;

	const { promise, resolve, reject } = Promise.withResolvers<T>();
	execFile(
		python,
		[bridgeScript, ...args],
		{ timeout, cwd: options?.cwd, windowsHide: true },
		(error, stdout, stderr) => {
			if (error) {
				reject(new Error(`native-ledger-bridge failed (${error.message}): ${stderr}`));
				return;
			}
			try {
				const parsed = JSON.parse(stdout.trim()) as T;
				resolve(parsed);
			} catch {
				reject(new Error(`Failed to parse bridge output: ${stdout}\nstderr: ${stderr}`));
			}
		},
	);
	return promise;
}

async function replayLedgerBridge<T>(args: string[]): Promise<T> {
	try {
		return await runLedgerBridge<T>(args);
	} catch {
		// The first process may have committed before losing its reply.
		return await runLedgerBridge<T>(args);
	}
}

/**
 * Cross-process OS-level advisory file lock backed by native-ledger-bridge / Python FileLock.
 * Uses msvcrt.locking on Windows and fcntl.flock on POSIX.
 */
export class FileLock {
	readonly lockPath: string;
	#proc: ChildProcess | null = null;

	constructor(filePath: string) {
		this.lockPath = filePath.endsWith(".lock") ? filePath : `${filePath}.lock`;
	}

	async acquire(timeoutMs = 15000): Promise<void> {
		const timeoutSec = (timeoutMs / 1000).toFixed(1);
		const python = resolvePythonExecutable();
		const bridgeScript = resolveBridgeScriptPath();

		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let settled = false;
		let stderr = "";

		const proc = spawn(
			python,
			[
				bridgeScript,
				"hold-lock",
				"--lock-path",
				this.lockPath,
				"--duration",
				"3600",
				"--timeout",
				timeoutSec,
				"--ready-signal",
				"LOCKED",
			],
			{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
		);
		this.#proc = proc;

		proc.stdout?.on("data", (chunk: Buffer) => {
			if (chunk.toString().includes("LOCKED") && !settled) {
				settled = true;
				resolve();
			}
		});

		proc.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});

		proc.on("error", err => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});

		proc.on("close", () => {
			if (!settled) {
				settled = true;
				reject(new Error(`Failed to acquire lock on ${this.lockPath} within ${timeoutMs}ms: ${stderr}`));
			}
		});

		return promise;
	}

	async release(): Promise<void> {
		if (this.#proc) {
			const proc = this.#proc;
			this.#proc = null;
			proc.kill();
			await once(proc, "close").catch(() => {});
		}
	}
}

// --- Atomic Ledger Ticket Claiming via Python Bridge ---

/**
 * Safely resolve the default ledger file path.
 */
export function getDefaultLedgerPath(): string {
	const home = os.homedir();
	return path.join(home, ".veyyon", "workflows", "ledger.json");
}

/**
 * Claim next ready authorized ticket atomically from the ledger.
 * Handled entirely inside the Python bridge with OS-level FileLock.
 */
export async function claimNextAuthorizedTicket(
	ledgerPath: string,
	options?: ClaimTicketOptions,
): Promise<ClaimTicketResult> {
	const args = ["claim", "--ledger", ledgerPath];
	if (options?.workerId) {
		args.push("--worker-id", options.workerId);
	}
	if (options?.hostPid !== undefined) args.push("--host-pid", String(options.hostPid));
	if (options?.claimId !== undefined) args.push("--claim-id", options.claimId);
	if (options?.coveredTopics && options.coveredTopics.length > 0) {
		args.push("--covered-topics", options.coveredTopics.join(","));
	}
	if (options?.lockTimeoutMs) {
		args.push("--timeout", (options.lockTimeoutMs / 1000).toFixed(1));
	}
	try {
		const call = options?.claimId === undefined ? runLedgerBridge : replayLedgerBridge;
		const result = await call<ClaimTicketResult & { blocked_topics?: BlockedTopicInfo[] }>(args);
		if (!result.blockedTopics && result.blocked_topics) {
			result.blockedTopics = result.blocked_topics;
		}
		return result;
	} catch (err) {
		return {
			claimed: false,
			reason: `Bridge execution failed: ${err}`,
			replyUnconfirmed: options?.claimId !== undefined,
		};
	}
}

/**
 * Rollback claimed ticket on worker dispatch failure.
 * Handled entirely inside the Python bridge with OS-level FileLock.
 */
export async function rollbackClaimedTicket(
	ledgerPath: string,
	ticketId: string,
	reason: string,
	options: { lockTimeoutMs?: number; runId: string; previousState?: string; taskHandle?: string },
): Promise<{ rolled_back: boolean; error?: string }> {
	const args = [
		"rollback",
		"--ledger",
		ledgerPath,
		"--ticket-id",
		ticketId,
		"--reason",
		reason,
		"--run-id",
		options.runId,
		"--previous-state",
		options.previousState ?? "auto",
	];
	if (options.taskHandle) {
		args.push("--task-handle", options.taskHandle);
	}
	if (options.lockTimeoutMs) {
		args.push("--timeout", (options.lockTimeoutMs / 1000).toFixed(1));
	}
	return await runLedgerBridge(args);
}

/**
 * Record native dispatch handle binding in WorkerBackend.
 */
export async function recordNativeDispatch(
	runId: string,
	taskHandle: string,
	ledgerPath: string,
	ticketId: string,
): Promise<void> {
	const args = [
		"record-dispatch",
		"--state-dir",
		path.dirname(ledgerPath),
		"--run-id",
		runId,
		"--task-handle",
		taskHandle,
	];
	args.push("--ledger", ledgerPath, "--ticket-id", ticketId);
	const result = await replayLedgerBridge<{ recorded: boolean; run_id: string; task_handle: string }>(args);
	if (!result.recorded || result.run_id !== runId || result.task_handle !== taskHandle) {
		throw new Error("Native dispatch reply did not confirm the requested run and handle");
	}
	const workerId = workerIdFromTaskHandle(taskHandle);
	if (workerId) {
		bindReservationWorker(ledgerPath, ticketId, runId, workerId);
	}
}

/**
 * Confirm the bridge admits a bound native dispatch for this process: the active claim must match the run,
 * task handle and host PID, and the backend must still show the dispatch as background-dispatched. Throws
 * with the bridge's reason otherwise, so the caller never starts a worker it cannot prove is owned.
 */
export async function assertNativeDispatchAdmitted(
	runId: string,
	taskHandle: string,
	ledgerPath: string,
	ticketId: string,
): Promise<void> {
	const result = await runLedgerBridge<{ admitted: boolean; error?: string }>([
		"admit",
		"--ledger",
		ledgerPath,
		"--ticket-id",
		ticketId,
		"--run-id",
		runId,
		"--task-handle",
		taskHandle,
		"--host-pid",
		String(process.pid),
	]);
	if (result.admitted === true) return;
	const reason = result.error || "bridge did not admit the dispatch";
	throw new Error(`Native dispatch not admitted for ${ticketId} (run ${runId}): ${reason}`);
}

/**
 * Complete ticket on worker finish through canonical validation.
 * Handled entirely inside the Python bridge with OS-level FileLock.
 */
export async function completeClaimedTicket(
	ledgerPath: string,
	ticketId: string,
	optionsOrStatus?:
		| "completed"
		| "failed"
		| "cancelled"
		| {
				runId?: string;
				taskHandle?: string;
				agentId?: string;
				structuredResult?: Record<string, unknown>;
				exitCode?: number;
				error?: string;
				lockTimeoutMs?: number;
		  },
	exitCode = 0,
	error = "",
	options?: { lockTimeoutMs?: number },
): Promise<{ completed: boolean; ok: boolean; state: string; blocked_reason?: string; head_sha?: string }> {
	const args = ["complete", "--ledger", ledgerPath, "--ticket-id", ticketId];
	if (typeof optionsOrStatus === "object" && optionsOrStatus !== null) {
		if (optionsOrStatus.runId) args.push("--run-id", optionsOrStatus.runId);
		if (optionsOrStatus.taskHandle) args.push("--task-handle", optionsOrStatus.taskHandle);
		if (optionsOrStatus.agentId) args.push("--agent-id", optionsOrStatus.agentId);
		if (optionsOrStatus.structuredResult)
			args.push("--result-json", JSON.stringify(optionsOrStatus.structuredResult));
		if (typeof optionsOrStatus.exitCode === "number") args.push("--exit-code", String(optionsOrStatus.exitCode));
		if (optionsOrStatus.error) args.push("--error", optionsOrStatus.error);
		if (optionsOrStatus.lockTimeoutMs) args.push("--timeout", (optionsOrStatus.lockTimeoutMs / 1000).toFixed(1));
	} else if (typeof optionsOrStatus === "string") {
		args.push("--exit-code", String(optionsOrStatus === "completed" ? exitCode : exitCode || 1));
		if (optionsOrStatus !== "completed") args.push("--error", error || `Worker ${optionsOrStatus}`);
		else if (error) args.push("--error", error);
		if (options?.lockTimeoutMs) args.push("--timeout", (options.lockTimeoutMs / 1000).toFixed(1));
	}
	return await runLedgerBridge(args);
}

export async function recoverOrphanedClaims(
	ledgerPath: string,
	runningWorkerIds: readonly string[],
): Promise<{ recovered: string[] }> {
	const args = ["recover", "--ledger", ledgerPath];
	if (runningWorkerIds.length > 0) args.push("--running-worker-ids", runningWorkerIds.join(","));
	return await runLedgerBridge(args);
}

// --- Native Dispatch Engine ---

interface ActiveLeaseFrame {
	readonly keys: ReadonlySet<string>;
	readonly postLeaseCallbacks: Map<string, Array<() => void>>;
}

interface ReplenishmentReservation {
	readonly runId: string;
	workerId?: string;
}

const replenishmentTails = new Map<string, Promise<void>>();
const replenishmentReservations = new Map<string, Map<string, ReplenishmentReservation>>();
const activeReplenishmentLeases = new AsyncLocalStorage<ActiveLeaseFrame>();

function normalizeLedgerKey(ledgerPath: string): string {
	const resolved = path.resolve(ledgerPath);
	return process.platform === "win32" ? resolved.replace(/^[a-z]:/, match => match.toUpperCase()) : resolved;
}

function workerIdFromTaskHandle(taskHandle: string): string | undefined {
	const trimmed = taskHandle.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("agent://")) {
		const id = trimmed.slice("agent://".length).trim();
		return id || undefined;
	}
	return trimmed;
}

function bindReservationWorker(
	ledgerPath: string,
	ticketId: string,
	runId: string | undefined,
	workerId: string,
): void {
	const trimmedWorker = workerId.trim();
	if (!ticketId || !trimmedWorker) return;
	const reservations = replenishmentReservations.get(normalizeLedgerKey(ledgerPath));
	const entry = reservations?.get(ticketId);
	if (!entry) return;
	if (runId !== undefined && entry.runId !== runId) return;
	entry.workerId = trimmedWorker;
}

async function withReplenishmentLease<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = replenishmentTails.get(key) ?? Promise.resolve();
	const { promise: reservation, resolve: release } = Promise.withResolvers<void>();
	const tail = previous.then(() => reservation);
	replenishmentTails.set(key, tail);
	await previous;
	const parentFrame = activeReplenishmentLeases.getStore();
	const keys = new Set(parentFrame?.keys);
	keys.add(key);
	const postLeaseCallbacks = new Map(parentFrame?.postLeaseCallbacks);
	postLeaseCallbacks.set(key, []);
	const frame: ActiveLeaseFrame = { keys, postLeaseCallbacks };
	let result: T;
	try {
		result = await activeReplenishmentLeases.run(frame, run);
	} finally {
		release();
		if (replenishmentTails.get(key) === tail) replenishmentTails.delete(key);
	}
	const callbacks = frame.postLeaseCallbacks.get(key);
	if (callbacks && callbacks.length > 0) {
		for (const callback of callbacks) {
			callback();
		}
	}
	return result;
}

export class TopicReplenishmentEngine {
	readonly ledgerPath: string;
	readonly #ledgerKey: string;
	executor?: (ticket: ClaimedTicket) => Promise<unknown>;
	readonly minFloor: number;
	readonly targetCount: number;
	readonly maxCeiling: number;
	readonly maxRamPct: number;
	readonly cleanupRamPct: number;
	readonly memoryProvider?: MemoryMeasurementProvider;
	#verificationWorkers = new Map<string, VerificationWorkerStart>();
	#cycleOptions?: ReplenishmentCycleOptions;
	#claimedPreviousStates = new Map<string, string>();
	#rolledBackRuns = new Set<string>();
	#pendingClaimId?: string;
	#pendingPostLease: {
		roster: readonly (NativeActorSnapshot | Record<string, unknown>)[];
		options?: ReplenishmentCycleOptions;
	} | null = null;
	#postLeaseScheduled = false;
	#pendingReplenishPromise: Promise<void> | null = null;

	constructor(options?: TopicReplenishmentEngineOptions) {
		this.ledgerPath = options?.ledgerPath ?? getDefaultLedgerPath();
		this.#ledgerKey = normalizeLedgerKey(this.ledgerPath);
		this.executor = options?.executor;
		this.minFloor = options?.minFloor ?? DEFAULT_MIN_FLOOR;
		this.targetCount = options?.targetCount ?? DEFAULT_TARGET_COUNT;
		this.maxCeiling = options?.maxCeiling ?? DEFAULT_MAX_CEILING;
		this.maxRamPct = options?.maxRamPct ?? HARD_RAM_CEILING_PCT;
		this.cleanupRamPct = options?.cleanupRamPct ?? CLEANUP_RAM_PCT;
		this.memoryProvider = options?.memoryProvider;
	}

	onWorkerStart(event: VerificationWorkerStart): void {
		if (event.ticketId && event.agentId) {
			bindReservationWorker(this.ledgerPath, event.ticketId, event.runId, event.agentId);
		}
		if (!VERIFICATION_AGENT_NAMES.has(event.agentName)) return;
		this.#removeVerificationWorker(event);
		const key = event.runId
			? `run:${event.runId}:${event.agentId}`
			: event.ticketId
				? `ticket:${event.ticketId}:${event.agentId}`
				: `agent:${event.agentId}`;
		this.#verificationWorkers.set(key, event);
	}

	async onWorkerStartFailed(event: VerificationWorkerStart): Promise<{ rolledBack: boolean }> {
		this.#removeVerificationWorker(event);
		this.#releaseReservation(event.ticketId, event.runId, event.agentId);
		if (!event.ticketId || !event.runId || !fs.existsSync(this.ledgerPath)) {
			return { rolledBack: false };
		}
		const claimKey = `${event.ticketId}\0${event.runId}`;
		const previousState = this.#claimedPreviousStates.get(claimKey);
		const rollback = await this.rollbackClaimedTicket(
			event.ticketId,
			event.reason || "Subagent failed before completion",
			event.runId,
			previousState,
			event.taskHandle,
		);
		if (rollback.rolled_back) {
			this.#claimedPreviousStates.delete(claimKey);
			this.#rolledBackRuns.add(claimKey);
			if (this.#rolledBackRuns.size > 1000) {
				const oldest = this.#rolledBackRuns.values().next().value;
				if (oldest !== undefined) this.#rolledBackRuns.delete(oldest);
			}
		}
		return { rolledBack: rollback.rolled_back };
	}

	#releaseReservation(ticketId?: string, runId?: string, workerId?: string): void {
		const reservations = replenishmentReservations.get(this.#ledgerKey);
		if (!reservations) return;
		if (ticketId) {
			const existing = reservations.get(ticketId);
			if (!existing) return;
			if (runId !== undefined && existing.runId !== runId) return;
			reservations.delete(ticketId);
		} else if (workerId) {
			for (const [id, entry] of reservations) {
				if (entry.workerId === workerId && (runId === undefined || entry.runId === runId)) {
					reservations.delete(id);
				}
			}
		}
		if (reservations.size === 0) {
			replenishmentReservations.delete(this.#ledgerKey);
		}
	}

	#countPendingReservations(
		reservations: Map<string, ReplenishmentReservation> | undefined,
		currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		reconciliation: TopicReconciliationResult,
	): number {
		if (!reservations || reservations.size === 0) return 0;
		if (reconciliation.activeWorkers.length === 0) return reservations.size;

		const unmatchedActiveIds = new Set(reconciliation.activeWorkers.map(worker => worker.id));
		const activeRunIds = new Map<string, string>();
		const activeTicketWorkers = new Map<string, { workerId: string; runId?: string }>();
		for (const raw of currentRoster) {
			if (!isRecord(raw) || typeof raw.id !== "string" || !unmatchedActiveIds.has(raw.id)) continue;
			const meta = isRecord(raw.metadata) ? raw.metadata : undefined;
			const rawRunId =
				typeof raw.runId === "string" ? raw.runId : typeof meta?.runId === "string" ? meta.runId : undefined;
			const rawTicketId =
				typeof raw.ticketId === "string"
					? raw.ticketId
					: typeof meta?.ticketId === "string"
						? meta.ticketId
						: undefined;
			if (rawRunId) activeRunIds.set(rawRunId, raw.id);
			if (rawTicketId) activeTicketWorkers.set(rawTicketId, { workerId: raw.id, runId: rawRunId });
		}

		let ledgerRequests: Record<string, LedgerRequestItem> | null | undefined;
		const readLedgerRequests = (): Record<string, LedgerRequestItem> | null => {
			if (ledgerRequests !== undefined) return ledgerRequests;
			try {
				if (!fs.existsSync(this.ledgerPath)) {
					ledgerRequests = null;
					return null;
				}
				const parsed = JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")) as Partial<LedgerFileShape>;
				ledgerRequests = isRecord(parsed.requests) ? (parsed.requests as Record<string, LedgerRequestItem>) : null;
			} catch {
				ledgerRequests = null;
			}
			return ledgerRequests;
		};

		let pending = 0;
		for (const [ticketId, reservation] of reservations) {
			let matchedWorkerId: string | undefined;
			if (reservation.workerId && unmatchedActiveIds.has(reservation.workerId)) {
				matchedWorkerId = reservation.workerId;
			} else {
				const byRun = activeRunIds.get(reservation.runId);
				if (byRun && unmatchedActiveIds.has(byRun)) {
					matchedWorkerId = byRun;
				} else {
					const byTicket = activeTicketWorkers.get(ticketId);
					if (
						byTicket &&
						unmatchedActiveIds.has(byTicket.workerId) &&
						(byTicket.runId === undefined || byTicket.runId === reservation.runId)
					) {
						matchedWorkerId = byTicket.workerId;
					} else if (!reservation.workerId) {
						const claim = readLedgerRequests()?.[ticketId]?.native_claim;
						if (
							claim?.state === "active" &&
							claim.run_id === reservation.runId &&
							typeof claim.worker_id === "string" &&
							unmatchedActiveIds.has(claim.worker_id)
						) {
							reservation.workerId = claim.worker_id;
							matchedWorkerId = claim.worker_id;
						}
					}
				}
			}
			if (matchedWorkerId) {
				unmatchedActiveIds.delete(matchedWorkerId);
			} else {
				pending++;
			}
		}
		return pending;
	}

	#deferredReplenishOutcome(
		roster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		reason: string,
	): ReplenishmentOutcome {
		const reconciliation = reconcileRunningTopics(roster, {
			minFloor: this.minFloor,
			targetCount: this.targetCount,
		});
		return {
			reconciliation,
			memoryAdmission: { admitted: true, usedPct: 0, freeMb: 0, totalMb: 0 },
			dispatchedTickets: [],
			dispatchedCount: 0,
			blockedTopics: [],
			status: this.#verificationBlocked() ? "verification_blocked" : "floor_satisfied",
			reason,
		};
	}

	#schedulePostLeaseReplenish(
		frame: ActiveLeaseFrame,
		roster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		options?: ReplenishmentCycleOptions,
	): void {
		this.#pendingPostLease = { roster, options };
		if (this.#postLeaseScheduled) return;
		this.#postLeaseScheduled = true;
		const callbacks = frame.postLeaseCallbacks.get(this.#ledgerKey);
		const runFollowUp = () => {
			this.#postLeaseScheduled = false;
			const pending = this.#pendingPostLease;
			this.#pendingPostLease = null;
			if (!pending) return;
			const previous = this.#pendingReplenishPromise ?? Promise.resolve();
			const next = previous
				.then(() => this.replenish(pending.roster, pending.options))
				.then(
					() => undefined,
					err => {
						logger.warn("TopicReplenishmentEngine: post-settlement replenishment failed", {
							error: errorMessage(err),
						});
					},
				)
				.finally(() => {
					if (this.#pendingReplenishPromise === next) {
						this.#pendingReplenishPromise = null;
					}
				});
			this.#pendingReplenishPromise = next;
		};
		if (callbacks) {
			callbacks.push(runFollowUp);
		} else {
			queueMicrotask(runFollowUp);
		}
	}

	/** Wait for any post-lease replenishment cycles scheduled after inline completion. */
	async waitForPendingReplenishment(): Promise<void> {
		while (this.#pendingReplenishPromise) {
			await this.#pendingReplenishPromise;
		}
	}

	#reconcileVerificationWorkers(currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[]): void {
		this.#verificationWorkers.clear();
		for (const worker of currentRoster) {
			if (
				typeof worker === "object" &&
				worker !== null &&
				"id" in worker &&
				typeof worker.id === "string" &&
				"agentName" in worker &&
				typeof worker.agentName === "string" &&
				"status" in worker &&
				worker.status === "running" &&
				VERIFICATION_AGENT_NAMES.has(worker.agentName)
			) {
				this.onWorkerStart({ agentId: worker.id, agentName: worker.agentName });
			}
		}
	}
	#removeVerificationWorker(event: VerificationWorkerStart): void {
		if (!VERIFICATION_AGENT_NAMES.has(event.agentName)) return;
		for (const [key, worker] of this.#verificationWorkers) {
			if (
				worker.agentId === event.agentId &&
				worker.agentName === event.agentName &&
				(!event.runId || !worker.runId || worker.runId === event.runId) &&
				(!event.ticketId || !worker.ticketId || worker.ticketId === event.ticketId)
			) {
				this.#verificationWorkers.delete(key);
			}
		}
	}

	#verificationBlocked(): boolean {
		return this.#verificationWorkers.size > 0;
	}

	setNativeExecutor(executor: (ticket: ClaimedTicket) => Promise<unknown>): void {
		this.executor = executor;
	}

	#verificationBlockedOutcome(
		reconciliation: TopicReconciliationResult,
		memoryAdmission: MemoryAdmissionResult,
		dispatchedTickets: ClaimedTicket[] = [],
		blockedTopics: BlockedTopicInfo[] = [],
	): ReplenishmentOutcome {
		return {
			reconciliation,
			memoryAdmission,
			dispatchedTickets,
			dispatchedCount: dispatchedTickets.length,
			blockedTopics,
			status: "verification_blocked",
			reason: "New producer dispatch is paused while downstream verification is blocked.",
		};
	}

	async rollbackClaimedTicket(
		ticketId: string,
		reason: string,
		runId: string,
		previousState?: string,
		taskHandle?: string,
	): Promise<{ rolled_back: boolean }> {
		return await rollbackClaimedTicket(this.ledgerPath, ticketId, reason, {
			runId,
			previousState,
			taskHandle,
		});
	}

	async completeClaimedTicket(
		ticketId: string,
		optionsOrStatus?:
			| "completed"
			| "failed"
			| "cancelled"
			| {
					runId?: string;
					taskHandle?: string;
					agentId?: string;
					structuredResult?: Record<string, unknown>;
					exitCode?: number;
					error?: string;
			  },
		exitCode = 0,
		error = "",
	): Promise<{ completed: boolean; ok: boolean; state: string; blocked_reason?: string; head_sha?: string }> {
		return await completeClaimedTicket(this.ledgerPath, ticketId, optionsOrStatus, exitCode, error);
	}

	async replenish(
		currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		options?: ReplenishmentCycleOptions,
	): Promise<ReplenishmentOutcome> {
		if (options !== undefined) this.#cycleOptions = options;
		const activeOptions = options ?? this.#cycleOptions;
		return await withReplenishmentLease(this.#ledgerKey, () => this.#replenishOnce(currentRoster, activeOptions));
	}

	async #replenishOnce(
		currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		options?: ReplenishmentCycleOptions,
	): Promise<ReplenishmentOutcome> {
		const activeExecutor = options?.dispatchWorker ?? this.executor;
		if (!activeExecutor) {
			throw new Error(
				"TopicReplenishmentEngine: native task executor is required but was not provided. Cannot claim or dispatch tickets without a bound executor.",
			);
		}

		const reconciliation = reconcileRunningTopics(currentRoster, {
			minFloor: this.minFloor,
			targetCount: this.targetCount,
		});

		const memoryAdmission = await checkMemoryAdmission({
			maxPct: this.maxRamPct,
			cleanupPct: this.cleanupRamPct,
			onCleanup: options?.onCleanup,
			memoryProvider: options?.memoryProvider ?? this.memoryProvider,
		});

		if (!memoryAdmission.admitted) {
			return {
				reconciliation,
				memoryAdmission,
				dispatchedTickets: [],
				dispatchedCount: 0,
				blockedTopics: [],
				status: "memory_limited",
				reason: memoryAdmission.reason,
			};
		}

		if (this.#verificationBlocked()) {
			return this.#verificationBlockedOutcome(reconciliation, memoryAdmission);
		}

		const existingReservations = replenishmentReservations.get(this.#ledgerKey);
		const pendingReservations = this.#countPendingReservations(existingReservations, currentRoster, reconciliation);
		const effectiveActiveCount = reconciliation.activeUsefulCount + pendingReservations;
		if (effectiveActiveCount >= this.targetCount || effectiveActiveCount >= this.maxCeiling) {
			return {
				reconciliation,
				memoryAdmission,
				dispatchedTickets: [],
				dispatchedCount: 0,
				blockedTopics: [],
				status: "floor_satisfied",
				reason: `Worker target (${this.targetCount}) already satisfied with ${reconciliation.activeUsefulCount} running and ${pendingReservations} reserved workers.`,
			};
		}

		const dispatchedTickets: ClaimedTicket[] = [];
		const allBlockedTopics: BlockedTopicInfo[] = [];
		const covered = new Set(reconciliation.coveredTopics);
		let currentRunning = effectiveActiveCount;

		while (currentRunning < this.targetCount && currentRunning < this.maxCeiling) {
			const stepMem = await checkMemoryAdmission({
				maxPct: this.maxRamPct,
				memoryProvider: options?.memoryProvider ?? this.memoryProvider,
			});
			if (this.#verificationBlocked()) {
				return this.#verificationBlockedOutcome(
					reconciliation,
					memoryAdmission,
					dispatchedTickets,
					allBlockedTopics,
				);
			}
			if (!stepMem.admitted) break;

			this.#pendingClaimId ??= randomUUID();
			const claimResult = await claimNextAuthorizedTicket(this.ledgerPath, {
				coveredTopics: Array.from(covered),
				activeUsefulCount: currentRunning,
				targetCapacity: this.targetCount,
				hostPid: process.pid,
				claimId: this.#pendingClaimId,
			});
			if (claimResult.replyUnconfirmed) {
				return {
					reconciliation,
					memoryAdmission,
					dispatchedTickets,
					dispatchedCount: dispatchedTickets.length,
					blockedTopics: allBlockedTopics,
					status: "error",
					reason: claimResult.reason,
				};
			}
			this.#pendingClaimId = undefined;
			if (this.#verificationBlocked()) {
				if (claimResult.claimed && claimResult.ticket) {
					const rollback = await this.rollbackClaimedTicket(
						claimResult.ticket.id,
						"Verification became blocked before producer dispatch",
						claimResult.ticket.runId,
						claimResult.ticket.previousState,
					);
					if (!rollback.rolled_back) {
						return {
							...this.#verificationBlockedOutcome(
								reconciliation,
								memoryAdmission,
								dispatchedTickets,
								allBlockedTopics,
							),
							status: "error",
							reason: `Verification was blocked before dispatch, but claim ${claimResult.ticket.id} could not be rolled back.`,
						};
					}
				}
				return this.#verificationBlockedOutcome(
					reconciliation,
					memoryAdmission,
					dispatchedTickets,
					allBlockedTopics,
				);
			}
			if (claimResult.blockedTopics) {
				for (const bt of claimResult.blockedTopics) {
					if (!allBlockedTopics.some(x => x.ticketId === bt.ticketId)) {
						allBlockedTopics.push(bt);
					}
				}
			}

			if (!claimResult.claimed || !claimResult.ticket) break;

			const ticket = claimResult.ticket;
			const claimKey = `${ticket.id}\0${ticket.runId}`;
			dispatchedTickets.push(ticket);
			covered.add(ticket.topic);
			currentRunning++;
			let activeReservations = replenishmentReservations.get(this.#ledgerKey);
			if (!activeReservations) {
				activeReservations = new Map<string, ReplenishmentReservation>();
				replenishmentReservations.set(this.#ledgerKey, activeReservations);
			}
			activeReservations.set(ticket.id, { runId: ticket.runId });
			this.#claimedPreviousStates.set(claimKey, ticket.previousState);
			this.#rolledBackRuns.delete(claimKey);

			try {
				await activeExecutor(ticket);
			} catch (err) {
				this.#releaseReservation(ticket.id, ticket.runId);
				this.#claimedPreviousStates.delete(claimKey);
				const alreadyRolledBack = this.#rolledBackRuns.delete(claimKey);
				const rollback = alreadyRolledBack
					? { rolled_back: true }
					: await this.rollbackClaimedTicket(ticket.id, String(err), ticket.runId, ticket.previousState);
				return {
					reconciliation,
					memoryAdmission,
					dispatchedTickets,
					dispatchedCount: dispatchedTickets.length - 1,
					blockedTopics: allBlockedTopics,
					status: "error",
					reason: rollback.rolled_back
						? `Failed to dispatch ticket ${ticket.id}: ${err} (claim released)`
						: `Failed to dispatch ticket ${ticket.id}: ${err} (claim release not confirmed)`,
				};
			}
		}

		return {
			reconciliation,
			memoryAdmission,
			dispatchedTickets,
			dispatchedCount: dispatchedTickets.length,
			blockedTopics: allBlockedTopics,
			status: dispatchedTickets.length > 0 ? "replenished" : "no_eligible_work",
			reason:
				dispatchedTickets.length > 0
					? `Dispatched ${dispatchedTickets.length} native ticket(s) to maintain worker target.`
					: "No further eligible authorized tickets available.",
		};
	}

	/**
	 * Hook invoked when a native worker completes.
	 * Updates the ledger and automatically triggers next topic replenishment.
	 */
	async onWorkerComplete(
		event: SubagentCompleteEvent,
		currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		options?: WorkerCompleteOptions,
	): Promise<ReplenishmentOutcome> {
		this.#releaseReservation(event.ticketId, event.runId, event.agentId);
		if (event.ticketId && event.runId) {
			this.#claimedPreviousStates.delete(`${event.ticketId}\0${event.runId}`);
		}
		if (event.ticketId && fs.existsSync(this.ledgerPath)) {
			try {
				const completion = await completeClaimedTicket(this.ledgerPath, event.ticketId, {
					runId: event.runId,
					taskHandle: `agent://${event.agentId}`,
					agentId: event.agentId,
					structuredResult: event.structuredResult,
					exitCode: event.exitCode ?? (event.status === "completed" ? 0 : 1),
					error: event.error,
				});
				if (!completion.completed) {
					throw new Error(
						`Native completion rejected for ${event.ticketId}: ${completion.blocked_reason ?? "dispatch identity mismatch"}`,
					);
				}
			} catch (error) {
				logger.error("TopicReplenishmentEngine: worker completion persistence failed", {
					ticketId: event.ticketId,
					runId: event.runId,
					agentId: event.agentId,
					error: errorMessage(error),
				});
				throw error;
			}
		}
		this.#removeVerificationWorker(event);

		const updatedRoster: (NativeActorSnapshot | Record<string, unknown>)[] = currentRoster.filter(w => {
			if (typeof w === "object" && w !== null && "id" in w) return w.id !== event.agentId;
			return true;
		});

		const cycleOptions = options ?? this.#cycleOptions;
		if (options?.deferReplenish) {
			return this.#deferredReplenishOutcome(
				updatedRoster,
				"Replenishment deferred until background job slot releases.",
			);
		}
		const activeFrame = activeReplenishmentLeases.getStore();
		if (activeFrame?.keys.has(this.#ledgerKey)) {
			this.#schedulePostLeaseReplenish(activeFrame, updatedRoster, cycleOptions);
			return this.#deferredReplenishOutcome(
				updatedRoster,
				"Replenishment deferred until active replenishment lease releases.",
			);
		}
		return this.replenish(updatedRoster, cycleOptions);
	}

	/**
	 * Hook invoked on session recovery/resume.
	 * Preserves all durable work and replenishes worker pool up to floor.
	 */
	async onSessionRecovery(
		currentRoster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
		options?: ReplenishmentCycleOptions,
	): Promise<ReplenishmentOutcome> {
		this.#reconcileVerificationWorkers(currentRoster);
		const runningWorkerIds = currentRoster.flatMap(worker =>
			typeof worker === "object" &&
			worker !== null &&
			"id" in worker &&
			typeof worker.id === "string" &&
			"status" in worker &&
			worker.status === "running"
				? [worker.id]
				: [],
		);
		const reservedBeforeRecovery = new Map<string, string>();
		for (const [ticketId, entry] of replenishmentReservations.get(this.#ledgerKey) ?? []) {
			reservedBeforeRecovery.set(ticketId, entry.runId);
		}
		const recovery = await recoverOrphanedClaims(this.ledgerPath, runningWorkerIds);
		for (const ticketId of recovery?.recovered ?? []) {
			const priorRunId = reservedBeforeRecovery.get(ticketId);
			if (priorRunId !== undefined) {
				this.#releaseReservation(ticketId, priorRunId);
			}
		}
		return this.replenish(currentRoster, options ?? this.#cycleOptions);
	}
}
