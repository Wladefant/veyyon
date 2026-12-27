import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@veyyon/natives";
import { enterIsolatedConfigRoot, type IsolatedConfigRoot } from "../../../utils/test/helpers/isolated-config-root";
import { DaemonBroker } from "../../src/launch/broker";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, daemonBrokerTokenPath, managedDaemonMetaPath } from "../../src/launch/paths";
import { parseDaemonRetiringNotice } from "../../src/launch/protocol";
import { waitForBrokerEndpoint } from "../helpers/daemon-broker";

let isolatedConfigRoot: IsolatedConfigRoot | undefined;
const TEST_PARENT = path.join(os.tmpdir(), "veyyon-launch-rename-retry");
let testRoot = "";
const realRename = fs.rename.bind(fs);
let renameInterceptor: ((source: string, target: string) => Promise<void> | undefined) | undefined;
let renameSpy: { mockRestore(): void } | undefined;

beforeAll(async () => {
	await fs.mkdir(TEST_PARENT, { recursive: true });
	testRoot = await fs.mkdtemp(path.join(TEST_PARENT, "run-"));
	renameSpy = spyOn(fs, "rename").mockImplementation(async (source, target) => {
		if (renameInterceptor) {
			const handled = renameInterceptor(String(source), String(target));
			if (handled) return handled;
		}
		return realRename(source, target);
	});
});
let patchedChildren = false;

beforeEach(() => {
	const proto: object = Process.prototype;
	if (!("children" in proto) || typeof Reflect.get(proto, "children") !== "function") {
		Reflect.set(proto, "children", () => []);
		patchedChildren = true;
	}
	isolatedConfigRoot = enterIsolatedConfigRoot("launch-rename-retry");
});

afterAll(async () => {
	renameSpy?.mockRestore();
	renameSpy = undefined;
	await fs.rm(testRoot, { recursive: true, force: true });
});

const cleanupDirs: string[] = [];
const cleanupClients: DaemonBrokerClient[] = [];
const cleanupBrokers: { broker: DaemonBroker; run: Promise<void> }[] = [];

afterEach(async () => {
	while (cleanupClients.length > 0) cleanupClients.pop()?.close();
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
	if (patchedChildren) {
		Reflect.deleteProperty(Process.prototype, "children");
		patchedChildren = false;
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

function waitForRetiringNotice(socket: net.Socket): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	let buffer = "";
	const onData = (chunk: string | Buffer): void => {
		buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			try {
				const pid = parseDaemonRetiringNotice(JSON.parse(line));
				if (pid !== undefined) {
					cleanup();
					resolve(pid);
					return;
				}
			} catch (error) {
				cleanup();
				reject(error);
				return;
			}
		}
	};
	const onError = (error: Error): void => {
		cleanup();
		reject(error);
	};
	const onClose = (): void => {
		cleanup();
		reject(new Error("probe socket closed before broker retiring notice"));
	};
	const cleanup = (): void => {
		socket.off("data", onData);
		socket.off("error", onError);
		socket.off("close", onClose);
	};
	socket.on("data", onData);
	socket.once("error", onError);
	socket.once("close", onClose);
	return promise;
}

describe("daemon metadata rename retries", () => {
	it("persists terminal state after transient Windows EEXIST/EPERM rename denials without moving target aside", async () => {
		const projectDir = await tempDir("project-");
		const runtimeDir = await tempDir("runtime-");
		const metadataPath = managedDaemonMetaPath(path.join(runtimeDir, "daemons", "rename"));
		const { client } = await startInProcessBroker(projectDir, runtimeDir);

		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		let denials = 0;
		let targetMovedAside = false;
		renameInterceptor = (source, target) => {
			if (source === metadataPath) {
				targetMovedAside = true;
			}
			if (denials < 2 && target === metadataPath) {
				return (async () => {
					if ((await fs.readFile(source, "utf8")).includes('"state":"exited"')) {
						Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
						const code = denials++ === 0 ? "EEXIST" : "EPERM";
						throw Object.assign(new Error(`rename denied by reader (${code})`), { code });
					}
					return realRename(source, target);
				})();
			}
			return undefined;
		};
		try {
			await client.request({
				op: "start",
				spec: {
					name: "rename",
					application: process.execPath,
					args: ["-e", "process.exit(0)"],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: false,
					detached: false,
				},
			});
			const waited = await client.request({ op: "wait", name: "rename", for: "exit", timeoutMs: 10_000 });
			if (waited.op !== "wait") throw new Error("unexpected wait result");
			expect(waited.daemon.state).toBe("exited");
			// Wait for the broker's persistQueue to flush before inspecting meta.json on disk.
			await client.request({ op: "shutdown" });
		} finally {
			renameInterceptor = undefined;
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}

		expect(denials).toBe(2);
		expect(targetMovedAside).toBe(false);
		expect(await Bun.file(metadataPath).json()).toMatchObject({ daemon: { state: "exited" } });
	}, 20_000);

	it("retries transient Windows EBUSY rename denials in broker persist", async () => {
		const projectDir = await tempDir("project-ebusy-");
		const runtimeDir = await tempDir("runtime-ebusy-");
		const metadataPath = managedDaemonMetaPath(path.join(runtimeDir, "daemons", "rename-ebusy"));
		const { client } = await startInProcessBroker(projectDir, runtimeDir);

		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		let denials = 0;
		let targetMovedAside = false;
		renameInterceptor = (source, target) => {
			if (source === metadataPath) {
				targetMovedAside = true;
			}
			if (denials < 2 && target === metadataPath) {
				return (async () => {
					if ((await fs.readFile(source, "utf8")).includes('"state":"exited"')) {
						Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
						denials++;
						throw Object.assign(new Error("rename denied by reader (EBUSY)"), { code: "EBUSY" });
					}
					return realRename(source, target);
				})();
			}
			return undefined;
		};

		try {
			await client.request({
				op: "start",
				spec: {
					name: "rename-ebusy",
					application: process.execPath,
					args: ["-e", "process.exit(0)"],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: false,
					detached: false,
				},
			});
			const waited = await client.request({ op: "wait", name: "rename-ebusy", for: "exit", timeoutMs: 10_000 });
			if (waited.op !== "wait") throw new Error("unexpected wait result");
			expect(waited.daemon.state).toBe("exited");
			await client.request({ op: "shutdown" });
		} finally {
			renameInterceptor = undefined;
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}

		expect(denials).toBe(2);
		expect(targetMovedAside).toBe(false);
		expect(await Bun.file(metadataPath).json()).toMatchObject({ daemon: { state: "exited" } });
	}, 20_000);

	it("holds shutdown reply until an in-flight terminal metadata rename retry completes", async () => {
		const projectDir = await tempDir("project-shutdown-hold-");
		const runtimeDir = await tempDir("runtime-shutdown-hold-");
		const metadataPath = managedDaemonMetaPath(path.join(runtimeDir, "daemons", "rename-shutdown-hold"));
		const { client } = await startInProcessBroker(projectDir, runtimeDir);

		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const renameEntered = Promise.withResolvers<void>();
		const releaseFirstRename = Promise.withResolvers<void>();
		let denials = 0;
		let targetMovedAside = false;
		let probeSocket: net.Socket | undefined;
		renameInterceptor = (source, target) => {
			if (source === metadataPath) {
				targetMovedAside = true;
			}
			if (denials < 2 && target === metadataPath) {
				return (async () => {
					if ((await fs.readFile(source, "utf8")).includes('"state":"exited"')) {
						if (denials === 0) {
							renameEntered.resolve();
							await releaseFirstRename.promise;
						}
						Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
						denials++;
						throw Object.assign(new Error("rename denied by reader (EBUSY)"), { code: "EBUSY" });
					}
					return realRename(source, target);
				})();
			}
			return undefined;
		};

		let shutdownSettled = false;
		try {
			await client.request({
				op: "start",
				spec: {
					name: "rename-shutdown-hold",
					application: process.execPath,
					args: ["-e", 'process.stdin.once("data", () => process.exit(0)); process.stdin.resume();'],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: false,
					detached: false,
				},
			});
			await client.request({ op: "send", name: "rename-shutdown-hold", data: "exit\n" });
			const waited = await client.request({
				op: "wait",
				name: "rename-shutdown-hold",
				for: "exit",
				timeoutMs: 10_000,
			});
			if (waited.op !== "wait") throw new Error("unexpected wait result");
			expect(waited.daemon.state).toBe("exited");
			await renameEntered.promise;

			probeSocket = net.connect(daemonBrokerEndpoint(runtimeDir));
			const probeConnected = Promise.withResolvers<void>();
			probeSocket.once("connect", () => probeConnected.resolve());
			probeSocket.once("error", error => probeConnected.reject(error));
			await probeConnected.promise;
			const retiringNotice = waitForRetiringNotice(probeSocket);
			const shutdownPromise = client.request({ op: "shutdown" }).then(result => {
				shutdownSettled = true;
				return result;
			});

			// Receiving the retiring notice proves the broker accepted shutdown and entered drain.
			expect(await retiringNotice).toBe(process.pid);
			expect(shutdownSettled).toBe(false);
			expect(denials).toBe(0);

			releaseFirstRename.resolve();
			const shutdownResult = await shutdownPromise;
			expect(shutdownResult.op).toBe("shutdown");
		} finally {
			releaseFirstRename.resolve();
			probeSocket?.destroy();
			renameInterceptor = undefined;
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}

		expect(shutdownSettled).toBe(true);
		expect(denials).toBe(2);
		expect(targetMovedAside).toBe(false);
		expect(JSON.parse(await fs.readFile(metadataPath, "utf8"))).toMatchObject({ daemon: { state: "exited" } });
	}, 20_000);
});
