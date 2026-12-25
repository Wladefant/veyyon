/**
 * WHY THIS SUITE EXISTS.
 * -----------------------
 * Issue #530 identified three remaining launch-broker lifecycle gaps after
 * process-tree tracking landed:
 *
 * 1. Finite persisted restart budget: Automatic restarts used capped backoff
 *    (30s) with no attempt ceiling, and recovery reset `consecutiveFailures` to
 *    zero. A permanently failing daemon therefore looped forever and could not
 *    settle into a clear terminal state.
 * 2. Pre-spawn port check in the delayed restart timer: The delayed restart
 *    callback launched a replacement without re-probing `spec.ready.port`, so
 *    a listener that appeared during backoff caused duplicate spawns and
 *    EADDRINUSE crash loops.
 * 3. `ready.healthPath` HTTP readiness and verified healthy-orphan adoption:
 *    HTTP readiness requires a bounded, non-redirect 2xx response on the local
 *    target, and orphan adoption (both during delayed restarts and detached
 *    broker recovery) requires a live verified process identity plus the
 *    broker-generated per-launch `VEYYON_DAEMON_NONCE` (never sent on the probe
 *    request). Unrelated HTTP 200 listeners, unhealthy responses, timeouts, and
 *    legacy PID-only records fail closed without spawning or signalling.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getProcessStartIdentity, isToolCallProcessAlive } from "@veyyon/utils/process-liveness";
import { enterIsolatedConfigRoot, type IsolatedConfigRoot } from "../../../utils/test/helpers/isolated-config-root";
import { DaemonBroker, type DaemonBrokerOptions } from "../../src/launch/broker";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerTokenPath, managedDaemonDir, managedDaemonMetaPath } from "../../src/launch/paths";
import type { DaemonSnapshot, DaemonSpec } from "../../src/launch/protocol";
import { waitForBrokerEndpoint, waitUntil } from "../helpers/daemon-broker";

const TEST_PARENT = path.join(os.tmpdir(), "veyyon-launch-budget-health");
const WAIT_MS = 15_000;
let testRoot = "";
let isolatedConfigRoot: IsolatedConfigRoot | undefined;

const cleanupDirs: string[] = [];
const cleanupClients: DaemonBrokerClient[] = [];
const cleanupBrokers: { broker: DaemonBroker; run: Promise<void> }[] = [];
const cleanupServers: Array<net.Server | http.Server> = [];
const cleanupChildren: ChildProcess[] = [];

beforeAll(async () => {
	await fs.mkdir(TEST_PARENT, { recursive: true });
	testRoot = await fs.mkdtemp(path.join(TEST_PARENT, "run-"));
});

beforeEach(() => {
	isolatedConfigRoot = enterIsolatedConfigRoot("launch-budget-health");
});

afterAll(async () => {
	await fs.rm(testRoot, { recursive: true, force: true });
});

function closeServer(server: net.Server | http.Server): Promise<void> {
	if (!server.listening) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	server.close(() => resolve());
	return promise;
}

afterEach(async () => {
	while (cleanupClients.length > 0) cleanupClients.pop()?.close();
	while (cleanupBrokers.length > 0) {
		const tracked = cleanupBrokers.pop();
		if (!tracked) continue;
		await tracked.broker.shutdown().catch(() => {});
		await tracked.run.catch(() => {});
	}
	while (cleanupChildren.length > 0) {
		const child = cleanupChildren.pop();
		if (!child || child.exitCode !== null) continue;
		try {
			child.kill("SIGKILL");
		} catch {
			// Process may already have exited.
		}
		if (child.pid !== undefined) {
			const pid = child.pid;
			await waitUntil(() => !isToolCallProcessAlive(pid, null), 5_000);
		}
	}
	while (cleanupServers.length > 0) {
		const server = cleanupServers.pop();
		if (server) await Promise.race([closeServer(server), delay(5_000)]);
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
	options: DaemonBrokerOptions = {},
): Promise<{ broker: DaemonBroker; run: Promise<void>; client: DaemonBrokerClient }> {
	const tokenPath = daemonBrokerTokenPath(runtimeDir);
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	let token: string;
	try {
		token = (await fs.readFile(tokenPath, "utf8")).trim();
	} catch {
		token = `testtoken${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
		await fs.writeFile(tokenPath, token, { encoding: "utf8", mode: 0o600 });
	}
	const broker = new DaemonBroker(projectDir, runtimeDir, token, 10_000, undefined, options);
	const run = broker.run();
	cleanupBrokers.push({ broker, run });
	await Promise.race([waitForBrokerEndpoint(runtimeDir), run]);
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir });
	cleanupClients.push(client);
	return { broker, run, client };
}

function freePort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = net.createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string") {
			reject(new Error("expected TCP address"));
			return;
		}
		const port = address.port;
		server.close(() => resolve(port));
	});
	return promise;
}

function listenTcp(port: number): Promise<net.Server> {
	const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
	const server = net.createServer(() => {});
	cleanupServers.push(server);
	server.once("error", reject);
	server.listen(port, "127.0.0.1", () => resolve(server));
	return promise;
}

function listenHttp(
	port: number,
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<http.Server> {
	const { promise, resolve, reject } = Promise.withResolvers<http.Server>();
	const server = http.createServer(handler);
	cleanupServers.push(server);
	server.once("error", reject);
	server.listen(port, "127.0.0.1", () => resolve(server));
	return promise;
}

function spawnHelper(args: string[], env: Record<string, string> = {}): ChildProcess {
	const child = spawn(process.execPath, args, {
		env: { ...process.env, ...env },
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	cleanupChildren.push(child);
	return child;
}

async function readSpawnLines(filePath: string): Promise<string[]> {
	const text = await fs.readFile(filePath, "utf8").catch(() => "");
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

describe("launch broker finite persisted restart budget", () => {
	it("stops automatic restarts after exhausting the episode budget and lets explicit restart reset it", async () => {
		const projectDir = await tempDir("project-budget-");
		const runtimeDir = await tempDir("runtime-budget-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 2,
			restartBaseDelayMs: 50,
			restartMaxDelayMs: 200,
			restartResetHealthyMs: 30_000,
		});

		const script = [
			'const fs = require("node:fs");',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, String(Date.now()) + "\\n");`,
			"process.exit(1);",
		].join("\n");

		const started = await client.request({
			op: "start",
			spec: {
				name: "budget-crasher",
				application: process.execPath,
				args: ["-e", script],
				env: {},
				cwd: projectDir,
				pty: false,
				restart: "on-failure",
				persist: false,
				detached: false,
			},
		});
		expect(started.op).toBe("start");

		const exhausted = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "budget-crasher" });
			return described.op === "describe" && described.daemon.state === "failed";
		}, WAIT_MS);
		expect(exhausted).toBeTrue();

		const described = await client.request({ op: "describe", name: "budget-crasher" });
		if (described.op !== "describe") throw new Error("expected describe result");
		expect(described.daemon.state).toBe("failed");
		expect(described.daemon.restartBudgetExhausted).toBeTrue();
		expect(described.daemon.restartCount).toBe(2);
		expect(described.daemon.nextRestartAt).toBeUndefined();
		expect(described.daemon.exitReason).toContain("restart budget exhausted");

		// Confirm the broker is no longer spawning replacements after another backoff interval.
		await delay(400);
		expect(await readSpawnLines(spawnLog)).toHaveLength(3);

		const persisted = JSON.parse(
			await fs.readFile(managedDaemonMetaPath(managedDaemonDir(runtimeDir, "budget-crasher")), "utf8"),
		) as { daemon: DaemonSnapshot; consecutiveFailures?: number };
		expect(persisted.daemon.restartBudgetExhausted).toBeTrue();
		expect(persisted.consecutiveFailures).toBe(3);

		// Explicit operator restart deliberately resets the exhausted budget and launches again.
		const restarted = await client.request({ op: "restart", name: "budget-crasher" });
		if (restarted.op !== "restart") throw new Error("expected restart result");
		expect(restarted.daemon.restartBudgetExhausted).toBeUndefined();
		expect(await waitUntil(async () => (await readSpawnLines(spawnLog)).length >= 4, WAIT_MS)).toBeTrue();
		await client.request({ op: "stop", name: "budget-crasher", timeoutMs: 2_000 }).catch(() => {});
	}, 20_000);

	it("preserves consecutive failure count across broker recovery so recovery cannot reset the restart budget", async () => {
		const projectDir = await tempDir("project-budget-recover-");
		const runtimeDir = await tempDir("runtime-budget-recover-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const child = spawnHelper(["-e", "process.stdin.resume();"]);
		const childPid = child.pid;
		if (childPid === undefined) throw new Error("expected helper child pid");
		const identity = getProcessStartIdentity(childPid);
		if (identity === null) throw new Error("expected helper child process identity");

		const daemonDir = managedDaemonDir(runtimeDir, "recovered-budget");
		await fs.mkdir(daemonDir, { recursive: true });
		const spec: DaemonSpec = {
			name: "recovered-budget",
			application: process.execPath,
			args: ["-e", `require("node:fs").appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n"); process.exit(1);`],
			env: {},
			cwd: projectDir,
			pty: false,
			restart: "always",
			persist: true,
			detached: true,
		};
		const snapshot: DaemonSnapshot = {
			name: "recovered-budget",
			id: crypto.randomUUID(),
			generation: 3,
			state: "running",
			pid: childPid,
			createdAt: Date.now() - 2_000,
			startedAt: Date.now() - 500,
			restartCount: 2,
			outputBytes: 0,
			persist: true,
			detached: true,
		};
		await fs.writeFile(
			managedDaemonMetaPath(daemonDir),
			JSON.stringify({ daemon: snapshot, spec, processIdentity: identity, consecutiveFailures: 2 }),
			"utf8",
		);

		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 2,
			restartBaseDelayMs: 50,
			restartMaxDelayMs: 100,
			restartResetHealthyMs: 30_000,
		});

		const initial = await client.request({ op: "describe", name: "recovered-budget" });
		if (initial.op !== "describe") throw new Error("expected describe result");
		expect(initial.daemon.state).toBe("running");
		expect(initial.daemon.pid).toBe(childPid);

		// Kill the recovered detached process quickly: persisted consecutiveFailures (2) hits ceiling immediately.
		child.kill("SIGKILL");
		const settled = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "recovered-budget" });
			return described.op === "describe" && described.daemon.state === "failed";
		}, WAIT_MS);
		expect(settled).toBeTrue();

		const afterDeath = await client.request({ op: "describe", name: "recovered-budget" });
		if (afterDeath.op !== "describe") throw new Error("expected describe result");
		expect(afterDeath.daemon.state).toBe("failed");
		expect(afterDeath.daemon.restartBudgetExhausted).toBeTrue();
		expect(afterDeath.daemon.restartCount).toBe(2);
		await delay(250);
		expect(await readSpawnLines(spawnLog)).toHaveLength(0);
	}, 20_000);

	it("does not reset the failure episode from unready uptime while still starting", async () => {
		const projectDir = await tempDir("project-unready-uptime-");
		const runtimeDir = await tempDir("runtime-unready-uptime-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 1,
			restartBaseDelayMs: 50,
			restartMaxDelayMs: 100,
			restartResetHealthyMs: 120,
		});

		const script = [
			'const fs = require("node:fs");',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			"setTimeout(() => process.exit(1), 220);",
		].join("\n");

		await client.request({
			op: "start",
			spec: {
				name: "unready-looper",
				application: process.execPath,
				args: ["-e", script],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { log: "NEVER_READY", timeoutMs: 100 },
				restart: "on-failure",
				persist: false,
				detached: false,
			},
		});

		const exhausted = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "unready-looper" });
			return described.op === "describe" && described.daemon.state === "failed";
		}, WAIT_MS);
		expect(exhausted).toBeTrue();

		const described = await client.request({ op: "describe", name: "unready-looper" });
		if (described.op !== "describe") throw new Error("expected describe result");
		expect(described.daemon.restartBudgetExhausted).toBeTrue();
		expect(described.daemon.restartCount).toBe(1);
		expect(await readSpawnLines(spawnLog)).toHaveLength(2);
	}, 20_000);
});

describe("pre-spawn port gate and ready.healthPath adoption", () => {
	it("refuses delayed respawn without spawning when the configured ready port becomes occupied during backoff", async () => {
		const projectDir = await tempDir("project-prespawn-port-");
		const runtimeDir = await tempDir("runtime-prespawn-port-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const port = await freePort();
		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 3,
			restartBaseDelayMs: 300,
			restartMaxDelayMs: 1_000,
		});

		const script = [
			'const fs = require("node:fs");',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			"process.exit(1);",
		].join("\n");

		await client.request({
			op: "start",
			spec: {
				name: "port-guarded",
				application: process.execPath,
				args: ["-e", script],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { port, timeoutMs: 1_000 },
				restart: "always",
				persist: false,
				detached: false,
			},
		});

		const restarting = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "port-guarded" });
			return described.op === "describe" && described.daemon.state === "restarting";
		}, WAIT_MS);
		expect(restarting).toBeTrue();

		// Occupy the port while the delayed restart timer is waiting.
		await listenTcp(port);

		const blocked = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "port-guarded" });
			return described.op === "describe" && described.daemon.state === "failed";
		}, WAIT_MS);
		expect(blocked).toBeTrue();

		const described = await client.request({ op: "describe", name: "port-guarded" });
		if (described.op !== "describe") throw new Error("expected describe result");
		expect(described.daemon.ownershipUncertain).toBeTrue();
		expect(described.daemon.terminatedBy).toBe("launch-failure");
		expect(described.daemon.exitReason).toContain("already in use");
		expect(described.daemon.nextRestartAt).toBeUndefined();
		// Only the initial spawn ran; the delayed timer refused to spawn a second process.
		expect(await readSpawnLines(spawnLog)).toHaveLength(1);
	}, 20_000);

	it("requires a non-redirect 2xx response for ready.healthPath readiness", async () => {
		const projectDir = await tempDir("project-health-ready-");
		const runtimeDir = await tempDir("runtime-health-ready-");
		const port = await freePort();
		const modeFile = path.join(projectDir, "health-mode.txt");
		await fs.writeFile(modeFile, "503", "utf8");

		const serverScript = [
			'const fs = require("node:fs");',
			'const http = require("node:http");',
			`const modeFile = ${JSON.stringify(modeFile)};`,
			"const server = http.createServer((req, res) => {",
			'\tconst mode = fs.readFileSync(modeFile, "utf8").trim();',
			'\tif (req.url === "/ok") { res.writeHead(200); res.end("ok"); return; }',
			'\tif (mode === "302") { res.writeHead(302, { Location: "/ok" }); res.end(); return; }',
			'\tif (mode === "200") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }',
			'\tres.writeHead(503); res.end("warming");',
			"});",
			`server.listen(${port}, "127.0.0.1");`,
		].join("\n");

		const { client } = await startInProcessBroker(projectDir, runtimeDir);
		const started = await client.request({
			op: "start",
			spec: {
				name: "http-service",
				application: process.execPath,
				args: ["-e", serverScript],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { port, healthPath: "/health", healthTimeoutMs: 1_000, timeoutMs: 800 },
				restart: "no",
				persist: false,
				detached: false,
			},
		});
		if (started.op !== "start") throw new Error("expected start result");
		expect(started.readyTimedOut).toBeTrue();
		expect(started.daemon.state).toBe("starting");
		expect(started.daemon.readyPending).toEqual(["health"]);

		// A 302 redirect to /ok must NOT satisfy health readiness.
		await fs.writeFile(modeFile, "302", "utf8");
		await delay(400);
		const duringRedirect = await client.request({ op: "describe", name: "http-service" });
		if (duringRedirect.op !== "describe") throw new Error("expected describe result");
		expect(duringRedirect.daemon.state).toBe("starting");
		expect(duringRedirect.daemon.readyPending).toEqual(["health"]);

		// Switching /health itself to 200 transitions the daemon to ready.
		await fs.writeFile(modeFile, "200", "utf8");
		const becameReady = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "http-service" });
			return described.op === "describe" && described.daemon.state === "ready";
		}, WAIT_MS);
		expect(becameReady).toBeTrue();
		await client.request({ op: "stop", name: "http-service", timeoutMs: 2_000 });
	}, 20_000);

	it("adopts a nonce-verified healthy orphan in the delayed restart timer instead of respawning", async () => {
		const projectDir = await tempDir("project-adopt-timer-");
		const runtimeDir = await tempDir("runtime-adopt-timer-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const port = await freePort();
		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 3,
			restartBaseDelayMs: 500,
			restartMaxDelayMs: 2_000,
		});

		const crashScript = [
			'const fs = require("node:fs");',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			"process.exit(1);",
		].join("\n");

		await client.request({
			op: "start",
			spec: {
				name: "adoptable-sidecar",
				application: process.execPath,
				args: ["-e", crashScript],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { port, healthPath: "/health", healthTimeoutMs: 1_000, timeoutMs: 2_000 },
				restart: "always",
				persist: false,
				detached: false,
			},
		});

		const metaPath = managedDaemonMetaPath(managedDaemonDir(runtimeDir, "adoptable-sidecar"));
		let persistedNonce = "";
		const restarting = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "adoptable-sidecar" });
			if (described.op !== "describe" || described.daemon.state !== "restarting") return false;
			const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as { launchNonce?: string };
			if (typeof meta.launchNonce === "string" && meta.launchNonce.length > 0) {
				persistedNonce = meta.launchNonce;
				return true;
			}
			return false;
		}, WAIT_MS);
		expect(restarting).toBeTrue();

		// Start a live sidecar process serving /health with its PID and the persisted launch nonce.
		const orphanScript = [
			'const http = require("node:http");',
			"const server = http.createServer((req, res) => {",
			'\tif (req.url === "/health") {',
			'\t\tres.writeHead(200, { "content-type": "application/json" });',
			"\t\tres.end(JSON.stringify({ pid: process.pid, nonce: process.env.ORPHAN_NONCE }));",
			"\t\treturn;",
			"\t}",
			"\tres.writeHead(404); res.end();",
			"});",
			`server.listen(${port}, "127.0.0.1");`,
		].join("\n");
		const orphan = spawnHelper(["-e", orphanScript], { ORPHAN_NONCE: persistedNonce });
		const orphanPid = orphan.pid;
		if (orphanPid === undefined) throw new Error("expected orphan pid");

		const adopted = await waitUntil(async () => {
			const described = await client.request({ op: "describe", name: "adoptable-sidecar" });
			return described.op === "describe" && described.daemon.state === "ready";
		}, WAIT_MS);
		expect(adopted).toBeTrue();

		const described = await client.request({ op: "describe", name: "adoptable-sidecar" });
		if (described.op !== "describe") throw new Error("expected describe result");
		expect(described.daemon.pid).toBe(orphanPid);
		expect(described.daemon.ownershipUncertain).toBeUndefined();
		// Zero replacement spawns occurred because the verified orphan was adopted.
		expect(await readSpawnLines(spawnLog)).toHaveLength(1);

		// Stopping the adopted daemon terminates the adopted orphan cleanly.
		const stopped = await client.request({ op: "stop", name: "adoptable-sidecar", timeoutMs: 2_000 });
		if (stopped.op !== "stop") throw new Error("expected stop result");
		expect(stopped.daemon.state).toBe("exited");
		expect(await waitUntil(() => !isToolCallProcessAlive(orphanPid, null), WAIT_MS)).toBeTrue();
	}, 20_000);

	it("refuses adoption and blocks respawn when an unrelated server answers HTTP 200 without the launch nonce", async () => {
		const projectDir = await tempDir("project-unrelated-200-");
		const runtimeDir = await tempDir("runtime-unrelated-200-");
		const spawnLog = path.join(projectDir, "spawns.txt");
		const port = await freePort();
		const { client } = await startInProcessBroker(projectDir, runtimeDir, {
			maxConsecutiveRestarts: 3,
			restartBaseDelayMs: 300,
			restartMaxDelayMs: 1_000,
		});

		const crashScript = [
			'const fs = require("node:fs");',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			"process.exit(1);",
		].join("\n");

		await client.request({
			op: "start",
			spec: {
				name: "spoof-target",
				application: process.execPath,
				args: ["-e", crashScript],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { port, healthPath: "/health", healthTimeoutMs: 1_000, timeoutMs: 2_000 },
				restart: "always",
				persist: false,
				detached: false,
			},
		});

		expect(
			await waitUntil(async () => {
				const described = await client.request({ op: "describe", name: "spoof-target" });
				return described.op === "describe" && described.daemon.state === "restarting";
			}, WAIT_MS),
		).toBeTrue();

		// Unrelated server returns 200 OK with wrong nonce; must NOT be adopted or killed.
		await listenHttp(port, (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, pid: process.pid, nonce: "wrong-nonce" }));
		});

		expect(
			await waitUntil(async () => {
				const described = await client.request({ op: "describe", name: "spoof-target" });
				return described.op === "describe" && described.daemon.state === "failed";
			}, WAIT_MS),
		).toBeTrue();

		const described = await client.request({ op: "describe", name: "spoof-target" });
		if (described.op !== "describe") throw new Error("expected describe result");
		expect(described.daemon.ownershipUncertain).toBeTrue();
		expect(described.daemon.exitReason).toContain("without verified launch identity");
		expect(await readSpawnLines(spawnLog)).toHaveLength(1);
	}, 20_000);

	it("recovers a detached daemon with ready.healthPath when identity and VEYYON_DAEMON_NONCE match, and blocks legacy PID-only records", async () => {
		const projectDir = await tempDir("project-recover-health-");
		const runtimeDir = await tempDir("runtime-recover-health-");
		const port = await freePort();

		const sidecarScript = [
			'const http = require("node:http");',
			"const server = http.createServer((req, res) => {",
			'\tif (req.url === "/health") {',
			'\t\tres.writeHead(200, { "content-type": "application/json" });',
			"\t\tres.end(JSON.stringify({ pid: process.pid, nonce: process.env.VEYYON_DAEMON_NONCE }));",
			"\t\treturn;",
			"\t}",
			"\tres.writeHead(404); res.end();",
			"});",
			`server.listen(${port}, "127.0.0.1");`,
		].join("\n");

		const first = await startInProcessBroker(projectDir, runtimeDir);
		const started = await first.client.request({
			op: "start",
			spec: {
				name: "detached-sidecar",
				application: process.execPath,
				args: ["-e", sidecarScript],
				env: {},
				cwd: projectDir,
				pty: false,
				ready: { port, healthPath: "/health", healthTimeoutMs: 1_000, timeoutMs: 10_000 },
				restart: "on-failure",
				persist: true,
				detached: true,
			},
		});
		if (started.op !== "start" || started.daemon.pid === undefined) {
			throw new Error("detached-sidecar did not start");
		}
		const sidecarPid = started.daemon.pid;
		expect(started.daemon.state).toBe("ready");

		// Shut down the first broker; detached sidecar stays alive.
		first.client.close();
		await first.broker.shutdown();
		await first.run;
		expect(isToolCallProcessAlive(sidecarPid, null)).toBeTrue();

		// Also seed a legacy PID-only detached record (no processIdentity) pointing to a live unrelated process.
		const decoy = spawnHelper(["-e", "process.stdin.resume();"]);
		const decoyPid = decoy.pid;
		if (decoyPid === undefined) throw new Error("expected decoy pid");
		const legacyDir = managedDaemonDir(runtimeDir, "legacy-pid-only");
		await fs.mkdir(legacyDir, { recursive: true });
		await fs.writeFile(
			managedDaemonMetaPath(legacyDir),
			JSON.stringify({
				daemon: {
					name: "legacy-pid-only",
					id: crypto.randomUUID(),
					state: "running",
					pid: decoyPid,
					createdAt: Date.now() - 2_000,
					startedAt: Date.now() - 1_000,
					restartCount: 0,
					outputBytes: 0,
					persist: true,
					detached: true,
				},
				spec: {
					name: "legacy-pid-only",
					application: process.execPath,
					args: [],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: true,
					detached: true,
				},
			}),
			"utf8",
		);

		// Start replacement broker; it adopts the verified sidecar and blocks the legacy PID-only record.
		const second = await startInProcessBroker(projectDir, runtimeDir);
		const recovered = await second.client.request({ op: "describe", name: "detached-sidecar" });
		if (recovered.op !== "describe") throw new Error("expected describe result");
		expect(recovered.daemon.state).toBe("ready");
		expect(recovered.daemon.pid).toBe(sidecarPid);
		expect(recovered.daemon.ownershipUncertain).toBeUndefined();

		const legacy = await second.client.request({ op: "describe", name: "legacy-pid-only" });
		if (legacy.op !== "describe") throw new Error("expected describe result");
		expect(legacy.daemon.state).toBe("failed");
		expect(legacy.daemon.ownershipUncertain).toBeTrue();
		expect(legacy.daemon.terminatedBy).toBe("broker-recovery");
		// Decoy process was never signalled.
		expect(isToolCallProcessAlive(decoyPid, null)).toBeTrue();

		// Clean stop terminates the adopted detached sidecar.
		const stopped = await second.client.request({ op: "stop", name: "detached-sidecar", timeoutMs: 2_000 });
		if (stopped.op !== "stop") throw new Error("expected stop result");
		expect(stopped.daemon.state).toBe("exited");
		expect(await waitUntil(() => !isToolCallProcessAlive(sidecarPid, null), WAIT_MS)).toBeTrue();
	}, 20_000);
});
