import { afterEach, describe, expect, it, mock, spyOn, vi } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCKED_OUTPUT_RECORD } from "@veyyon/coding-agent/secrets/producer-output";
import { DEFAULT_MAX_BYTES } from "@veyyon/coding-agent/session/streaming-output";
import type { ToolSession } from "@veyyon/coding-agent/tools";
import { BashTool } from "@veyyon/coding-agent/tools/shell/bash";
import type { ClientBridge, ClientBridgeTerminalHandle } from "@veyyon/kernel/session/client-bridge";
import { logger } from "@veyyon/utils";
import { driveFakeTime, installFakeTime } from "../../utils/test/helpers/fake-time";
import { useIsolatedGlobalSettings } from "./helpers/isolated-global-settings";
import { makeToolSession } from "./helpers/tool-session";

// stub alone leaves it loading the developer's real ~/.veyyon agent.db.
useIsolatedGlobalSettings();

// `executeBash` initializes the GLOBAL Settings singleton itself, so a session
function makeSession(
	bridge: ClientBridge,
	options: { artifactThreshold?: number; artifactDirectory?: string } = {},
): ToolSession {
	return makeToolSession({
		cwd: "/tmp",
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: {
			get(key: string) {
				if (key === "tools.artifactSpillThreshold") return options.artifactThreshold;
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				if (key === "bashInterceptor.enabled") return false;

				if (key === "astEdit.enabled") return false;
				return undefined;
			},
			getBashInterceptorRules() {
				return [];
			},
			getShellConfig() {
				// Fixed bash shell keeps the wrap assertions cross-platform: the fix
				// must reuse the resolved shell (Git Bash on Windows, `$SHELL` on
				// POSIX) instead of collapsing to `cmd.exe` — that's the contract
				// this test defends.
				return { shell: "/bin/bash", args: ["-l", "-c"], env: {}, prefix: undefined };
			},
		},
		...(options.artifactDirectory
			? {
					allocateOutputArtifact: async (toolType: string) => ({
						id: `${toolType}-output`,
						path: join(options.artifactDirectory!, `${toolType}-output.txt`),
					}),
				}
			: {}),
		getClientBridge: () => bridge,
	});
}

afterEach(() => {
	mock.restore();
	vi.useRealTimers();
});

describe("BashTool ACP terminal routing", () => {
	it("routes through bridge, emits terminalId update, and releases the handle", async () => {
		const stubText = "hello from terminal\n";

		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-xyz",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};

		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const createSpy = spyOn(bridge, "createTerminal");
		const releaseSpy = spyOn(handle, "release");

		const updates: Array<{ details?: { terminalId?: string } }> = [];

		const tool = new BashTool(makeSession(bridge));
		const result = await tool.execute("call-1", { command: "echo hi" }, undefined, update => {
			updates.push(update as { details?: { terminalId?: string } });
		});

		// createTerminal must send the resolved bash shell + `-l -c <line>` so
		// spec-conformant ACP clients that spawn `command` directly (no implicit
		// shell) still get bash semantics — never `cmd.exe`, which would break
		// `$VAR`, `$(...)`, `source`, and POSIX quoting on Windows.
		expect(createSpy).toHaveBeenCalledTimes(1);
		const params = createSpy.mock.calls[0]![0];
		expect(params.command).toBe("/bin/bash");
		expect(params.args).toEqual(["-l", "-c", "{\necho hi\n\n} </dev/null"]);

		// The first onUpdate must carry the terminalId so the editor can embed it
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expect(updates[0]!.details?.terminalId).toBe("term-xyz");

		// The final result text must contain the stub output
		const text = result.content.find(c => c.type === "text");
		expect(text?.text).toContain("hello from terminal");
		expect(text?.text).not.toContain("[credential output withheld]");

		// The result details must carry terminalId for the ACP event mapper
		expect(result.details?.terminalId).toBe("term-xyz");

		// The handle must always be released
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("wraps shell metacharacters into args instead of packing them into command", async () => {
		// Regression for #4333: a bash line with `&&`, pipes, or spaces must not
		// be sent as raw `command` (spec-conformant ACP clients spawn command+args
		// directly and would ENOENT the whole line as argv[0]).
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-shell-wrap",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createSpy = spyOn(bridge, "createTerminal");

		const line = "git status && echo x | head";
		const tool = new BashTool(makeSession(bridge));
		await tool.execute("call-shell-wrap", { command: line });

		expect(createSpy).toHaveBeenCalledTimes(1);
		const params = createSpy.mock.calls[0]![0];
		expect(params.command).toBe("/bin/bash");
		expect(params.args).toEqual(["-l", "-c", `{\n${line}\n\n} </dev/null`]);
		// `args` must actually be present — the bug was omitting it entirely.
		expect(params.args).toBeDefined();
		expect(params.args?.length).toBeGreaterThan(0);
	});

	it("releases the client terminal when final output retrieval fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-output-failure",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => {
				throw new Error("client output unavailable");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-output-failure", { command: "echo hi" })).rejects.toThrow(
			/client output unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("releases the client terminal when waiting for exit fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-exit-failure",
			waitForExit: async () => {
				throw new Error("client wait unavailable");
			},
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-exit-failure", { command: "echo hi" })).rejects.toThrow(
			/client wait unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("kills and releases the client terminal when the command times out", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const killSpy = spyOn(handle, "kill");
		const releaseSpy = spyOn(handle, "release");

		installFakeTime();

		const tool = new BashTool(makeSession(bridge));

		const failure = await driveFakeTime(tool.execute("call-timeout", { command: "sleep 60", timeout: 1 })).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/Command timed out after 1 seconds/);
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});
	// ACP's cumulative snapshots can split an inventory assignment across previews.
	// This covers previews, final reads, and spill data; output absent from terminal snapshots remains untested.
	it("withholds inventory values from cumulative previews, final output, and spilled artifacts", async () => {
		const inventory = "ALPHA=classified-alpha\nBETA=classified-beta\nGAMMA=classified-gamma\n";
		const benignPrefix = "ordinary inventory row\n".repeat(4_000);
		const rows = benignPrefix + inventory.repeat(100);
		const snapshots = ["ALPHA=classified-", "ALPHA=classified-alpha\nBETA=classified-beta\n", rows];
		let finalRead = false;
		let snapshotIndex = 0;
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-inventory",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({
				output: finalRead ? rows : snapshots[Math.min(snapshotIndex++, snapshots.length - 1)]!,
				truncated: false,
			}),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const artifactDirectory = await mkdtemp(join(tmpdir(), "bash-acp-inventory-"));
		try {
			const tool = new BashTool(makeSession(bridge, { artifactThreshold: 1, artifactDirectory }));
			const updates: string[] = [];
			const running = tool.execute(
				"call-inventory",
				{ command: "printf '%s\\n' 'ALPHA=classified-alpha' 'BETA=classified-beta' 'GAMMA=classified-gamma'" },
				undefined,
				update => updates.push(update.content.map(item => (item.type === "text" ? item.text : "")).join("")),
			);
			installFakeTime();
			setTimeout(() => {
				finalRead = true;
				pendingExit.resolve({ exitCode: 0, signal: null });
			}, 600);
			const result = await driveFakeTime(running);
			expect(updates.length).toBeGreaterThan(0);
			expect(updates.slice(0, 2)).toEqual(["", ""]);
			const text = result.content.find(item => item.type === "text")?.text ?? "";
			expect(text).toContain("ordinary inventory row");
			expect(text).toContain("artifact://bash-original-output");
			const files = await readdir(artifactDirectory);
			expect(files.length).toBeGreaterThan(0);
			for (const file of files) {
				const artifact = await readFile(join(artifactDirectory, file), "utf8");
				expect(artifact).toContain("[credential output withheld]");
				expect(artifact).not.toContain("ALPHA=classified-alpha");
				expect(artifact).not.toContain("BETA=classified-beta");
				expect(artifact).not.toContain("GAMMA=classified-gamma");
			}
			expect(text).toContain("[credential output withheld]");
			for (const output of [...updates, text]) {
				expect(output).not.toContain("ALPHA=classified-alpha");
				expect(output).not.toContain("BETA=classified-beta");
				expect(output).not.toContain("GAMMA=classified-gamma");
			}
		} finally {
			await rm(artifactDirectory, { recursive: true, force: true });
		}
	});

	it("withholds inventory values from the timeout final-read branch", async () => {
		const inventory =
			"ordinary inventory row\nALPHA=classified-alpha\nBETA=classified-beta\nGAMMA=classified-gamma\n";
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout-inventory",
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => ({ output: inventory, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		installFakeTime();
		const tool = new BashTool(makeSession(bridge));
		const failure = await driveFakeTime(
			tool.execute("call-timeout-inventory", {
				command: "printf '%s\\n' 'ALPHA=classified-alpha' 'BETA=classified-beta' 'GAMMA=classified-gamma'",
				timeout: 1,
			}),
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("ordinary inventory row");
		expect((failure as Error).message).toContain("[credential output withheld]");
		expect((failure as Error).message).not.toContain("ALPHA=classified-alpha");
		expect((failure as Error).message).not.toContain("BETA=classified-beta");
		expect((failure as Error).message).not.toContain("GAMMA=classified-gamma");
	});

	// ACP truncates a terminal buffer from the beginning at any character boundary, so a
	// truncated snapshot can lose the assignment name, table header or earlier rows that make
	// what remains an inventory. Both cases below keep that classifying part in the lost prefix.
	// Gap: a client that reports `truncated: false` for a cut buffer is outside this contract.
	const inventoryValues = ["classified-alpha", "classified-beta", "classified-gamma", "classified-delta"];
	const rollingSnapshot = (stream: string) => ({
		output: stream.slice(-DEFAULT_MAX_BYTES),
		truncated: stream.length > DEFAULT_MAX_BYTES,
	});
	const fillTo = (text: string, length: number) => {
		const rows = "ordinary output row\n".repeat(Math.ceil(length / 20));
		return `${text}${rows.slice(0, length - text.length - 1)}\n`;
	};
	// Trigger A: the first snapshot starts inside ALPHA's value; `ALPHA=` was cut away.
	const midValueStream = `ALPHA=${fillTo(
		"classified-alpha\nBETA=classified-beta\nGAMMA=classified-gamma\nDELTA=classified-delta\n",
		DEFAULT_MAX_BYTES,
	)}`;
	// Trigger B: a preview already withheld the whole inventory; later output evicts ALPHA.
	const withheldInventory = "ALPHA=classified-alpha\nBETA=classified-beta\nGAMMA=classified-gamma\n";
	const evictedStream = `ALPHA=classified-alpha\n${fillTo("BETA=classified-beta\nGAMMA=classified-gamma\n", DEFAULT_MAX_BYTES)}`;
	const truncatedCases = [
		{ name: "first snapshot starts mid-value", previews: [midValueStream], final: midValueStream, exitCode: 0 },
		{
			name: "buffer evicts the first row of a withheld inventory",
			previews: [withheldInventory, evictedStream],
			final: evictedStream,
			exitCode: 1,
		},
	];

	it.each(truncatedCases)("withholds a truncated snapshot whose classifying prefix was cut: $name", async testCase => {
		expect(rollingSnapshot(testCase.final).truncated).toBe(true);
		let finalRead = false;
		let previewIndex = 0;
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-truncated-inventory",
			waitForExit: async () => pendingExit.promise,
			// The command exits once every staged preview has been read, so each one is polled
			// regardless of how much fake time the setup before the poll loop consumed.
			currentOutput: async () => {
				if (finalRead) return rollingSnapshot(testCase.final);
				const preview = testCase.previews[previewIndex++]!;
				if (previewIndex === testCase.previews.length) {
					finalRead = true;
					pendingExit.resolve({ exitCode: testCase.exitCode, signal: null });
				}
				return rollingSnapshot(preview);
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const artifactDirectory = await mkdtemp(join(tmpdir(), "bash-acp-truncated-"));
		try {
			const tool = new BashTool(makeSession(bridge, { artifactThreshold: 1, artifactDirectory }));
			const updates: string[] = [];
			const running = tool.execute("call-truncated-inventory", { command: "env" }, undefined, update =>
				updates.push(update.content.map(item => (item.type === "text" ? item.text : "")).join("")),
			);
			installFakeTime();
			const outcome = await driveFakeTime(running).then(
				result => result.content.find(item => item.type === "text")?.text ?? "",
				(error: unknown) => (error as Error).message,
			);
			// The terminalId update plus one update per staged preview: the truncated one was published.
			expect(previewIndex).toBe(testCase.previews.length);
			expect(updates.length).toBeGreaterThanOrEqual(testCase.previews.length + 1);
			expect(outcome).toContain(BLOCKED_OUTPUT_RECORD);
			const artifacts = await Promise.all(
				(await readdir(artifactDirectory)).map(file => readFile(join(artifactDirectory, file), "utf8")),
			);
			for (const output of [...updates, outcome, ...artifacts]) {
				for (const value of inventoryValues) expect(output).not.toContain(value);
			}
		} finally {
			await rm(artifactDirectory, { recursive: true, force: true });
		}
	});

	it("withholds a truncated mid-value snapshot from the timeout error", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-truncated-timeout",
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => rollingSnapshot(midValueStream),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		installFakeTime();
		const tool = new BashTool(makeSession(bridge));
		const failure = await driveFakeTime(tool.execute("call-truncated-timeout", { command: "env", timeout: 1 })).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain(BLOCKED_OUTPUT_RECORD);
		for (const value of inventoryValues) expect((failure as Error).message).not.toContain(value);
	});

	// The command deadline and the poll tick used to be `Bun.sleep` promises raced against the exit:
	// a command that finished first left both armed, the deadline for the rest of its timeout, holding
	// the event loop open long after the result was returned.
	it("leaves no timer armed once the client terminal reports the exit", async () => {
		const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		let kills = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-fast-exit",
			waitForExit: async () => exit.promise,
			currentOutput: async () => ({ output: "done\n", truncated: false }),
			kill: async () => {
				kills++;
			},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		installFakeTime();

		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("call-fast-exit", { command: "echo done", timeout: 60 });
		// Two poll ticks pass before the exit lands, so the poll timer has been re-armed in between.
		setTimeout(() => exit.resolve({ exitCode: 0, signal: null }), 600);
		const result = await driveFakeTime(running);

		expect(result.content.find(c => c.type === "text")?.text).toContain("done");
		expect(kills).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	// WHY: the original poll race included the deadline only outside the
	// terminal/output await, so a permanently pending client output RPC could
	// hide the expiry. The early observer prevents an old source test hang.
	it("enforces a command timeout while an ACP terminal/output poll is pending", async () => {
		const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const outputStarted = Promise.withResolvers<void>();
		const outputStuck = Promise.withResolvers<{ output: string; truncated: boolean }>();
		let kills = 0;
		let releases = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "output-poll-stalled",
			waitForExit: () => exit.promise,
			currentOutput: () => {
				outputStarted.resolve();
				return outputStuck.promise;
			},
			kill: async () => {
				kills++;
			},
			release: async () => {
				releases++;
			},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		installFakeTime();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("poll-stalled", { command: "echo never", timeout: 1 });
		const outcome = running.then(
			() => ({ kind: "success" as const }),
			(error: unknown) => ({ kind: "failure" as const, error }),
		);
		const observer = Promise.withResolvers<{ kind: "no-settlement" }>();
		// Allow the bounded 250ms post-kill output grace after the 1000ms
		// command deadline, but never let a stuck poll wait indefinitely.
		const observerTimer = setTimeout(() => observer.resolve({ kind: "no-settlement" }), 1_600);
		try {
			const observed = await driveFakeTime(Promise.race([outcome, observer.promise]));
			expect(observed.kind).toBe("failure");
			if (observed.kind !== "failure") throw new Error("The polling output call ignored its command deadline");
			expect(observed.error).toBeInstanceOf(Error);
			expect((observed.error as Error).message).toContain("Command timed out after 1 seconds");
			expect(kills).toBe(1);
			expect(releases).toBe(1);
		} finally {
			clearTimeout(observerTimer);
			exit.resolve({ exitCode: null, signal: "TERM" });
			outputStuck.resolve({ output: "", truncated: false });
		}
	}, 12_000);

	it("cancels a BashTool call whose final ACP terminal output never resolves", async () => {
		const entered = Promise.withResolvers<void>();
		const pendingOutput = Promise.withResolvers<{ output: string; truncated: boolean }>();
		let releases = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "final-read-stalled",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: () => {
				entered.resolve();
				return pendingOutput.promise;
			},
			kill: async () => {},
			release: async () => {
				releases++;
			},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("final-read-stalled", { command: "echo done" }, controller.signal);
		void running.catch(() => undefined);
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(() => timeout.reject(new Error("Final output read did not start")), 3_000);
		try {
			await Promise.race([entered.promise, timeout.promise]);
			controller.abort();
			const finished = Promise.withResolvers<never>();
			const waiter = setTimeout(
				() => finished.reject(new Error("Cancelled final output read did not settle")),
				3_000,
			);
			try {
				await expect(Promise.race([running, finished.promise])).rejects.toThrow("Command aborted");
			} finally {
				clearTimeout(waiter);
			}
			expect(releases).toBe(1);
		} finally {
			clearTimeout(timer);
			controller.abort();
			pendingOutput.resolve({ output: "late output must not become success", truncated: false });
		}
	}, 9_000);

	it("keeps the finite command deadline while reading final ACP terminal output", async () => {
		const pendingOutput = Promise.withResolvers<{ output: string; truncated: boolean }>();
		const observer = Promise.withResolvers<{ kind: "no-settlement" }>();
		let observerTimer: NodeJS.Timeout | undefined;
		let releases = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "final-read-deadline",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: () => {
				// The timeout path allows 250ms for best-effort final output.
				observerTimer ??= setTimeout(() => observer.resolve({ kind: "no-settlement" }), 1_200);
				return pendingOutput.promise;
			},
			kill: async () => {},
			release: async () => {
				releases++;
			},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		installFakeTime();
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("final-read-deadline", { command: "echo done", timeout: 1 });
		const outcome = running.then(
			() => ({ kind: "success" as const }),
			(error: unknown) => ({ kind: "failure" as const, error }),
		);
		try {
			const observed = await driveFakeTime(Promise.race([outcome, observer.promise]));
			expect(observed.kind).toBe("failure");
			if (observed.kind !== "failure") throw new Error("Final output ignored its command deadline");
			expect(observed.error).toBeInstanceOf(Error);
			expect((observed.error as Error).message).toContain("Command timed out after 1 seconds");
			expect(releases).toBe(1);
		} finally {
			clearTimeout(observerTimer);
			pendingOutput.resolve({ output: "", truncated: false });
		}
	}, 12_000);

	it("does not hang a completed command on an unresponsive ACP terminal release RPC", async () => {
		const pendingRelease = Promise.withResolvers<void>();
		let releaseCalls = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "release-stalled",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: async () => ({ output: "completed\n", truncated: false }),
			kill: async () => {},
			release: () => {
				releaseCalls++;
				return pendingRelease.promise;
			},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const tool = new BashTool(makeSession(bridge));
		const finished = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => finished.reject(new Error("Completed command stalled in terminal release")),
			3_000,
		);
		try {
			const result = await Promise.race([
				tool.execute("release-stalled", { command: "echo completed", timeout: 0 }),
				finished.promise,
			]);
			expect(result.content.find(item => item.type === "text")?.text).toContain("completed");
			expect(releaseCalls).toBe(1);
		} finally {
			clearTimeout(timer);
			pendingRelease.resolve();
		}
	}, 9_000);

	// WHY: the ACP terminal/create RPC itself may never return. Aborting a
	// BashTool call must not wait for a handle before settling, and a handle
	// returned after abort must be killed/released without tool execution.
	async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
		const deadline = Promise.withResolvers<never>();
		const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${label}`)), 3_500);
		try {
			return await Promise.race([operation, deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	it("refuses a pre-aborted ACP terminal request before sending terminal/create", async () => {
		let creates = 0;
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => {
				creates++;
				throw new Error("The client must not be contacted after abort");
			},
		};
		const controller = new AbortController();
		controller.abort();
		const tool = new BashTool(makeSession(bridge));
		await expect(
			bounded(tool.execute("pre-abort-terminal", { command: "echo never" }, controller.signal), "pre-aborted tool"),
		).rejects.toThrow("Command aborted");
		expect(creates).toBe(0);
	}, 8_000);

	it("settles cancellation during a deferred ACP terminal/create and cleans a late returned handle", async () => {
		const creationEntered = Promise.withResolvers<void>();
		const provideHandle = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const lateCleanupDone = Promise.withResolvers<void>();
		let killCalls = 0;
		let releaseCalls = 0;
		let waitCalls = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "deferred-ACP-terminal",
			waitForExit: async () => {
				waitCalls++;
				return { exitCode: 0 };
			},
			currentOutput: async () => ({ output: "must not be delivered", truncated: false }),
			kill: async () => {
				killCalls++;
			},
			release: async () => {
				releaseCalls++;
				lateCleanupDone.resolve();
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				creationEntered.resolve();
				return provideHandle.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("deferred-terminal", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(creationEntered.promise, "deferred terminal/create entry");
			controller.abort();
			await expect(bounded(running, "cancelled BashTool result")).rejects.toThrow("Command aborted");
		} finally {
			controller.abort();
			provideHandle.resolve(handle);
		}
		await bounded(lateCleanupDone.promise, "late terminal cleanup");
		expect(killCalls).toBe(1);
		expect(releaseCalls).toBe(1);
		expect(waitCalls).toBe(0);
	}, 12_000);

	it("applies the command deadline to the ACP terminal/create phase and disposes a late handle", async () => {
		const creationEntered = Promise.withResolvers<void>();
		const provideHandle = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const lateCleanupDone = Promise.withResolvers<void>();
		let killed = 0;
		let released = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "deadline-ACP-terminal",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {
				killed++;
			},
			release: async () => {
				released++;
				lateCleanupDone.resolve();
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				creationEntered.resolve();
				return provideHandle.promise;
			},
		};
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("deadline-terminal", { command: "echo never", timeout: 1 });
		void running.catch(() => undefined);
		try {
			await bounded(creationEntered.promise, "deadline terminal/create entry");
			await expect(bounded(running, "terminal/create command deadline")).rejects.toThrow(
				"Command timed out after 1 seconds",
			);
		} finally {
			provideHandle.resolve(handle);
		}
		await bounded(lateCleanupDone.promise, "deadline terminal cleanup");
		expect(killed).toBe(1);
		expect(released).toBe(1);
	}, 12_000);

	// A successful terminal/create uses part of the SAME configured deadline.
	// Without subtracting its elapsed time, this fake-time test would finish
	// near 1600ms instead of the original 1000ms budget.
	it("shares one deadline between successful terminal creation and pending execution", async () => {
		const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		let killed = 0;
		let released = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "combined-budget",
			waitForExit: async () => exit.promise,
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {
				killed++;
			},
			release: async () => {
				released++;
			},
		};
		let createStartedAt = 0;
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => {
				createStartedAt = Date.now();
				const ready = Promise.withResolvers<ClientBridgeTerminalHandle>();
				setTimeout(() => ready.resolve(handle), 600);
				return ready.promise;
			},
		};
		installFakeTime();
		// Fake time advances setTimeout/Date. The production clock stays
		// monotonic; this narrowly makes it advance in lockstep for the test.
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		const tool = new BashTool(makeSession(bridge));
		const failure = await driveFakeTime(tool.execute("combined-budget", { command: "echo never", timeout: 1 })).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("Command timed out after 1 seconds");
		expect(Date.now() - createStartedAt).toBeGreaterThanOrEqual(1_000);
		expect(Date.now() - createStartedAt).toBeLessThan(1_150);
		expect(killed).toBe(1);
		expect(released).toBe(1);
		exit.resolve({ exitCode: null, signal: "TERM" });
	}, 12_000);

	it("settles a cancelled tool even when terminal/create never resolves", async () => {
		const entered = Promise.withResolvers<void>();
		const unavailable = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				entered.resolve();
				return unavailable.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("no-create-response", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(entered.promise, "unresponsive client terminal/create");
			controller.abort();
			await expect(bounded(running, "unresponsive client cancellation")).rejects.toThrow("Command aborted");
		} finally {
			controller.abort();
		}
	}, 8_000);

	it("cleans exactly one handle when abort races a successful terminal/create handoff", async () => {
		const controller = new AbortController();
		const released = Promise.withResolvers<void>();
		let kills = 0;
		let releases = 0;
		let waits = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "handoff-race",
			waitForExit: async () => {
				waits++;
				return { exitCode: 0 };
			},
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {
				kills++;
			},
			release: async () => {
				releases++;
				released.resolve();
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => {
				queueMicrotask(() => controller.abort());
				return handle;
			},
		};
		const tool = new BashTool(makeSession(bridge));
		await expect(
			bounded(tool.execute("handoff-race", { command: "echo never" }, controller.signal), "handoff abort"),
		).rejects.toThrow("Command aborted");
		await bounded(released.promise, "handoff abort terminal cleanup");
		expect(kills).toBe(1);
		expect(releases).toBe(1);
		expect(waits).toBe(0);
	}, 8_000);

	it("releases a terminal returned after abort even if its kill RPC refuses", async () => {
		const entered = Promise.withResolvers<void>();
		const provide = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const released = Promise.withResolvers<void>();
		let releases = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "kill-error",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {
				throw new Error("synthetic editor kill refusal");
			},
			release: async () => {
				releases++;
				released.resolve();
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				entered.resolve();
				return provide.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("kill-error", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(entered.promise, "kill-error terminal create");
			controller.abort();
			await expect(bounded(running, "kill-error cancellation")).rejects.toThrow("Command aborted");
		} finally {
			provide.resolve(handle);
		}
		await bounded(released.promise, "release despite rejected kill");
		expect(releases).toBe(1);
	}, 8_000);

	// WHY: a cancelled tool must not leave detached cleanup stuck forever when
	// an editor returns a late terminal handle but never answers release.
	// The warning reports local uncertainty, not verified remote termination.
	it("bounds late terminal release when the editor never acknowledges it", async () => {
		const entered = Promise.withResolvers<void>();
		const provideHandle = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const releaseEntered = Promise.withResolvers<void>();
		const neverReleased = Promise.withResolvers<void>();
		const warned = Promise.withResolvers<void>();
		let kills = 0;
		let releases = 0;
		let waits = 0;
		const warning = spyOn(logger, "warn").mockImplementation(message => {
			if (message === "ACP late terminal release unconfirmed after command cancellation") warned.resolve();
		});
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "late-release-unresponsive",
			waitForExit: async () => {
				waits++;
				return { exitCode: 0 };
			},
			currentOutput: async () => ({ output: "should never be delivered", truncated: false }),
			kill: async () => {
				kills++;
			},
			release: () => {
				releases++;
				releaseEntered.resolve();
				return neverReleased.promise;
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				entered.resolve();
				return provideHandle.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("unresponsive-release", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(entered.promise, "late terminal creation entry");
			controller.abort();
			await expect(bounded(running, "caller cancellation before release")).rejects.toThrow("Command aborted");
		} finally {
			controller.abort();
			provideHandle.resolve(handle);
		}
		await bounded(releaseEntered.promise, "late release RPC entered");
		await bounded(warned.promise, "bounded release-unconfirmed disposition");
		expect(kills).toBe(1);
		expect(releases).toBe(1);
		expect(waits).toBe(0);
		expect(
			warning.mock.calls.filter(
				([message]) => message === "ACP late terminal release unconfirmed after command cancellation",
			),
		).toHaveLength(1);
	}, 12_000);

	it("attempts terminal release after a bounded wait for a hung late kill", async () => {
		const entered = Promise.withResolvers<void>();
		const provide = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const released = Promise.withResolvers<void>();
		const neverKilled = Promise.withResolvers<void>();
		let releases = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "kill-unresponsive",
			waitForExit: async () => ({ exitCode: 0 }),
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: () => neverKilled.promise,
			release: async () => {
				releases++;
				released.resolve();
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				entered.resolve();
				return provide.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("kill-unresponsive", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(entered.promise, "unresponsive-kill terminal creation");
			controller.abort();
			await expect(bounded(running, "unresponsive-kill cancellation")).rejects.toThrow("Command aborted");
		} finally {
			provide.resolve(handle);
		}
		await bounded(released.promise, "bounded late kill then release");
		expect(releases).toBe(1);
	}, 8_000);

	it("observes a late rejected terminal/create after the cancelled BashTool has settled", async () => {
		const entered = Promise.withResolvers<void>();
		const provide = Promise.withResolvers<ClientBridgeTerminalHandle>();
		let createCalls = 0;
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				createCalls++;
				entered.resolve();
				return provide.promise;
			},
		};
		const controller = new AbortController();
		const tool = new BashTool(makeSession(bridge));
		const running = tool.execute("late-create-rejection", { command: "echo never" }, controller.signal);
		void running.catch(() => undefined);
		try {
			await bounded(entered.promise, "late rejected terminal/create start");
			controller.abort();
			await expect(bounded(running, "caller settlement before late rejection")).rejects.toThrow("Command aborted");
		} finally {
			controller.abort();
			provide.reject(new Error("synthetic client create failed after cancellation"));
		}
		// The test runner treats an unobserved rejection as a failure. Give the
		// abandoned RPC a real event loop turn to reject after local settlement.
		const settled = Promise.withResolvers<void>();
		setImmediate(settled.resolve);
		await bounded(settled.promise, "late create rejection observation");
		expect(createCalls).toBe(1);
	}, 8_000);

	// WHY: timer callbacks are scheduled work, not the authority for a
	// command's original monotonic deadline. A terminal/create reply can
	// settle after the original budget without the timer callback running yet.
	// The real BashTool must not start execution with a new positive 1ms budget.
	// The controlled clock and fake client do not prove installed editor cleanup.
	it("does not execute a terminal whose successful creation crosses the original deadline", async () => {
		let monotonicMs = 0;
		// Advance the monotonic clock only when the fake client creates its
		// handle; leave the actual timer unadvanced to exercise the race.
		vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
		let waitCalls = 0;
		let outputCalls = 0;
		let kills = 0;
		let releases = 0;
		let creates = 0;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "created-after-deadline",
			waitForExit: async () => {
				waitCalls++;
				return { exitCode: 0, signal: null };
			},
			currentOutput: async () => {
				outputCalls++;
				return { output: "should never reach model", truncated: false };
			},
			kill: async () => {
				kills++;
			},
			release: async () => {
				releases++;
			},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => {
				creates++;
				monotonicMs = 1_001;
				return handle;
			},
		};
		const tool = new BashTool(makeSession(bridge));
		await expect(
			tool.execute("late-successful-create", { command: "echo should-not-run", timeout: 1 }),
		).rejects.toThrow("Command timed out after 1 seconds");
		expect(creates).toBe(1);
		expect(waitCalls).toBe(0);
		expect(outputCalls).toBe(0);
		expect(kills).toBe(1);
		expect(releases).toBe(1);
	}, 12_000);
});
