// WHY: A terminal session starts before a remote daemon registers its secret-intake actor.
// Exercise live event attachment across late registration, reconnect replay, and sealed RPC submission
// through the production terminal-control server and SecretIntakeBroker.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as utils from "@veyyon/utils";
import { serveTerminalControl, type TerminalOwner } from "../src/launch/terminal-control";
import { startTerminalControl } from "../src/launch/terminal-control-session";
import { SecretIntakeBroker, type SecretIntakeContext } from "../src/secrets/intake-broker";
import { sealSecretSubmission } from "../src/secrets/intake-crypto";
import { installSessionSecretIntakeFactory } from "../src/secrets/intake-session";
import type { IntakeVault } from "../src/secrets/intake-vault";

interface SocketClient {
	frames: Array<Record<string, unknown>>;
	send(payload: Record<string, unknown>): void;
	waitFor(
		predicate: (frame: Record<string, unknown>) => boolean,
		timeoutMs?: number,
	): Promise<Record<string, unknown>>;
	close(): void;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connect(owner: TerminalOwner): Promise<SocketClient> {
	const connected = Promise.withResolvers<void>();
	const socket = net.createConnection(owner.endpoint);
	const frames: Array<Record<string, unknown>> = [];
	const waiters: Array<{
		predicate: (frame: Record<string, unknown>) => boolean;
		resolve: (frame: Record<string, unknown>) => void;
	}> = [];
	let buffer = "";
	socket.setEncoding("utf8");
	socket.once("connect", () => connected.resolve());
	socket.once("error", error => connected.reject(error));
	socket.on("data", chunk => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			const frame = JSON.parse(line) as Record<string, unknown>;
			frames.push(frame);
			for (let index = waiters.length - 1; index >= 0; index--) {
				const waiter = waiters[index]!;
				if (waiter.predicate(frame)) {
					waiters.splice(index, 1);
					waiter.resolve(frame);
				}
			}
		}
	});
	cleanups.push(() => {
		socket.destroy();
	});
	await connected.promise;
	return {
		frames,
		send(payload) {
			socket.write(
				`${JSON.stringify({
					version: 1,
					token: owner.token,
					sessionId: owner.sessionId,
					...payload,
				})}\n`,
			);
		},
		async waitFor(predicate, timeoutMs = 2_000) {
			const existing = frames.find(predicate);
			if (existing) return existing;
			const pending = Promise.withResolvers<Record<string, unknown>>();
			const waiter = { predicate, resolve: pending.resolve };
			waiters.push(waiter);
			const timer = setTimeout(() => {
				const index = waiters.indexOf(waiter);
				if (index >= 0) waiters.splice(index, 1);
				pending.reject(new Error("Timed out waiting for terminal-control frame"));
			}, timeoutMs);
			try {
				return await pending.promise;
			} finally {
				clearTimeout(timer);
			}
		},
		close() {
			socket.destroy();
		},
	};
}

function eventKind(frame: Record<string, unknown>): string | undefined {
	const event = frame.event;
	if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
	const kind = (event as { kind?: unknown }).kind;
	return typeof kind === "string" ? kind : undefined;
}

function eventRequestId(frame: Record<string, unknown>): string | undefined {
	const event = frame.event;
	if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
	const request = (event as { request?: unknown }).request;
	if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
	const requestId = (request as { requestId?: unknown }).requestId;
	return typeof requestId === "string" ? requestId : undefined;
}

function eventRequestStatus(frame: Record<string, unknown>): string | undefined {
	const event = frame.event;
	if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
	const request = (event as { request?: unknown }).request;
	if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
	const status = (request as { status?: unknown }).status;
	return typeof status === "string" ? status : undefined;
}

describe("terminal-control secret intake live events", () => {
	test("attaches broker events after late actor registration, replays pending requests, and enforces strict context", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-secret-intake-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const sessionId = "session-terminal-secret-intake";
		const projectId = "project-terminal-secret-intake";
		const database = new Database(":memory:");
		cleanups.push(() => database.close());

		const stored = new Map<string, string>();
		const vault: IntakeVault = {
			async saveVerified(identity, value) {
				stored.set(identity.requestId, value);
				return { itemId: identity.requestId };
			},
			async readVerified(_identity, itemId) {
				const value = stored.get(itemId);
				if (value === undefined) throw new Error("missing synthetic item");
				return value;
			},
		};

		let boundBroker: SecretIntakeBroker | undefined;
		let boundContext: SecretIntakeContext | undefined;
		const session = {
			isStreaming: false,
			isCompacting: false,
			hasPostPromptWork: false,
			getQueuedMessages: () => ({ steering: [] as string[], followUp: [] as string[] }),
			displayAssistantContent: () => [],
			steer: async () => {},
			followUp: async () => {},
			abort: async () => {},
			abortCompaction: () => {},
		};
		const removeFactory = installSessionSecretIntakeFactory(session, sessionId, async actorId => {
			const context: SecretIntakeContext = { actorId, ownerSessionId: sessionId, projectId };
			const broker = new SecretIntakeBroker({
				database,
				vault,
				protection: { register: async () => {}, execute: async () => {} },
				vaultCollection: "Shared",
				context,
				allowedOperations: [{ tool: "bash", purpose: "synthetic-deploy" }],
			});
			boundBroker = broker;
			boundContext = context;
			return { broker, context };
		});
		cleanups.push(removeFactory);

		const mode = {
			sessionManager: {
				getSessionId: () => sessionId,
				getLeafId: () => "leaf-1",
				getCwd: () => root,
				getSessionFile: () => path.join(root, "session.jsonl"),
				getEntries: () => [],
			},
			session,
			isShuttingDown: false,
			isInitialized: true,
			pendingTools: new Set<string>(),
			hasPendingSubmission: false,
			collabGuest: false,
			reserveShutdownInput: () => {},
			shutdown: async () => {},
			startPendingSubmission: (input: unknown) => input,
		};

		spyOn(utils, "getConfigRootDir").mockReturnValue(root);
		const closeControl = await startTerminalControl(mode as never);
		cleanups.push(closeControl);

		const directory = path.join(root, "run", "terminals");
		const files = (await fs.readdir(directory)).filter(file => file.endsWith(".json"));
		expect(files).toHaveLength(1);
		const owner = JSON.parse(await fs.readFile(path.join(directory, files[0]!), "utf8")) as TerminalOwner;

		// Subscriber 1 connects before any secret-intake actor is registered.
		const earlySubscriber = await connect(owner);
		earlySubscriber.send({ id: "sub-early", op: "subscribe" });
		const earlyReply = await earlySubscriber.waitFor(frame => frame.id === "sub-early");
		expect(earlyReply).toMatchObject({ ok: true, result: true });
		expect(earlyReply.secretIntake).toBeUndefined();

		// Subscriber 2 registers the authenticated actor while subscriber 1 is already active.
		const daemonSubscriber = await connect(owner);
		daemonSubscriber.send({
			id: "sub-daemon",
			op: "subscribe",
			secretIntake: { version: 1, actorId: "42", ownerSessionId: sessionId, transport: "telegram" },
		});
		const daemonReply = await daemonSubscriber.waitFor(frame => frame.id === "sub-daemon");
		expect(daemonReply).toMatchObject({
			ok: true,
			result: true,
			secretIntake: { version: 1, sealed: true, context: { actorId: "42", ownerSessionId: sessionId, projectId } },
		});
		expect(boundBroker).toBeDefined();
		expect(boundContext).toBeDefined();

		// Creating a request after late registration reaches both active subscribers.
		const created = await boundBroker!.create(boundContext!, {
			purpose: "synthetic-deploy",
			label: "Synthetic key",
			provider: "synthetic-provider",
			approvedTool: "bash",
		});
		const [earlyCreated, daemonCreated] = await Promise.all([
			earlySubscriber.waitFor(frame => eventKind(frame) === "secret_request_created"),
			daemonSubscriber.waitFor(frame => eventKind(frame) === "secret_request_created"),
		]);
		expect(eventRequestStatus(earlyCreated)).toBe("pending");
		expect(eventRequestStatus(daemonCreated)).toBe("pending");

		// A later subscriber joining while the request is pending receives the pending replay.
		const lateSubscriber = await connect(owner);
		lateSubscriber.send({ id: "sub-late", op: "subscribe" });
		const [lateReply, lateReplay] = await Promise.all([
			lateSubscriber.waitFor(frame => frame.id === "sub-late"),
			lateSubscriber.waitFor(frame => eventKind(frame) === "secret_request_created"),
		]);
		expect(lateReply).toMatchObject({ ok: true, result: true });
		expect(eventRequestStatus(lateReplay)).toBe("pending");

		// Extra or plaintext fields in request or context are refused fail-closed.
		const canary = "synthetic-canary-9b4e";
		const submission = await sealSecretSubmission(created.request, canary);
		daemonSubscriber.send({
			id: "bad-extra-context",
			op: "secret_request",
			action: "get",
			requestId: created.request.requestId,
			context: { ...boundContext!, value: canary },
		});
		expect(await daemonSubscriber.waitFor(frame => frame.id === "bad-extra-context")).toMatchObject({
			ok: false,
			error: "Error: Secret intake request refused",
		});
		daemonSubscriber.send({
			id: "bad-plaintext-field",
			op: "secret_request",
			action: "submit",
			requestId: created.request.requestId,
			submission,
			value: canary,
		});
		expect(await daemonSubscriber.waitFor(frame => frame.id === "bad-plaintext-field")).toMatchObject({
			ok: false,
			error: "Error: Secret intake request refused",
		});
		expect(boundBroker!.get(boundContext!, created.request.requestId).request.status).toBe("pending");

		// Valid sealed submission commits and streams saving -> saved without exposing the canary.
		daemonSubscriber.send({
			id: "submit-ok",
			op: "secret_request",
			action: "submit",
			requestId: created.request.requestId,
			submission,
			context: boundContext!,
		});
		const [submitReply, savingEvent, savedEvent] = await Promise.all([
			daemonSubscriber.waitFor(frame => frame.id === "submit-ok"),
			daemonSubscriber.waitFor(
				frame => eventKind(frame) === "secret_request_updated" && eventRequestStatus(frame) === "saving",
			),
			daemonSubscriber.waitFor(
				frame => eventKind(frame) === "secret_request_updated" && eventRequestStatus(frame) === "saved",
			),
		]);
		expect(submitReply).toMatchObject({ ok: true, result: { request: { status: "saved" } } });
		expect(eventRequestStatus(savingEvent)).toBe("saving");
		expect(eventRequestStatus(savedEvent)).toBe("saved");
		expect(stored.get(created.request.requestId)).toBe(canary);

		const allWire = JSON.stringify([earlySubscriber.frames, daemonSubscriber.frames, lateSubscriber.frames]);
		expect(allWire).not.toContain(canary);
	});

	test("deduplicates live secret-intake events across repeated actor registrations and replays saving state", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-secret-dedup-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const sessionId = "session-terminal-secret-dedup";
		const projectId = "project-terminal-secret-dedup";
		const database = new Database(":memory:");
		cleanups.push(() => database.close());

		const saveStarted = Promise.withResolvers<void>();
		const saveSuspended = Promise.withResolvers<void>();
		const stored = new Map<string, string>();
		const vault: IntakeVault = {
			async saveVerified(identity, value) {
				saveStarted.resolve();
				await saveSuspended.promise;
				stored.set(identity.requestId, value);
				return { itemId: identity.requestId };
			},
			async readVerified(_identity, itemId) {
				const value = stored.get(itemId);
				if (value === undefined) throw new Error("missing synthetic item");
				return value;
			},
		};

		let boundBroker: SecretIntakeBroker | undefined;
		let boundContext: SecretIntakeContext | undefined;
		const session = {
			isStreaming: false,
			isCompacting: false,
			hasPostPromptWork: false,
			getQueuedMessages: () => ({ steering: [] as string[], followUp: [] as string[] }),
			displayAssistantContent: () => [],
			steer: async () => {},
			followUp: async () => {},
			abort: async () => {},
			abortCompaction: () => {},
		};
		const removeFactory = installSessionSecretIntakeFactory(session, sessionId, async actorId => {
			const context: SecretIntakeContext = { actorId, ownerSessionId: sessionId, projectId };
			const broker = new SecretIntakeBroker({
				database,
				vault,
				protection: { register: async () => {}, execute: async () => {} },
				vaultCollection: "Shared",
				context,
				allowedOperations: [{ tool: "bash", purpose: "synthetic-deploy" }],
			});
			boundBroker = broker;
			boundContext = context;
			return { broker, context };
		});
		cleanups.push(removeFactory);

		const mode = {
			sessionManager: {
				getSessionId: () => sessionId,
				getLeafId: () => "leaf-1",
				getCwd: () => root,
				getSessionFile: () => path.join(root, "session.jsonl"),
				getEntries: () => [],
			},
			session,
			isShuttingDown: false,
			isInitialized: true,
			pendingTools: new Set<string>(),
			hasPendingSubmission: false,
			collabGuest: false,
			reserveShutdownInput: () => {},
			shutdown: async () => {},
			startPendingSubmission: (input: unknown) => input,
		};

		spyOn(utils, "getConfigRootDir").mockReturnValue(root);
		const closeControl = await startTerminalControl(mode as never);
		cleanups.push(closeControl);

		const directory = path.join(root, "run", "terminals");
		const files = (await fs.readdir(directory)).filter(file => file.endsWith(".json"));
		const owner = JSON.parse(await fs.readFile(path.join(directory, files[0]!), "utf8")) as TerminalOwner;

		const earlySubscriber = await connect(owner);
		earlySubscriber.send({ id: "sub-early", op: "subscribe" });
		expect(await earlySubscriber.waitFor(frame => frame.id === "sub-early")).toMatchObject({
			ok: true,
			result: true,
		});

		// Register the same actor repeatedly from multiple subscribers; reattach must remain idempotent.
		const firstDaemon = await connect(owner);
		firstDaemon.send({
			id: "sub-daemon-1",
			op: "subscribe",
			secretIntake: { version: 1, actorId: "77", ownerSessionId: sessionId, transport: "telegram" },
		});
		expect(await firstDaemon.waitFor(frame => frame.id === "sub-daemon-1")).toMatchObject({ ok: true, result: true });

		const secondDaemon = await connect(owner);
		secondDaemon.send({
			id: "sub-daemon-2",
			op: "subscribe",
			secretIntake: { version: 1, actorId: "77", ownerSessionId: sessionId, transport: "telegram" },
		});
		expect(await secondDaemon.waitFor(frame => frame.id === "sub-daemon-2")).toMatchObject({
			ok: true,
			result: true,
		});

		const created = await boundBroker!.create(boundContext!, {
			purpose: "synthetic-deploy",
			label: "Synthetic dedup key",
			provider: "synthetic-provider",
			approvedTool: "bash",
		});
		const requestId = created.request.requestId;
		const submission = await sealSecretSubmission(created.request, "synthetic-dedup-canary");

		firstDaemon.send({
			id: "submit-dedup",
			op: "secret_request",
			action: "submit",
			requestId,
			submission,
			context: boundContext!,
		});
		await saveStarted.promise;

		// A subscriber joining mid-save receives the replayed in-flight `saving` status.
		const midSaveSubscriber = await connect(owner);
		midSaveSubscriber.send({ id: "sub-midsave", op: "subscribe" });
		const [midSaveReply, midSaveReplay] = await Promise.all([
			midSaveSubscriber.waitFor(frame => frame.id === "sub-midsave"),
			midSaveSubscriber.waitFor(
				frame =>
					eventKind(frame) === "secret_request_updated" &&
					eventRequestId(frame) === requestId &&
					eventRequestStatus(frame) === "saving",
			),
		]);
		expect(midSaveReply).toMatchObject({ ok: true, result: true });
		expect(eventRequestStatus(midSaveReplay)).toBe("saving");

		saveSuspended.resolve();
		await Promise.all([
			firstDaemon.waitFor(frame => frame.id === "submit-dedup"),
			earlySubscriber.waitFor(frame => eventRequestId(frame) === requestId && eventRequestStatus(frame) === "saved"),
			firstDaemon.waitFor(frame => eventRequestId(frame) === requestId && eventRequestStatus(frame) === "saved"),
			secondDaemon.waitFor(frame => eventRequestId(frame) === requestId && eventRequestStatus(frame) === "saved"),
			midSaveSubscriber.waitFor(
				frame => eventRequestId(frame) === requestId && eventRequestStatus(frame) === "saved",
			),
		]);

		for (const client of [earlySubscriber, firstDaemon, secondDaemon]) {
			const matching = client.frames.filter(frame => eventRequestId(frame) === requestId);
			expect(matching.map(eventRequestStatus)).toEqual(["pending", "saving", "saved"]);
		}
		const midSaveMatching = midSaveSubscriber.frames.filter(frame => eventRequestId(frame) === requestId);
		expect(midSaveMatching.map(eventRequestStatus)).toEqual(["saving", "saved"]);
	});

	test("refuses subscribe cleanly without streaming live events when pendingSecretRequests throws", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-secret-refused-sub-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const sessionId = "session-terminal-secret-refused-sub";

		let emitLive: ((event: unknown) => void) | undefined;
		const close = await serveTerminalControl(
			{
				identity: () => ({ sessionId, cwd: root, sessionFile: path.join(root, `${sessionId}.jsonl`) }),
				deliver: async () => "started",
				abort: async () => false,
				history: () => [],
				subscribe: listener => {
					emitLive = listener;
					return () => {
						emitLive = undefined;
					};
				},
				pendingSecretRequests: () => {
					throw new Error("synthetic pending secret read failure");
				},
			},
			root,
		);
		cleanups.push(close);

		const directory = path.join(root, "run", "terminals");
		const files = (await fs.readdir(directory)).filter(file => file.endsWith(".json"));
		const owner = JSON.parse(await fs.readFile(path.join(directory, files[0]!), "utf8")) as TerminalOwner;

		// First subscriber activates the shared event listener.
		const healthySubscriber = await connect(owner);
		healthySubscriber.send({ id: "sub-ok", op: "subscribe" });
		expect(await healthySubscriber.waitFor(frame => frame.id === "sub-ok")).toMatchObject({ ok: true, result: true });

		// Second subscriber fails during pendingSecretRequests replay and must never join the live stream.
		const refusedSubscriber = await connect(owner);
		refusedSubscriber.send({ id: "sub-refused", op: "subscribe" });
		expect(await refusedSubscriber.waitFor(frame => frame.id === "sub-refused")).toMatchObject({
			ok: false,
			error: "Error: synthetic pending secret read failure",
		});

		emitLive!({
			kind: "appended",
			sessionId,
			entries: [{ entryId: "live-after-refusal", text: "live update" }],
		});
		await healthySubscriber.waitFor(frame => eventKind(frame) === "appended");

		// A subsequent ping on the refused socket orders behind any buffered frames on the same socket.
		refusedSubscriber.send({ id: "ping-barrier", op: "ping" });
		expect(await refusedSubscriber.waitFor(frame => frame.id === "ping-barrier")).toMatchObject({ ok: true });
		expect(refusedSubscriber.frames.filter(frame => eventKind(frame) === "appended")).toEqual([]);
	});

	test("keeps committed secret-intake actor registration when live event reattach fails", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-secret-reattach-err-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const sessionId = "session-terminal-secret-reattach-err";
		const projectId = "project-terminal-secret-reattach-err";
		const database = new Database(":memory:");
		cleanups.push(() => database.close());

		let boundBroker: SecretIntakeBroker | undefined;
		let boundContext: SecretIntakeContext | undefined;
		const session = {
			isStreaming: false,
			isCompacting: false,
			hasPostPromptWork: false,
			getQueuedMessages: () => ({ steering: [] as string[], followUp: [] as string[] }),
			displayAssistantContent: () => [],
			steer: async () => {},
			followUp: async () => {},
			abort: async () => {},
			abortCompaction: () => {},
		};
		const removeFactory = installSessionSecretIntakeFactory(session, sessionId, async actorId => {
			const context: SecretIntakeContext = { actorId, ownerSessionId: sessionId, projectId };
			const broker = new SecretIntakeBroker({
				database,
				vault: {
					saveVerified: async identity => ({ itemId: identity.requestId }),
					readVerified: async () => "synthetic-unused",
				},
				protection: { register: async () => {}, execute: async () => {} },
				vaultCollection: "Shared",
				context,
				allowedOperations: [{ tool: "bash", purpose: "synthetic-deploy" }],
			});
			const originalListPending = broker.listPending.bind(broker);
			let listPendingCalls = 0;
			broker.listPending = targetContext => {
				listPendingCalls++;
				if (listPendingCalls === 1) throw new Error("synthetic reattach replay error");
				return originalListPending(targetContext);
			};
			boundBroker = broker;
			boundContext = context;
			return { broker, context };
		});
		cleanups.push(removeFactory);

		const mode = {
			sessionManager: {
				getSessionId: () => sessionId,
				getLeafId: () => "leaf-1",
				getCwd: () => root,
				getSessionFile: () => path.join(root, "session.jsonl"),
				getEntries: () => [],
			},
			session,
			isShuttingDown: false,
			isInitialized: true,
			pendingTools: new Set<string>(),
			hasPendingSubmission: false,
			collabGuest: false,
			reserveShutdownInput: () => {},
			shutdown: async () => {},
			startPendingSubmission: (input: unknown) => input,
		};

		spyOn(utils, "getConfigRootDir").mockReturnValue(root);
		const closeControl = await startTerminalControl(mode as never);
		cleanups.push(closeControl);

		const directory = path.join(root, "run", "terminals");
		const files = (await fs.readdir(directory)).filter(file => file.endsWith(".json"));
		const owner = JSON.parse(await fs.readFile(path.join(directory, files[0]!), "utf8")) as TerminalOwner;

		const earlySubscriber = await connect(owner);
		earlySubscriber.send({ id: "sub-early", op: "subscribe" });
		expect(await earlySubscriber.waitFor(frame => frame.id === "sub-early")).toMatchObject({
			ok: true,
			result: true,
		});

		// Registration succeeds even though reattach's initial listPending replay threw.
		const daemonSubscriber = await connect(owner);
		daemonSubscriber.send({
			id: "sub-daemon",
			op: "subscribe",
			secretIntake: { version: 1, actorId: "88", ownerSessionId: sessionId, transport: "telegram" },
		});
		expect(await daemonSubscriber.waitFor(frame => frame.id === "sub-daemon")).toMatchObject({
			ok: true,
			result: true,
			secretIntake: { version: 1, sealed: true, context: { actorId: "88", ownerSessionId: sessionId, projectId } },
		});

		const created = await boundBroker!.create(boundContext!, {
			purpose: "synthetic-deploy",
			label: "Synthetic post-error key",
			provider: "synthetic-provider",
			approvedTool: "bash",
		});
		const [earlyCreated, daemonCreated] = await Promise.all([
			earlySubscriber.waitFor(frame => eventRequestId(frame) === created.request.requestId),
			daemonSubscriber.waitFor(frame => eventRequestId(frame) === created.request.requestId),
		]);
		expect(eventRequestStatus(earlyCreated)).toBe("pending");
		expect(eventRequestStatus(daemonCreated)).toBe("pending");
	});
});
