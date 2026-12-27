import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type * as AcpSdk from "@agentclientprotocol/sdk";
import type * as AcpZodSchema from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import { lazy } from "@veyyon/utils/abortable";
import { processHandle } from "@veyyon/utils/native-process";
import { sanitizeText } from "@veyyon/utils/sanitize-text";
import { readLines } from "@veyyon/utils/stream";
import { isRecord } from "@veyyon/utils/type-guards";
import { adoptIntoPrimarySessionCpuBudget } from "../session/cpu-limit";
import { EXIT_FAILURE, EXIT_INTERRUPTED, EXIT_OK } from "./exit-codes";

// Keep native runtime paths, not Veyyon's provider keys or profile overrides.
const NATIVE_ENV: Record<string, true | undefined> = {
	APPDATA: true,
	COMSPEC: true,
	DBUS_SESSION_BUS_ADDRESS: true,
	HOMEDRIVE: true,
	HOMEPATH: true,
	LANG: true,
	LC_ALL: true,
	LOCALAPPDATA: true,
	PATH: true,
	PATHEXT: true,
	PROGRAMDATA: true,
	PROGRAMFILES: true,
	"PROGRAMFILES(X86)": true,
	SYSTEMDRIVE: true,
	SYSTEMROOT: true,
	TEMP: true,
	TMP: true,
	TMPDIR: true,
	WINDIR: true,
	XDG_RUNTIME_DIR: true,
};

function nativeEnv(): NodeJS.ProcessEnv {
	const home = homedir();
	const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
	for (const [name, value] of Object.entries(process.env)) {
		if (NATIVE_ENV[name.toUpperCase()]) env[name] = value;
	}
	// agy 1.5 uses a shared OS keyring unless it selects its headless storage.
	// The ACP profile already owns that sign-in. Do not import its credentials.
	env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
	env.AGY_ACP_FORCE_FILE_STORAGE = "1";
	return env;
}

async function nativeBillingIssue(profileDir: string): Promise<string | undefined> {
	let settings: unknown;
	try {
		const file = path.join(profileDir, "settings.json");
		if (path.relative(file, await realpath(file))) return "Antigravity settings must not redirect to another file.";
		settings = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
	} catch {
		// Raw parse errors can contain fragments of a settings file.
		return "Cannot read Antigravity billing settings.";
	}
	if (!isRecord(settings)) return "Invalid Antigravity CLI settings.";
	if (settings.useG1Credits !== false) {
		return "Turn Use AI Credits off in agy's /config before sending a prompt.";
	}
	if (
		(settings.modelProvider !== undefined && settings.modelProvider !== "") ||
		settings.gcp !== undefined ||
		!isRecord(settings.auth) ||
		settings.auth.type !== "oauth-personal"
	) {
		return "Select a personal Google sign-in in agy. API and business billing are not supported.";
	}
}

export interface AntigravityProfile {
	directory: string;
	accountSha256: string;
}

async function nativeReceiptNames(logs: string): Promise<string[]> {
	try {
		if (path.relative(logs, await realpath(logs))) throw new Error("Antigravity log directory redirects.");
		return (await readdir(logs)).filter(name => name.startsWith("acp-server-"));
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return [];
		throw error;
	}
}

async function confirmsPinnedAccount(
	logs: string,
	before: Set<string>,
	launchedAt: number,
	pid: number,
	expected: string,
): Promise<boolean> {
	try {
		const files = (await nativeReceiptNames(logs)).filter(name => name.endsWith(`-${pid}.log`) && !before.has(name));
		const file = files[0];
		if (!file || files.length !== 1) return false;
		const filePath = path.join(logs, file);
		const info = await lstat(filePath);
		if (!info.isFile() || info.mtimeMs < launchedAt) return false;
		const log = await readFile(filePath, "utf8");
		let confirmed = false;
		for (const [, address] of log.matchAll(/OAuth: authenticated successfully as (\S+)[ \t]*\r?$/gm)) {
			if (!address || createHash("sha256").update(address.toLowerCase()).digest("hex") !== expected) return false;
			confirmed = true;
		}
		return confirmed;
	} catch {
		return false;
	}
}

export function isAntigravityExecutablePath(binary: string): boolean {
	const name = path.basename(binary);
	return path.isAbsolute(binary) && (process.platform === "win32" ? name.toLowerCase() === "agy.exe" : name === "agy");
}

class InvalidNativeAcpFrame extends Error {}

/** Strip terminal controls without buffering or emitting an unfinished control string. */
class NativeReplyControls {
	#state: "text" | "escape" | "intermediate" | "csi" | "string" | "string-escape" = "text";
	#stringAcceptsBel = false;

	push(chunk: string): string {
		let start = 0;
		let clean = "";
		for (let index = 0; index < chunk.length; index++) {
			const code = chunk.charCodeAt(index);
			switch (this.#state) {
				case "string":
				case "string-escape":
					if (
						code === 0x9c ||
						(this.#state === "string-escape" && code === 0x5c) ||
						(this.#stringAcceptsBel && code === 0x07)
					) {
						this.#state = "text";
					} else {
						this.#state = code === 0x1b ? "string-escape" : "string";
					}
					break;
				case "csi":
					if (code >= 0x20 && code <= 0x3f) break;
					this.#state = "text";
					if (code < 0x40 || code > 0x7e) index--;
					break;
				case "escape":
				case "intermediate":
					if (code >= 0x20 && code <= 0x2f) {
						this.#state = "intermediate";
					} else if (this.#state === "escape" && code === 0x5b) {
						this.#state = "csi";
					} else if (
						this.#state === "escape" &&
						(code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f)
					) {
						this.#state = "string";
						this.#stringAcceptsBel = code === 0x5d;
					} else {
						this.#state = "text";
						// A byte that cannot finish an escape still belongs to the reply.
						if (code < 0x30 || code > 0x7e) index--;
					}
					break;
				case "text":
					if (code === 0x1b) this.#state = "escape";
					else if (code === 0x9b) this.#state = "csi";
					else if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
						this.#state = "string";
						this.#stringAcceptsBel = code === 0x9d;
					} else continue;
					clean += chunk.slice(start, index);
					break;
			}
			start = index + 1;
		}
		return clean + chunk.slice(start);
	}
}

interface AntigravityAcpRuntime {
	readonly client: typeof AcpSdk.client;
	readonly PROTOCOL_VERSION: typeof AcpSdk.PROTOCOL_VERSION;
	readonly RequestError: typeof AcpSdk.RequestError;
	readonly zSessionNotification: typeof AcpZodSchema.zSessionNotification;
}

/**
 * The ACP SDK and its generated Zod schemas, evaluated on the first Antigravity turn.
 *
 * `task/spawn-run.ts` and `task/antigravity-executor.ts` statically import this module on the
 * task-tool graph, so top-level value imports here evaluated `@agentclientprotocol/sdk` and `zod`
 * (88 modules) on every CLI and RPC launch even when no Antigravity task ran. Bare `require` is
 * rewritten by Bun's bundler into a lazy init, keeping compiled binaries working while keeping
 * this module off the dynamic-import boundary allowlist.
 */
const acpRuntime = lazy<AntigravityAcpRuntime>(() => {
	const sdk = require("@agentclientprotocol/sdk") as typeof AcpSdk;
	const zodSchema = require("@agentclientprotocol/sdk/dist/schema/zod.gen.js") as typeof AcpZodSchema;
	return {
		client: sdk.client,
		PROTOCOL_VERSION: sdk.PROTOCOL_VERSION,
		RequestError: sdk.RequestError,
		zSessionNotification: zodSchema.zSessionNotification,
	};
});

/** Reject malformed frames before the SDK can log their contents to the console. */
function nativeAcpStream(
	input: WritableStream<Uint8Array>,
	output: ReadableStream<Uint8Array>,
	onUpdate: (params: AcpSdk.SessionNotification, withinPrompt: boolean) => void,
	zSessionNotification: typeof AcpZodSchema.zSessionNotification,
): AcpSdk.Stream {
	const pending = new Set<AcpSdk.JsonRpcId>();
	const cancel = new AbortController();
	const encoder = new TextEncoder();
	const frames = readFrames();
	let promptId: AcpSdk.JsonRpcId | undefined;

	async function* readFrames(): AsyncGenerator<AcpSdk.AnyMessage> {
		const decoder = new TextDecoder("utf-8", { fatal: true });
		for await (const bytes of readLines(output, cancel.signal)) {
			let frame: unknown;
			try {
				const line = decoder.decode(bytes);
				if (!/\S/.test(line)) continue;
				frame = JSON.parse(line);
			} catch {
				throw new InvalidNativeAcpFrame();
			}
			if (!isRecord(frame) || frame.jsonrpc !== "2.0") throw new InvalidNativeAcpFrame();
			const { id, method } = frame;
			if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") {
				throw new InvalidNativeAcpFrame();
			}
			if (method === "session/update" && id === undefined) {
				const update = zSessionNotification.safeParse(frame.params);
				if (!update.success) throw new InvalidNativeAcpFrame();
				// Deliver updates before the SDK can settle a later prompt response.
				onUpdate(update.data, promptId !== undefined);
				continue;
			}
			if (typeof method !== "string") {
				const hasError = "error" in frame;
				if ("method" in frame || id === undefined || "result" in frame === hasError) {
					throw new InvalidNativeAcpFrame();
				}
				const { error } = frame;
				if (hasError && (!isRecord(error) || !Number.isInteger(error.code) || typeof error.message !== "string")) {
					throw new InvalidNativeAcpFrame();
				}
				if (!pending.delete(id)) throw new InvalidNativeAcpFrame();
				if (id === promptId) promptId = undefined;
			}
			yield frame as AcpSdk.AnyMessage;
		}
	}

	return {
		readable: new ReadableStream<AcpSdk.AnyMessage>({
			async pull(controller) {
				const next = await frames.next();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			async cancel() {
				cancel.abort();
				await frames.return(undefined);
			},
		}),
		writable: new WritableStream<AcpSdk.AnyMessage>({
			async write(message) {
				if ("method" in message && "id" in message) {
					pending.add(message.id);
					if (message.method === "session/prompt") promptId = message.id;
				}
				const writer = input.getWriter();
				try {
					await writer.write(encoder.encode(`${JSON.stringify(message)}\n`));
				} finally {
					writer.releaseLock();
				}
			},
		}),
	};
}

interface AntigravityTurn {
	binary: string;
	cwd: string;
	prompt: string;
	model: string;
	profile: AntigravityProfile;
	signal: AbortSignal;
	text: (chunk: string) => void;
	status: (message: string) => void;
	onReady?: (confirmedModel: string | undefined) => void;
}

/** Send a whole turn to agy, without starting a Veyyon agent or model client. */
export async function runAntigravityCliTurn({
	binary,
	cwd,
	prompt,
	model,
	profile,
	signal,
	text,
	status,
	onReady,
}: AntigravityTurn): Promise<number> {
	if (!path.isAbsolute(profile.directory) || !/^[a-f0-9]{64}$/.test(profile.accountSha256) || !model) {
		status("An Antigravity profile needs an absolute directory, an account fingerprint, and an exact model.");
		return EXIT_FAILURE;
	}
	let profileDir: string;
	try {
		profileDir = await realpath(profile.directory);
		if (path.relative(profile.directory, profileDir)) {
			status("The selected Antigravity profile must not redirect to another directory.");
			return EXIT_FAILURE;
		}
	} catch {
		status("Cannot open the selected Antigravity profile.");
		return EXIT_FAILURE;
	}
	const billingIssue = await nativeBillingIssue(profileDir);
	if (billingIssue) {
		status(billingIssue);
		return EXIT_FAILURE;
	}
	try {
		// Check only metadata. A missing or redirected file must not fall back to another sign-in.
		const credentials = await lstat(path.join(profileDir, "antigravity-oauth-token"));
		if (!credentials.isFile() || !credentials.size) throw new Error("Missing native sign-in.");
	} catch {
		status("Antigravity sign-in required for the selected profile. No retry was sent.");
		return EXIT_FAILURE;
	}
	const logs = path.join(profileDir, "log");
	let receiptsBefore: Set<string>;
	try {
		receiptsBefore = new Set(await nativeReceiptNames(logs));
	} catch {
		status("Cannot check Antigravity identity receipts in the selected profile.");
		return EXIT_FAILURE;
	}
	if (signal.aborted) return EXIT_INTERRUPTED;

	const { client, PROTOCOL_VERSION, RequestError, zSessionNotification } = acpRuntime.value;
	const args = [
		"acp",
		"--sandbox",
		"--disable-telemetry",
		"--gemini-dir",
		path.dirname(profileDir),
		"--app-data-dir",
		path.basename(profileDir),
		"--include-default-customizations=false",
	];
	const launchedAt = Date.now();
	const child = spawn(binary, args, {
		cwd,
		env: nativeEnv(),
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});
	if (child.pid !== undefined) adoptIntoPrimarySessionCpuBudget(child.pid);
	const root = child.pid === undefined ? null : processHandle(child.pid);
	// A failed spawn still closes its pipes and rejects the pending ACP request.
	child.on("error", () => {});
	const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
	let sessionId: string | undefined;
	let prompting = false;
	let canCloseSession = false;
	let stage = "initialize";
	let textChunks = 0;
	let nonTextUpdates = 0;
	let outOfPhaseUpdates = 0;
	let otherSessionUpdates = 0;
	let deniedPermissions = 0;
	let hasUsableText = false;
	const stripper = new NativeReplyControls();
	let partialSurrogate = "";
	const onUpdate = ({ sessionId: updateSession, update }: AcpSdk.SessionNotification, withinPrompt: boolean) => {
		if (!withinPrompt || !prompting) {
			if (updateSession === sessionId && update.sessionUpdate === "agent_message_chunk") outOfPhaseUpdates++;
			return;
		}
		if (updateSession !== sessionId) {
			otherSessionUpdates++;
			return;
		}
		if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
			nonTextUpdates++;
			return;
		}
		textChunks++;
		const head = partialSurrogate + stripper.push(update.content.text);
		// A JSON string can end between the two code units of a character.
		const last = head.charCodeAt(head.length - 1);
		const splitSurrogate = last >= 0xd800 && last <= 0xdbff;
		partialSurrogate = splitSurrogate ? head.slice(-1) : "";
		const chunk = sanitizeText(splitSurrogate ? head.slice(0, -1) : head);
		hasUsableText ||= /\S/.test(chunk);
		if (chunk) text(chunk);
	};
	const connection = client({ name: "veyyon" })
		.onRequest("session/request_permission", ({ params }) => {
			if (prompting && params.sessionId === sessionId) deniedPermissions++;
			const reject = params.options.find(option => option.kind === "reject_once");
			return {
				outcome:
					reject && !signal.aborted
						? { outcome: "selected", optionId: reject.optionId }
						: { outcome: "cancelled" },
			};
		})
		.connect(
			nativeAcpStream(
				Writable.toWeb(child.stdin),
				Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
				onUpdate,
				zSessionNotification,
			),
		);
	const agent = connection.agent;
	const interrupted = Promise.withResolvers<never>();
	let cancelTimer: NodeJS.Timeout | undefined;
	const cancel = () => {
		if (prompting && sessionId) {
			void agent.notify("session/cancel", { sessionId }).catch(() => undefined);
			cancelTimer = setTimeout(() => interrupted.reject(new Error("Cancelled")), 2_000);
		} else {
			interrupted.reject(new Error("Cancelled"));
		}
	};
	signal.addEventListener("abort", cancel, { once: true });
	const startupTimeout = Promise.withResolvers<never>();
	const startupTimer = setTimeout(() => startupTimeout.reject(new Error("Startup timed out")), 30_000);
	const startup = <T>(request: Promise<T>) => Promise.race([request, interrupted.promise, startupTimeout.promise]);
	try {
		const init = await startup(
			agent.request("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "veyyon", version: "1" },
			}),
		);
		if (init.protocolVersion !== PROTOCOL_VERSION || init.agentInfo?.name !== "Antigravity ACP Server") {
			status("The selected executable did not negotiate the Antigravity ACP protocol.");
			return EXIT_FAILURE;
		}
		canCloseSession = init.agentCapabilities?.sessionCapabilities?.close != null;
		status("Antigravity ACP · pinned profile Google sign-in · AI credit overages off");
		stage = "session/new";
		const session = await startup(agent.request("session/new", { cwd, mcpServers: [] }));
		sessionId = session.sessionId;
		const modelOption = session.configOptions?.find(option => option.id === "model");
		let selectedModel = modelOption?.type === "select" ? modelOption.currentValue : undefined;
		if (!signal.aborted) {
			const available =
				modelOption?.type === "select"
					? modelOption.options.flatMap(option =>
							"options" in option ? option.options.map(choice => choice.value) : [option.value],
						)
					: [];
			if (!available.includes(model)) {
				status(
					available.length
						? `Requested Antigravity model is unavailable. Available model IDs: ${sanitizeText(available.join(", "))}`
						: "Antigravity did not advertise any selectable model IDs.",
				);
				return EXIT_FAILURE;
			}
			if (selectedModel !== model) {
				stage = "session/set_config_option";
				const switched = await startup(
					agent.request("session/set_config_option", { sessionId, configId: "model", value: model }),
				);
				const confirmed = switched.configOptions.find(option => option.id === "model");
				if (confirmed?.type !== "select" || confirmed.currentValue !== model) {
					status("Antigravity did not confirm the requested model. No prompt was sent.");
					return EXIT_FAILURE;
				}
				selectedModel = confirmed.currentValue;
			}
		}
		stage = "account readback";
		if (
			child.pid === undefined ||
			!(await startup(confirmsPinnedAccount(logs, receiptsBefore, launchedAt, child.pid, profile.accountSha256)))
		) {
			status("Antigravity did not confirm the pinned account. No prompt was sent.");
			return EXIT_FAILURE;
		}
		status(
			`Antigravity session model: ${selectedModel === undefined ? "not reported" : sanitizeText(selectedModel)}`,
		);
		clearTimeout(startupTimer);
		if (signal.aborted) return EXIT_INTERRUPTED;
		onReady?.(selectedModel);
		if (signal.aborted) return EXIT_INTERRUPTED;
		stage = "session/prompt";
		prompting = true;
		const response = await Promise.race([
			agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }),
			interrupted.promise,
		]);
		prompting = false;
		if (signal.aborted || response.stopReason === "cancelled") {
			status("Antigravity turn cancelled.");
			return EXIT_INTERRUPTED;
		}
		switch (response.stopReason) {
			case "end_turn":
				break;
			case "refusal":
			case "max_tokens":
			case "max_turn_requests":
				status(`Antigravity stopped before completing the turn (${response.stopReason}). No retry was sent.`);
				return EXIT_FAILURE;
			default:
				// The ACP client can return stop values outside its declared type.
				status("Antigravity session/prompt failed (unknown stop category). No retry was sent.");
				return EXIT_FAILURE;
		}
		if (!hasUsableText) {
			status(
				`Antigravity session/prompt returned no usable text (stop=end_turn; text chunks=${textChunks}; ` +
					`non-text updates=${nonTextUpdates}; out-of-phase updates=${outOfPhaseUpdates}; ` +
					`other-session updates=${otherSessionUpdates}; denied permissions=${deniedPermissions}). No retry was sent.`,
			);
			return EXIT_FAILURE;
		}
		status("Antigravity turn completed.");
		return EXIT_OK;
	} catch (error) {
		if (signal.aborted) {
			status("Antigravity turn cancelled.");
			return EXIT_INTERRUPTED;
		}
		if (child.pid === undefined) status("Could not start the selected Antigravity executable.");
		else if (error instanceof RequestError && error.code === -32000) {
			status("Antigravity sign-in required for the selected profile. No retry was sent.");
		} else if (error instanceof InvalidNativeAcpFrame) {
			status(`Antigravity ${stage} failed (invalid ACP frame). No retry was sent.`);
		} else {
			const code =
				error instanceof RequestError && Number.isSafeInteger(error.code) ? ` (ACP code ${error.code})` : "";
			status(`Antigravity ${stage} failed${code}. No retry was sent.`);
		}
		return EXIT_FAILURE;
	} finally {
		clearTimeout(startupTimer);
		clearTimeout(cancelTimer);
		signal.removeEventListener("abort", cancel);
		if (canCloseSession && sessionId && !prompting) {
			await Promise.race([
				agent.request("session/close", { sessionId }).catch(() => undefined),
				delay(1_000, undefined, { ref: false }),
			]);
		}
		// If agy ignored cancellation, stop its owned tree before giving the root a chance
		// to exit on EOF and leave its helpers behind.
		const forced = signal.aborted && prompting;
		if (!forced) {
			connection.close();
			child.stdin.end();
		}
		if (forced || !(await Promise.race([closed.then(() => true), delay(1_000, false, { ref: false })]))) {
			try {
				if (root) root.killTree();
				else if (child.pid !== undefined) status("Could not confirm Antigravity helper cleanup.");
			} catch {
				status("Could not confirm Antigravity helper cleanup.");
			}
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			connection.close();
			child.stdin.destroy();
			child.stdout.destroy();
			if (!(await Promise.race([closed.then(() => true), delay(1_000, false, { ref: false })]))) {
				status("Could not confirm the Antigravity subprocess exited.");
			}
			child.unref();
		}
	}
}
