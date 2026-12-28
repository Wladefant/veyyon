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
}

function createControlledRpcChild(options?: { exited?: Promise<number>; onKill?: () => void }): ControlledChild {
	const exited = Promise.withResolvers<number>();
	let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			stdoutController = controller;
			controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: "ready" })}\n`));
		},
	});
	const handle: ControlledChild = {
		exited,
		killed: false,
		child: {
			stdout,
			stdin: {
				write() {},
				flush() {},
			},
			stderr: undefined,
			exited: options?.exited ?? exited.promise,
			peekStderr: () => "",
			kill: () => {
				handle.killed = true;
				try {
					stdoutController?.close();
				} catch {
					// stream may already be closed or cancelled
				}
				options?.onKill?.();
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
});
