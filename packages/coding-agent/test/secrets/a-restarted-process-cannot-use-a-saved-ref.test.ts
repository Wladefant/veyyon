import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	SecretIntakeBroker,
	type SecretIntakeContext,
	type SecretIntakeOperation,
} from "../../src/secrets/intake-broker";
import { sealSecretSubmission } from "../../src/secrets/intake-crypto";

const context: SecretIntakeContext = {
	ownerSessionId: "session-restart",
	projectId: "project-restart",
	actorId: "actor-restart",
};
const operation: SecretIntakeOperation = { tool: "synthetic-tool", purpose: "synthetic-purpose" };
const directories: string[] = [];
const databases: Database[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) database.close();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("secret intake restart fence", () => {
	test("a fresh process expires a saved request and invalidates its ref for the original process", async () => {
		const directory = await mkdtemp(join(tmpdir(), "intake-restart-fence-"));
		directories.push(directory);
		const databasePath = join(directory, "metadata.sqlite");
		const database = new Database(databasePath);
		databases.push(database);
		const vaultValues = new Map<string, string>();
		const broker = new SecretIntakeBroker({
			database,
			vaultCollection: "synthetic-collection",
			context,
			allowedOperations: [operation],
			vault: {
				async saveVerified(_identity, value) {
					const itemId = "synthetic-item";
					vaultValues.set(itemId, value);
					return { itemId };
				},
				async readVerified(_identity, itemId) {
					const value = vaultValues.get(itemId);
					if (!value) throw new Error("missing synthetic item");
					return value;
				},
			},
			protection: { async register() {}, async execute() {} },
		});
		const created = await broker.create(context, {
			purpose: operation.purpose,
			approvedTool: operation.tool,
			label: "synthetic label",
			provider: "synthetic-provider",
		});
		const saved = await broker.submit(context, await sealSecretSubmission(created.request, "synthetic-only-value"));
		expect(saved.secretRef).toBeDefined();
		const child = await runRestartChild(databasePath, created.request.requestId, saved.secretRef!);
		expect(child).toEqual({ status: "expired", consumeRefused: true });
		expect(broker.get(context, created.request.requestId).request.status).toBe("expired");
		await expect(broker.consume(context, saved.secretRef!, operation)).rejects.toThrow(
			"Secret intake request refused",
		);
	}, 30_000);

	test("a fresh process preserves a committed consumed status and cannot double-consume", async () => {
		const directory = await mkdtemp(join(tmpdir(), "intake-restart-consumed-"));
		directories.push(directory);
		const databasePath = join(directory, "metadata.sqlite");
		const database = new Database(databasePath);
		database.exec("PRAGMA busy_timeout=5000");
		databases.push(database);
		const vaultValues = new Map<string, string>();
		let executed = 0;
		const broker = new SecretIntakeBroker({
			database,
			vaultCollection: "synthetic-collection",
			context,
			allowedOperations: [operation],
			vault: {
				async saveVerified(_identity, value) {
					const itemId = "synthetic-item";
					vaultValues.set(itemId, value);
					return { itemId };
				},
				async readVerified(_identity, itemId) {
					const value = vaultValues.get(itemId);
					if (!value) throw new Error("missing synthetic item");
					return value;
				},
			},
			protection: {
				async register() {},
				async execute() {
					executed++;
				},
			},
		});
		const created = await broker.create(context, {
			purpose: operation.purpose,
			approvedTool: operation.tool,
			label: "synthetic label",
			provider: "synthetic-provider",
		});
		const saved = await broker.submit(context, await sealSecretSubmission(created.request, "synthetic-only-value"));
		const consumed = await broker.consume(context, saved.secretRef!, operation);
		expect(consumed.request.status).toBe("consumed");
		expect(executed).toBe(1);

		const child = await runRestartChild(databasePath, created.request.requestId, saved.secretRef!);
		expect(child).toEqual({ status: "consumed", consumeRefused: true });
		expect(broker.get(context, created.request.requestId).request.status).toBe("consumed");
	}, 30_000);

	test("concurrent cross-process consume and restart expiry execute at most once with matching terminal state", async () => {
		const directory = await mkdtemp(join(tmpdir(), "intake-restart-race-"));
		directories.push(directory);
		const databasePath = join(directory, "metadata.sqlite");
		const database = new Database(databasePath);
		database.exec("PRAGMA busy_timeout=5000");
		databases.push(database);
		const vaultValues = new Map<string, string>();
		let executed = 0;
		const broker = new SecretIntakeBroker({
			database,
			vaultCollection: "synthetic-collection",
			context,
			allowedOperations: [operation],
			vault: {
				async saveVerified(_identity, value) {
					const itemId = "synthetic-item";
					vaultValues.set(itemId, value);
					return { itemId };
				},
				async readVerified(_identity, itemId) {
					const value = vaultValues.get(itemId);
					if (!value) throw new Error("missing synthetic item");
					return value;
				},
			},
			protection: {
				async register() {},
				async execute() {
					executed++;
				},
			},
		});
		const created = await broker.create(context, {
			purpose: operation.purpose,
			approvedTool: operation.tool,
			label: "synthetic label",
			provider: "synthetic-provider",
		});
		const saved = await broker.submit(context, await sealSecretSubmission(created.request, "synthetic-race-value"));
		const [consumeOutcome, child] = await Promise.all([
			broker.consume(context, saved.secretRef!, operation).then(
				result => ({ ok: true as const, status: result.request.status }),
				() => ({ ok: false as const }),
			),
			runRestartChild(databasePath, created.request.requestId, saved.secretRef!),
		]);
		expect(child.consumeRefused).toBe(true);
		const finalStatus = broker.get(context, created.request.requestId).request.status;
		if (consumeOutcome.ok) {
			expect(executed).toBe(1);
			expect(finalStatus).toBe("consumed");
			expect(child.status).toBe("consumed");
		} else {
			expect(executed).toBe(0);
			expect(finalStatus).toBe("expired");
			expect(child.status).toBe("expired");
		}
	}, 30_000);
});

async function runRestartChild(
	databasePath: string,
	requestId: string,
	secretRef: string,
): Promise<{ status: string; consumeRefused: boolean }> {
	const childPath = fileURLToPath(new URL("./fixtures/intake-restart-child.ts", import.meta.url));
	const { promise, resolve, reject } = Promise.withResolvers<{ status: string; consumeRefused: boolean }>();
	const child = spawn(process.execPath, [childPath, databasePath, requestId, secretRef], {
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});
	let stdout = "";
	child.stdout.setEncoding("utf8").on("data", chunk => {
		stdout += chunk;
	});
	child.once("close", code => {
		if (code !== 0) {
			reject(new Error("restart child failed"));
			return;
		}
		try {
			resolve(JSON.parse(stdout) as { status: string; consumeRefused: boolean });
		} catch {
			reject(new Error("restart child returned invalid status"));
		}
	});
	return await promise;
}
