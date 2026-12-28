import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RpcClient } from "@veyyon/coding-agent/modes/rpc/rpc-client";
import { type ChildProcess, ptree } from "@veyyon/utils";
import { hermeticSpawnEnv } from "./helpers/hermetic-spawn-env";

type TestStdin = "pipe" | "ignore" | Buffer | Uint8Array | null;

interface ControlledChild {
	child: ChildProcess<TestStdin>;
	exited: PromiseWithResolvers<number>;
	killed: boolean;
	emit: (frame: unknown) => void;
}

function createControlledRpcChild(options?: {
	exited?: Promise<number>;
	onKill?: (reason?: unknown, gracefulMs?: number) => void;
}): ControlledChild {
	const exited = Promise.withResolvers<number>();
	let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
	const enqueueFrame = (frame: unknown) => {
		stdoutController?.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
	};
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			stdoutController = controller;
			enqueueFrame({ type: "ready" });
		},
	});
	const handle: ControlledChild = {
		exited,
		killed: false,
		emit: enqueueFrame,
		child: {
			stdout,
			stdin: {
				write(chunk: string | Uint8Array) {
					const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
					for (const line of text.split("\n")) {
						if (!line.trim()) continue;
						const frame = JSON.parse(line) as { id?: string; type?: string; tools?: Array<{ name: string }> };
						if (frame.type === "set_host_tools" && frame.id) {
							enqueueFrame({
								type: "response",
								id: frame.id,
								command: "set_host_tools",
								success: true,
								data: { toolNames: (frame.tools ?? []).map(tool => tool.name) },
							});
						}
					}
				},
				flush() {},
			},
			stderr: undefined,
			exited: options?.exited ?? exited.promise,
			peekStderr: () => "",
			kill: (reason?: unknown, gracefulMs?: number) => {
				handle.killed = true;
				try {
					stdoutController?.close();
				} catch {
					// stream may already be closed or cancelled
				}
				options?.onKill?.(reason, gracefulMs);
			},
			[Symbol.dispose]() {},
		} as unknown as ChildProcess<TestStdin>,
	};
	return handle;
}

const MOCK_AGENT = path.join(import.meta.dir, "fixtures", "mock-rpc-agent.ts");

// See rpc-client.start.test.ts: the spawned CLI must not resolve the real
// ~/.veyyon (defaultProfile / legacy-layout conflict aborts startup first).
const spawnEnv = hermeticSpawnEnv({ VEYYON_PROFILE: "", VEYYON_NO_TITLE: "1" });
afterAll(() => spawnEnv.cleanup());

describe("RpcClient lifecycle (issue #4079 B)", () => {
	test("start() succeeds a second time after stop() on the same instance", async () => {
		using client = new RpcClient({
			cliPath: MOCK_AGENT,
		});

		// First lifecycle: start + stop.
		await client.start();
		client.stop();

		// Second start on the same instance must NOT reuse the aborted
		// controller from the previous stop(). Before the fix, this rejected
		// with "Agent process exited before ready" because the JSONL reader
		// short-circuited on the pre-aborted signal.
		await client.start();
		client.stop();
	}, 20000);

	test("start() may be retried after a failed start (child is cleaned up on failure)", async () => {
		using client = new RpcClient({
			cliPath: path.join(import.meta.dir, "..", "src", "cli.ts"),
			cwd: path.join(import.meta.dir, ".."),
			provider: "__missing_provider__",
			model: "claude-sonnet-4-5",
			env: spawnEnv.env as Record<string, string>,
		});

		await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);

		// Before the fix, #process stayed set after the failed spawn so the
		// second start() rejected with "Client already started". Post-fix,
		// state is cleared and the second attempt fails with the same
		// legitimate startup error.
		await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);
	}, 30000);
});

describe("RpcClient worker reaping on restart", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("start() after stop() waits for the previous child's exited promise before spawning a replacement", async () => {
		const children: ControlledChild[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const controlled = createControlledRpcChild();
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		using client = new RpcClient({ cliPath: MOCK_AGENT });
		await client.start();
		expect(children.length).toBe(1);

		client.stop();
		expect(children[0].killed).toBe(true);

		let restartSettled = false;
		const restart = client.start().then(() => {
			restartSettled = true;
		});

		await delay(25);
		expect(children.length).toBe(1);
		expect(restartSettled).toBe(false);

		children[0].exited.resolve(0);
		await restart;
		expect(children.length).toBe(2);
		expect(restartSettled).toBe(true);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("start() proceeds cleanly when the stopped child's exited promise is already resolved", async () => {
		const children: ControlledChild[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const controlled = createControlledRpcChild();
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		using client = new RpcClient({ cliPath: MOCK_AGENT });
		await client.start();
		children[0].exited.resolve(0);
		await children[0].exited.promise;
		client.stop();

		await client.start();
		expect(children.length).toBe(2);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("start() proceeds cleanly without unhandled rejections when the stopped child's exited promise rejects", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);

		try {
			const children: ControlledChild[] = [];
			vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
				if (children.length === 1) {
					const syncReject = Promise.withResolvers<number>();
					const controlled = createControlledRpcChild({
						exited: syncReject.promise,
						onKill: () => syncReject.reject(new Error("killed synchronously")),
					});
					children.push(controlled);
					return controlled.child as unknown as ChildProcess<In>;
				}
				const controlled = createControlledRpcChild();
				children.push(controlled);
				return controlled.child as unknown as ChildProcess<In>;
			});

			using client = new RpcClient({ cliPath: MOCK_AGENT });
			await client.start();
			client.stop();

			const firstRestart = client.start();
			await delay(20);
			expect(children.length).toBe(1);

			children[0].exited.reject(new Error("process killed by signal"));
			await firstRestart;
			expect(children.length).toBe(2);

			// Second stop triggers synchronous rejection during kill().
			client.stop();
			await client.start();
			expect(children.length).toBe(3);

			client.stop();
			children[2].exited.resolve(0);
			await delay(10);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("stop() while start() is awaiting reaping cancels the pending start without spawning", async () => {
		const children: ControlledChild[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const controlled = createControlledRpcChild();
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		using client = new RpcClient({ cliPath: MOCK_AGENT });
		await client.start();
		client.stop();

		const cancelledStart = client.start();
		await delay(15);
		expect(children.length).toBe(1);

		client.stop();
		children[0].exited.resolve(0);

		await expect(cancelledStart).rejects.toThrow(/stopped while starting/i);
		expect(children.length).toBe(1);

		// A subsequent start() after the cancelled restart succeeds cleanly.
		await client.start();
		expect(children.length).toBe(2);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("concurrent start() while reaping rejects the duplicate caller and lets the first proceed", async () => {
		const children: ControlledChild[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const controlled = createControlledRpcChild();
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		using client = new RpcClient({ cliPath: MOCK_AGENT });
		await client.start();
		client.stop();

		const firstStart = client.start();
		const duplicateStart = client.start();

		await expect(duplicateStart).rejects.toThrow("Client already started");
		expect(children.length).toBe(1);

		children[0].exited.resolve(0);
		await firstStart;
		expect(children.length).toBe(2);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("repeated stop() calls preserve in-flight reaping until the stopped worker exits", async () => {
		const children: ControlledChild[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const controlled = createControlledRpcChild();
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		using client = new RpcClient({ cliPath: MOCK_AGENT });
		await client.start();
		client.stop();
		client.stop();

		const restart = client.start();
		await delay(20);
		expect(children.length).toBe(1);

		children[0].exited.resolve(0);
		await restart;
		expect(children.length).toBe(2);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("reentrant start() from a host-tool abort listener during stop() awaits worker reaping", async () => {
		const children: ControlledChild[] = [];
		const timeline: string[] = [];
		vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
			const index = children.length;
			timeline.push(`spawn ${index}`);
			const controlled = createControlledRpcChild({
				onKill: () => {
					timeline.push(`kill ${index}`);
				},
			});
			children.push(controlled);
			return controlled.child as unknown as ChildProcess<In>;
		});

		const toolStarted = Promise.withResolvers<void>();
		let reentrantStart: Promise<void> | undefined;

		using client = new RpcClient({
			cliPath: MOCK_AGENT,
			customTools: [
				{
					name: "reentrant_restart_tool",
					label: "Reentrant Restart Tool",
					description: "Triggers a synchronous start() from its abort listener during stop().",
					parameters: { type: "object", properties: {} },
					execute(_params, context) {
						const done = Promise.withResolvers<string>();
						context.signal.addEventListener(
							"abort",
							() => {
								reentrantStart = client.start();
								done.resolve("aborted");
							},
							{ once: true },
						);
						toolStarted.resolve();
						return done.promise;
					},
				},
			],
		});

		await client.start();
		expect(timeline).toEqual(["spawn 0"]);

		children[0].emit({
			type: "host_tool_call",
			id: "call_1",
			toolCallId: "tc_1",
			toolName: "reentrant_restart_tool",
			arguments: {},
		});
		await toolStarted.promise;

		client.stop();
		expect(reentrantStart).toBeDefined();

		await delay(25);
		expect(children.length).toBe(1);
		expect(timeline).toEqual(["spawn 0", "kill 0"]);

		timeline.push("exit 0");
		children[0].exited.resolve(0);
		await reentrantStart;

		expect(children.length).toBe(2);
		expect(timeline).toEqual(["spawn 0", "kill 0", "exit 0", "spawn 1"]);

		client.stop();
		children[1].exited.resolve(0);
	});

	test("reaping releases restart on bounded timeout even when exited never settles and escalation throws", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);

		try {
			const children: ControlledChild[] = [];
			const firstChildKillGracefulMs: Array<number | undefined> = [];
			vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
				const index = children.length;
				const controlled = createControlledRpcChild(
					index === 0
						? {
								onKill: (_reason, gracefulMs) => {
									firstChildKillGracefulMs.push(gracefulMs);
									if (gracefulMs === -1) {
										throw new Error("escalation kill failed");
									}
								},
							}
						: undefined,
				);
				children.push(controlled);
				return controlled.child as unknown as ChildProcess<In>;
			});

			using client = new RpcClient({ cliPath: MOCK_AGENT, reapTimeoutMs: 30 });
			await client.start();
			expect(children.length).toBe(1);

			client.stop();
			expect(firstChildKillGracefulMs).toEqual([undefined]);

			// Worker 0 never resolves its exited promise, and escalation throws.
			const restart = client.start();
			expect(children.length).toBe(1);

			await restart;
			expect(children.length).toBe(2);
			expect(firstChildKillGracefulMs).toEqual([undefined, -1]);

			client.stop();
			children[1].exited.resolve(0);
			await delay(10);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	for (const [label, invalidTimeoutMs] of [
		["NaN", Number.NaN],
		["-1", -1],
		["0", 0],
		["Infinity", Number.POSITIVE_INFINITY],
		["2_147_483_648", 2_147_483_648],
	] as const) {
		test(`invalid reapTimeoutMs (${label}) falls back to default and waits for worker exit without early escalation`, async () => {
			const children: ControlledChild[] = [];
			const timeline: string[] = [];
			const firstChildKillGracefulMs: Array<number | undefined> = [];
			vi.spyOn(ptree, "spawn").mockImplementation(<In extends TestStdin>() => {
				const index = children.length;
				timeline.push(`spawn ${index}`);
				const controlled = createControlledRpcChild(
					index === 0
						? {
								onKill: (_reason, gracefulMs) => {
									firstChildKillGracefulMs.push(gracefulMs);
									timeline.push(gracefulMs === -1 ? `escalate ${index}` : `kill ${index}`);
								},
							}
						: undefined,
				);
				children.push(controlled);
				return controlled.child as unknown as ChildProcess<In>;
			});

			using client = new RpcClient({ cliPath: MOCK_AGENT, reapTimeoutMs: invalidTimeoutMs });
			await client.start();
			expect(children.length).toBe(1);

			client.stop();
			expect(firstChildKillGracefulMs).toEqual([undefined]);

			const restart = client.start();

			// Wait ~75ms before resolving exit: an unvalidated timeout would fire
			// immediately (~1ms) and escalate or respawn before the child exits.
			await delay(75);
			expect(children.length).toBe(1);
			expect(firstChildKillGracefulMs).toEqual([undefined]);
			expect(timeline).toEqual(["spawn 0", "kill 0"]);

			timeline.push("exit 0");
			children[0].exited.resolve(0);
			await restart;

			expect(children.length).toBe(2);
			expect(firstChildKillGracefulMs).toEqual([undefined]);
			expect(timeline).toEqual(["spawn 0", "kill 0", "exit 0", "spawn 1"]);

			client.stop();
			children[1].exited.resolve(0);
		});
	}
});
