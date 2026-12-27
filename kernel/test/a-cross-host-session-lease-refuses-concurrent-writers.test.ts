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
import { setTimeout as sleep } from "node:timers/promises";
import {
	acquireSessionLease,
	acquireSessionLeaseSync,
	SessionLeaseError,
	sessionLeaseLockDirectory,
} from "@veyyon/kernel/session/session-lease";
import { listSessions, listSessionsReadOnly } from "@veyyon/kernel/session/session-listing";
import { loadEntriesFromFile, loadSessionFile } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	FileSessionStorage,
	type SessionFileBody,
	type WriteTextAtomicOptions,
} from "@veyyon/kernel/session/session-storage";
import type { SessionTitleUpdate } from "@veyyon/kernel/session/session-title-slot";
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

interface ChildExit {
	code: number | null;
	stdout: string;
	stderr: string;
}

interface ContenderOutcome {
	kind: "won" | "refused";
	line: string;
}

interface ContenderHandle {
	readonly ready: Promise<void>;
	readonly outcome: Promise<ContenderOutcome>;
	readonly exited: Promise<ChildExit>;
	send(command: "GO" | "RELEASE"): void;
	terminate(): Promise<void>;
}

function spawnContenderChild(file: string, dir: string, marker: string): ContenderHandle {
	const script = `
		import * as readline from "node:readline";
		import { SessionManager } from ${JSON.stringify(sessionManagerUrl)};
		const [file, dir, marker] = process.argv.slice(1);
		const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
		const pendingLines = [];
		const waiters = [];
		rl.on("line", line => {
			const waiter = waiters.shift();
			if (waiter) waiter(line.trim());
			else pendingLines.push(line.trim());
		});
		const nextCommand = () => {
			if (pendingLines.length > 0) return Promise.resolve(pendingLines.shift());
			const deferred = Promise.withResolvers();
			waiters.push(deferred.resolve);
			return deferred.promise;
		};
		console.log("READY");
		const go = await nextCommand();
		if (go !== "GO") process.exit(2);
		try {
			const manager = await SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
			manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
			await manager.flush();
			console.log("WON:" + marker);
			const release = await nextCommand();
			if (release !== "RELEASE") process.exit(3);
			await manager.close();
		} catch (error) {
			console.log("REFUSED:" + (error instanceof Error ? error.name + ":" + error.message : String(error)));
		} finally {
			rl.close();
		}
	`;
	const ready = Promise.withResolvers<void>();
	const outcome = Promise.withResolvers<ContenderOutcome>();
	const exited = Promise.withResolvers<ChildExit>();
	const child = spawn(process.execPath, ["--eval", script, file, dir, marker], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let buffer = "";
	let readySettled = false;
	let outcomeSettled = false;

	const failPending = (reason: Error): void => {
		if (!readySettled) {
			readySettled = true;
			ready.reject(reason);
		}
		if (!outcomeSettled) {
			outcomeSettled = true;
			outcome.reject(reason);
		}
	};

	child.stdout.on("data", chunk => {
		const text = String(chunk);
		stdout += text;
		buffer += text;
		for (;;) {
			const nl = buffer.indexOf("\n");
			if (nl === -1) break;
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line === "READY" && !readySettled) {
				readySettled = true;
				ready.resolve();
			} else if (line.startsWith("WON:") && !outcomeSettled) {
				outcomeSettled = true;
				outcome.resolve({ kind: "won", line });
			} else if (line.startsWith("REFUSED:") && !outcomeSettled) {
				outcomeSettled = true;
				outcome.resolve({ kind: "refused", line });
			}
		}
	});
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.on("error", error => {
		failPending(error);
		exited.reject(error);
	});
	child.on("close", code => {
		failPending(new Error(`Contender ${marker} exited early (code=${code}): ${stderr || stdout}`));
		exited.resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
	});

	return {
		ready: ready.promise,
		outcome: outcome.promise,
		exited: exited.promise,
		send(command) {
			if (!child.stdin.destroyed) {
				child.stdin.write(`${command}\n`);
			}
		},
		async terminate() {
			if (!child.stdin.destroyed) child.stdin.end();
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			await exited.promise.catch(() => undefined);
		},
	};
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

		const alpha = spawnContenderChild(file, dir, "CONTENDER_ALPHA");
		const beta = spawnContenderChild(file, dir, "CONTENDER_BETA");
		try {
			// Deterministic barrier: wait until both processes finished startup before racing.
			await Promise.all([alpha.ready, beta.ready]);
			alpha.send("GO");
			beta.send("GO");

			// The winner keeps holding its lease until the loser has been refused.
			const [outcomeA, outcomeB] = await Promise.all([alpha.outcome, beta.outcome]);
			if (outcomeA.kind === "won") alpha.send("RELEASE");
			if (outcomeB.kind === "won") beta.send("RELEASE");

			const [first, second] = await Promise.all([alpha.exited, beta.exited]);
			expect(first.code).toBe(0);
			expect(second.code).toBe(0);

			const outcomes = [outcomeA, outcomeB];
			const won = outcomes.filter(item => item.kind === "won");
			const refused = outcomes.filter(item => item.kind === "refused");
			expect(won).toHaveLength(1);
			expect(refused).toHaveLength(1);
			expect(refused[0]!.line).toContain("SessionLeaseError");

			const contents = await fs.readFile(file, "utf8");
			const winningMarker = won[0]!.line.slice("WON:".length);
			const losingMarker = winningMarker === "CONTENDER_ALPHA" ? "CONTENDER_BETA" : "CONTENDER_ALPHA";
			expect(contents).toContain(winningMarker);
			expect(contents).not.toContain(losingMarker);
		} finally {
			await Promise.all([alpha.terminate(), beta.terminate()]);
		}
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
	}, 15_000);

	it("holds an exclusive temporary lease throughout non-leased title mutations", async () => {
		using tempDir = TempDir.createSync("session-lease-nonleased-toctou-");
		const dir = tempDir.path();
		const file = await seedSession(dir);

		const enteredTitleUpdate = Promise.withResolvers<void>();
		const resumeTitleUpdate = Promise.withResolvers<void>();

		class PausedTitleStorage extends FileSessionStorage {
			override async updateSessionTitle(fpath: string, update: SessionTitleUpdate): Promise<void> {
				enteredTitleUpdate.resolve();
				await resumeTitleUpdate.promise;
				await super.updateSessionTitle(fpath, update);
			}
		}

		const storage = new PausedTitleStorage();
		const nonLeased = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
		try {
			const renamePromise = nonLeased.setSessionName("Atomic Title", "user");
			await enteredTitleUpdate.promise;

			// While the non-leased manager is mid-mutation, another writer cannot acquire the lease.
			await expect(acquireSessionLease(file)).rejects.toThrow(SessionLeaseError);
			await expect(
				SessionManager.open(file, dir, undefined, { suppressBreadcrumb: true, writerLease: true }),
			).rejects.toThrow(SessionLeaseError);

			resumeTitleUpdate.resolve();
			expect(await renamePromise).toBe(true);

			// Once the non-leased mutation completes, its temporary lease is released.
			const afterRename = await acquireSessionLease(file);
			await afterRename.release();
			expect(await fs.readFile(file, "utf8")).toContain("Atomic Title");
		} finally {
			resumeTitleUpdate.resolve();
			await nonLeased.close();
		}
	});

	it("releases the original lease when moving a fresh leased session before its first write", async () => {
		using tempDir = TempDir.createSync("session-lease-fresh-move-");
		const dirA = path.join(tempDir.path(), "dir-a");
		const dirB = path.join(tempDir.path(), "dir-b");
		await fs.mkdir(dirA, { recursive: true });
		await fs.mkdir(dirB, { recursive: true });

		const fresh = SessionManager.create(dirA, dirA, undefined, { writerLease: true });
		const originalPath = fresh.getSessionFile()!;
		expect(fresh.hasWriterLease()).toBe(false);
		try {
			await fresh.moveTo(dirB, dirB);
			const movedPath = fresh.getSessionFile()!;
			expect(movedPath).not.toBe(originalPath);

			// Original path's lease must not be leaked.
			const originalCheck = await acquireSessionLease(originalPath);
			await originalCheck.release();

			// Moved path is now leased by `fresh`.
			await expect(acquireSessionLease(movedPath)).rejects.toThrow(SessionLeaseError);
		} finally {
			await fresh.close();
		}

		// Also verify failed moveTo on a fresh leased session does not leak the source lease.
		const failingFresh = SessionManager.create(dirA, dirA, undefined, { writerLease: true });
		const failingSource = failingFresh.getSessionFile()!;
		const blockedDest = path.join(dirB, path.basename(failingSource));
		const blocker = await acquireSessionLease(blockedDest);
		try {
			await expect(failingFresh.moveTo(dirB, dirB)).rejects.toThrow(SessionLeaseError);
			expect(failingFresh.getSessionFile()).toBe(failingSource);
			expect(failingFresh.hasWriterLease()).toBe(false);
			const sourceCheck = await acquireSessionLease(failingSource);
			await sourceCheck.release();
		} finally {
			await blocker.release();
			await failingFresh.close();
		}
	}, 15_000);

	it("rolls back complete source state and lease when switching to an empty target fails during publication", async () => {
		using tempDir = TempDir.createSync("session-lease-switch-rollback-");
		const dir = tempDir.path();
		const fileA = await seedSession(dir);
		const fileB = path.join(dir, "2026-01-01T00-00-00-000Z_empty-target.jsonl");

		class FailingTargetPublishStorage extends FileSessionStorage {
			override async writeTextAtomic(
				fpath: string,
				body: SessionFileBody,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (path.resolve(fpath) === path.resolve(fileB)) {
					throw new Error("simulated publication failure for target B");
				}
				await super.writeTextAtomic(fpath, body, options);
			}
		}

		const storage = new FailingTargetPublishStorage();
		const manager = await SessionManager.open(fileA, dir, storage, { suppressBreadcrumb: true, writerLease: true });
		const sessionIdA = manager.getSessionId();
		const entryCountA = manager.getEntries().length;
		try {
			await expect(manager.setSessionFile(fileB)).rejects.toThrow("simulated publication failure for target B");

			// Complete previous state of A is restored alongside A's lease.
			expect(manager.getSessionFile()).toBe(fileA);
			expect(manager.getSessionId()).toBe(sessionIdA);
			expect(manager.getEntries()).toHaveLength(entryCountA);
			expect(manager.hasWriterLease()).toBe(true);
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);

			// Target B's lease was released cleanly.
			const checkB = await acquireSessionLease(fileB);
			await checkB.release();
		} finally {
			await manager.close();
		}
	});

	it("refuses dropSession immediately on a readOnly SessionManager without deleting files or acquiring leases", async () => {
		using tempDir = TempDir.createSync("session-lease-readonly-drop-");
		const dir = tempDir.path();
		const file = await seedSession(dir);
		const artifactsDir = file.slice(0, -".jsonl".length);
		await fs.mkdir(artifactsDir, { recursive: true });
		const artifactFile = path.join(artifactsDir, "0.txt");
		await fs.writeFile(artifactFile, "preserved artifact", "utf8");

		const readOnlyManager = await SessionManager.open(file, dir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			readOnly: true,
		});
		try {
			await expect(readOnlyManager.dropSession(file)).rejects.toThrow(/read-only/i);
			expect(await fs.readFile(file, "utf8")).toContain("initial assistant");
			expect(await fs.readFile(artifactFile, "utf8")).toBe("preserved artifact");

			const canonical = await fs.realpath(file);
			await expect(fs.lstat(sessionLeaseLockDirectory(canonical))).rejects.toThrow();
		} finally {
			await readOnlyManager.close();
		}
	});

	it("does not half-apply state or drop the current lease when standalone restoreState cannot acquire the snapshot lease", async () => {
		using tempDir = TempDir.createSync("session-lease-restore-rollback-");
		const dir = tempDir.path();
		const fileA = await seedSession(dir);
		const fileB = await seedSession(dir);

		const manager = await SessionManager.open(fileA, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
		try {
			const idA = manager.getSessionId();
			const snapshotA = manager.captureState();
			await manager.setSessionFile(fileB);
			const idB = manager.getSessionId();

			// Another writer claims A after an un-transacted switch released A's lease.
			const contenderA = await acquireSessionLease(fileA);
			try {
				expect(() => manager.restoreState(snapshotA)).toThrow(SessionLeaseError);
				// Manager stays completely intact on B with B's writer lease still held.
				expect(manager.getSessionFile()).toBe(fileB);
				expect(manager.getSessionId()).toBe(idB);
				expect(manager.hasWriterLease()).toBe(true);
				await expect(acquireSessionLease(fileB)).rejects.toThrow(SessionLeaseError);
			} finally {
				await contenderA.release();
			}

			// Once the contender releases A, rollback reacquires A's lease and releases B cleanly.
			manager.restoreState(snapshotA);
			expect(manager.getSessionFile()).toBe(fileA);
			expect(manager.getSessionId()).toBe(idA);
			expect(manager.hasWriterLease()).toBe(true);
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);
			const checkB = await acquireSessionLease(fileB);
			await checkB.release();

			// Also verify same-tick synchronous reacquire after releaseSync() on an async-acquired lease.
			await manager.setSessionFile(fileB);
			const snapshotB = manager.captureState();
			manager.restoreState(snapshotA);
			const immediateSyncB = acquireSessionLeaseSync(fileB);
			immediateSyncB.releaseSync();
			const asyncAfterSyncB = await acquireSessionLease(fileB);
			await asyncAfterSyncB.release();
			manager.restoreState(snapshotB);
			expect(manager.hasWriterLease()).toBe(true);
		} finally {
			await manager.close();
		}
	}, 15_000);

	it("keeps the outgoing writer lease held across a writer-lease transaction until commit or rollback", async () => {
		using tempDir = TempDir.createSync("session-lease-tx-");
		const dir = tempDir.path();
		const fileA = await seedSession(dir);
		const fileB = await seedSession(dir);

		const manager = await SessionManager.open(fileA, dir, undefined, { suppressBreadcrumb: true, writerLease: true });
		try {
			const snapshotA = manager.captureState();
			const tx = manager.beginWriterLeaseTransaction();
			await manager.setSessionFile(fileB);

			// Both A (stashed) and B (active) stay leased while the switch transaction is open,
			// so another writer cannot steal A before a partial-switch rollback completes.
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);
			await expect(acquireSessionLease(fileB)).rejects.toThrow(SessionLeaseError);

			// Rolling back restores A's stashed lease directly and releases B cleanly.
			manager.restoreState(snapshotA);
			await tx.rollback();
			expect(manager.getSessionFile()).toBe(fileA);
			expect(manager.hasWriterLease()).toBe(true);
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);
			const checkB = await acquireSessionLease(fileB);
			await checkB.release();

			// Committing a successful switch releases A and keeps B leased.
			const tx2 = manager.beginWriterLeaseTransaction();
			await manager.setSessionFile(fileB);
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);
			await tx2.commit();
			const checkA = await acquireSessionLease(fileA);
			await checkA.release();
			await expect(acquireSessionLease(fileB)).rejects.toThrow(SessionLeaseError);
		} finally {
			await manager.close();
		}
	});

	it("refcounts overlapping temporary mutation leases on non-leased managers until depth reaches zero", async () => {
		using tempDir = TempDir.createSync("session-lease-temp-depth-");
		const dirA = path.join(tempDir.path(), "dir-a");
		const dirB = path.join(tempDir.path(), "dir-b");
		await fs.mkdir(dirA, { recursive: true });
		await fs.mkdir(dirB, { recursive: true });
		const fileA = await seedSession(dirA);

		const titleEntered = Promise.withResolvers<void>();
		const releaseTitle = Promise.withResolvers<void>();
		const moveEntered = Promise.withResolvers<void>();
		const releaseMove = Promise.withResolvers<void>();
		let blockMoveRename = false;

		class GatedTempLeaseStorage extends FileSessionStorage {
			override async updateSessionTitle(sessionFile: string, update: SessionTitleUpdate): Promise<void> {
				titleEntered.resolve();
				await releaseTitle.promise;
				await super.updateSessionTitle(sessionFile, update);
			}

			override async moveSessionWithArtifacts(oldPath: string, newPath: string): Promise<void> {
				if (blockMoveRename) {
					moveEntered.resolve();
					await releaseMove.promise;
				}
				await super.moveSessionWithArtifacts(oldPath, newPath);
			}
		}

		const storage = new GatedTempLeaseStorage();
		const manager = await SessionManager.open(fileA, dirA, storage, { suppressBreadcrumb: true });
		try {
			// Op A: async setSessionName acquires the temporary mutation lease (depth = 1).
			const titlePromise = manager.setSessionName("Overlap Title", "user");
			await titleEntered.promise;

			// Op B: moveTo joins the same temporary mutation lease (depth = 2) and waits on
			// #drainAndCloseWriter() until Op A completes on #diskTail.
			blockMoveRename = true;
			const movePromise = manager.moveTo(dirB, dirB);
			await sleep(20);

			// Release Op A first: depth decrements 2 -> 1, so Op A MUST NOT release fileA's lease!
			releaseTitle.resolve();
			await titlePromise;
			await moveEntered.promise;

			// While Op B is still executing inside #withMutationLease(fileA), fileA must STILL be leased.
			await expect(acquireSessionLease(fileA)).rejects.toThrow(SessionLeaseError);

			// Once Op B exits, depth decrements 1 -> 0 and both leases are cleanly released.
			releaseMove.resolve();
			await movePromise;
			const movedFile = manager.getSessionFile()!;
			const probeOld = await acquireSessionLease(fileA);
			await probeOld.release();
			const probeNew = await acquireSessionLease(movedFile);
			await probeNew.release();
		} finally {
			releaseTitle.resolve();
			releaseMove.resolve();
			await manager.close();
		}
	});

	it("does not self-refuse synchronous appends during a non-leased manager's async temp-lease acquire or release", async () => {
		using tempDir = TempDir.createSync("session-lease-temp-sync-append-");
		const dir = tempDir.path();
		const file = await seedSession(dir);

		const titleFinished = Promise.withResolvers<void>();
		let appendedDuringRelease = false;

		class ReleaseHookStorage extends FileSessionStorage {
			override async updateSessionTitle(sessionFile: string, update: SessionTitleUpdate): Promise<void> {
				await super.updateSessionTitle(sessionFile, update);
				// Immediately after updateSessionTitle resolves, #withMutationLease enters its
				// finally block and begins releasing the temporary lease asynchronously.
				// Queue a synchronous append on the very next microtask (during async release).
				queueMicrotask(() => {
					if (!appendedDuringRelease) {
						appendedDuringRelease = true;
						manager.appendMessage(userMessage("appended during async release"));
						titleFinished.resolve();
					}
				});
			}
		}

		const manager = await SessionManager.open(file, dir, new ReleaseHookStorage(), { suppressBreadcrumb: true });
		try {
			// 1. Trigger async temp-lease acquire via setSessionName, and immediately append
			// synchronously while acquireSessionLease is still in flight (inProcessPending).
			const titlePromise = manager.setSessionName("Live Title", "user");
			manager.appendMessage(userMessage("appended during async acquire"));

			await Promise.all([titlePromise, titleFinished.promise]);
			await manager.flush();

			const entries = await loadEntriesFromFile(file);
			const userTexts = entries
				.filter((entry): entry is Extract<typeof entry, { type: "message" }> => entry.type === "message")
				.filter(
					(
						entry,
					): entry is Extract<typeof entry, { type: "message" }> & {
						message: { role: "user"; content: unknown };
					} => entry.message.role === "user",
				)
				.map(entry => (typeof entry.message.content === "string" ? entry.message.content : ""));
			expect(userTexts).toContain("appended during async acquire");
			expect(userTexts).toContain("appended during async release");

			// 2. Confirm a genuinely foreign writer still refuses this non-leased manager.
			const foreign = await acquireSessionLease(file);
			try {
				manager.appendMessage(userMessage("blocked by foreign writer"));
				await expect(manager.flush()).rejects.toThrow(SessionLeaseError);
			} finally {
				await foreign.release();
			}
		} finally {
			await manager.close();
		}
	});
});
