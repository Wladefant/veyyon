import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { processHandle } from "@veyyon/utils/native-process";
import { sanitizeText } from "@veyyon/utils/sanitize-text";
import { isRecord } from "@veyyon/utils/type-guards";
import { EXIT_FAILURE, EXIT_INTERRUPTED, EXIT_OK } from "./exit-codes";

// Keep the native sign-in and OS keyring available, not Veyyon's provider keys,
// proxy overrides, or anything that redirects agy to a different profile.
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

function nativeEnv(home: string): NodeJS.ProcessEnv {
	// Use one home for both the billing check and agy's native settings lookup.
	const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
	for (const [name, value] of Object.entries(process.env)) {
		if (NATIVE_ENV[name.toUpperCase()]) env[name] = value;
	}
	return env;
}

async function nativeBillingIssue(home: string): Promise<string | undefined> {
	// This is the documented CLI preferences file, not the OAuth store.
	let settings: unknown;
	try {
		const file = path.join(await realpath(home), ".gemini", "antigravity-cli", "settings.json");
		if (path.relative(file, await realpath(file))) return "Antigravity settings must not redirect to another file.";
		settings = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
	} catch (error) {
		// If there is no settings file, agy defaults to no overages and no API billing.
		if (isRecord(error) && error.code === "ENOENT") return;
		// Raw parse errors can contain fragments of a settings file.
		return "Cannot read Antigravity billing settings.";
	}
	if (!isRecord(settings)) return "Invalid Antigravity CLI settings.";
	if (settings.useG1Credits !== undefined && settings.useG1Credits !== false) {
		return "Turn Use AI Credits off in agy's /config before sending a prompt.";
	}
	if (
		(settings.modelProvider !== undefined && settings.modelProvider !== "") ||
		settings.gcp !== undefined ||
		(settings.auth !== undefined && (!isRecord(settings.auth) || settings.auth.type !== "oauth-personal"))
	) {
		return "Select a personal Google sign-in in agy. API and business billing are not supported.";
	}
}

export function isAntigravityExecutablePath(binary: string): boolean {
	const name = path.basename(binary);
	return path.isAbsolute(binary) && (process.platform === "win32" ? name.toLowerCase() === "agy.exe" : name === "agy");
}

interface AntigravityTurn {
	binary: string;
	cwd: string;
	prompt: string;
	model?: string;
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
	signal,
	text,
	status,
	onReady,
}: AntigravityTurn): Promise<number> {
	const home = homedir();
	const billingIssue = await nativeBillingIssue(home);
	if (billingIssue) {
		status(billingIssue);
		return EXIT_FAILURE;
	}
	if (signal.aborted) return EXIT_INTERRUPTED;

	const child = spawn(binary, ["acp", "--sandbox", "--disable-telemetry"], {
		cwd,
		env: nativeEnv(home),
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});
	const root = child.pid === undefined ? null : processHandle(child.pid);
	// A failed spawn still closes its pipes and rejects the pending ACP request.
	child.on("error", () => {});
	const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
	let sessionId: string | undefined;
	let prompting = false;
	let canCloseSession = false;
	let stage = "initialize";
	const connection = client({ name: "veyyon" })
		.onRequest("session/request_permission", ({ params }) => {
			const reject = params.options.find(option => option.kind === "reject_once");
			return {
				outcome:
					reject && !signal.aborted
						? { outcome: "selected", optionId: reject.optionId }
						: { outcome: "cancelled" },
			};
		})
		.onNotification("session/update", ({ params }) => {
			const update = params.update;
			if (
				prompting &&
				params.sessionId === sessionId &&
				update.sessionUpdate === "agent_message_chunk" &&
				update.content.type === "text"
			) {
				text(sanitizeText(update.content.text));
			}
		})
		.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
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
		status("Antigravity ACP · standalone Google sign-in · AI credit overages off");
		stage = "session/new";
		const session = await startup(agent.request("session/new", { cwd, mcpServers: [] }));
		sessionId = session.sessionId;
		const modelOption = session.configOptions?.find(option => option.id === "model");
		let selectedModel = modelOption?.type === "select" ? modelOption.currentValue : undefined;
		if (model && !signal.aborted) {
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
		if (response.stopReason !== "end_turn") {
			status(
				`Antigravity stopped before completing the turn (${sanitizeText(response.stopReason)}). No retry was sent.`,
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
			status("Antigravity sign-in required. Sign in through agy or agy acp --login, then run this command again.");
		} else {
			const code = error instanceof RequestError ? ` (ACP code ${error.code})` : "";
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
