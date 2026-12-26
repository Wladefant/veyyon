import { expect, it } from "bun:test";
import { IndexedSessionStorage, type SessionStorageBackend } from "@veyyon/kernel/session/indexed-session-storage";

const path = "journal.jsonl";
const failure = new Error("backend unavailable");

function storageWith(overrides: Partial<SessionStorageBackend>) {
	return new IndexedSessionStorage({
		async init() {},
		async loadIndex() {
			return [];
		},
		async readFull() {
			return null;
		},
		async readSlices() {
			return ["", ""];
		},
		async writeFull() {},
		async append() {},
		async updateSessionTitle() {},
		async truncate() {},
		async remove() {},
		async move() {},
		...overrides,
	});
}

it("removes a failed first publication before confirmation rejects", async () => {
	const storage = storageWith({
		async writeFull() {
			throw failure;
		},
	});
	storage.writeTextSync(path, "first");
	expect(storage.existsSync(path)).toBe(true);
	await expect(storage.confirmWrites(path)).rejects.toBe(failure);
	expect(storage.existsSync(path)).toBe(false);
});

it("restores the previous stat after a queued overwrite fails", async () => {
	const storage = storageWith({
		async writeFull(_, content) {
			if (content === "replacement") throw failure;
		},
	});
	storage.writeTextSync(path, "old");
	await storage.confirmWrites(path);
	const before = storage.statSync(path);
	storage.writeTextSync(path, "replacement");
	expect(storage.statSync(path).size).toBe(11);
	await expect(storage.confirmWrites(path)).rejects.toBe(failure);
	expect(storage.statSync(path)).toEqual(before);
});

it("undoes the optimistic byte count when an append fails", async () => {
	const storage = storageWith({
		async append() {
			throw failure;
		},
	});
	storage.writeTextSync(path, "old");
	await storage.confirmWrites(path);
	const writer = storage.openWriter(path);
	const pending = writer.append("more\n");
	expect(storage.statSync(path).size).toBe(8);
	await expect(pending).rejects.toBe(failure);
	expect(storage.statSync(path).size).toBe(3);
	await expect(writer.close()).rejects.toBe(failure);
});

it("keeps a newer publication when the earlier write fails", async () => {
	const first = Promise.withResolvers<void>();
	const storage = storageWith({ writeFull: (_, content) => (content === "old" ? first.promise : Promise.resolve()) });
	storage.writeTextSync(path, "old");
	const earlier = storage.confirmWrites(path);
	storage.writeTextSync(path, "newer");
	const later = storage.confirmWrites(path);
	first.reject(failure);
	await expect(earlier).rejects.toBe(failure);
	await later;
	expect(storage.statSync(path).size).toBe(5);
});

it("confirms deferred publication only after the backend completes for this path", async () => {
	const pending = Promise.withResolvers<void>();
	const storage = storageWith({ writeFull: () => pending.promise });
	expect(storage.defersSyncPublish).toBe(true);
	storage.writeTextSync(path, "body");
	let confirmed = false;
	const confirmation = storage.confirmWrites(path).then(() => {
		confirmed = true;
	});
	await storage.confirmWrites("other.jsonl");
	expect(confirmed).toBe(false);
	pending.resolve();
	await confirmation;
	expect(confirmed).toBe(true);
});

it("removes the optimistic entry when both queued publications fail", async () => {
	const storage = storageWith({
		async writeFull() {
			throw failure;
		},
	});
	storage.writeTextSync(path, "first");
	storage.writeTextSync(path, "second");
	expect(storage.statSync(path).size).toBe(6);
	await expect(storage.confirmWrites(path)).rejects.toBe(failure);
	expect(storage.existsSync(path)).toBe(false);
});

it("restores the durable stat when both pipelined appends fail", async () => {
	const storage = storageWith({
		async append() {
			throw failure;
		},
	});
	storage.writeTextSync(path, "old");
	await storage.confirmWrites(path);
	const before = storage.statSync(path);
	const writer = storage.openWriter(path);
	const first = writer.append("one\n");
	const second = writer.append("two\n");
	expect(storage.statSync(path).size).toBe(11);
	// Observe both rejections before Bun's first .rejects matcher can drain the microtask queue.
	for (const result of await Promise.allSettled([first, second])) {
		expect(result.status).toBe("rejected");
		if (result.status === "rejected") expect(result.reason).toBe(failure);
	}
	await expect(writer.close()).rejects.toBe(failure);
	expect(storage.statSync(path)).toEqual(before);
});

it("restores the durable stat before a burst of failed appends settles", async () => {
	const storage = storageWith({
		async append() {
			throw failure;
		},
	});
	storage.writeTextSync(path, "old");
	await storage.confirmWrites(path);
	const before = storage.statSync(path);
	const errors: Error[] = [];
	const writer = storage.openWriter(path, { onError: err => errors.push(err) });
	const appends = Array.from({ length: 10 }, () => writer.append("one\n"));
	expect(storage.statSync(path).size).toBe(43);
	const results = await Promise.allSettled(appends);
	expect(storage.statSync(path)).toEqual(before);
	await expect(writer.close()).rejects.toBe(failure);
	expect(storage.statSync(path)).toEqual(before);
	expect(errors).toEqual([failure]);
	for (const result of results) {
		expect(result.status).toBe("rejected");
		if (result.status === "rejected") expect(result.reason).toBe(failure);
	}
});
