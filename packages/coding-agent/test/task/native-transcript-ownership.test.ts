import { expect, it, spyOn, test, vi } from "bun:test";
import { execFile } from "node:child_process";
import { promises as fsPromises } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { TempDir, tryWithFileLock, withFileLock } from "@veyyon/utils";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

interface OwnerSyncBarrier {
	started: Promise<void>;
	release(): void;
	restore(): void;
}

function pauseOwnerRecordSync(ownerDir: string, transcript: string): OwnerSyncBarrier {
	const syncStarted = Promise.withResolvers<void>();
	const allowSync = Promise.withResolvers<void>();
	const openFile = fs.open;
	const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
		const handle = await openFile(...args);
		const candidate = path.dirname(String(args[0]));
		if (
			path.dirname(candidate) === ownerDir &&
			path.basename(candidate).startsWith(`${transcript}.lock.candidate-`)
		) {
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				syncStarted.resolve();
				await allowSync.promise;
				await sync();
			};
		}
		return handle;
	});
	return { started: syncStarted.promise, release: allowSync.resolve, restore: () => openSpy.mockRestore() };
}

it("opens 19 siblings while another native owner is waiting for its record to sync", async () => {
	const dir = TempDir.createSync("native-transcript-owner-sync-");
	const artifacts = dir.join("artifacts");
	await fs.mkdir(artifacts);
	const canonical = await fs.realpath(artifacts);
	const ownerDir = `${canonical}.native-owners`;
	const slow = "slow.jsonl";
	const sync = pauseOwnerRecordSync(ownerDir, slow);
	const open = (name: string) =>
		SessionManager.open(path.join(canonical, name), undefined, undefined, {
			initialCwd: dir.path(),
			suppressBreadcrumb: true,
			exclusiveOwner: true,
			requireNew: true,
		});
	const stalled = open(slow);
	const siblings: Promise<SessionManager>[] = [];
	try {
		await Promise.race([
			sync.started,
			stalled.then(() => {
				throw new Error("Slow owner opened without reaching the sync barrier");
			}),
		]);
		const gate = await tryWithFileLock(`${canonical}.native-relocation`, async () => {});
		const names = Array.from({ length: 19 }, (_, index) => `child-${index}.jsonl`);
		siblings.push(...names.map(open));
		const opened = Promise.all(siblings);
		void opened.catch(() => {});
		// A staged record must not hold the gate used by a move.
		expect(gate.acquired).toBe(true);
		const managers = await opened;
		await Promise.all(managers.map(manager => manager.ensureOnDisk()));
		const liveOwners = (await fs.readdir(ownerDir)).filter(name => name.endsWith(".lock")).sort();
		expect(liveOwners).toEqual(names.map(name => `${name}.lock`).sort());
		await expect(fs.stat(path.join(canonical, slow))).rejects.toMatchObject({ code: "ENOENT" });
		sync.release();
		const last = await stalled;
		await last.ensureOnDisk();
		expect(await fs.readFile(path.join(canonical, slow), "utf8")).toContain('"type":"session"');
	} finally {
		sync.release();
		sync.restore();
		const settled = await Promise.allSettled([stalled, ...siblings]);
		await Promise.allSettled(
			settled.flatMap(result => (result.status === "fulfilled" ? [result.value.close()] : [])),
		);
		dir.removeSync();
	}
}, 20_000);

const run = promisify(execFile);
const sessionManagerUrl = new URL("../../../../kernel/src/session/session-manager.ts", import.meta.url);
const probe = `
	import { SessionManager } from ${JSON.stringify(sessionManagerUrl.href)};
	const [file, cwd] = process.argv.slice(1);
	try {
		const session = await SessionManager.open(file, undefined, undefined, { initialCwd: cwd, exclusiveOwner: true });
		await session.close();
		console.log("opened");
	} catch (error) {
		console.log(error.message);
	}
`;

interface ResolutionWatch {
	reached: Promise<void>;
	restore(): void;
}

function watchTranscriptResolution(files: readonly string[]): ResolutionWatch {
	const remaining = [...files];
	let pending = remaining.length;
	const reached = Promise.withResolvers<void>();
	const realpath = fsPromises.realpath;
	const observe = (...args: Parameters<typeof realpath>) => {
		const resolved = realpath(...args);
		const index = remaining.indexOf(String(args[0]));
		if (index >= 0) {
			remaining.splice(index, 1);
			void resolved.then(() => {
				if (--pending === 0) reached.resolve();
			}, reached.reject);
		}
		return resolved;
	};
	// The wrapper forwards the arguments and returns the original promise for every overload.
	const spy = spyOn(fsPromises, "realpath").mockImplementation(observe as typeof realpath);
	return { reached: reached.promise, restore: () => spy.mockRestore() };
}

it("rejects a second owner of the same native transcript without blocking an unrelated transcript", async () => {
	const dir = TempDir.createSync("native-transcript-ownership-");
	const { env, cleanup } = hermeticSpawnEnv();
	const alias = path.join(dir.path(), "alias");
	const actual = path.join(dir.path(), "actual");
	const file = path.join(alias, "agent.jsonl");
	const otherFile = path.join(dir.path(), "other-agent.jsonl");
	const options = { initialCwd: dir.path(), exclusiveOwner: true };
	const openFromAnotherProcess = async (filePath: string) => {
		const { stdout } = await run(process.execPath, ["--eval", probe, filePath, dir.path()], { env, timeout: 5_000 });
		return stdout.trim();
	};
	let owner: SessionManager | undefined;
	try {
		await fs.mkdir(actual);
		await fs.symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
		owner = await SessionManager.open(file, undefined, undefined, options);
		await owner.ensureOnDisk();
		expect(await openFromAnotherProcess(file)).toContain("Failed to acquire lock");
		expect(await openFromAnotherProcess(path.join(actual, "agent.jsonl"))).toContain("Failed to acquire lock");
		expect(await openFromAnotherProcess(otherFile)).toBe("opened");
		await owner.close();
		owner = undefined;
		expect(await openFromAnotherProcess(file)).toBe("opened");
	} finally {
		await owner?.close();
		cleanup();
		dir.removeSync();
	}
}, 20_000);

it("refuses to move a root session directory while a child native transcript has an active owner", async () => {
	const dir = TempDir.createSync("native-transcript-move-");
	const { env, cleanup } = hermeticSpawnEnv();
	const cwdA = path.join(dir.path(), "cwd-a");
	const cwdB = path.join(dir.path(), "cwd-b");
	const sessionDirA = path.join(dir.path(), "sessions-a");
	const sessionDirB = path.join(dir.path(), "sessions-b");
	const openFromAnotherProcess = async (filePath: string, cwd: string) => {
		const { stdout } = await run(process.execPath, ["--eval", probe, filePath, cwd], { env, timeout: 5_000 });
		return stdout.trim();
	};
	let root: SessionManager | undefined;
	let child: SessionManager | undefined;
	try {
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		root = SessionManager.create(cwdA, sessionDirA);
		await root.ensureOnDisk();
		const rootSessionFile = root.getSessionFile();
		const rootArtifactsDir = root.getArtifactsDir();
		expect(rootSessionFile).toBeDefined();
		expect(rootArtifactsDir).not.toBeNull();
		await fs.mkdir(rootArtifactsDir!, { recursive: true });

		const childFile = path.join(rootArtifactsDir!, "agent.jsonl");
		child = await SessionManager.open(childFile, undefined, undefined, {
			initialCwd: cwdA,
			suppressBreadcrumb: true,
			exclusiveOwner: true,
		});
		await child.ensureOnDisk();

		const movedJournal = path.join(sessionDirB, path.basename(rootSessionFile!));
		const movedArtifactsDir = path.join(sessionDirB, path.basename(rootArtifactsDir!));
		const movedChildFile = path.join(movedArtifactsDir, "agent.jsonl");

		await expect(root.moveTo(cwdB, sessionDirB)).rejects.toThrow(/active native transcript/);
		expect(root.getSessionFile()).toBe(rootSessionFile);
		expect(root.getArtifactsDir()).toBe(rootArtifactsDir);
		expect(root.getCwd()).toBe(cwdA);
		await expect(fs.stat(rootSessionFile!)).resolves.toBeDefined();
		await expect(fs.stat(childFile)).resolves.toBeDefined();
		await expect(fs.stat(movedJournal)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(movedArtifactsDir)).rejects.toMatchObject({ code: "ENOENT" });

		const relocationGate = `${await fs.realpath(rootArtifactsDir!)}.native-relocation`;
		const activeChild = child;
		child = undefined;
		await withFileLock(relocationGate, () => activeChild.close());

		await root.moveTo(cwdB, sessionDirB);
		expect(root.getSessionFile()).toBe(movedJournal);
		expect(root.getArtifactsDir()).toBe(movedArtifactsDir);
		expect(root.getCwd()).toBe(cwdB);
		await expect(fs.stat(movedJournal)).resolves.toBeDefined();
		await expect(fs.stat(movedChildFile)).resolves.toBeDefined();
		await expect(fs.stat(rootSessionFile!)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(rootArtifactsDir!)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await openFromAnotherProcess(movedChildFile, cwdB)).toBe("opened");
	} finally {
		await child?.close();
		await root?.close();
		cleanup();
		dir.removeSync();
	}
}, 20_000);

test.each([6, 14])(
	"opens %i siblings across a slow relocation gate and rejects only the duplicate",
	async count => {
		const dir = TempDir.createSync("native-transcript-coalesce-");
		const cwd = path.join(dir.path(), "cwd");
		const artifactsDir = path.join(dir.path(), "artifacts");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(artifactsDir, { recursive: true });
		const canonicalDir = await fs.realpath(artifactsDir);
		const gateLockPath = `${canonicalDir}.native-relocation.lock`;
		const transcriptFiles = Array.from({ length: count }, (_, index) =>
			path.join(canonicalDir, `child-${index}.jsonl`),
		);
		const burstFiles = [...transcriptFiles, transcriptFiles[0]!];
		await Promise.all(transcriptFiles.map(file => fs.writeFile(file, "")));
		const resolution = watchTranscriptResolution(burstFiles);

		const originalRename = fs.rename;
		let gatePublishCount = 0;
		const gateArrived = Promise.withResolvers<void>();
		const gateRelease = Promise.withResolvers<void>();
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
			if (String(destination) === gateLockPath) {
				gatePublishCount += 1;
				if (gatePublishCount === 1) {
					gateArrived.resolve();
					await gateRelease.promise;
				}
			}
			return originalRename(source, destination);
		});

		let openBurstPromise: Promise<PromiseSettledResult<SessionManager>[]> | undefined;
		try {
			vi.useFakeTimers();
			openBurstPromise = Promise.allSettled(
				burstFiles.map(file =>
					SessionManager.open(file, undefined, undefined, {
						initialCwd: cwd,
						suppressBreadcrumb: true,
						exclusiveOwner: true,
					}),
				),
			);

			await Promise.race([
				Promise.all([gateArrived.promise, resolution.reached]),
				openBurstPromise.then(() => {
					throw new Error("Native opens finished without reaching the relocation gate");
				}),
			]);
			// Drain the continuations of the realpath calls before firing queued watchdogs.
			await fs.stat(canonicalDir);
			vi.advanceTimersByTime(5_250);
			vi.useRealTimers();
			gateRelease.resolve();

			const settled = await openBurstPromise;
			const managers = settled.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));

			expect(
				settled.slice(1, count).flatMap(result => (result.status === "rejected" ? [String(result.reason)] : [])),
			).toEqual([]);

			const duplicateResults = [settled[0]!, settled[count]!];
			const duplicateFulfilled = duplicateResults.filter(
				(result): result is PromiseFulfilledResult<SessionManager> => result.status === "fulfilled",
			);
			const duplicateRejected = duplicateResults.filter(
				(result): result is PromiseRejectedResult => result.status === "rejected",
			);
			expect(duplicateFulfilled).toHaveLength(1);
			expect(duplicateRejected).toHaveLength(1);
			expect(String(duplicateRejected[0]!.reason)).toContain("Failed to acquire lock");

			expect(managers).toHaveLength(count);

			await Promise.all(managers.map(manager => manager.ensureOnDisk()));
			expect(managers.map(manager => manager.getSessionFile()).sort()).toEqual(transcriptFiles.toSorted());
			const owners = await fs.readdir(`${canonicalDir}.native-owners`);
			expect(owners.sort()).toEqual(transcriptFiles.map(file => `${path.basename(file)}.lock`).sort());
			for (const file of transcriptFiles) {
				expect(await fs.readFile(file, "utf8")).toContain('"type":"session"');
			}
		} finally {
			vi.useRealTimers();
			resolution.restore();
			gateRelease.resolve();
			renameSpy.mockRestore();
			const settled = (await openBurstPromise) ?? [];
			await Promise.allSettled(
				settled.flatMap(result => (result.status === "fulfilled" ? [result.value.close()] : [])),
			);
			dir.removeSync();
		}
	},
	20_000,
);

it("keeps native owner publication behind both relocation gates through the move", async () => {
	const dir = TempDir.createSync("native-transcript-move-gate-");
	const cwdA = path.join(dir.path(), "cwd-a");
	const cwdB = path.join(dir.path(), "cwd-b");
	const sessionDirA = path.join(dir.path(), "sessions-a");
	const sessionDirB = path.join(dir.path(), "sessions-b");
	const movePaused = Promise.withResolvers<void>();
	const moveRelease = Promise.withResolvers<void>();
	const storage = new FileSessionStorage();
	const moveStorage = storage.moveSessionWithArtifacts.bind(storage);
	storage.moveSessionWithArtifacts = async (from, to) => {
		await moveStorage(from, to);
		movePaused.resolve();
		await moveRelease.promise;
	};

	let root: SessionManager | undefined;
	let move: Promise<void> | undefined;
	const opens: Promise<SessionManager>[] = [];
	const managers: SessionManager[] = [];
	let resolution: ResolutionWatch | undefined;
	try {
		await fs.mkdir(cwdA);
		await fs.mkdir(cwdB);
		root = SessionManager.create(cwdA, sessionDirA, storage);
		await root.ensureOnDisk();
		const source = root.getArtifactsDir()!;
		const target = path.join(sessionDirB, path.basename(source));
		await fs.mkdir(source, { recursive: true });
		await fs.writeFile(path.join(source, "artifact.txt"), "kept");
		move = root.moveTo(cwdB, sessionDirB);
		await Promise.race([
			movePaused.promise,
			move.then(() => {
				throw new Error("Move finished without entering the storage barrier");
			}),
		]);

		const files = [path.join(source, "child.jsonl"), path.join(target, "child.jsonl")];
		await fs.mkdir(source, { recursive: true });
		await Promise.all(files.map(file => fs.writeFile(file, "")));
		resolution = watchTranscriptResolution(files);
		for (const file of files) {
			const open = SessionManager.open(file, undefined, undefined, {
				initialCwd: cwdA,
				suppressBreadcrumb: true,
				exclusiveOwner: true,
			}).then(manager => {
				managers.push(manager);
				return manager;
			});
			opens.push(open);
		}
		const opened = Promise.all(opens);
		await Promise.race([resolution.reached, opened]);
		expect(managers).toHaveLength(0);
		const canonicalRoot = await fs.realpath(dir.path());
		for (const directory of [source, target]) {
			const canonicalDirectory = path.join(canonicalRoot, path.relative(dir.path(), directory));
			const owners = await fs.readdir(`${canonicalDirectory}.native-owners`).catch(error => {
				if (error.code !== "ENOENT") throw error;
				return [];
			});
			expect(owners.filter(name => name.endsWith(".lock") || name.endsWith(".lock.transition"))).toEqual([]);
		}

		moveRelease.resolve();
		await move;
		expect(await opened).toHaveLength(2);
		expect(await fs.readFile(path.join(target, "artifact.txt"), "utf8")).toBe("kept");
		const journal = await fs.readFile(root.getSessionFile()!, "utf8");
		const header = journal
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line))
			.find(entry => entry.type === "session");
		expect(header).toMatchObject({ cwd: cwdB });
	} finally {
		resolution?.restore();
		moveRelease.resolve();
		await Promise.allSettled([move, ...opens]);
		await Promise.allSettled([...managers.map(manager => manager.close()), root?.close()]);
		dir.removeSync();
	}
}, 20_000);

test.each([false, true])(
	"rejects a staged open after a source move (source directory recreated: %s)",
	async recreateSource => {
		const dir = TempDir.createSync("native-transcript-moved-during-sync-");
		const cwdB = dir.join("cwd-b");
		const sessionDirB = dir.join("sessions-b");
		let root: SessionManager | undefined;
		let stalled: Promise<SessionManager> | undefined;
		let sync: OwnerSyncBarrier | undefined;
		try {
			await fs.mkdir(cwdB);
			root = SessionManager.create(dir.path(), dir.join("sessions-a"));
			await root.ensureOnDisk();
			const source = root.getArtifactsDir()!;
			await fs.mkdir(source);
			await fs.writeFile(path.join(source, "artifact.txt"), "kept");
			const ownerDir = `${await fs.realpath(source)}.native-owners`;
			const child = "child.jsonl";
			const file = path.join(source, child);
			sync = pauseOwnerRecordSync(ownerDir, child);
			stalled = SessionManager.open(file, undefined, undefined, {
				initialCwd: dir.path(),
				suppressBreadcrumb: true,
				exclusiveOwner: true,
				requireNew: true,
			});
			await Promise.race([
				sync.started,
				stalled.then(() => {
					throw new Error("Source child opened without reaching the sync barrier");
				}),
			]);

			await root.moveTo(cwdB, sessionDirB);
			expect(root.getArtifactsDir()).toBe(path.join(sessionDirB, path.basename(source)));
			expect(await fs.readFile(path.join(root.getArtifactsDir()!, "artifact.txt"), "utf8")).toBe("kept");
			await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" });
			if (recreateSource) await fs.mkdir(source);

			sync.release();
			await expect(stalled).rejects.toThrow("artifact directory changed");
			expect(await fs.readdir(ownerDir)).toEqual([]);
			await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			sync?.release();
			sync?.restore();
			const child = await stalled?.catch(() => undefined);
			await child?.close();
			await root?.close();
			dir.removeSync();
		}
	},
	20_000,
);

it("bounds relocation-gate release while keeping queued opens and moves fenced until retirement finishes", async () => {
	const dir = TempDir.createSync("native-transcript-delayed-release-");
	const cwdA = dir.join("cwd-a");
	const cwdB = dir.join("cwd-b");
	const sessionDirA = dir.join("sessions-a");
	const sessionDirB = dir.join("sessions-b");
	const paceCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	const driveFakeClock = async <T>(work: Promise<T>): Promise<T> => {
		let settled = false;
		const outcome = work.then(
			value => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		);
		void outcome.then(() => {
			settled = true;
		});
		for (let step = 0; !settled; step++) {
			if (step === 10_000) throw new Error("work did not settle within fake clock budget");
			Atomics.wait(paceCell, 0, 0, 1);
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			if (!settled) vi.advanceTimersByTime(10);
		}
		const result = await outcome;
		if (!result.ok) throw result.error;
		return result.value;
	};

	let root: SessionManager | undefined;
	const openedManagers: SessionManager[] = [];
	const gateRetireEntered = Promise.withResolvers<void>();
	const gateRetireBarrier = Promise.withResolvers<void>();
	const pendingOpens: Promise<unknown>[] = [];
	try {
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		root = SessionManager.create(cwdA, sessionDirA);
		await root.ensureOnDisk();
		const source = root.getArtifactsDir()!;
		await fs.mkdir(source, { recursive: true });
		const canonicalSource = await fs.realpath(source);
		const gateLockPath = `${canonicalSource}.native-relocation.lock`;
		const gateTransitionPath = `${gateLockPath}.transition`;

		vi.useFakeTimers();
		vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ms);
			return promise;
		}) as typeof Bun.sleep);
		const flushRealIoUntil = async (work: Promise<unknown>, maxTurns: number): Promise<boolean> => {
			let settled = false;
			void work.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			for (let step = 0; step < maxTurns && !settled; step++) {
				Atomics.wait(paceCell, 0, 0, 1);
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			}
			return settled;
		};

		const realRename = fs.rename;
		let delayedOnce = false;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (!delayedOnce && String(from) === gateLockPath && String(to) === gateTransitionPath) {
				delayedOnce = true;
				gateRetireEntered.resolve();
				await gateRetireBarrier.promise;
			}
			return realRename(from, to);
		});

		const openChild = (name: string) => {
			const opening = SessionManager.open(path.join(canonicalSource, name), undefined, undefined, {
				initialCwd: cwdA,
				suppressBreadcrumb: true,
				exclusiveOwner: true,
				requireNew: true,
			}).then(manager => {
				openedManagers.push(manager);
				return manager;
			});
			pendingOpens.push(opening.catch(() => undefined));
			return opening;
		};

		const wave1 = openChild("child-1.jsonl");
		await driveFakeClock(gateRetireEntered.promise);
		const releaseStartedAt = Date.now();

		let wave2Count = 0;
		const observeWave2 = (opening: Promise<SessionManager>) =>
			opening.then(manager => {
				wave2Count += 1;
				return manager;
			});
		const child2Open = observeWave2(openChild("child-2.jsonl"));
		const child3Contenders = Promise.allSettled([
			observeWave2(openChild("child-3.jsonl")),
			observeWave2(openChild("child-3.jsonl")),
		]);
		const duplicateChild1 = openChild("child-1.jsonl").then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error: String(error) }),
		);

		vi.advanceTimersByTime(2_050);
		const wave1Settled = await flushRealIoUntil(wave1, 5_000);
		expect(wave1Settled).toBe(true);
		expect(Date.now() - releaseStartedAt).toBe(2_050);
		const child1 = await wave1;
		await driveFakeClock(child1.ensureOnDisk());
		const duplicateActiveResult = await driveFakeClock(duplicateChild1);
		expect(duplicateActiveResult.ok).toBe(false);
		if (!duplicateActiveResult.ok) expect(duplicateActiveResult.error).toContain("Failed to acquire lock");
		expect(wave2Count).toBe(0);

		gateRetireBarrier.resolve();
		const [child2, child3Settled] = await driveFakeClock(Promise.all([child2Open, child3Contenders]));
		expect(wave2Count).toBe(2);
		const child3Fulfilled = child3Settled.filter(
			(result): result is PromiseFulfilledResult<SessionManager> => result.status === "fulfilled",
		);
		const child3Rejected = child3Settled.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		expect(child3Fulfilled).toHaveLength(1);
		expect(child3Rejected).toHaveLength(1);
		expect(String(child3Rejected[0]!.reason)).toContain("Failed to acquire lock");
		await Promise.all([
			driveFakeClock(child2.ensureOnDisk()),
			driveFakeClock(child3Fulfilled[0]!.value.ensureOnDisk()),
		]);
		const activeMove = await driveFakeClock(
			root.moveTo(cwdB, sessionDirB).then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error: String(error) }),
			),
		);
		expect(activeMove.ok).toBe(false);
		if (!activeMove.ok) expect(activeMove.error).toMatch(/active native transcript/);

		vi.restoreAllMocks();
		vi.useRealTimers();
		await Promise.all(openedManagers.splice(0).map(manager => manager.close()));
		await root.moveTo(cwdB, sessionDirB);
		const movedArtifacts = root.getArtifactsDir()!;
		for (const name of ["child-1.jsonl", "child-2.jsonl", "child-3.jsonl"]) {
			expect(await fs.readFile(path.join(movedArtifacts, name), "utf8")).toContain('"type":"session"');
		}
	} finally {
		gateRetireBarrier.resolve();
		vi.restoreAllMocks();
		vi.useRealTimers();
		await Promise.allSettled(pendingOpens);
		await Promise.allSettled([...openedManagers.map(manager => manager.close()), root?.close()]);
		dir.removeSync();
	}
}, 20_000);

it("hands off relocation-gate turns after detached retirement even when old cleanup outlives the 15s watchdog", async () => {
	const dir = TempDir.createSync("native-transcript-detached-retirement-");
	const cwdA = dir.join("cwd-a");
	const cwdB = dir.join("cwd-b");
	const sessionDirA = dir.join("sessions-a");
	const sessionDirB = dir.join("sessions-b");
	const paceCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	const driveFakeClock = async <T>(work: Promise<T>): Promise<T> => {
		let settled = false;
		const outcome = work.then(
			value => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		);
		void outcome.then(() => {
			settled = true;
		});
		for (let step = 0; !settled; step++) {
			if (step === 10_000) throw new Error("work did not settle within fake clock budget");
			Atomics.wait(paceCell, 0, 0, 1);
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			if (!settled) vi.advanceTimersByTime(10);
		}
		const result = await outcome;
		if (!result.ok) throw result.error;
		return result.value;
	};

	let root: SessionManager | undefined;
	const openedManagers: SessionManager[] = [];
	const gateRmdirEntered = Promise.withResolvers<void>();
	const gateRmdirBarrier = Promise.withResolvers<void>();
	const gateRmdirCompleted = Promise.withResolvers<void>();
	let gateRmdirStarted = false;
	const pendingOpens: Promise<unknown>[] = [];
	const pendingRmdirHooks: Promise<unknown>[] = [];
	try {
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		root = SessionManager.create(cwdA, sessionDirA);
		await root.ensureOnDisk();
		const source = root.getArtifactsDir()!;
		await fs.mkdir(source, { recursive: true });
		const canonicalSource = await fs.realpath(source);
		const gateLockPath = `${canonicalSource}.native-relocation.lock`;
		const gateTransitionPath = `${gateLockPath}.transition`;
		const gateRetiredPrefix = `${gateLockPath}.retired-`;

		vi.useFakeTimers();
		vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ms);
			return promise;
		}) as typeof Bun.sleep);
		const flushRealIoUntil = async (work: Promise<unknown>, maxTurns: number): Promise<boolean> => {
			let settled = false;
			void work.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			for (let step = 0; step < maxTurns && !settled; step++) {
				Atomics.wait(paceCell, 0, 0, 1);
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			}
			return settled;
		};

		let cleanupCompleted = false;
		void gateRmdirCompleted.promise.then(() => {
			cleanupCompleted = true;
		});

		const realRmdir = fs.rmdir;
		let rmdirDelayedOnce = false;
		let matchedGateRmdirPath: string | undefined;
		spyOn(fs, "rmdir").mockImplementation(async (targetPath, options) => {
			const target = String(targetPath);
			if (!rmdirDelayedOnce && (target === gateTransitionPath || target.startsWith(gateRetiredPrefix))) {
				rmdirDelayedOnce = true;
				gateRmdirStarted = true;
				matchedGateRmdirPath = target;
				const hook = (async () => {
					gateRmdirEntered.resolve();
					await gateRmdirBarrier.promise;
					try {
						return await realRmdir(targetPath, options);
					} finally {
						gateRmdirCompleted.resolve();
					}
				})();
				pendingRmdirHooks.push(hook.catch(() => undefined));
				return hook;
			}
			return realRmdir(targetPath, options);
		});

		const openChild = (name: string) => {
			const opening = SessionManager.open(path.join(canonicalSource, name), undefined, undefined, {
				initialCwd: cwdA,
				suppressBreadcrumb: true,
				exclusiveOwner: true,
				requireNew: true,
			}).then(manager => {
				openedManagers.push(manager);
				return manager;
			});
			pendingOpens.push(opening.catch(() => undefined));
			return opening;
		};

		const wave1 = openChild("child-1.jsonl");
		await driveFakeClock(gateRmdirEntered.promise);
		const releaseStartedAt = Date.now();

		// Queue additional native transcript opens before the 2s release budget elapses.
		const child2Open = openChild("child-2.jsonl");
		const child3Open = openChild("child-3.jsonl");

		const [child1, child2, child3] = await driveFakeClock(Promise.all([wave1, child2Open, child3Open]));
		expect(cleanupCompleted).toBe(false);

		// Advance past the gate's 15s virtual watchdog while old cleanup remains pending.
		for (let elapsed = 0; elapsed < 15_500; elapsed += 500) {
			Atomics.wait(paceCell, 0, 0, 1);
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			vi.advanceTimersByTime(500);
		}
		expect(Date.now() - releaseStartedAt).toBeGreaterThanOrEqual(15_500);
		expect(cleanupCompleted).toBe(false);

		await driveFakeClock(Promise.all([child1.ensureOnDisk(), child2.ensureOnDisk(), child3.ensureOnDisk()]));
		for (const name of ["child-1.jsonl", "child-2.jsonl", "child-3.jsonl"]) {
			expect(await fs.readFile(path.join(canonicalSource, name), "utf8")).toContain('"type":"session"');
		}

		const duplicateChild1 = await driveFakeClock(
			openChild("child-1.jsonl").then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error: String(error) }),
			),
		);
		expect(duplicateChild1.ok).toBe(false);
		if (!duplicateChild1.ok) expect(duplicateChild1.error).toContain("Failed to acquire lock");

		const activeMove = await driveFakeClock(
			root.moveTo(cwdB, sessionDirB).then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error: String(error) }),
			),
		);
		expect(activeMove.ok).toBe(false);
		if (!activeMove.ok) expect(activeMove.error).toMatch(/active native transcript/);

		gateRmdirBarrier.resolve();
		expect(await flushRealIoUntil(gateRmdirCompleted.promise, 1_000)).toBe(true);
		expect(cleanupCompleted).toBe(true);
		if (matchedGateRmdirPath) {
			await expect(fs.lstat(matchedGateRmdirPath)).rejects.toThrow();
		}

		vi.restoreAllMocks();
		vi.useRealTimers();
		await Promise.all(openedManagers.splice(0).map(manager => manager.close()));
		await root.moveTo(cwdB, sessionDirB);
		const movedArtifacts = root.getArtifactsDir()!;
		for (const name of ["child-1.jsonl", "child-2.jsonl", "child-3.jsonl"]) {
			expect(await fs.readFile(path.join(movedArtifacts, name), "utf8")).toContain('"type":"session"');
		}
	} finally {
		if (!gateRmdirStarted) {
			gateRmdirEntered.resolve();
			gateRmdirCompleted.resolve();
		}
		gateRmdirBarrier.resolve();
		vi.restoreAllMocks();
		vi.useRealTimers();
		await Promise.allSettled([...pendingRmdirHooks, ...pendingOpens]);
		await Promise.allSettled([...openedManagers.map(manager => manager.close()), root?.close()]);
		dir.removeSync();
	}
}, 20_000);
