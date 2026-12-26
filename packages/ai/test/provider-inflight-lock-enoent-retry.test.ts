import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __providerInFlightForTesting as locks } from "@veyyon/ai/stream";
import * as atomic from "@veyyon/utils/atomic-write";

const provider = "lock-race";
let root: string;
let lockDir: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "lock-race-"));
	locks.setRoot(root);
	lockDir = locks.lockDir(provider);
});

afterEach(async () => {
	vi.restoreAllMocks();
	locks.setRoot(undefined);
	await fs.rm(root, { recursive: true, force: true });
});

async function expectUsableLock(): Promise<void> {
	const release = await locks.acquireLock(provider);
	const info = JSON.parse(await fs.readFile(path.join(lockDir, "info.json"), "utf8"));
	expect(info.pid).toBe(process.pid);
	await release();
	await expect(fs.stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
}

async function vanish(): Promise<never> {
	await fs.rmdir(lockDir);
	throw Object.assign(new Error("Lock disappeared"), { code: "ENOENT" });
}

it("reacquires a directory lost before the identity read", async () => {
	vi.spyOn(fs, "stat").mockImplementationOnce(vanish);
	await expectUsableLock();
});

it("reacquires a directory lost while writing lock info", async () => {
	vi.spyOn(atomic, "atomicWriteFile").mockImplementationOnce(vanish);
	await expectUsableLock();
});

it("propagates a permission error and releases the unclaimed directory", async () => {
	const denied = Object.assign(new Error("Write denied"), { code: "EACCES" });
	vi.spyOn(atomic, "atomicWriteFile").mockRejectedValueOnce(denied);
	await expect(locks.acquireLock(provider)).rejects.toBe(denied);
	await expect(fs.stat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("stops after three retries when the directory keeps disappearing", async () => {
	vi.spyOn(fs, "stat")
		.mockImplementationOnce(vanish)
		.mockImplementationOnce(vanish)
		.mockImplementationOnce(vanish)
		.mockImplementationOnce(vanish);
	await expect(locks.acquireLock(provider)).rejects.toMatchObject({ code: "ENOENT" });
});

it("honors cancellation before retrying", async () => {
	const reason = new Error("Cancelled");
	const controller = new AbortController();
	vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
		controller.abort(reason);
		return vanish();
	});
	await expect(locks.acquireLock(provider, controller.signal)).rejects.toBe(reason);
});
