/**
 * Cross-process daemon broker protocol shared by the tool, client, and broker.
 */
/** Hidden CLI selector used to re-enter the daemon broker worker. */
export const DAEMON_BROKER_WORKER_ARG = "__veyyon_worker_daemon_broker";

/** Fixed dimensions negotiated with every supervised PTY. */
export const DAEMON_PTY_COLUMNS = 120;
export const DAEMON_PTY_ROWS = 40;

// Internal tool→broker-worker handoff keys, set by the launching process and
// deleted by the broker on read (see broker.ts). Not user-configurable, so no
// legacy `OMP_*` alias is kept — the value moves with the veyyon brand.
/** Environment key carrying the broker's canonical project directory. */
export const DAEMON_PROJECT_DIR_ENV = "VEYYON_DAEMON_PROJECT_DIR";

/** Environment key carrying the broker's private runtime directory. */
export const DAEMON_RUNTIME_DIR_ENV = "VEYYON_DAEMON_RUNTIME_DIR";

/** Optional environment key overriding last-client shutdown grace. */
export const DAEMON_IDLE_GRACE_ENV = "VEYYON_DAEMON_IDLE_GRACE_MS";

/** Optional environment key overriding exited daemon cleanup TTL. */
export const DAEMON_CLEANUP_WAIT_ENV = "VEYYON_DAEMON_CLEANUP_WAIT_MS";

/** Environment key carrying the broker-generated per-launch nonce for verified health-endpoint adoption. */
export const DAEMON_NONCE_ENV = "VEYYON_DAEMON_NONCE";

/** Default post-exit retention before an exited daemon is purged (15 minutes). */
export const DEFAULT_CLEANUP_WAIT_MS = 15 * 60 * 1000;

/** Stable lifecycle states exposed by the launch tool. */
export const DAEMON_STATES = ["starting", "running", "ready", "restarting", "stopping", "exited", "failed"] as const;
export type DaemonState = (typeof DAEMON_STATES)[number];

/** Restart behavior applied after an unexpected daemon exit. */
export const DAEMON_RESTART_POLICIES = ["no", "on-failure", "always"] as const;
export type DaemonRestartPolicy = (typeof DAEMON_RESTART_POLICIES)[number];
/** Individual readiness conditions reported while a daemon is starting. */
export type DaemonReadyCondition = "log" | "port" | "health";

/** Readiness conditions; every configured condition must pass. */
export interface DaemonReadySpec {
	log?: string;
	port?: number;
	host?: string;
	/** Local HTTP path (starting with `/`) that must return 2xx; requires `port`. */
	healthPath?: string;
	/** Bounded per-probe HTTP health timeout in milliseconds. */
	healthTimeoutMs?: number;
	timeoutMs: number;
}

/** Immutable launch specification retained for restart and inspection. */
export interface DaemonSpec {
	name: string;
	application: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	pty: boolean;
	ready?: DaemonReadySpec;
	restart: DaemonRestartPolicy;
	persist: boolean;
	detached: boolean;
}

/** Serializable daemon state visible to every client in one project directory. */
export interface DaemonSnapshot {
	name: string;
	id: string;
	/** Monotonic incarnation counter for the daemon ID; optional for legacy snapshots. */
	generation?: number;
	state: DaemonState;
	pid?: number;
	createdAt: number;
	startedAt: number;
	readyAt?: number;
	exitedAt?: number;
	exitCode?: number;
	/** Signal name that terminated the process (e.g. "SIGTERM"), when killed by a signal rather than exiting with a code. */
	signal?: string;
	exitReason?: string;
	restartCount: number;
	outputBytes: number;
	owner?: string;
	/** Which component ended the process; set on every terminal transition. */
	terminatedBy?: DaemonTerminationOwner;
	readyMatch?: string;
	/** Readiness conditions still unmet while `state` is `starting`; absent once ready or without a ready spec. */
	readyPending?: DaemonReadyCondition[];
	/** Timestamp (ms) when a scheduled automatic restart will run while `state` is `restarting`. */
	nextRestartAt?: number;
	/** Set when automatic restarts reached the finite per-episode budget and stopped retrying. */
	restartBudgetExhausted?: boolean;
	/** Set when recovery could not prove the previous process tree gone. Such a record is `failed`, never restarted, and gates a replacement. */
	ownershipUncertain?: boolean;
	persist: boolean;
	detached: boolean;
}

/** Signals accepted by daemon input operations. */
export const DAEMON_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGKILL"] as const;
export type DaemonSignal = (typeof DAEMON_SIGNALS)[number];

/**
 * Every component that can end a supervised process, as a run-time array so a
 * consumer can enumerate the paths instead of restating them.
 *
 * An unexplained death is indistinguishable from a crash, so every terminal
 * transition names one of these owners plus a human reason:
 * - `process-exit`: the process ended on its own (any exit code, or a
 *   broker-side observation error); nothing in veyyon asked it to stop.
 * - `external-signal`: a signal killed the process and NO veyyon component
 *   sent one — the answer to "who SIGTERMed my browser?" being "not us",
 *   which points at an OOM kill or another process.
 * - `operator-stop`: `launch stop`.
 * - `operator-restart`: `launch restart` stopped the previous generation.
 * - `operator-signal`: `launch send signal=...`.
 * - `broker-shutdown`: a client asked the broker to shut down, and it stopped
 *   every non-detached daemon on the way out.
 * - `idle-reaper`: the last veyyon client disconnected, no persistent daemon
 *   or live project presence remained, and the idle grace elapsed — the
 *   default that kills a non-persistent daemon when its last client exits.
 * - `os-signal`: the broker process itself is exiting (OS signal or normal
 *   process exit) and stopped its non-detached daemons first.
 * - `broker-recovery`: a replacement broker found a non-detached daemon its
 *   predecessor left running and terminated it.
 * - `launch-failure`: the broker failed to spawn or attach the process.
 *
 * Adding a member here turns the termination-attribution suite red until the
 * new path is driven and recorded; removing the recording for a member turns
 * it red too.
 */
export const DAEMON_TERMINATION_OWNERS = [
	"process-exit",
	"external-signal",
	"operator-stop",
	"operator-restart",
	"operator-signal",
	"broker-shutdown",
	"idle-reaper",
	"os-signal",
	"broker-recovery",
	"launch-failure",
] as const;

/** The component responsible for a supervised process's termination. */
export type DaemonTerminationOwner = (typeof DAEMON_TERMINATION_OWNERS)[number];

/**
 * The retained record of one completed daemon generation: what it was, how it
 * ended, who ended it, and the tail of its output. Written to the per-project
 * completions store when a daemon reaches a terminal state, so a finished
 * finite job stays queryable after it leaves the active list and across
 * broker restarts.
 */
export interface DaemonCompletionRecord {
	name: string;
	id: string;
	/** Monotonic incarnation counter for the daemon ID; optional for legacy completion records. */
	generation?: number;
	/** The session that started the daemon, when the start named one. */
	owner?: string;
	terminatedBy: DaemonTerminationOwner;
	exitReason?: string;
	exitCode?: number;
	signal?: string;
	createdAt: number;
	startedAt: number;
	exitedAt: number;
	restartCount: number;
	outputBytes: number;
	/** Sanitized tail of the daemon's captured output at termination. */
	outputTail: string;
}

/** Typed broker operation sent over the authenticated socket. */
export type DaemonOperation =
	| { op: "ping" }
	| { op: "start"; spec: DaemonSpec; owner?: string }
	| { op: "list" }
	| {
			op: "logs";
			name: string;
			lines: number;
			head: boolean;
			grep?: string;
			follow: boolean;
			cursor?: number;
			timeoutMs: number;
	  }
	| {
			op: "wait";
			name: string;
			for: "ready" | "exit";
			pattern?: string;
			timeoutMs: number;
			expectedId?: string;
			expectedGeneration?: number;
	  }
	| {
			op: "send";
			name: string;
			data?: string;
			signal?: DaemonSignal;
			expectedId?: string;
			expectedGeneration?: number;
	  }
	| {
			op: "stop";
			name: string;
			timeoutMs: number;
			expectedId?: string;
			expectedGeneration?: number;
	  }
	| {
			op: "restart";
			name: string;
			expectedId?: string;
			expectedGeneration?: number;
	  }
	| { op: "describe"; name: string }
	| { op: "shutdown" };

/** Typed broker result decoded before it reaches tool code. */
export type DaemonRpcResult =
	| { op: "ping"; projectDir: string; pid?: number }
	| { op: "start"; daemon: DaemonSnapshot; readyTimedOut: boolean; outputTail?: string }
	| {
			op: "list";
			daemons: DaemonSnapshot[];
			completions: DaemonCompletionRecord[];
			capabilities?: { guardedIdentity?: 1 };
	  }
	| {
			op: "logs";
			name: string;
			text: string;
			/** Raw PTY byte stream used only to reconstruct the terminal screen. */
			terminalText?: string;
			cursor: number;
			timedOut: boolean;
			state: DaemonState;
	  }
	| { op: "wait"; daemon: DaemonSnapshot; matched?: string; timedOut: boolean }
	| { op: "send"; daemon: DaemonSnapshot }
	| { op: "stop"; daemon: DaemonSnapshot }
	| { op: "restart"; daemon: DaemonSnapshot }
	| { op: "describe"; daemon: DaemonSnapshot; spec: DaemonSpec }
	| { op: "shutdown" };

/** Authenticated request envelope used by socket clients. */
export interface DaemonWireRequest {
	id: string;
	token: string;
	operation: DaemonOperation;
}

/** Discriminator wrapping a guarded operation so legacy brokers fail closed. */
export interface DaemonGuardedWireOperation {
	op: "guarded";
	operation: DaemonOperation;
}

/** Wire operation representation before socket transmission. */
export type DaemonWireOperation = DaemonOperation | DaemonGuardedWireOperation;

/** Wrap an operation in an op:'guarded' wire envelope if guarded; validate complete tuple. */
export function encodeDaemonOperation(operation: DaemonOperation): DaemonWireOperation {
	const opWithGuards = operation as { expectedId?: unknown; expectedGeneration?: unknown };
	const hasId = opWithGuards.expectedId !== undefined;
	const hasGen = opWithGuards.expectedGeneration !== undefined;
	if (hasId || hasGen) {
		if (!hasId || !hasGen) {
			throw new Error("expectedId and expectedGeneration must be supplied together");
		}
		if (typeof opWithGuards.expectedId !== "string" || opWithGuards.expectedId.length === 0) {
			throw new Error("expectedId must be a non-empty string");
		}
		if (
			typeof opWithGuards.expectedGeneration !== "number" ||
			!Number.isSafeInteger(opWithGuards.expectedGeneration) ||
			opWithGuards.expectedGeneration <= 0
		) {
			throw new Error("expectedGeneration must be a positive safe integer");
		}
		if (operation.op !== "send" && operation.op !== "stop" && operation.op !== "wait" && operation.op !== "restart") {
			throw new Error(`Guarded identity is not supported for ${operation.op}`);
		}
		return {
			op: "guarded",
			operation,
		};
	}
	return operation;
}

/** Response envelope kept raw until matched with its pending operation. */
export type DaemonWireResponse = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: string };

/**
 * Id of the notice a broker writes to every connection when it starts shutting down. From then on it
 * acts on no request, so a client sends what it has pending to the broker that follows once this one
 * has released its lease. The envelope is an ordinary failed response, which a client without this
 * notice drops as the answer to no request it made.
 */
export const DAEMON_BROKER_RETIRING_ID = "broker-retiring";
/** The error a shutting-down broker answers each request with. The request was not acted on. */
export const DAEMON_BROKER_RETIRING_ERROR = "Daemon broker is shutting down";

/** The retiring notice line of the broker running as `pid`. */
export function daemonBrokerRetiringNotice(pid: number): string {
	return `${JSON.stringify({ id: DAEMON_BROKER_RETIRING_ID, ok: false, error: DAEMON_BROKER_RETIRING_ERROR, pid })}\n`;
}

// launch/protocol.ts is deliberately dependency-free (zero imports) so the
// broker worker can load it in isolation, so this keeps a self-contained copy of
// isRecord rather than importing @veyyon/utils. The type-guards source-lock test
// grandfathers this one file for exactly that reason.
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	return value;
}

function stringValue(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
	return value;
}
function rawString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	return value;
}

function optionalString(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	return stringValue(value, label);
}

function booleanValue(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
	return value;
}

function numberValue(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
	return value;
}

function optionalNumber(value: unknown, label: string): number | undefined {
	if (value === undefined) return undefined;
	return numberValue(value, label);
}

function stringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
	const result: string[] = [];
	for (const item of value) result.push(rawString(item, `${label} item`));
	return result;
}

function stringRecord(value: unknown, label: string): Record<string, string> {
	const source = record(value, label);
	const result: Record<string, string> = {};
	for (const key in source) result[key] = rawString(source[key], `${label}.${key}`);
	return result;
}

function daemonState(value: unknown): DaemonState {
	const state = stringValue(value, "daemon state");
	for (const known of DAEMON_STATES) {
		if (known === state) return known;
	}
	throw new Error(`Unknown daemon state: ${state}`);
}

function restartPolicy(value: unknown): DaemonRestartPolicy {
	const policy = stringValue(value, "restart policy");
	for (const known of DAEMON_RESTART_POLICIES) {
		if (known === policy) return known;
	}
	throw new Error(`Unknown restart policy: ${policy}`);
}

function daemonSignal(value: unknown): DaemonSignal {
	const signal = stringValue(value, "signal");
	for (const known of DAEMON_SIGNALS) {
		if (known === signal) return known;
	}
	throw new Error(`Unknown daemon signal: ${signal}`);
}

function terminationOwner(value: unknown): DaemonTerminationOwner {
	const owner = stringValue(value, "terminatedBy");
	for (const known of DAEMON_TERMINATION_OWNERS) {
		if (known === owner) return known;
	}
	throw new Error(`Unknown daemon termination owner: ${owner}`);
}

function readyPendingList(value: unknown): DaemonReadyCondition[] {
	if (!Array.isArray(value)) throw new Error("daemon.readyPending must be an array");
	const result: DaemonReadyCondition[] = [];
	for (const item of value) {
		if (item !== "log" && item !== "port" && item !== "health") {
			throw new Error(`Unknown readiness condition: ${String(item)}`);
		}
		result.push(item);
	}
	return result;
}

function readySpec(value: unknown): DaemonReadySpec {
	const source = record(value, "ready");
	const log = optionalString(source.log, "ready.log");
	const port = optionalNumber(source.port, "ready.port");
	const host = optionalString(source.host, "ready.host");
	const healthPath = optionalString(source.healthPath, "ready.healthPath");
	const healthTimeoutMs = optionalNumber(source.healthTimeoutMs, "ready.healthTimeoutMs");
	const timeoutMs = numberValue(source.timeoutMs, "ready.timeoutMs");
	if (healthPath !== undefined) {
		if (port === undefined) throw new Error("ready.healthPath requires ready.port");
		if (!healthPath.startsWith("/") || healthPath.startsWith("//") || /[\s\u0000-\u001f\u007f]/.test(healthPath)) {
			throw new Error("ready.healthPath must be a local path starting with '/' without whitespace");
		}
	}
	if (healthTimeoutMs !== undefined) {
		if (healthPath === undefined) throw new Error("ready.healthTimeoutMs requires ready.healthPath");
		if (healthTimeoutMs <= 0) throw new Error("ready.healthTimeoutMs must be a positive finite number");
	}
	if (!log && port === undefined) throw new Error("ready requires log or port");
	return {
		log,
		port,
		host,
		...(healthPath !== undefined ? { healthPath } : {}),
		...(healthTimeoutMs !== undefined ? { healthTimeoutMs } : {}),
		timeoutMs,
	};
}

/** Decode and validate a daemon launch specification. */
export function parseDaemonSpec(value: unknown): DaemonSpec {
	const source = record(value, "daemon spec");
	const detached = source.detached === undefined ? false : booleanValue(source.detached, "spec.detached");
	return {
		name: stringValue(source.name, "spec.name"),
		application: stringValue(source.application, "spec.application"),
		args: stringArray(source.args, "spec.args"),
		env: stringRecord(source.env, "spec.env"),
		cwd: stringValue(source.cwd, "spec.cwd"),
		pty: booleanValue(source.pty, "spec.pty"),
		ready: source.ready === undefined ? undefined : readySpec(source.ready),
		restart: restartPolicy(source.restart),
		persist: booleanValue(source.persist, "spec.persist") || detached,
		detached,
	};
}

/** Decode and validate one daemon snapshot. */
export function parseDaemonSnapshot(value: unknown): DaemonSnapshot {
	const source = record(value, "daemon snapshot");
	const generation = optionalNumber(source.generation, "daemon.generation");
	if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) {
		throw new Error("daemon.generation must be a positive safe integer");
	}
	const nextRestartAt = optionalNumber(source.nextRestartAt, "daemon.nextRestartAt");
	const restartBudgetExhausted =
		source.restartBudgetExhausted === undefined
			? undefined
			: booleanValue(source.restartBudgetExhausted, "daemon.restartBudgetExhausted");
	return {
		name: stringValue(source.name, "daemon.name"),
		id: stringValue(source.id, "daemon.id"),
		...(generation !== undefined ? { generation } : {}),
		state: daemonState(source.state),
		pid: optionalNumber(source.pid, "daemon.pid"),
		createdAt: numberValue(source.createdAt, "daemon.createdAt"),
		startedAt: numberValue(source.startedAt, "daemon.startedAt"),
		readyAt: optionalNumber(source.readyAt, "daemon.readyAt"),
		exitedAt: optionalNumber(source.exitedAt, "daemon.exitedAt"),
		exitCode: optionalNumber(source.exitCode, "daemon.exitCode"),
		signal: optionalString(source.signal, "daemon.signal"),
		exitReason: optionalString(source.exitReason, "daemon.exitReason"),
		restartCount: numberValue(source.restartCount, "daemon.restartCount"),
		outputBytes: numberValue(source.outputBytes, "daemon.outputBytes"),
		owner: optionalString(source.owner, "daemon.owner"),
		terminatedBy: source.terminatedBy === undefined ? undefined : terminationOwner(source.terminatedBy),
		readyMatch: optionalString(source.readyMatch, "daemon.readyMatch"),
		readyPending: source.readyPending === undefined ? undefined : readyPendingList(source.readyPending),
		...(nextRestartAt !== undefined ? { nextRestartAt } : {}),
		...(restartBudgetExhausted !== undefined ? { restartBudgetExhausted } : {}),
		persist: booleanValue(source.persist, "daemon.persist"),
		detached: source.detached === undefined ? false : booleanValue(source.detached, "daemon.detached"),
		ownershipUncertain:
			source.ownershipUncertain === undefined
				? undefined
				: booleanValue(source.ownershipUncertain, "daemon.ownershipUncertain"),
	};
}

/** Decode and validate one retained completion record. */
export function parseDaemonCompletionRecord(value: unknown): DaemonCompletionRecord {
	const source = record(value, "daemon completion");
	const generation = optionalNumber(source.generation, "completion.generation");
	if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) {
		throw new Error("completion.generation must be a positive safe integer");
	}
	return {
		name: stringValue(source.name, "completion.name"),
		id: stringValue(source.id, "completion.id"),
		...(generation !== undefined ? { generation } : {}),
		owner: optionalString(source.owner, "completion.owner"),
		terminatedBy: terminationOwner(source.terminatedBy),
		exitReason: optionalString(source.exitReason, "completion.exitReason"),
		exitCode: optionalNumber(source.exitCode, "completion.exitCode"),
		signal: optionalString(source.signal, "completion.signal"),
		createdAt: numberValue(source.createdAt, "completion.createdAt"),
		startedAt: numberValue(source.startedAt, "completion.startedAt"),
		exitedAt: numberValue(source.exitedAt, "completion.exitedAt"),
		restartCount: numberValue(source.restartCount, "completion.restartCount"),
		outputBytes: numberValue(source.outputBytes, "completion.outputBytes"),
		outputTail: rawString(source.outputTail, "completion.outputTail"),
	};
}

/** Decode a socket request before the broker acts on it. */
export function parseDaemonWireRequest(value: unknown): DaemonWireRequest {
	const source = record(value, "daemon request");
	return {
		id: stringValue(source.id, "request.id"),
		token: stringValue(source.token, "request.token"),
		operation: parseDaemonOperation(source.operation),
	};
}

/** Decode a socket response envelope before resolving a pending call. */
export function parseDaemonWireResponse(value: unknown): DaemonWireResponse {
	const source = record(value, "daemon response");
	const id = stringValue(source.id, "response.id");
	if (source.ok === true) return { id, ok: true, result: source.result };
	if (source.ok === false) return { id, ok: false, error: stringValue(source.error, "response.error") };
	throw new Error("response.ok must be a boolean");
}

/** The pid a retiring notice names, or undefined when `value` is not a retiring notice. */
export function parseDaemonRetiringNotice(value: unknown): number | undefined {
	if (!isRecord(value) || value.id !== DAEMON_BROKER_RETIRING_ID) return undefined;
	return numberValue(value.pid, "notice.pid");
}

function parseDaemonOperation(value: unknown): DaemonOperation {
	const source = record(value, "daemon operation");
	const op = stringValue(source.op, "operation.op");

	let targetRecord = source;
	let targetOp = op;
	let expectedId: string | undefined;
	let expectedGeneration: number | undefined;

	if (op === "guarded") {
		const inner = record(source.operation, "guarded operation");
		const innerOp = stringValue(inner.op, "operation.op");
		if (innerOp !== "send" && innerOp !== "stop" && innerOp !== "wait" && innerOp !== "restart") {
			throw new Error(`Guarded operation does not support ${innerOp}`);
		}
		const rawExpectedId = inner.expectedId !== undefined ? inner.expectedId : source.expectedId;
		const rawExpectedGeneration =
			inner.expectedGeneration !== undefined ? inner.expectedGeneration : source.expectedGeneration;
		if (rawExpectedId === undefined || rawExpectedGeneration === undefined) {
			throw new Error("expectedId and expectedGeneration must be supplied together");
		}
		if (typeof rawExpectedId !== "string" || rawExpectedId.length === 0) {
			throw new Error("expectedId must be a non-empty string");
		}
		if (
			typeof rawExpectedGeneration !== "number" ||
			!Number.isSafeInteger(rawExpectedGeneration) ||
			rawExpectedGeneration <= 0
		) {
			throw new Error("expectedGeneration must be a positive safe integer");
		}
		targetRecord = inner;
		targetOp = innerOp;
		expectedId = rawExpectedId;
		expectedGeneration = rawExpectedGeneration;
	} else if (source.expectedId !== undefined || source.expectedGeneration !== undefined) {
		throw new Error("Guard fields are not allowed on ordinary wire operations");
	}

	switch (targetOp) {
		case "ping":
		case "list":
		case "shutdown":
			return { op: targetOp };
		case "start":
			return {
				op: "start",
				spec: parseDaemonSpec(targetRecord.spec),
				owner: optionalString(targetRecord.owner, "operation.owner"),
			};
		case "logs":
			return {
				op: "logs",
				name: stringValue(targetRecord.name, "operation.name"),
				lines: numberValue(targetRecord.lines, "operation.lines"),
				head: booleanValue(targetRecord.head, "operation.head"),
				grep: optionalString(targetRecord.grep, "operation.grep"),
				follow: booleanValue(targetRecord.follow, "operation.follow"),
				cursor: optionalNumber(targetRecord.cursor, "operation.cursor"),
				timeoutMs: numberValue(targetRecord.timeoutMs, "operation.timeoutMs"),
			};
		case "wait": {
			const target = stringValue(targetRecord.for, "operation.for");
			if (target !== "ready" && target !== "exit") throw new Error("operation.for must be ready or exit");
			return {
				op: "wait",
				name: stringValue(targetRecord.name, "operation.name"),
				for: target,
				pattern: optionalString(targetRecord.pattern, "operation.pattern"),
				timeoutMs: numberValue(targetRecord.timeoutMs, "operation.timeoutMs"),
				...(expectedId !== undefined ? { expectedId, expectedGeneration } : {}),
			};
		}
		case "send":
			return {
				op: "send",
				name: stringValue(targetRecord.name, "operation.name"),
				data: optionalString(targetRecord.data, "operation.data"),
				signal: targetRecord.signal === undefined ? undefined : daemonSignal(targetRecord.signal),
				...(expectedId !== undefined ? { expectedId, expectedGeneration } : {}),
			};
		case "stop":
			return {
				op: "stop",
				name: stringValue(targetRecord.name, "operation.name"),
				timeoutMs: numberValue(targetRecord.timeoutMs, "operation.timeoutMs"),
				...(expectedId !== undefined ? { expectedId, expectedGeneration } : {}),
			};
		case "restart":
			return {
				op: "restart",
				name: stringValue(targetRecord.name, "operation.name"),
				...(expectedId !== undefined ? { expectedId, expectedGeneration } : {}),
			};
		case "describe":
			return { op: "describe", name: stringValue(targetRecord.name, "operation.name") };
		default:
			throw new Error(`Unknown daemon operation: ${targetOp}`);
	}
}

/** Decode a broker result using its pending operation as the discriminator. */
export function parseDaemonRpcResult(operation: DaemonOperation, value: unknown): DaemonRpcResult {
	const source = record(value, `${operation.op} result`);
	switch (operation.op) {
		case "ping":
			return {
				op: "ping",
				projectDir: stringValue(source.projectDir, "result.projectDir"),
				...(typeof source.pid === "number" ? { pid: source.pid } : {}),
			};
		case "start":
			return {
				op: "start",
				daemon: parseDaemonSnapshot(source.daemon),
				readyTimedOut: booleanValue(source.readyTimedOut, "result.readyTimedOut"),
				...(source.outputTail === undefined
					? {}
					: { outputTail: rawString(source.outputTail, "result.outputTail") }),
			};
		case "list": {
			if (!Array.isArray(source.daemons)) throw new Error("result.daemons must be an array");
			if (source.completions !== undefined && !Array.isArray(source.completions)) {
				throw new Error("result.completions must be an array");
			}
			const completions: unknown[] = source.completions === undefined ? [] : source.completions;
			let capabilities: { guardedIdentity?: 1 } | undefined;
			if (source.capabilities !== undefined) {
				const capRecord = record(source.capabilities, "result.capabilities");
				if (capRecord.guardedIdentity === 1) {
					capabilities = { guardedIdentity: 1 };
				} else if (capRecord.guardedIdentity !== undefined) {
					throw new Error("result.capabilities.guardedIdentity must be 1 when present");
				}
			}
			return {
				op: "list",
				daemons: source.daemons.map(parseDaemonSnapshot),
				completions: completions.map(parseDaemonCompletionRecord),
				...(capabilities ? { capabilities } : {}),
			};
		}
		case "logs":
			return {
				op: "logs",
				name: stringValue(source.name, "result.name"),
				text: typeof source.text === "string" ? source.text : "",
				terminalText:
					source.terminalText === undefined ? undefined : rawString(source.terminalText, "result.terminalText"),
				cursor: numberValue(source.cursor, "result.cursor"),
				timedOut: booleanValue(source.timedOut, "result.timedOut"),
				state: daemonState(source.state),
			};
		case "wait":
			return {
				op: "wait",
				daemon: parseDaemonSnapshot(source.daemon),
				matched: optionalString(source.matched, "result.matched"),
				timedOut: booleanValue(source.timedOut, "result.timedOut"),
			};
		case "send":
			return { op: "send", daemon: parseDaemonSnapshot(source.daemon) };
		case "stop":
			return { op: "stop", daemon: parseDaemonSnapshot(source.daemon) };
		case "restart":
			return { op: "restart", daemon: parseDaemonSnapshot(source.daemon) };
		case "describe":
			return {
				op: "describe",
				daemon: parseDaemonSnapshot(source.daemon),
				spec: parseDaemonSpec(source.spec),
			};
		case "shutdown":
			return { op: "shutdown" };
	}
}
