/** Exercise retained IRC input and output through the real journal with a scripted provider. */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool } from "@veyyon/agent-core";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, type MockResponse } from "@veyyon/ai/providers/mock";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { enterIsolatedConfigRoot } from "../../utils/test/helpers/isolated-config-root";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentRegistry } from "../src/registry/agent-registry";
import { AgentSession } from "../src/session/agent-session";
import { convertToLlm } from "../src/session/messages";
import { IrcContinuationOutbox } from "../src/session/runtime/irc-inbox";
import { IrcBus } from "../src/task/irc-bus";
import type { ToolSession } from "../src/tools";
import { IrcTool } from "../src/tools/agent/irc";
import { YieldTool } from "../src/tools/agent/yield";

interface TestResources {
	temp: TempDir;
	sessions: AgentSession[];
	auth: AuthStorage[];
	release?: () => void;
	restoreConfig?: () => void;
}

const resources: TestResources[] = [];
afterEach(async () => {
	for (const resource of resources.splice(0)) {
		resource.release?.();
		for (const session of resource.sessions) await session.dispose();
		for (const auth of resource.auth) auth.close();
		resource.restoreConfig?.();
		resource.temp.removeSync();
	}
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});
function store(): SessionManager {
	const temp = TempDir.createSync("native-continuation-");
	resources.push({ temp, sessions: [], auth: [] });
	return SessionManager.create(temp.path(), temp.path());
}

function yieldedResult(value: string): MockResponse {
	return {
		content: [{ type: "toolCall", id: `yield-${value}`, name: "yield", arguments: { result: { data: { value } } } }],
		stopReason: "toolUse",
	};
}

async function retainedIrcFixture(holdSecondPhase = false) {
	const temp = TempDir.createSync("retained-irc-cancel-");
	const resource: TestResources = { temp, sessions: [], auth: [] };
	resources.push(resource);
	resource.restoreConfig = enterIsolatedConfigRoot("retained-irc-cancel", { defaultProfile: true }).restore;
	const registry = AgentRegistry.global();
	const makeSession = async (id: string, responses: MockResponse[]) => {
		const auth = await AuthStorage.create(path.join(temp.path(), `${id}.db`));
		auth.setRuntimeApiKey("mock", "test-key");
		resource.auth.push(auth);
		const model = createMockModel({ responses });
		const modelRegistry = new ModelRegistry(auth, path.join(temp.path(), `${id}-models.yml`));
		const tools: AgentTool[] = [new YieldTool({ outputSchema: undefined } as ToolSession)];
		const sessionManager = SessionManager.create(temp.path(), temp.path());
		const agent = new Agent({
			getApiKey: () => "fake-test-key",
			initialState: { model, systemPrompt: ["Test worker"], tools, messages: [] },
			convertToLlm,
			streamFn: model.stream,
		});
		const instance = new AgentSession({
			agent,
			agentId: id,
			agentKind: id === "owner" ? "main" : "sub",
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			}),
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		resource.sessions.push(instance);
		return { instance, sessionManager, model };
	};
	const owner = await makeSession("owner", [{ content: ["owner done"], stopReason: "stop" }]);
	const worker = await makeSession("worker", [yieldedResult("first"), yieldedResult("second")]);
	registry.register({ id: "owner", displayName: "Owner", kind: "main", scope: "test", session: owner.instance });
	registry.register({
		id: "worker",
		displayName: "Worker",
		kind: "sub",
		parentId: "owner",
		scope: "test",
		session: worker.instance,
	});

	const gates = Array.from({ length: holdSecondPhase ? 2 : 1 }, () => ({
		entered: Promise.withResolvers<void>(),
		release: Promise.withResolvers<void>(),
	}));
	const prompt = worker.instance.agent.prompt.bind(worker.instance.agent);
	let promptCount = 0;
	spyOn(worker.instance.agent, "prompt").mockImplementation(async (...args) => {
		const gate = gates[promptCount++];
		if (gate) {
			gate.entered.resolve();
			await gate.release.promise;
		}
		return prompt(...args);
	});
	resource.release = () => {
		for (const gate of gates) gate.release.resolve();
	};
	const tool = (id: string) => new IrcTool({ getAgentId: () => id, agentRegistry: registry } as ToolSession);
	const parentTool = tool("owner");
	const send = async (body: string, outcome = /^(injected|woken)$/) => {
		const result = await parentTool.execute(`send-${body}`, { op: "send", to: "worker", message: body });
		expect(result.details?.receipts?.[0]?.outcome).toMatch(outcome);
		const messageId = IrcBus.global()
			.log()
			.find(entry => entry.message.body === body)!.message.id;
		return { messageId, result };
	};
	const cancel = (messageId: string, caller = "owner") =>
		tool(caller).execute("cancel", { op: "cancel", to: "worker", messageId });
	const a = await send("Phase A");
	await gates[0]!.entered.promise;
	const b = await send("Phase B");
	return { registry, worker, a, b, send, cancel, gates };
}

describe("retained agent result delivery", () => {
	it("cancels a queued phase before provider input and preserves FIFO across journal reopen", async () => {
		const { worker, a, b, send, cancel, gates } = await retainedIrcFixture();
		const c = await send("Phase C");
		const cancelled = await cancel(b.messageId);
		expect(cancelled.isError).not.toBe(true);
		expect(cancelled.details).toMatchObject({ op: "cancel", messageId: b.messageId });
		expect(b.result.details).toMatchObject({ messageId: b.messageId });
		expect(worker.model.calls).toHaveLength(0);

		const reopened = await SessionManager.open(worker.sessionManager.getSessionFile()!);
		const pending = new IrcContinuationOutbox(reopened).unfinishedPhases().map(phase => phase.phaseId);
		expect(pending).toEqual([a.messageId, c.messageId]);

		gates[0]!.release.resolve();
		await worker.instance.waitForIdle();
		const inputs = worker.model.calls.map(call => JSON.stringify(call.context.messages));
		expect(inputs).toHaveLength(2);
		expect(inputs[0]).toContain("Phase A");
		expect(inputs[0]).not.toContain("Phase C");
		expect(inputs[1]).toContain("Phase C");
		expect(inputs.join("\n")).not.toContain("Phase B");
	});

	it("refuses cancellation by a non-parent without removing the queued phase", async () => {
		const { worker, registry, b, cancel } = await retainedIrcFixture();
		registry.register({
			id: "outsider",
			displayName: "Outsider",
			kind: "sub",
			parentId: "owner",
			scope: "test",
			session: null,
		});
		const refused = await cancel(b.messageId, "outsider");
		expect(refused.isError).toBe(true);
		expect(refused.content).toContainEqual({ type: "text", text: expect.stringContaining("direct parent") });
		const pending = new IrcContinuationOutbox(worker.sessionManager).unfinishedPhases();
		expect(pending.map(phase => phase.phaseId)).toContain(b.messageId);
	});

	it("refuses cancellation once wake claims a queued phase, before it reaches the provider", async () => {
		const { worker, b, cancel, gates } = await retainedIrcFixture(true);
		gates[0]!.release.resolve();
		await gates[1]!.entered.promise;
		expect(worker.model.calls).toHaveLength(1);
		const refused = await cancel(b.messageId);
		expect(refused.isError).toBe(true);
		expect(refused.content).toContainEqual({ type: "text", text: expect.stringContaining("already started") });
	});

	it("does not buffer a failed queued handoff or acknowledge cancellation before sync", async () => {
		const { worker, send, cancel } = await retainedIrcFixture();
		const sync = spyOn(worker.sessionManager, "sync");
		sync.mockRejectedValueOnce(new Error("Send sync failed"));
		const c = await send("Phase C with failed receipt", /^failed$/);
		expect(c.result.details?.messageId).toBe(c.messageId);
		expect(IrcBus.global().inbox("worker", { peek: true })).toEqual([]);

		sync.mockRejectedValueOnce(new Error("Cancel sync failed"));
		const unconfirmed = await cancel(c.messageId);
		expect(unconfirmed.isError).toBe(true);
		expect(unconfirmed.content).toContainEqual({
			type: "text",
			text: expect.stringContaining("Could not confirm durable IRC cancellation"),
		});
		const retried = await cancel(c.messageId);
		expect(retried.isError).not.toBe(true);
		const reopened = await SessionManager.open(worker.sessionManager.getSessionFile()!);
		const pending = new IrcContinuationOutbox(reopened).unfinishedPhases().map(phase => phase.phaseId);
		expect(pending).not.toContain(c.messageId);
		expect(IrcBus.global().inbox("worker", { peek: true })).toEqual([]);
		expect(worker.model.calls).toHaveLength(0);
	});

	it("keeps A immutable and gives B a separate replay-stable handle", async () => {
		const session = store();
		const dir = session.getArtifactsDir()!;
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "worker.md"), "A");
		const outbox = new IrcContinuationOutbox(session);
		expect(outbox.begin("resume-1")).toBe(true);
		expect(outbox.begin("resume-1")).toBe(false);
		const [result, raced] = await Promise.all([
			outbox.complete("worker", "owner", "resume-1", "B"),
			outbox.complete("worker", "owner", "resume-1", "B"),
		]);
		expect(raced).toEqual(result);
		expect(
			session
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "irc:continuation-result"),
		).toHaveLength(1);
		expect(result.handle).not.toBe("agent://worker");
		expect(await fs.readFile(path.join(dir, "worker.md"), "utf8")).toBe("A");
		expect(await fs.readFile(path.join(dir, `${result.handle.slice("agent://".length)}.md`), "utf8")).toBe("B");
		await session.flush();
		const reopened = await SessionManager.open(session.getSessionFile()!);
		const replay = new IrcContinuationOutbox(reopened);
		expect(await replay.complete("worker", "owner", "resume-1", "B")).toEqual(result);
		await replay.flush(async () => true);
		expect(await replay.complete("worker", "owner", "resume-1", "ignored duplicate output")).toEqual(result);
		expect(
			reopened
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "irc:continuation-result"),
		).toHaveLength(1);
	});
	it("confines unsafe task names to portable continuation artifacts without changing replay identity", async () => {
		const session = store();
		const dir = session.getArtifactsDir()!;
		const outbox = new IrcContinuationOutbox(session);
		const cases = ["../outside", String.raw`..\\outside`, "CON", "com1", "invalid:name", "🔒worker", "a".repeat(100)];
		for (const [index, agentId] of cases.entries()) {
			const phaseId = `unsafe-phase-${index}`;
			const output = `result-${index}`;
			const result = await outbox.complete(agentId, "owner", phaseId, output);
			const stem = result.handle.slice("agent://".length);
			expect(stem).toMatch(/^agent-[a-f0-9]{64}\.phase-[a-f0-9]{64}$/);
			expect(path.basename(`${stem}.md`)).toBe(`${stem}.md`);
			expect(path.dirname(path.join(dir, `${stem}.md`))).toBe(dir);
			expect(await fs.readFile(path.join(dir, `${stem}.md`), "utf8")).toBe(output);
			expect(result.agentId).toBe(agentId);
			if (index === 0) {
				// With a raw "../outside" stem the original writer created this file
				// outside the artifacts directory.
				const escaped = path.resolve(dir, "..", `outside.phase-${result.id}.md`);
				await expect(fs.access(escaped)).rejects.toThrow();
			}
		}
		await session.flush();
		const reopened = await SessionManager.open(session.getSessionFile()!);
		const replay = new IrcContinuationOutbox(reopened);
		const original = outbox.pending()[0]!;
		expect(await replay.complete("../outside", "owner", "unsafe-phase-0", "changed retry text")).toEqual(original);
		expect(await fs.readFile(path.join(dir, `${original.handle.slice("agent://".length)}.md`), "utf8")).toBe(
			"result-0",
		);
	});

	it("serializes concurrent delivery and attempts each failed result once per flush", async () => {
		const session = store();
		const outbox = new IrcContinuationOutbox(session);
		const first = await outbox.complete("worker", "owner", "resume-1", "B");
		let failures = 0;
		await outbox.flush(async completion => {
			expect(completion.id).toBe(first.id);
			failures++;
			return false;
		});
		expect(failures).toBe(1);
		await session.flush();
		const reopened = await SessionManager.open(session.getSessionFile()!);
		const replay = new IrcContinuationOutbox(reopened);
		const gate = Promise.withResolvers<boolean>();
		const entered = Promise.withResolvers<void>();
		let calls = 0;
		const deliver = async () => {
			calls++;
			entered.resolve();
			return await gate.promise;
		};
		const one = replay.flush(deliver);
		const two = replay.flush(deliver);
		await entered.promise;
		expect(calls).toBe(1);
		gate.resolve(true);
		await Promise.all([one, two]);
		await reopened.flush();
		const acknowledged = await SessionManager.open(reopened.getSessionFile()!);
		expect(new IrcContinuationOutbox(acknowledged).pending()).toEqual([]);
		await replay.flush(deliver);
		expect(calls).toBe(1);
	});
	it("delivers a phase saved while another delivery is awaiting its durable receipt", async () => {
		const session = store();
		const outbox = new IrcContinuationOutbox(session);
		const first = await outbox.complete("worker", "owner", "resume-1", "B");
		const gate = Promise.withResolvers<void>();
		const delivered: string[] = [];
		const active = outbox.flush(async completion => {
			delivered.push(completion.id);
			if (completion.id === first.id) await gate.promise;
			return true;
		});
		const second = await outbox.complete("worker", "owner", "resume-2", "C");
		const raced = outbox.flush(async () => {
			throw new Error("Concurrent flush must join the active delivery");
		});
		gate.resolve();
		await Promise.all([active, raced]);
		expect(delivered).toEqual([first.id, second.id]);
		expect(outbox.pending()).toEqual([]);
	});
	it("recovers only versioned native phase input after reopening the actual journal", async () => {
		const session = store();
		const record = {
			role: "custom" as const,
			customType: "irc:incoming",
			content: "Resume phase B",
			display: true,
			timestamp: 1,
			attribution: "agent" as const,
			details: { id: "resume-1", from: "owner", source: "agent", relation: "parent" },
		};
		const outbox = new IrcContinuationOutbox(session);
		outbox.begin("resume-1", record);
		session.appendCustomEntry("irc:continuation-phase", { version: 0, phaseId: "legacy", record });
		session.appendCustomEntry("irc:continuation-result", {
			version: 0,
			id: "legacy",
			agentId: "worker",
			parentId: "owner",
			phaseId: "legacy",
			handle: "agent://legacy",
			output: "must not be served",
		});
		session.flushSync();
		await session.ensureOnDisk();
		await session.flush();
		const restored = new IrcContinuationOutbox(await SessionManager.open(session.getSessionFile()!));
		expect(restored.unfinished()).toEqual([record]);
		expect(restored.pending()).toEqual([]);
	});
});
