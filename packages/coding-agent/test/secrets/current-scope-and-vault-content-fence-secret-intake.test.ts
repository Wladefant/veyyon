import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	SecretIntakeBroker,
	type SecretIntakeContext,
	type SecretIntakeOperation,
} from "../../src/secrets/intake-broker";
import { sealSecretSubmission } from "../../src/secrets/intake-crypto";

const context: SecretIntakeContext = {
	ownerSessionId: "session-synthetic",
	projectId: "project-synthetic",
	actorId: "actor-synthetic",
};
const operation: SecretIntakeOperation = { tool: "synthetic-provider-login", purpose: "synthetic-auth" };
const databases: Database[] = [];

interface Harness {
	broker: SecretIntakeBroker;
	database: Database;
	values: Map<string, string>;
	privateOperations: string[];
	saveCalls: number;
}

function setup(
	options: {
		isCurrentScope?: () => boolean;
		now?: () => number;
		save?: (value: string) => Promise<void>;
		read?: (value: string) => Promise<string> | string;
		execute?: (value: string) => Promise<void> | void;
	} = {},
): Harness {
	const database = new Database(":memory:");
	databases.push(database);
	const values = new Map<string, string>();
	const privateOperations: string[] = [];
	const state = { saveCalls: 0 };
	const vault = {
		async saveVerified(_identity: unknown, value: string) {
			state.saveCalls++;
			await options.save?.(value);
			const itemId = "synthetic-item-id";
			values.set(itemId, value);
			return { itemId };
		},
		async readVerified(_identity: unknown, itemId: string) {
			const value = values.get(itemId);
			if (value === undefined) throw new Error("missing synthetic item");
			return options.read ? await options.read(value) : value;
		},
	};
	const protection = {
		async register(_value: string, _resource: string) {},
		async execute(value: string) {
			if (options.execute) {
				await options.execute(value);
			}
			privateOperations.push("execute");
		},
	};
	const broker = new SecretIntakeBroker({
		database,
		vault,
		protection,
		vaultCollection: "synthetic-collection",
		context,
		allowedOperations: [operation],
		now: options.now,
		isCurrentScope: options.isCurrentScope,
	});
	return {
		broker,
		database,
		values,
		privateOperations,
		get saveCalls() {
			return state.saveCalls;
		},
	};
}

async function pending(h: Harness, value: string) {
	const created = await h.broker.create(context, {
		purpose: operation.purpose,
		approvedTool: operation.tool,
		provider: "synthetic-provider",
		label: "synthetic label",
	});
	const submission = await sealSecretSubmission(created.request, value);
	return { created, submission };
}

afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

describe("secret intake current-scope and vault-content fences", () => {
	test("rejects every request and private operation after the current scope changes", async () => {
		let current = true;
		const h = setup({ isCurrentScope: () => current });
		const { created, submission } = await pending(h, "synthetic-value-scope");
		current = false;
		expect(() => h.broker.get(context, created.request.requestId)).toThrow("Secret intake request refused");
		await expect(h.broker.submit(context, submission)).rejects.toThrow("Secret intake request refused");
		await expect(h.broker.consume(context, "A".repeat(43), operation)).rejects.toThrow(
			"Secret intake request refused",
		);
		expect(h.privateOperations).toEqual([]);
	});

	test("stops submission when current scope changes across the vault-save await", async () => {
		let current = true;
		const saveStarted = Promise.withResolvers<void>();
		const saveSuspended = Promise.withResolvers<void>();
		const h = setup({
			isCurrentScope: () => current,
			save: async () => {
				saveStarted.resolve();
				await saveSuspended.promise;
			},
		});
		const { submission } = await pending(h, "synthetic-await-boundary-value");
		const submitting = h.broker.submit(context, submission);
		await saveStarted.promise;
		current = false;
		saveSuspended.resolve();
		await expect(submitting).rejects.toThrow("Secret intake vault verification failed");
		expect(h.privateOperations).toEqual([]);
	});

	test("refuses saved item content swapped after save despite unchanged identity and marks failed", async () => {
		const h = setup();
		const { created, submission } = await pending(h, "synthetic-original-value");
		const saved = await h.broker.submit(context, submission);
		expect(saved.secretRef).toBeDefined();
		h.values.set("synthetic-item-id", "synthetic-substituted-value");
		await expect(h.broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake private operation failed",
		);
		expect(h.privateOperations).toEqual([]);
		const after = h.broker.get(context, created.request.requestId);
		expect(after.request.status).toBe("failed");
		expect(after.secretRef).toBeUndefined();
		await expect(h.broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake request refused",
		);
	});

	test("marks failed or expired when consume errors after burning the one-use reference", async () => {
		const failing = setup({
			execute: () => {
				throw new Error("synthetic private command failed");
			},
		});
		const first = await pending(failing, "synthetic-exec-failure-value");
		const savedFirst = await failing.broker.submit(context, first.submission);
		await expect(failing.broker.consume(context, savedFirst.secretRef!, operation)).rejects.toThrow(
			"Secret intake private operation failed",
		);
		expect(failing.broker.get(context, first.created.request.requestId)).toEqual({
			request: { ...first.created.request, status: "failed" },
		});
		await expect(failing.broker.consume(context, savedFirst.secretRef!, operation)).rejects.toThrow(
			"Secret intake request refused",
		);

		let now = 1_000;
		let readCount = 0;
		const readStarted = Promise.withResolvers<void>();
		const readSuspended = Promise.withResolvers<void>();
		const expiring = setup({
			now: () => now,
			read: async value => {
				readCount++;
				if (readCount === 2) {
					readStarted.resolve();
					await readSuspended.promise;
				}
				return value;
			},
		});
		const second = await pending(expiring, "synthetic-consume-expiry-value");
		const savedSecond = await expiring.broker.submit(context, second.submission);
		const consuming = expiring.broker.consume(context, savedSecond.secretRef!, operation);
		await readStarted.promise;
		now = Date.parse(second.created.request.expiresAt) + 1;
		readSuspended.resolve();
		await expect(consuming).rejects.toThrow("Secret intake private operation failed");
		expect(expiring.privateOperations).toEqual([]);
		expect(expiring.broker.get(context, second.created.request.requestId).request.status).toBe("expired");
	});

	test("records failed rather than expired when private execute throws after TTL", async () => {
		let now = 1_000;
		let executeCalls = 0;
		let expiresAtMs = 0;
		const h = setup({
			now: () => now,
			execute: () => {
				executeCalls++;
				now = expiresAtMs + 1;
				throw new Error("synthetic post-ttl private execution failure");
			},
		});
		const statuses: string[] = [];
		h.broker.subscribe(result => statuses.push(result.request.status));
		const { created, submission } = await pending(h, "synthetic-post-ttl-execute-value");
		expiresAtMs = Date.parse(created.request.expiresAt);
		const saved = await h.broker.submit(context, submission);
		await expect(h.broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake private operation failed",
		);
		expect(executeCalls).toBe(1);
		expect(h.broker.get(context, created.request.requestId)).toEqual({
			request: { ...created.request, status: "failed" },
		});
		expect(statuses).toEqual(["pending", "saving", "saved", "failed"]);
		await expect(h.broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake request refused",
		);
	});

	test("publishes expired instead of hanging on saving when a suspended vault save outlives TTL", async () => {
		let now = 1_000;
		const saveStarted = Promise.withResolvers<void>();
		const saveSuspended = Promise.withResolvers<void>();
		const h = setup({
			now: () => now,
			save: async () => {
				saveStarted.resolve();
				await saveSuspended.promise;
			},
		});
		const statuses: string[] = [];
		h.broker.subscribe(result => statuses.push(result.request.status));
		const { created, submission } = await pending(h, "synthetic-expiring-value");
		const submitting = h.broker.submit(context, submission);
		await saveStarted.promise;
		expect(h.broker.listPending(context).map(result => result.request.status)).toEqual(["saving"]);
		now = Date.parse(created.request.expiresAt) + 1;
		saveSuspended.resolve();
		await expect(submitting).rejects.toThrow("Secret intake vault verification failed");
		expect(statuses).toEqual(["pending", "saving", "expired"]);
		expect(h.broker.get(context, created.request.requestId).request.status).toBe("expired");
		expect(h.broker.listPending(context)).toEqual([]);
		expect(h.privateOperations).toEqual([]);

		// Expiring via get() while vault save is still suspended also notifies subscribers once.
		let nowDuringGet = 1_000;
		const secondStarted = Promise.withResolvers<void>();
		const secondSuspended = Promise.withResolvers<void>();
		const second = setup({
			now: () => nowDuringGet,
			save: async () => {
				secondStarted.resolve();
				await secondSuspended.promise;
			},
		});
		const secondStatuses: string[] = [];
		second.broker.subscribe(result => secondStatuses.push(result.request.status));
		const secondPending = await pending(second, "synthetic-expiring-during-get-value");
		const secondSubmitting = second.broker.submit(context, secondPending.submission);
		await secondStarted.promise;
		nowDuringGet = Date.parse(secondPending.created.request.expiresAt) + 1;
		expect(second.broker.get(context, secondPending.created.request.requestId).request.status).toBe("expired");
		expect(secondStatuses).toEqual(["pending", "saving", "expired"]);
		secondSuspended.resolve();
		await expect(secondSubmitting).rejects.toThrow("Secret intake vault verification failed");
		expect(secondStatuses).toEqual(["pending", "saving", "expired"]);
		expect(second.privateOperations).toEqual([]);
	});

	test("preserves a concurrent consumed commit when expiry races between SELECT and UPDATE", async () => {
		let now = 1_000;
		let injectConcurrentConsume = false;
		let targetRequestId = "";
		let consumedMetadataJson = "";
		let expiryTimestamp = 0;
		let database: Database | undefined;
		const h = setup({
			now: () => {
				if (injectConcurrentConsume && database) {
					injectConcurrentConsume = false;
					database
						.query("UPDATE secret_intake_v1 SET metadata=?,ref_hash=NULL WHERE request_id=?")
						.run(consumedMetadataJson, targetRequestId);
					return expiryTimestamp;
				}
				return now;
			},
		});
		database = h.database;
		const statuses: string[] = [];
		h.broker.subscribe(result => statuses.push(result.request.status));
		const { created, submission } = await pending(h, "synthetic-cas-expiry-race-value");
		await h.broker.submit(context, submission);
		targetRequestId = created.request.requestId;
		consumedMetadataJson = JSON.stringify({ ...created.request, status: "consumed" });
		expiryTimestamp = Date.parse(created.request.expiresAt) + 1;
		now = expiryTimestamp;
		injectConcurrentConsume = true;

		const loaded = h.broker.get(context, targetRequestId);
		expect(loaded.request.status).toBe("consumed");
		expect(loaded.secretRef).toBeUndefined();
		const row = h.database
			.query<{ metadata: string; ref_hash: string | null }, [string]>(
				"SELECT metadata, ref_hash FROM secret_intake_v1 WHERE request_id=?",
			)
			.get(targetRequestId);
		expect(row?.ref_hash).toBeNull();
		expect((JSON.parse(row!.metadata) as { status: string }).status).toBe("consumed");
		expect(statuses).toEqual(["pending", "saving", "saved"]);
	});

	test("enforces saving as the cancellation and decline point of no return until vault save reconciles", async () => {
		const saveStarted = Promise.withResolvers<void>();
		const saveSuspended = Promise.withResolvers<void>();
		const h = setup({
			save: async () => {
				saveStarted.resolve();
				await saveSuspended.promise;
			},
		});
		const statuses: string[] = [];
		h.broker.subscribe(result => statuses.push(result.request.status));
		const { created, submission } = await pending(h, "synthetic-point-of-no-return-value");
		const submitting = h.broker.submit(context, submission);
		await saveStarted.promise;

		expect(h.broker.get(context, created.request.requestId).request.status).toBe("saving");
		expect(() => h.broker.cancel(context, created.request.requestId)).toThrow("Secret intake request refused");
		expect(() => h.broker.decline(context, created.request.requestId)).toThrow("Secret intake request refused");

		saveSuspended.resolve();
		const saved = await submitting;
		expect(saved.request.status).toBe("saved");
		expect(saved.secretRef).toBeDefined();
		expect(statuses).toEqual(["pending", "saving", "saved"]);

		// After reconciliation, decline stays refused while cancel revokes the unused reference.
		expect(() => h.broker.decline(context, created.request.requestId)).toThrow("Secret intake request refused");
		const cancelled = h.broker.cancel(context, created.request.requestId);
		expect(cancelled.request.status).toBe("cancelled");
		const current = h.broker.get(context, created.request.requestId);
		expect(current.request.status).toBe("cancelled");
		expect(current.secretRef).toBeUndefined();
		await expect(h.broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake request refused",
		);
		expect(h.privateOperations).toEqual([]);
	});

	test("preserves idempotent status on concurrent identical submissions without double-saving", async () => {
		const saveStarted = Promise.withResolvers<void>();
		const saveSuspended = Promise.withResolvers<void>();
		const h = setup({
			save: async () => {
				saveStarted.resolve();
				await saveSuspended.promise;
			},
		});
		const { created, submission } = await pending(h, "synthetic-concurrent-replay-value");
		const alternate = await sealSecretSubmission(created.request, "synthetic-different-value");

		const first = h.broker.submit(context, submission);
		const concurrentDuplicate = h.broker.submit(context, submission);
		await saveStarted.promise;
		const inFlightDuplicate = await h.broker.submit(context, submission);
		expect(inFlightDuplicate.request.status).toBe("saving");
		expect(inFlightDuplicate.secretRef).toBeUndefined();
		await expect(h.broker.submit(context, alternate)).rejects.toThrow("Secret intake request refused");

		saveSuspended.resolve();
		const [firstResult, duplicateResult] = await Promise.all([first, concurrentDuplicate]);
		expect(h.saveCalls).toBe(1);
		expect([firstResult.request.status, duplicateResult.request.status]).toContain("saved");
		for (const status of [firstResult.request.status, duplicateResult.request.status]) {
			expect(["saving", "saved"]).toContain(status);
		}
		expect(h.broker.get(context, created.request.requestId).request.status).toBe("saved");
	});
});
