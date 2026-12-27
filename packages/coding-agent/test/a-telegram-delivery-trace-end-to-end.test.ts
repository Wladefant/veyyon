// WHY: Wire Telegram delivery tracing across socket acceptance, terminal control,
// interactive mode submission, agent session message creation, and provider stream invocation.
// Verify all 5 stages in order with allowlisted metadata, ordered shared key, and no prompt text.
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@veyyon/agent-core";
import { Agent } from "@veyyon/agent-core";
import { CompactionCancelledError } from "@veyyon/agent-core/compaction";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { HistoryStorage } from "@veyyon/kernel/session/history-storage";
import { STREAM_LOAD_THRESHOLD_BYTES } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import * as utils from "@veyyon/utils";
import type { TelegramDeliveryTraceData } from "@veyyon/utils/telegram-delivery-trace";
import { type as arkType } from "arktype";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import * as terminalControl from "../src/launch/terminal-control";
import { serveTerminalControl, type TerminalOwner } from "../src/launch/terminal-control";
import { startTerminalControl } from "../src/launch/terminal-control-session";
import { submitInteractiveInput } from "../src/main";
import { InteractiveMode } from "../src/modes/terminal/interactive-mode";
import type { SubmittedUserInput } from "../src/modes/terminal/types";
import { AgentSession } from "../src/session/agent-session";
import { OperatorAnswerInbox } from "../src/session/operator-answer-inbox";
import { CompactionSummarizer } from "../src/session/runtime/compaction-summarizer";
import { initTheme } from "../src/theme/theme";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	try {
		for (const close of cleanup.splice(0).reverse()) {
			await close();
		}
	} finally {
		mock.restore();
	}
});

async function readOwner(root: string): Promise<TerminalOwner> {
	const directory = path.join(root, "run", "terminals");
	const file = (await fs.readdir(directory)).find(name => name.endsWith(".json"))!;
	return JSON.parse(await fs.readFile(path.join(directory, file), "utf8"));
}

function connect(owner: TerminalOwner) {
	const socket = net.createConnection(owner.endpoint);
	cleanup.push(() => {
		socket.destroy();
	});
	const frames: Record<string, unknown>[] = [];
	const waiters: Array<{
		predicate: (frame: Record<string, unknown>) => boolean;
		resolve: (frame: Record<string, unknown>) => void;
	}> = [];

	interface DeliveryEventFrame {
		event: {
			kind: "delivery";
			messageId?: string;
			state?: string;
			outcome?: string;
			[key: string]: unknown;
		};
		[key: string]: unknown;
	}

	function isDeliveryEvent(frame: Record<string, unknown>, messageId?: string): frame is DeliveryEventFrame {
		const event = frame.event;
		if (typeof event !== "object" || event === null) return false;
		const record = event as Record<string, unknown>;
		if (record.kind !== "delivery") return false;
		if (messageId !== undefined && record.messageId !== messageId) return false;
		return true;
	}
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		buffer += chunk;
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const frame = JSON.parse(buffer.slice(0, newline));
			buffer = buffer.slice(newline + 1);
			frames.push(frame);
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i]!.predicate(frame)) {
					const waiter = waiters.splice(i, 1)[0]!;
					waiter.resolve(frame);
				}
			}
		}
	});

	return {
		send(payload: Record<string, unknown>) {
			socket.write(
				`${JSON.stringify({ version: 1, token: owner.token, sessionId: owner.sessionId, ...payload })}\n`,
			);
		},
		next<T = Record<string, unknown>>(predicate: (frame: Record<string, unknown>) => boolean): Promise<T> {
			const existing = frames.find(predicate);
			if (existing) return Promise.resolve(existing as unknown as T);
			const { promise, resolve } = Promise.withResolvers<T>();
			waiters.push({ predicate, resolve: resolve as (frame: Record<string, unknown>) => void });
			return promise;
		},
		isDeliveryEvent,
	};
}

async function createInteractiveMode(session: AgentSession, cwd: string): Promise<InteractiveMode> {
	resetSettingsForTest();
	cleanup.push(() => {
		HistoryStorage.resetInstance();
		resetSettingsForTest();
	});
	await Settings.init({ inMemory: true, cwd });
	await initTheme();
	spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
	if (typeof process.stdin.setRawMode === "function") {
		spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
	}
	const mode = new InteractiveMode(session, "test");
	// The test owns no terminal. Keep the submission lifecycle and composer real.
	spyOn(mode.ui, "requestRender").mockImplementation(() => {});
	mode.isInitialized = true;
	cleanup.push(() => mode.stop());
	return mode;
}

function observeUserMessages(session: AgentSession) {
	const messages: unknown[] = [];
	cleanup.push(
		session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "user") messages.push(event.message);
		}),
	);
	return messages;
}

async function journalUserMessages(store: SessionManager) {
	await store.flush();
	return (await fs.readFile(store.getSessionFile()!, "utf8"))
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line))
		.filter(row => row.type === "message" && row.message.role === "user")
		.map(row => row.message);
}

async function compactionClient(mode: InteractiveMode, root: string) {
	// AppContainer denies Get-Acl on the broker's owner record. Exercise the
	// real terminal handlers in process there and the socket protocol on POSIX.
	if (process.platform === "win32") {
		const binding = Promise.withResolvers<terminalControl.TerminalControlTarget>();
		spyOn(terminalControl, "serveTerminalControl").mockImplementationOnce(async target => {
			binding.resolve(target);
			return Object.assign(() => {}, { refreshIdentity: () => undefined });
		});
		cleanup.push(await startTerminalControl(mode));
		const target = await binding.promise;
		return {
			async steer(text: string, messageId: string, telegramTrace: TelegramDeliveryTraceData) {
				const sessionId = target.identity().sessionId;
				const options = { telegramTrace };
				expect(await target.recordSteering?.(sessionId, messageId, text, "steer", options)).toBe("recorded");
				expect(await target.deliver(text, "steer", options)).toBe("queued");
			},
			async abort() {
				expect(await target.abort()).toBe(true);
			},
		};
	}
	cleanup.push(await startTerminalControl(mode));
	const client = connect(await readOwner(root));
	return {
		async steer(text: string, messageId: string, telegramTrace: TelegramDeliveryTraceData) {
			client.send({ id: "steer", op: "deliver", mode: "steer", text, messageId, ack: true, telegramTrace });
			expect(await client.next(frame => frame.id === "steer")).toMatchObject({
				ok: true,
				result: { accepted: true },
			});
			await client.next(frame => client.isDeliveryEvent(frame, messageId));
		},
		async abort() {
			const control = connect(await readOwner(root));
			control.send({ id: "stop", op: "abort" });
			expect(await control.next(frame => frame.id === "stop")).toMatchObject({ ok: true, result: true });
		},
	};
}

describe("telegram delivery tracing end-to-end", () => {
	it.each(["before", "during"])(
		"drains Telegram steering delivered %s a locked rewrite cancelled by the operator",
		async timing => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "steer-compact-"));
			cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
			spyOn(utils, "getConfigRootDir").mockReturnValue(root);
			const auth = await AuthStorage.create(path.join(root, "auth.db"));
			cleanup.push(() => auth.close());
			const provider = createMockModel({ responses: [{ content: ["received"], stopReason: "stop" }] });
			auth.setRuntimeApiKey(provider.provider, crypto.randomUUID());
			const storage = new FileSessionStorage();
			const store = SessionManager.create(root, root, storage);
			// Each string stays below the blob threshold so the bytes live in
			// the journal itself. Custom records stay out of the model's input.
			const padding = "x".repeat(256 * 1024);
			for (let bytes = 0; bytes < STREAM_LOAD_THRESHOLD_BYTES; bytes += padding.length) {
				store.appendCustomEntry("padding", { chunk: padding });
			}
			store.appendMessage({ role: "user", content: "previous question", timestamp: Date.now() });
			store.appendMessage(createAssistantMessage("previous answer"));
			store.appendMessage({ role: "user", content: "read the file", timestamp: Date.now() });
			store.appendMessage({
				...createAssistantMessage(""),
				content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "large.txt" } }],
				stopReason: "toolUse",
			});
			const original = "large output".repeat(4_000);
			store.appendMessage({
				role: "toolResult",
				toolCallId: "read-1",
				toolName: "read",
				content: [{ type: "text", text: original }],
				isError: false,
				timestamp: Date.now(),
			});
			await store.rewriteEntries();
			const file = store.getSessionFile()!;
			expect((await fs.stat(file)).size).toBeGreaterThan(STREAM_LOAD_THRESHOLD_BYTES);
			const agent = new Agent({
				initialState: {
					model: provider,
					systemPrompt: ["Test"],
					tools: [],
					messages: store.buildSessionContext().messages,
				},
				streamFn: provider.stream,
			});
			const session = new AgentSession({
				agent,
				sessionManager: store,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"compaction.keepRecentTokens": 200,
					"retry.enabled": false,
					"todo.enabled": false,
				}),
				modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
			});
			cleanup.push(() => session.dispose());
			// During standalone compaction there is no idle REPL callback.
			const mode = { session, sessionManager: store, isInitialized: true } as InteractiveMode;
			const client = await compactionClient(mode, root);
			const summarizing = Promise.withResolvers<void>();
			const finishSummary = Promise.withResolvers<void>();
			const locked = Promise.withResolvers<void>();
			const resumeWrite = Promise.withResolvers<void>();
			spyOn(CompactionSummarizer.prototype, "summarizeManual").mockImplementation(async preparation => {
				summarizing.resolve();
				await finishSummary.promise;
				return { summary: "cancelled summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 100 };
			});
			const compacting = session.compact();
			const unexpectedEnd = compacting.then(() => {
				throw new Error("Compaction finished before the locked rewrite was cancelled");
			});
			try {
				await Promise.race([summarizing.promise, unexpectedEnd]);
				const messageId = `telegram-${"a".repeat(64)}`;
				const text = `change direction\n[telegram-delivery id=${messageId}]`;
				const recording = Promise.withResolvers<void>();
				const ensure = store.ensureOnDisk.bind(store);
				spyOn(store, "ensureOnDisk").mockImplementationOnce(() => {
					recording.resolve();
					return ensure();
				});
				const whole = spyOn(storage, "writeTextAtomic");
				let before: Buffer = Buffer.alloc(0);
				const pauseRewrite = async () => {
					before = await fs.readFile(file);
					// Pause inside the real journal lock before the tail is published.
					const rewrite = storage.rewriteTailAtomic.bind(storage);
					spyOn(storage, "rewriteTailAtomic").mockImplementationOnce(async (...args) => {
						locked.resolve();
						await resumeWrite.promise;
						await rewrite(...args);
					});
					finishSummary.resolve();
					await Promise.race([locked.promise, unexpectedEnd]);
					expect((await fs.stat(`${file}.lock`)).isDirectory()).toBe(true);
				};
				if (timing === "during") await pauseRewrite();
				const accepted = client.steer(text, messageId, {
					updateId: 9001,
					messageId: 42,
					chatId: "-1001999888",
					topicId: 10,
					sourceTimestampMs: 1700000010000,
				});
				if (timing === "before") {
					await accepted;
					expect(session.getQueuedMessages().steering).toEqual([text]);
					await pauseRewrite();
				} else await recording.promise;
				await client.abort();
				expect(session.isCompacting).toBe(true);
				expect(provider.calls).toHaveLength(0);
				resumeWrite.resolve();
				await expect(compacting).rejects.toBeInstanceOf(CompactionCancelledError);
				expect(session.isCompacting).toBe(false);
				await accepted;
				await session.waitForIdle();
				await store.sync();
				expect(await fs.stat(`${file}.lock`).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
				expect((await fs.readFile(file)).subarray(0, before.length).equals(before)).toBe(true);
				expect(whole.mock.calls).toHaveLength(0);
				expect(store.getBranch().some(entry => entry.type === "compaction")).toBe(false);
				expect(provider.calls).toHaveLength(1);
				expect(JSON.stringify(provider.calls[0]!.context.messages)).toContain(messageId);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				session.abortCompaction();
				finishSummary.resolve();
				resumeWrite.resolve();
				await compacting.catch(() => {});
			}
		},
		60_000,
	);

	it("drains Telegram steering and releases .jsonl.lock when a large-journal compaction hits its deadline", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "steer-compact-deadline-"));
		cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
		spyOn(utils, "getConfigRootDir").mockReturnValue(root);
		const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
		spyOn(utils.logger, "info").mockImplementation((msg, ctx) => {
			if (msg === "Compaction stage started" || msg === "Compaction stage finished") {
				stageLogs.push({ message: msg, context: ctx ? { ...ctx } : {} });
			}
		});
		const auth = await AuthStorage.create(path.join(root, "auth.db"));
		cleanup.push(() => auth.close());
		const provider = createMockModel({ responses: [{ content: ["received after deadline"], stopReason: "stop" }] });
		auth.setRuntimeApiKey(provider.provider, crypto.randomUUID());
		const storage = new FileSessionStorage();
		const store = SessionManager.create(root, root, storage);
		const padding = "x".repeat(256 * 1024);
		for (let bytes = 0; bytes < STREAM_LOAD_THRESHOLD_BYTES; bytes += padding.length) {
			store.appendCustomEntry("padding", { chunk: padding });
		}
		store.appendMessage({ role: "user", content: "previous question", timestamp: Date.now() });
		store.appendMessage(createAssistantMessage("previous answer"));
		store.appendMessage({ role: "user", content: "read the file", timestamp: Date.now() });
		store.appendMessage({
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "large.txt" } }],
			stopReason: "toolUse",
		});
		const original = "large output".repeat(4_000);
		store.appendMessage({
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: original }],
			isError: false,
			timestamp: Date.now(),
		});
		await store.rewriteEntries();
		const file = store.getSessionFile()!;
		expect((await fs.stat(file)).size).toBeGreaterThan(STREAM_LOAD_THRESHOLD_BYTES);
		const agent = new Agent({
			initialState: {
				model: provider,
				systemPrompt: ["Test"],
				tools: [],
				messages: store.buildSessionContext().messages,
			},
			streamFn: provider.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager: store,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 200,
				"retry.enabled": false,
				"todo.enabled": false,
			}),
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
		cleanup.push(() => session.dispose());
		const mode = { session, sessionManager: store, isInitialized: true } as InteractiveMode;
		const client = await compactionClient(mode, root);

		let clockOffsetMs = 0;
		const realNow = performance.now.bind(performance);
		spyOn(performance, "now").mockImplementation(() => realNow() + clockOffsetMs);
		const realSaveArtifact = store.saveArtifact.bind(store);
		spyOn(store, "saveArtifact").mockImplementationOnce(async (content, toolType) => {
			const artifactId = await realSaveArtifact(content, toolType);
			// Leave a short real-clock window so the journal rewrite deadline timer fires while locked.
			clockOffsetMs = 8 * 60_000 - 1_000;
			return artifactId;
		});

		const summarizing = Promise.withResolvers<void>();
		const finishSummary = Promise.withResolvers<void>();
		const locked = Promise.withResolvers<void>();
		spyOn(CompactionSummarizer.prototype, "summarizeManual").mockImplementation(async preparation => {
			summarizing.resolve();
			await finishSummary.promise;
			return { summary: "expired summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 100 };
		});

		const compacting = session.compact();
		const outcome = compacting.then(
			() => undefined,
			(error: unknown) => error,
		);
		const never = Promise.withResolvers<never>().promise;
		const unexpectedEnd = compacting.then(
			() => {
				throw new Error("Compaction finished before the rewrite deadline expired");
			},
			() => never,
		);
		try {
			await Promise.race([summarizing.promise, unexpectedEnd]);
			const messageId = `telegram-${"b".repeat(64)}`;
			const text = `steer after timeout\n[telegram-delivery id=${messageId}]`;
			const before = await fs.readFile(file);
			let wholeWrites = 0;
			const realWriteAtomic = storage.writeTextAtomic.bind(storage);
			spyOn(storage, "writeTextAtomic").mockImplementation(async (...args) => {
				wholeWrites += 1;
				return realWriteAtomic(...args);
			});
			const realRewriteTail = storage.rewriteTailAtomic.bind(storage);
			spyOn(storage, "rewriteTailAtomic").mockImplementationOnce(async (...args) => {
				locked.resolve();
				const stagingSignal = args[5]?.stagingSignal;
				if (stagingSignal && !stagingSignal.aborted) {
					const expired = Promise.withResolvers<void>();
					stagingSignal.addEventListener("abort", () => expired.resolve(), { once: true });
					await expired.promise;
				}
				await realRewriteTail(...args);
			});

			finishSummary.resolve();
			await Promise.race([locked.promise, unexpectedEnd]);
			expect((await fs.stat(`${file}.lock`)).isDirectory()).toBe(true);

			const accepted = client.steer(text, messageId, {
				updateId: 9002,
				messageId: 43,
				chatId: "-1001999888",
				topicId: 10,
				sourceTimestampMs: 1700000020000,
			});
			expect(await outcome).toMatchObject({
				name: "TimeoutError",
				message: "Compaction timed out during journal rewrite",
			});
			expect(session.isCompacting).toBe(false);
			await accepted;
			await session.waitForIdle();
			await store.sync();

			expect(await fs.stat(`${file}.lock`).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
			expect((await fs.readFile(file)).subarray(0, before.length).equals(before)).toBe(true);
			expect(wholeWrites).toBe(0);
			expect(store.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			expect(provider.calls).toHaveLength(1);
			expect(JSON.stringify(provider.calls[0]!.context.messages)).toContain(messageId);
			expect(session.getQueuedMessages().steering).toEqual([]);
			const rewriteFinish = stageLogs.find(
				entry => entry.message === "Compaction stage finished" && entry.context.stage === "journal_rewrite",
			);
			expect(rewriteFinish?.context).toMatchObject({
				sessionId: session.sessionId,
				mode: "manual",
				stage: "journal_rewrite",
				outcome: "timeout",
			});
		} finally {
			session.abortCompaction();
			finishSummary.resolve();
			await outcome;
		}
	}, 60_000);

	it("traces all 5 delivery stages with fake provider and no prompt text leaked", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-test-root-"));
		cleanup.push(async () => {
			await fs.rm(tempDir, { recursive: true, force: true });
		});

		spyOn(utils, "getConfigRootDir").mockReturnValue(tempDir);
		const loggedTraces: Array<{ message: string; context: Record<string, unknown> }> = [];
		spyOn(utils.logger, "info").mockImplementation((msg, ctx) => {
			if (msg === "Telegram delivery trace") {
				loggedTraces.push({ message: msg, context: ctx ? { ...ctx } : {} });
			}
		});

		const mock = createMockModel({
			responses: [
				{ content: ["Provider reply 1"], stopReason: "stop" },
				{ content: ["Provider reply 2"], stopReason: "stop" },
			],
		});
		const auth = await AuthStorage.create(path.join(tempDir, "auth.db"));
		cleanup.push(() => auth.close());
		auth.setRuntimeApiKey("mock", "test-key");
		const registry = new ModelRegistry(auth, path.join(tempDir, "models.yml"));
		const store = SessionManager.create(tempDir, tempDir);
		const providerCalls: Array<{ records: Array<Record<string, unknown>>; request: string }> = [];
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test prompt"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				providerCalls.push({
					records: loggedTraces.map(record => ({ ...record.context })),
					request: JSON.stringify(context.messages),
				});
				return mock.stream(model, context, options);
			},
			sessionId: "fake-provider-session-id",
		});

		const session = new AgentSession({
			agent,
			sessionManager: store,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			modelRegistry: registry,
			providerSessionId: "fake-provider-session-id",
		});
		cleanup.push(() => session.dispose());

		const live = observeUserMessages(session);
		const mode = await createInteractiveMode(session, tempDir);

		const serverClose = await startTerminalControl(mode);
		cleanup.push(serverClose);

		const owner = await readOwner(tempDir);
		const client = connect(owner);

		// The interactive loop installs a fresh one-shot callback for every idle turn.
		let submissionSettled: Promise<void> | undefined;
		const armInput = () => {
			mode.onInputCallback = (input: SubmittedUserInput) => {
				submissionSettled = submitInteractiveInput(mode, session, input);
			};
		};
		armInput();

		const SECRET_PROMPT_TEXT = "super-secret-user-prompt-12345";
		const traceData: TelegramDeliveryTraceData = {
			updateId: 9001,
			messageId: 42,
			chatId: "-1001999888",
			topicId: 10,
			sourceTimestampMs: 1700000010000,
		};

		// 1. Deliver via socket with telegramTrace
		client.send({
			id: "req-1",
			op: "deliver",
			text: SECRET_PROMPT_TEXT,
			mode: "auto",
			ack: true,
			messageId: "msg-trace-1",
			telegramTrace: traceData,
		});

		const ackFrame = await client.next(f => f.id === "req-1");
		expect(ackFrame).toMatchObject({
			ok: true,
			result: {
				accepted: true,
				messageId: "msg-trace-1",
				state: "pending",
			},
		});

		// Wait for submission and agent turn to complete
		await submissionSettled;
		await session.waitForIdle();

		// Wait for delivery event on socket
		const deliveryEvent = await client.next<
			Parameters<typeof client.isDeliveryEvent>[0] & {
				event: { kind: "delivery"; messageId: string; state: string; outcome: string };
			}
		>(f => client.isDeliveryEvent(f));
		expect(deliveryEvent.event).toMatchObject({
			kind: "delivery",
			messageId: "msg-trace-1",
			state: "delivered",
			outcome: "started",
		});
		const provenance = { version: 1, origin: "terminal", messageId: "msg-trace-1", targetSessionId: owner.sessionId };
		expect(live).toEqual([expect.objectContaining({ provenance })]);
		expect(await journalUserMessages(store)).toEqual([expect.objectContaining({ provenance })]);

		// Verify logged stages and exact order
		const stages = loggedTraces.map(t => t.context.stage);
		const acceptanceIdx = stages.indexOf("session_acceptance");
		const deliveryStartIdx = stages.indexOf("terminal_delivery_start");
		expect(providerCalls).toHaveLength(1);
		expect(providerCalls[0]!.request).toContain(SECRET_PROMPT_TEXT);
		expect(providerCalls[0]!.records.filter(record => record.stage === "provider_call_start")).toEqual([
			expect.objectContaining({ traceId: "-1001999888:9001:42", sessionId: store.getSessionId() }),
		]);
		const consumptionIdx = stages.indexOf("turn_consumption");
		const providerStartIdx = stages.indexOf("provider_call_start");
		const deliveryOutcomeIdx = stages.indexOf("delivery_outcome");

		expect(acceptanceIdx).toBeGreaterThanOrEqual(0);
		expect(deliveryStartIdx).toBeGreaterThan(acceptanceIdx);
		expect(consumptionIdx).toBeGreaterThan(deliveryStartIdx);
		expect(providerStartIdx).toBeGreaterThan(consumptionIdx);
		expect(deliveryOutcomeIdx).toBeGreaterThan(deliveryStartIdx);
		const expectedTraceId = "-1001999888:9001:42";
		for (const record of loggedTraces) {
			expect(record.context.traceId).toBe(expectedTraceId);
			expect(record.context.chatId).toBe("-1001999888");
			expect(record.context.updateId).toBe(9001);
			expect(record.context.messageId).toBe(42);
			expect(record.context.topicId).toBe(10);
			expect(record.context.sourceTimestampMs).toBe(1700000010000);
			expect(typeof record.context.wallTimeMs).toBe("number");
			expect(typeof record.context.monotonicMs).toBe("number");
			expect(typeof record.context.processId).toBe("number");
			expect(typeof record.context.bootId).toBe("string");
			expect(record.context.sessionId).toBe(store.getSessionId());
			// Verify NO prompt text or secrets leaked in any trace context!
			const serialized = JSON.stringify(record.context);
			expect(serialized).not.toContain(SECRET_PROMPT_TEXT);
			expect(record.context.text).toBeUndefined();
			expect(record.context.prompt).toBeUndefined();
		}

		// 2. Test dedup: sending the exact same messageId must not duplicate consumption or provider call
		const countBefore = loggedTraces.length;
		client.send({
			id: "req-dedup",
			op: "deliver",
			text: SECRET_PROMPT_TEXT,
			mode: "auto",
			ack: true,
			messageId: "msg-trace-1",
			telegramTrace: traceData,
		});

		const dedupAck = await client.next(f => f.id === "req-dedup");
		expect(dedupAck).toMatchObject({
			ok: true,
			result: {
				accepted: true,
				messageId: "msg-trace-1",
				state: "delivered",
			},
		});

		// No new trace entries for dedup delivery!
		expect(loggedTraces.length).toBe(countBefore);

		armInput();
		const scheduler = { op: "deliver", text: "Scheduled prompt", mode: "auto", origin: "scheduler" };
		const durableId = `telegram-${"a".repeat(64)}`;
		client.send({ ...scheduler, id: "req-scheduler-trace", messageId: "scheduled-trace", telegramTrace: traceData });
		expect(await client.next(f => f.id === "req-scheduler-trace")).toMatchObject({
			ok: false,
			error: "Error: Invalid delivery",
		});
		client.send({ ...scheduler, id: "req-scheduler-durable", messageId: durableId });
		expect(await client.next(f => f.id === "req-scheduler-durable")).toMatchObject({
			ok: false,
			error: "Error: Invalid delivery",
		});
		expect(live).toHaveLength(1);

		const messageId = "scheduled-1";
		client.send({ ...scheduler, id: "req-scheduler", messageId });
		expect(await client.next(f => f.id === "req-scheduler")).toMatchObject({ ok: true, result: "started" });
		await submissionSettled;
		await session.waitForIdle();
		const schedulerProvenance = { version: 1, origin: "scheduler", messageId, targetSessionId: owner.sessionId };
		expect(live).toEqual([
			expect.objectContaining({ provenance }),
			expect.objectContaining({ provenance: schedulerProvenance }),
		]);
		expect(await journalUserMessages(store)).toEqual([
			expect.objectContaining({ provenance }),
			expect.objectContaining({ provenance: schedulerProvenance }),
		]);
	});

	it("traces streaming steer and followUp with exact-turn attribution and strict order", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-streaming-root-"));
		cleanup.push(async () => {
			await fs.rm(tempDir, { recursive: true, force: true });
		});

		spyOn(utils, "getConfigRootDir").mockReturnValue(tempDir);
		const loggedTraces: Array<{ message: string; context: Record<string, unknown> }> = [];
		spyOn(utils.logger, "info").mockImplementation((msg, ctx) => {
			if (msg === "Telegram delivery trace") {
				loggedTraces.push({ message: msg, context: ctx ? { ...ctx } : {} });
			}
		});

		const { promise: toolRunning, resolve: signalToolRunning } = Promise.withResolvers<void>();
		const { promise: canFinishTool, resolve: signalFinishTool } = Promise.withResolvers<void>();

		const probeTool: AgentTool = {
			name: "probe",
			label: "probe",
			description: "test probe tool",
			parameters: arkType({}),
			execute: async () => {
				signalToolRunning();
				await canFinishTool;
				return { content: [{ type: "text" as const, text: "probe complete" }] };
			},
		} as unknown as AgentTool;

		const auth = await AuthStorage.create(path.join(tempDir, "auth.db"));
		cleanup.push(() => auth.close());
		auth.setRuntimeApiKey("mock", "test-key");
		const registry = new ModelRegistry(auth, path.join(tempDir, "models.yml"));
		const store = SessionManager.create(tempDir, tempDir);
		const mock = createMockModel({
			responses: [
				// Turn 1 step 1: call probe tool
				{
					content: [
						{
							type: "toolCall",
							id: "call-1",
							name: "probe",
							arguments: {},
						},
					],
					stopReason: "toolUse",
				},
				// Turn 1 step 2 (after tool + steer): reply to steer
				{ content: ["Steered step reply"], stopReason: "stop" },
				// Turn 2: reply to followUp
				{ content: ["FollowUp turn reply"], stopReason: "stop" },
			],
		});

		const providerCalls: Array<{ traceIds: unknown[]; request: string }> = [];
		let capturedRecords = 0;
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test prompt"], tools: [probeTool], messages: [] },
			streamFn: (model, context, options) => {
				providerCalls.push({
					traceIds: loggedTraces
						.slice(capturedRecords)
						.filter(record => record.context.stage === "provider_call_start")
						.map(record => record.context.traceId),
					request: JSON.stringify(context.messages),
				});
				capturedRecords = loggedTraces.length;
				return mock.stream(model, context, options);
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: store,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			modelRegistry: registry,
			toolRegistry: new Map([["probe", probeTool as never]]),
			providerSessionId: "fake-provider-turn-session-id",
		});
		cleanup.push(() => session.dispose());

		const live = observeUserMessages(session);
		const mode = await createInteractiveMode(session, tempDir);

		const serverClose = await startTerminalControl(mode);
		cleanup.push(serverClose);

		const owner = await readOwner(tempDir);
		const client = connect(owner);

		// Start initial prompt
		const promptPromise = session.prompt("Initial task");

		// Wait until probe tool is actively executing (streaming is guaranteed true)
		await toolRunning;
		expect(session.isStreaming).toBe(true);

		const steerTrace: TelegramDeliveryTraceData = {
			updateId: 7001,
			messageId: 101,
			chatId: "-100222333",
		};
		const followUpTrace: TelegramDeliveryTraceData = {
			updateId: 7002,
			messageId: 102,
			chatId: "-100222333",
		};

		// 1. Deliver steer via socket while streaming
		client.send({
			id: "req-steer",
			op: "deliver",
			text: "Steer now",
			mode: "steer",
			ack: true,
			messageId: "msg-steer-1",
			telegramTrace: steerTrace,
		});

		const steerAck = await client.next(f => f.id === "req-steer");
		expect(steerAck).toMatchObject({
			ok: true,
			result: { accepted: true, messageId: "msg-steer-1" },
		});

		// 2. Deliver followUp via socket while streaming
		client.send({
			id: "req-followup",
			op: "deliver",
			text: "Follow up next",
			mode: "followUp",
			ack: true,
			messageId: "msg-followup-1",
			telegramTrace: followUpTrace,
		});

		const followUpAck = await client.next(f => f.id === "req-followup");
		expect(followUpAck).toMatchObject({
			ok: true,
			result: { accepted: true, messageId: "msg-followup-1" },
		});

		await client.next(f => client.isDeliveryEvent(f, "msg-steer-1"));
		await client.next(f => client.isDeliveryEvent(f, "msg-followup-1"));
		// Release the tool execution now
		signalFinishTool();

		// Wait for initial prompt and follow-up continuation turn to settle
		await promptPromise;
		await session.waitForIdle();

		// Verify delivery events on socket
		const steerDeliveryEvent = await client.next<{
			event: { kind: "delivery"; messageId: string; state: string; outcome: string };
		}>(f => client.isDeliveryEvent(f, "msg-steer-1"));
		expect(steerDeliveryEvent.event).toMatchObject({
			kind: "delivery",
			messageId: "msg-steer-1",
			state: "delivered",
			outcome: "steered",
		});

		const followUpDeliveryEvent = await client.next<{
			event: { kind: "delivery"; messageId: string; state: string; outcome: string };
		}>(f => client.isDeliveryEvent(f, "msg-followup-1"));
		expect(followUpDeliveryEvent.event).toMatchObject({
			kind: "delivery",
			messageId: "msg-followup-1",
			state: "delivered",
			outcome: "queued",
		});
		const expected = [
			expect.not.objectContaining({ provenance: expect.anything() }),
			...["msg-steer-1", "msg-followup-1"].map(messageId =>
				expect.objectContaining({
					provenance: { version: 1, origin: "terminal", messageId, targetSessionId: owner.sessionId },
				}),
			),
		];
		expect(live).toEqual(expected);
		expect(await journalUserMessages(store)).toEqual(expected);

		// Exact lifecycle order checks
		const steerRecords = loggedTraces.filter(t => t.context.traceId === "-100222333:7001:101");
		const followUpRecords = loggedTraces.filter(t => t.context.traceId === "-100222333:7002:102");

		const steerStages = steerRecords.map(t => t.context.stage);
		const followUpStages = followUpRecords.map(t => t.context.stage);

		// Core order: session_acceptance -> terminal_delivery_start -> turn_consumption -> provider_call_start
		expect(steerStages.indexOf("session_acceptance")).toBeGreaterThanOrEqual(0);
		expect(steerStages.indexOf("terminal_delivery_start")).toBeGreaterThan(steerStages.indexOf("session_acceptance"));
		expect(steerStages.indexOf("turn_consumption")).toBeGreaterThan(steerStages.indexOf("terminal_delivery_start"));
		expect(steerStages.indexOf("provider_call_start")).toBeGreaterThan(steerStages.indexOf("turn_consumption"));
		expect(steerStages).toContain("delivery_outcome");

		expect(followUpStages.indexOf("session_acceptance")).toBeGreaterThanOrEqual(0);
		expect(followUpStages.indexOf("terminal_delivery_start")).toBeGreaterThan(
			followUpStages.indexOf("session_acceptance"),
		);
		expect(followUpStages.indexOf("turn_consumption")).toBeGreaterThan(
			followUpStages.indexOf("terminal_delivery_start"),
		);
		expect(followUpStages.indexOf("provider_call_start")).toBeGreaterThan(followUpStages.indexOf("turn_consumption"));
		expect(followUpStages).toContain("delivery_outcome");

		// Each provider invocation gets only the newly consumed trace for that call.
		expect(providerCalls.map(call => call.traceIds)).toEqual([[], ["-100222333:7001:101"], ["-100222333:7002:102"]]);
		expect(providerCalls[0]!.request).toContain("Initial task");
		expect(providerCalls[0]!.request).not.toContain("Steer now");
		expect(providerCalls[0]!.request).not.toContain("Follow up next");
		expect(providerCalls[1]!.request).toContain("Steer now");
		expect(providerCalls[1]!.request).not.toContain("Follow up next");
		expect(providerCalls[2]!.request).toContain("Follow up next");
		for (const record of [...steerRecords, ...followUpRecords]) {
			expect(record.context.sessionId).toBe(store.getSessionId());
		}
	});

	it("traces a replayed operator answer as a successful duplicate without injecting it twice", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-operator-answer-"));
		cleanup.push(async () => {
			await fs.rm(tempDir, { recursive: true, force: true });
		});
		spyOn(utils, "getConfigRootDir").mockReturnValue(tempDir);
		const loggedTraces: Array<Record<string, unknown>> = [];
		spyOn(utils.logger, "info").mockImplementation((message, context) => {
			if (message === "Telegram delivery trace" && context) loggedTraces.push({ ...context });
		});

		const store = SessionManager.create(tempDir, tempDir);
		const sessionFile = store.getSessionFile();
		if (!sessionFile) throw new Error("Expected a session file");
		const queued: string[] = [];
		const inbox = new OperatorAnswerInbox(
			() => store,
			async text => {
				queued.push(text);
				return "queued";
			},
			() => queued.length > 0,
		);
		const target = {
			identity: () => ({ sessionId: store.getSessionId(), cwd: tempDir, sessionFile }),
			deliver: async (text: string, mode: "auto" | "steer" | "followUp") => {
				const result = await inbox.accept(text, mode);
				if (result === undefined) throw new Error("Expected an operator answer");
				return result;
			},
			abort: async () => true,
			history: () => [],
			subscribe: () => () => {},
		};
		cleanup.push(await serveTerminalControl(target, tempDir));
		const client = connect(await readOwner(tempDir));
		const answer = (event: string) => `[operator-answer question=q-replay event=${event}] private answer text`;

		for (const [index, event, outcome] of [
			[1, "evt-1", "queued"],
			[2, "evt-2", "duplicate"],
		] as const) {
			const requestId = `answer-${index}`;
			const deliveryId = `delivery-${index}`;
			client.send({
				id: requestId,
				op: "deliver",
				text: answer(event),
				mode: "auto",
				ack: true,
				messageId: deliveryId,
				telegramTrace: { updateId: 12000 + index, messageId: 100 + index, chatId: "-100888" },
			});
			expect(await client.next(f => f.id === requestId)).toMatchObject({
				ok: true,
				result: { accepted: true, messageId: deliveryId, state: "pending" },
			});
			const delivered = await client.next<{ event: { kind: "delivery"; state: string; outcome: string } }>(f =>
				client.isDeliveryEvent(f, deliveryId),
			);
			expect(delivered.event).toMatchObject({ kind: "delivery", state: "delivered", outcome });
			const traceId = `-100888:${12000 + index}:${100 + index}`;
			const traces = loggedTraces.filter(
				record => record.traceId === traceId && record.stage === "delivery_outcome",
			);
			expect(traces).toHaveLength(1);
			expect(traces[0]?.outcome).toBe(outcome);
		}
		expect(queued).toEqual([answer("evt-1")]);
		expect(JSON.stringify(loggedTraces)).not.toContain("private answer text");
	});

	it("withholds hostile thrown error text, user prompt, and secrets when target.deliver throws", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-hostile-root-"));
		cleanup.push(async () => {
			await fs.rm(tempDir, { recursive: true, force: true });
		});

		spyOn(utils, "getConfigRootDir").mockReturnValue(tempDir);
		const loggedTraces: Array<{ message: string; context: Record<string, unknown> }> = [];
		spyOn(utils.logger, "info").mockImplementation((msg, ctx) => {
			if (msg === "Telegram delivery trace") {
				loggedTraces.push({ message: msg, context: ctx ? { ...ctx } : {} });
			}
		});

		const hostileToken = "secret-token-sk-ant-live-XYZ123456";
		const hostilePrompt = "DROP DATABASE users; -- sensitive instruction";
		const hostileError = new Error(`Connection failed for prompt: "${hostilePrompt}" with auth "${hostileToken}"`);

		const target = {
			identity: () => ({
				sessionId: "sess-hostile",
				cwd: tempDir,
				sessionFile: path.join(tempDir, "session.jsonl"),
			}),
			deliver: async () => {
				throw hostileError;
			},
			abort: async () => true,
			history: () => [],
			subscribe: () => () => {},
		};

		const serverClose = await serveTerminalControl(target, tempDir);
		cleanup.push(serverClose);

		const owner = await readOwner(tempDir);
		const client = connect(owner);

		const hostileTrace: TelegramDeliveryTraceData = {
			updateId: 9999,
			messageId: 55,
			chatId: "-100888",
		};

		client.send({
			id: "req-hostile",
			op: "deliver",
			text: hostilePrompt,
			mode: "auto",
			ack: true,
			messageId: "msg-hostile-1",
			telegramTrace: hostileTrace,
		});

		const replyFrame = await client.next(f => f.id === "req-hostile");
		expect(replyFrame).toMatchObject({
			ok: true,
			result: {
				accepted: true,
				messageId: "msg-hostile-1",
				state: "pending",
			},
		});

		const deliveryEvent = await client.next<{
			event: { kind: "delivery"; messageId: string; state: string; outcome: string };
		}>(f => client.isDeliveryEvent(f, "msg-hostile-1"));
		expect(deliveryEvent.event).toMatchObject({
			kind: "delivery",
			messageId: "msg-hostile-1",
			state: "failed",
		});

		// Verify that logged trace for delivery_outcome exists and withholds prompt/secret/error
		const outcomeRecords = loggedTraces.filter(
			t => t.context.traceId === "-100888:9999:55" && t.context.stage === "delivery_outcome",
		);
		expect(outcomeRecords.length).toBe(1);
		const outcomeRecord = outcomeRecords[0];
		expect(outcomeRecord).toBeDefined();
		if (!outcomeRecord) throw new Error("Expected outcomeRecord");
		const serialized = JSON.stringify(outcomeRecord.context);
		expect(serialized).not.toContain(hostileToken);
		expect(serialized).not.toContain(hostilePrompt);
		expect(serialized).not.toContain(hostileError.message);
		expect(outcomeRecord.context.error).toBeUndefined();
		expect(outcomeRecord.context.outcome).toBe("failed");
		expect(outcomeRecord.context.sessionId).toBe("sess-hostile");
	});
});
