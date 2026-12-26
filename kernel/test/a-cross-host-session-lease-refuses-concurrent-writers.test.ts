/**
 * WHY: `terminal-ownership.ts` only discovered live terminal records and
 * `session-storage.ts` only locked individual write bursts. Two writers could
 * race to open the same session journal before registry registration or across
 * hosts (TUI, GUI, ACP) and alternate writes to the same file (Refs #1197).
 *
 * CLASS CLOSED: concurrent journal writers across processes and in-process
 * handles, stale-lease recovery after crash or PID reuse, and read-only access
 * isolation while a writer lease is active.
 *
 * WHAT THIS DOES NOT CATCH: host-specific action routing in TUI, GUI, and ACP,
 * which is driven end to end in
 * `packages/coding-agent/test/a-session-lease-blocks-concurrent-tui-gui-and-acp-writers.test.ts`.
 */
import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	acquireSessionLease,
	SessionLeaseError,
	sessionLeaseLockDirectory,
} from "@veyyon/kernel/session/session-lease";
import { listSessions, listSessionsReadOnly } from "@veyyon/kernel/session/session-listing";
import { loadEntriesFromFile, loadSessionFile } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { TempDir } from "@veyyon/utils";

const sessionManagerUrl = new URL("../src/session/session-manager.ts", import.meta.url).href;

function userMessage(text: string): { role: "user"; content: string; timestamp: number } {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "openai-chat" as const,
		provider: "openai",
		model: "gpt-4o-mini",
		stopReason: "stop" as const,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

async function seedSession(dir: string): Promise<string> {
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(userMessage("initial user"));
	manager.appendMessage(assistantMessage("initial assistant"));
	await manager.flush();
	const file = manager.getSessionFile();
	await manager.close();
	if (!file) throw new Error("Seeded session has no file path");
	return file;
}

interface ChildOutcome {
	code: number | null;
	stdout: string;
	stderr: string;
}

function runContenderChild(file: string, dir: string, marker: string, holdMs: number): Promise<ChildOutcome> {
	const script = `
		import { SessionManager } from ${JSON.stringify(sessionManagerUrl)};
		import { setTimeout as delay } from "node:timers/promises";
		const [file, dir, marker, holdMsRaw] = process.argv.slice(1);
		const holdMs = Number(holdMsRaw);
		try {
			const manager = await SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
			manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
			await manager.flush();
			if (holdMs > 0) await delay(holdMs);
			await manager.close();
			console.log("WON:" + marker);
		} catch (error) {
			console.log("REFUSED:" + (error instanceof Error ? error.name + ":" + error.message : String(error)));
		}
	`;
	const { promise, resolve, reject } = Promise.withResolvers<ChildOutcome>();
	const child = spawn(process.execPath, ["--eval", script, file, dir, marker, String(holdMs)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", chunk => {
		stdout += String(chunk);
	});
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.on("error", reject);
	child.on("close", code => {
		resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
	});
	return promise;
}

describe("cross-host session-lifetime exclusive lease", () => {
	it("admits exactly one of two simultaneous in-process contenders and refuses the second", async () => {
		using tempDir = TempDir.createSync("session-lease-inproc-");
		const dir = tempDir.path();
		const file = await seedSession(dir);

		const results = await Promise.allSettled([
			SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true }),
			SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true }),
		]);

		const winners = results.filter(
			(result): result is PromiseFulfilledResult<SessionManager> => result.status === "fulfilled",
		);
		const losers = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");

		try {
			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(1);
			expect(losers[0]!.reason).toBeInstanceOf(SessionLeaseError);
			expect(winners[0]!.value.hasWriterLease()).toBe(true);
		} finally {
			for (const winner of winners) await winner.value.close();
		}

		// After the winner closes, a subsequent writer acquires cleanly.
		const next = await SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
		try {
			expect(next.hasWriterLease()).toBe(true);
		} finally {
			await next.close();
		}
	});

	it("admits exactly one of two simultaneous cross-process contenders and prevents interleaved writes", async () => {
		using tempDir = TempDir.createSync("session-lease-crossproc-");
		const dir = tempDir.path();
		const file = await seedSession(dir);

		const [first, second] = await Promise.all([
			runContenderChild(file, dir, "CONTENDER_ALPHA", 350),
			runContenderChild(file, dir, "CONTENDER_BETA", 350),
		]);

		expect(first.code).toBe(0);
		expect(second.code).toBe(0);

		const outcomes = [first.stdout, second.stdout];
		const won = outcomes.filter(line => line.startsWith("WON:"));
		const refused = outcomes.filter(line => line.startsWith("REFUSED:"));
		expect(won).toHaveLength(1);
		expect(refused).toHaveLength(1);
		expect(refused[0]).toContain("SessionLeaseError");

		const contents = await fs.readFile(file, "utf8");
		const winningMarker = won[0]!.slice("WON:".length);
		const losingMarker = winningMarker === "CONTENDER_ALPHA" ? "CONTENDER_BETA" : "CONTENDER_ALPHA";
		expect(contents).toContain(winningMarker);
		expect(contents).not.toContain(losingMarker);
	}, 20_000);

	it("refuses mutations from a non-leased manager while an active lease exists and keeps read-only access working", async () => {
		using tempDir = TempDir.createSync("session-lease-readonly-");
		const dir = tempDir.path();
		const file = await seedSession(dir);
		const storage = new FileSessionStorage();

		const holder = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true, writerLease: true });
		try {
			const snapshotBefore = await fs.readFile(file, "utf8");

			// Read-only operations succeed while the lease is active.
			const readOnlyManager = await SessionManager.open(file, dir, storage, {
				suppressBreadcrumb: true,
				readOnly: true,
			});
			expect(readOnlyManager.getEntries().length).toBeGreaterThanOrEqual(2);
			expect((await loadEntriesFromFile(file, storage)).length).toBeGreaterThanOrEqual(3);
			expect((await loadSessionFile(file, storage)).entries.length).toBeGreaterThanOrEqual(3);
			expect((await listSessionsReadOnly(dir, storage)).some(info => info.path === file)).toBe(true);
			expect((await listSessions(dir, storage)).some(info => info.path === file)).toBe(true);
			expect(await SessionManager.peekSessionInit(file, storage)).not.toBeNull();

			const forked = await SessionManager.forkFrom(file, dir, dir, storage, { suppressBreadcrumb: true });
			await forked.close();

			// A non-leased manager attempting to mutate the leased journal is refused before writing.
			const intruder = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			intruder.appendMessage(userMessage("intruder write"));
			await expect(intruder.flush()).rejects.toThrow(SessionLeaseError);
			await expect(intruder.setSessionName("Intruder Title", "user")).rejects.toThrow(SessionLeaseError);
			await expect(intruder.dropSession(file)).rejects.toThrow(SessionLeaseError);

			expect(await fs.readFile(file, "utf8")).toBe(snapshotBefore);
		} finally {
			await holder.close();
		}
	});

	it("rejects symlink aliases pointing at the same canonical session file", async () => {
		using tempDir = TempDir.createSync("session-lease-symlink-");
		const actualDir = path.join(tempDir.path(), "actual");
		const aliasDir = path.join(tempDir.path(), "alias");
		await fs.mkdir(actualDir, { recursive: true });
		await fs.symlink(actualDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
		const actualFile = await seedSession(actualDir);
		const aliasFile = path.join(aliasDir, path.basename(actualFile));

		const holder = await SessionManager.open(actualFile, actualDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		try {
			await expect(
				SessionManager.open(aliasFile, aliasDir, undefined, { suppressBreadcrumb: true, writerLease: true }),
			).rejects.toThrow(SessionLeaseError);
		} finally {
			await holder.close();
		}
	});

	it("recovers the lease immediately after the holding process crashes with SIGKILL", async () => {
		using tempDir = TempDir.createSync("session-lease-crash-");
		const dir = tempDir.path();
		const file = await seedSession(dir);

		const script = `
			import { SessionManager } from ${JSON.stringify(sessionManagerUrl)};
			const [file, dir] = process.argv.slice(1);
			await SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
			console.log("LEASE_HELD");
			setInterval(() => {}, 60_000);
		`;
		const ready = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<void>();
		const child = spawn(process.execPath, ["--eval", script, file, dir], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => {
			stdout += String(chunk);
			if (stdout.includes("LEASE_HELD")) ready.resolve();
		});
		child.stderr.on("data", chunk => {
			stderr += String(chunk);
		});
		child.on("close", () => {
			exited.resolve();
		});

		try {
			await Promise.race([
				ready.promise,
				exited.promise.then(() => {
					throw new Error(`Lease holder exited early: ${stderr || stdout}`);
				}),
			]);

			// While the holder process is alive, another writer is refused.
			await expect(
				SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true }),
			).rejects.toThrow(SessionLeaseError);

			// Crash the holder without running close() cleanup.
			child.kill("SIGKILL");
			await exited.promise;

			// Recovery must succeed immediately after process termination.
			const recovered = await SessionManager.open(file, dir, undefined, {
				suppressBreadcrumb: true,
				writerLease: true,
			});
			try {
				recovered.appendMessage(userMessage("after crash recovery"));
				await recovered.flush();
			} finally {
				await recovered.close();
			}
			expect(await fs.readFile(file, "utf8")).toContain("after crash recovery");
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
				await exited.promise;
			}
		}
	}, 20_000);

	it("recovers a stale lease when the recorded PID is alive under a reused process identity", async () => {
		using tempDir = TempDir.createSync("session-lease-pid-reuse-");
		const dir = tempDir.path();
		const file = await seedSession(dir);
		const canonical = await fs.realpath(file);
		const lockDir = sessionLeaseLockDirectory(canonical);

		// Seed a lease carrying our OWN live PID but an unrelated boot/start identity.
		await fs.mkdir(lockDir, { recursive: true });
		await fs.writeFile(
			path.join(lockDir, "info"),
			JSON.stringify({
				version: 1,
				pid: process.pid,
				timestamp: Date.now(),
				token: randomUUID(),
				processIdentity: "reused-process:00000000-0000-4000-8000-000000000000:1",
			}),
			"utf8",
		);

		const recovered = await SessionManager.open(file, dir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		try {
			expect(recovered.hasWriterLease()).toBe(true);
		} finally {
			await recovered.close();
		}
	});

	it("releases and transitions leases cleanly across newSession, setSessionFile, fork, and moveTo", async () => {
		using tempDir = TempDir.createSync("session-lease-transitions-");
		const dirA = path.join(tempDir.path(), "dir-a");
		const dirB = path.join(tempDir.path(), "dir-b");
		await fs.mkdir(dirA, { recursive: true });
		await fs.mkdir(dirB, { recursive: true });
		const file1 = await seedSession(dirA);
		const file2 = await seedSession(dirA);

		const manager = await SessionManager.open(file1, dirA, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		try {
			// Switching from file1 to file2 releases file1 and leases file2.
			await manager.setSessionFile(file2);
			const reopened1 = await acquireSessionLease(file1);
			await reopened1.release();
			await expect(acquireSessionLease(file2)).rejects.toThrow(SessionLeaseError);

			// Forking releases file2 and leases the forked transcript.
			const forked = await manager.fork();
			expect(forked).toBeDefined();
			const reopened2 = await acquireSessionLease(file2);
			await reopened2.release();
			await expect(acquireSessionLease(forked!.newSessionFile)).rejects.toThrow(SessionLeaseError);

			// Moving releases the old location and leases the relocated file.
			const beforeMove = forked!.newSessionFile;
			await manager.moveTo(dirB, dirB);
			const afterMove = manager.getSessionFile()!;
			expect(afterMove).not.toBe(beforeMove);
			const oldSlot = await acquireSessionLease(beforeMove);
			await oldSlot.release();
			await expect(acquireSessionLease(afterMove)).rejects.toThrow(SessionLeaseError);

			// Starting a new session releases the moved file.
			await manager.newSession();
			const afterNew = await acquireSessionLease(afterMove);
			await afterNew.release();
		} finally {
			await manager.close();
		}
	});
});
