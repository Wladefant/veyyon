/** A refused signal must not let stop or recovery claim a live process tree is gone. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Process } from "@veyyon/natives";
import * as nativeProcess from "@veyyon/utils/native-process";
import { getProcessStartIdentity } from "@veyyon/utils/process-liveness";
import { enterIsolatedConfigRoot, type IsolatedConfigRoot } from "../../../utils/test/helpers/isolated-config-root";
import { DaemonBroker } from "../../src/launch/broker";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerTokenPath, managedDaemonDir, managedDaemonMetaPath } from "../../src/launch/paths";
import type { DaemonSnapshot, DaemonSpec } from "../../src/launch/protocol";
import * as shellGuard from "../../src/tools/shell/bash-guard";
import { waitForBrokerEndpoint } from "../helpers/daemon-broker";

const realProcessHandle = nativeProcess.processHandle;
let processHandleSpy: Mock<typeof nativeProcess.processHandle> | undefined;

let isolatedConfigRoot: IsolatedConfigRoot | undefined;
const TEST_PARENT = path.join(os.tmpdir(), "veyyon-launch-termination-err");
let testRoot = "";

beforeAll(async () => {
	await fs.mkdir(TEST_PARENT, { recursive: true });
	testRoot = await fs.mkdtemp(path.join(TEST_PARENT, "run-"));
});

beforeEach(() => {
	isolatedConfigRoot = enterIsolatedConfigRoot("launch-term-err");
});

afterAll(async () => {
	await fs.rm(testRoot, { recursive: true, force: true });
});

const cleanupDirs: string[] = [];
const cleanupClients: DaemonBrokerClient[] = [];
const cleanupBrokers: { broker: DaemonBroker; run: Promise<void> }[] = [];

afterEach(async () => {
	while (cleanupClients.length > 0) cleanupClients.pop()?.close();
	processHandleSpy?.mockRestore();
	processHandleSpy = undefined;
	while (cleanupBrokers.length > 0) {
		const tracked = cleanupBrokers.pop();
		if (!tracked) continue;
		await tracked.broker.shutdown().catch(() => {});
		await tracked.run.catch(() => {});
	}
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
	isolatedConfigRoot?.restore();
	isolatedConfigRoot = undefined;
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(testRoot, prefix));
	cleanupDirs.push(dir);
	return dir;
}

async function startInProcessBroker(
	projectDir: string,
	runtimeDir: string,
): Promise<{ broker: DaemonBroker; client: DaemonBrokerClient }> {
	const token = `testtoken${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	await fs.writeFile(daemonBrokerTokenPath(runtimeDir), token, { encoding: "utf8", mode: 0o600 });
	const broker = new DaemonBroker(projectDir, runtimeDir, token, 10_000);
	const run = broker.run();
	cleanupBrokers.push({ broker, run });
	await Promise.race([waitForBrokerEndpoint(runtimeDir), run]);
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir });
	cleanupClients.push(client);
	return { broker, client };
}

function withSignalBehavior(handle: Process, killTree: Process["killTree"]): Process {
	return {
		pid: handle.pid,
		status: () => handle.status(),
		children: () => handle.children(),
		// Isolate the native handle path from the broker's separate group signal.
		groupId: () => null,
		killTree,
	} as Process;
}

it("checks the broker's own spec before starting or writing to a shell", async () => {
	const projectDir = await tempDir("shell-input-");
	const { client } = await startInProcessBroker(projectDir, await tempDir("runtime-shell-"));
	const windows = process.platform === "win32";
	const spec: DaemonSpec = {
		name: "shell",
		application: windows ? "cmd.exe" : "/bin/sh",
		args: windows ? ["/d", "/q"] : [],
		env: {},
		cwd: projectDir,
		pty: false,
		restart: "no",
		persist: false,
		detached: false,
	};
	const args = windows ? ["/d", "/c", "rd /s /q ./fixture"] : ["-c", "rm -rf ./fixture"];
	await expect(client.request({ op: "start", spec: { ...spec, args } })).rejects.toThrow(
		"Recursive shell deletion is blocked",
	);
	await client.request({ op: "start", spec });
	for (const data of ["r", "m -rf ./fixture", "\r", "\u001b[A"]) {
		await expect(client.request({ op: "send", name: spec.name, data })).rejects.toThrow("shell input");
	}
	await client.request({ op: "restart", name: spec.name });
	await expect(client.request({ op: "send", name: spec.name, data: "echo hello\n" })).rejects.toThrow("shell input");
	expect((await client.request({ op: "send", name: spec.name, signal: "SIGTERM" })).op).toBe("send");
}, 20_000);

it("allows a safe replacement after policy refuses a scheduled restart without a port", async () => {
	const cwd = await tempDir("restart-policy-");
	const { client } = await startInProcessBroker(cwd, await tempDir("runtime-policy-"));
	const spec: DaemonSpec = {
		name: "policy",
		application: process.execPath,
		args: ["-e", "process.exit(0)"],
		env: {},
		cwd,
		pty: false,
		restart: "always",
		persist: false,
		detached: false,
	};
	const guard = spyOn(shellGuard, "findRecursiveLaunchDeleteDenial")
		.mockReturnValueOnce(undefined)
		.mockReturnValue("restart denied by policy");
	try {
		await client.request({ op: "start", spec });
		const deadline = Date.now() + 10_000;
		for (;;) {
			const result = await client.request({ op: "describe", name: spec.name });
			if (result.op !== "describe") throw new Error("expected describe result");
			if (result.daemon.state === "failed") {
				expect(result.daemon.exitReason).toBe("restart denied by policy");
				expect(result.daemon.ownershipUncertain).toBeFalsy();
				break;
			}
			if (Date.now() >= deadline) throw new Error("restart was not refused");
			await sleep(50);
		}
	} finally {
		guard.mockRestore();
	}
	const replacement = await client.request({ op: "start", spec: { ...spec, restart: "no", args: ["-e", "void 0"] } });
	expect(replacement.op).toBe("start");
}, 20_000);

describe("daemon termination error resilience", () => {
	it("leaves a live tree unsettled when native signals are refused, then allows a later stop", async () => {
		const projectDir = await tempDir("project-stop-refuse-");
		const runtimeDir = await tempDir("runtime-stop-refuse-");
		const { client } = await startInProcessBroker(projectDir, runtimeDir);
		let refuseSignals = true;
		processHandleSpy = spyOn(nativeProcess, "processHandle").mockImplementation(pid => {
			const handle = realProcessHandle(pid);
			if (handle === null) throw new Error("expected a native handle for the daemon child");
			return withSignalBehavior(handle, signal => (refuseSignals ? 0 : handle.killTree(signal)));
		});

		const startRes = await client.request({
			op: "start",
			spec: {
				name: "refusal-victim",
				application: process.execPath,
				args: ["-e", "process.stdin.resume();"],
				env: {},
				cwd: projectDir,
				pty: false,
				restart: "no",
				persist: false,
				detached: false,
			},
		});
		if (startRes.op !== "start") throw new Error("expected start result");
		try {
			await expect(client.request({ op: "stop", name: "refusal-victim", timeoutMs: 100 })).rejects.toThrow(
				"left unsettled",
			);
			const held = await client.request({ op: "describe", name: "refusal-victim" });
			if (held.op !== "describe") throw new Error("expected describe result");
			expect(held.daemon.state).toBe("stopping");
			expect(held.daemon.pid).toBe(startRes.daemon.pid);
		} finally {
			refuseSignals = false;
		}
		const stopped = await client.request({ op: "stop", name: "refusal-victim", timeoutMs: 1_000 });
		if (stopped.op !== "stop") throw new Error("expected stop result");
		expect(stopped.daemon.state).toBe("exited");
		expect(stopped.daemon.terminatedBy).toBe("operator-stop");
	}, 20_000);

	it("keeps ownership uncertain and continues recovery when signalling a verified tree throws", async () => {
		const projectDir = await tempDir("project-recovery-refuse-");
		const runtimeDir = await tempDir("runtime-recovery-refuse-");
		const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume();"], {
			stdin: "pipe",
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			const processIdentity = getProcessStartIdentity(child.pid);
			if (processIdentity === null) throw new Error("expected a start identity for the fixture child");
			processHandleSpy = spyOn(nativeProcess, "processHandle").mockImplementation(pid => {
				const handle = realProcessHandle(pid);
				if (pid !== child.pid) return handle;
				if (handle === null) throw new Error("expected a native handle for the fixture child");
				return withSignalBehavior(handle, () => {
					throw new Error("fixture signal failure");
				});
			});
			for (const [name, pid] of [
				["a-refused-tree", child.pid],
				["b-absent-tree", 2_147_483_647],
			] as const) {
				const daemonDir = managedDaemonDir(runtimeDir, name);
				await fs.mkdir(daemonDir, { recursive: true });
				const spec: DaemonSpec = {
					name,
					application: process.execPath,
					args: [],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: false,
					detached: false,
				};
				const snapshot: DaemonSnapshot = {
					name,
					id: `seed-id-${name}`,
					state: "running",
					pid,
					createdAt: Date.now() - 5_000,
					startedAt: Date.now() - 4_000,
					restartCount: 0,
					outputBytes: 0,
					persist: false,
					detached: false,
				};
				await fs.writeFile(
					managedDaemonMetaPath(daemonDir),
					JSON.stringify({ daemon: snapshot, spec, processIdentity: pid === child.pid ? processIdentity : null }),
					"utf8",
				);
			}
			const { client } = await startInProcessBroker(projectDir, runtimeDir);
			for (const name of ["a-refused-tree", "b-absent-tree"]) {
				const described = await client.request({ op: "describe", name });
				if (described.op !== "describe") throw new Error("expected describe result");
				expect(described.daemon.state).toBe("failed");
				expect(described.daemon.ownershipUncertain).toBeTrue();
				expect(described.daemon.terminatedBy).toBe("broker-recovery");
			}
			expect(child.exitCode).toBeNull();
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 20_000);

	it.each(["absent", "reaped"] as const)(
		"keeps a recovered %s root uncertain and refuses replacement on an occupied port",
		async root => {
			const projectDir = await tempDir("project-recovery-port-");
			const runtimeDir = await tempDir("runtime-recovery-port-");
			const occupied = net.createServer();
			await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve));
			const child =
				root === "reaped"
					? Bun.spawn([process.execPath, "-e", "process.stdin.resume();"], {
							stdin: "pipe",
							stdout: "ignore",
							stderr: "ignore",
						})
					: undefined;
			try {
				const address = occupied.address();
				if (!address || typeof address === "string") throw new Error("expected an occupied TCP port");
				const name = "unknown-tree";
				const daemonDir = managedDaemonDir(runtimeDir, name);
				await fs.mkdir(daemonDir, { recursive: true });
				const spec: DaemonSpec = {
					name,
					application: process.execPath,
					args: ["-e", "process.stdin.resume();"],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "always",
					persist: true,
					detached: false,
					ready: { port: address.port, timeoutMs: 3_000 },
				};
				const replacementSpec: DaemonSpec = {
					...spec,
					args: ["-e", 'console.log("replacement running"); process.stdin.resume();'],
					restart: "no",
					ready: { log: "replacement running", timeoutMs: 3_000 },
				};
				const snapshot: DaemonSnapshot = {
					name,
					id: `seed-id-${name}`,
					state: "running",
					createdAt: Date.now() - 5_000,
					startedAt: Date.now() - 4_000,
					restartCount: 0,
					outputBytes: 0,
					persist: true,
					detached: false,
					pid: child?.pid ?? 2_147_483_647,
				};
				const processIdentity = child ? getProcessStartIdentity(child.pid) : undefined;
				if (child && !processIdentity) throw new Error("expected a start identity for the fixture child");
				await fs.writeFile(
					managedDaemonMetaPath(daemonDir),
					JSON.stringify({ daemon: snapshot, spec, processIdentity }),
					"utf8",
				);

				const { client } = await startInProcessBroker(projectDir, runtimeDir);
				const described = await client.request({ op: "describe", name });
				if (described.op !== "describe") throw new Error("expected describe result");
				expect(described.daemon.state).toBe("failed");
				expect(described.daemon.ownershipUncertain).toBeTrue();
				expect(described.daemon.restartCount).toBe(0);
				if (child) expect(realProcessHandle(child.pid)?.status()).not.toBe("running");
				await expect(client.request({ op: "start", spec: replacementSpec })).rejects.toThrow("is in use");
				await expect(client.request({ op: "restart", name })).rejects.toThrow("is in use");
				const stillUncertain = await client.request({ op: "describe", name });
				if (stillUncertain.op !== "describe") throw new Error("expected describe result");
				expect(stillUncertain.daemon.state).toBe("failed");
				expect(stillUncertain.daemon.ownershipUncertain).toBeTrue();
				expect(stillUncertain.daemon.restartCount).toBe(0);
				await new Promise<void>((resolve, reject) => occupied.close(error => (error ? reject(error) : resolve())));
				const replacement = await client.request({ op: "start", spec: replacementSpec });
				if (replacement.op !== "start") throw new Error("expected start result");
				if (replacement.daemon.state !== "ready") {
					throw new Error(
						`replacement did not become ready: ${replacement.daemon.exitReason ?? replacement.daemon.state}`,
					);
				}
				expect(replacement.daemon.ownershipUncertain).toBeUndefined();
				expect(replacement.daemon.restartCount).toBe(0);
			} finally {
				if (occupied.listening) await new Promise<void>(resolve => occupied.close(() => resolve()));
				if (child) {
					child.kill("SIGKILL");
					await child.exited;
				}
			}
		},
		20_000,
	);
});
