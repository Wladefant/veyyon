import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@veyyon/utils";
import { AutoLearnController, buildAutoLearnInstructions } from "../src/autolearn/controller";
import { Settings } from "../src/config/settings";
import { getMemoryRoot } from "../src/memory/paths";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent } from "../src/session/agent-session-types";
import { CONTEXT_HANDLERS } from "../src/slash-commands/builtin-context";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import type { ToolSession } from "../src/tools";
import { LearnTool } from "../src/tools/agent/learn";

describe("AutoLearnController", () => {
	let dir: string;
	let now: number;
	const lesson = "When changing a parser, replay malformed input because valid examples miss truncation.";
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-review-"));
		now = Date.now();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(dir);
	});

	function open(id = "a") {
		const settings = Settings.isolated({ "autolearn.enabled": true, "memory.backend": "local" });
		spyOn(settings, "getAgentDir").mockReturnValue(dir);
		const tool = new LearnTool({ settings } as ToolSession);
		const prompts: string[] = [];
		const notices: string[] = [];
		const branch: { type: string; id: string; message: { role: string; content: string } }[] = [];
		let emit!: (event: AgentSessionEvent) => Promise<void> | void;
		const host = {
			sessionManager: { getSessionId: () => id, getBranch: () => branch },
			getToolByName: () => tool,
			getActiveToolNames: () => ["learn"],
			hasBuiltInTool: () => true,
			getGoalModeState: () => ({ enabled: false }),
			getPlanModeState: () => ({ enabled: false }),
			subscribe: (listener: typeof emit) => {
				emit = listener;
			},
			emitNotice: (_level: string, text: string) => notices.push(text),
			reply: "null",
			async runEphemeralTurn({ promptText }: { promptText: string }) {
				prompts.push(promptText);
				return { replyText: this.reply };
			},
		};
		const session = host as unknown as AgentSession;
		new AutoLearnController({ session, settings, now: () => now });
		function add(content: string) {
			branch.push({ type: "message", id: String(branch.length), message: { role: "user", content } });
		}
		async function stop(count = 5, reason = "stop") {
			for (let i = 0; i < count; i++) {
				await emit({
					type: "tool_execution_end",
					toolCallId: String(i),
					toolName: "read",
					result: { content: [] },
				});
			}
			await emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: reason }] } as AgentSessionEvent);
		}
		return {
			host,
			settings,
			prompts,
			notices,
			add,
			stop,
			start: () => emit({ type: "agent_start" }),
			command: async (args = "") => {
				let output = "";
				await CONTEXT_HANDLERS.learn.handle({ name: "learn", args, text: `/learn ${args}` }, {
					session,
					settings,
					output: (text: string) => {
						output = text;
					},
				} as SlashCommandRuntime);
				return output;
			},
			file: path.join(getMemoryRoot(dir, settings.getCwd()), "learned.md"),
		};
	}

	it("reviews new evidence manually without auto mode and saves only an accepted proposal once", async () => {
		const a = open();
		await a.command();
		expect(a.prompts).toEqual([]);
		a.add("Replay malformed input after changing parsers.");
		a.host.reply = JSON.stringify({ lesson, evidence: "Replay malformed input" });
		expect(await a.command()).toContain(lesson);
		expect(a.prompts[0]).toContain("Replay malformed input after changing parsers.");
		expect(await a.command("reject")).toContain("discarded");
		expect(await a.command("accept")).toContain("No pending");
		await a.command();
		expect(a.prompts).toHaveLength(1);
		expect(await fs.stat(a.file).catch(() => null)).toBeNull();
		a.add("Malformed input revealed truncation.");
		a.host.reply = JSON.stringify({ lesson, evidence: "revealed truncation" });
		expect(await a.command()).toContain("revealed truncation");
		expect(a.prompts[1]).not.toContain("Replay malformed input");
		const answers = await Promise.all([a.command("accept"), a.command("accept")]);
		expect(answers.filter(x => x.includes("stored"))).toHaveLength(1);
		expect(await fs.readFile(a.file, "utf8")).toBe(`- ${lesson}\n`);
	});

	it("shares the daily limit across reopen and simultaneous controllers but not chats", async () => {
		const a = open(),
			concurrent = open(),
			b = open("b");
		for (const chat of [a, concurrent, b]) {
			chat.add("First evidence");
			chat.settings.set("autolearn.autoContinue", true);
		}
		await Promise.all([a.stop(), concurrent.stop(), b.stop()]);
		expect(a.prompts.length + concurrent.prompts.length).toBe(1);
		expect(b.prompts).toHaveLength(1);
		const reopened = open();
		reopened.settings.set("autolearn.autoContinue", true);
		reopened.add("First evidence");
		reopened.add("Second evidence");
		now += 86_400_000 - 1;
		await reopened.stop();
		expect(reopened.prompts).toEqual([]);
		now++;
		reopened.host.reply = JSON.stringify({ lesson, evidence: "Second evidence" });
		await reopened.stop();
		expect(reopened.prompts).toHaveLength(1);
		expect(reopened.prompts[0]).not.toContain("First evidence");
		expect(reopened.notices).toHaveLength(1);
		expect(reopened.notices[0]).toContain(lesson);
		expect(await fs.stat(reopened.file).catch(() => null)).toBeNull();
		await reopened.command("reject");
		now += 5 * 86_400_000;
		await reopened.stop();
		expect(reopened.prompts).toHaveLength(1);
		reopened.add("Third evidence");
		await reopened.stop();
		expect(reopened.prompts).toHaveLength(2);
	});

	it("honors live opt-out, custom interval and thresholds without counting skipped turns", async () => {
		const a = open();
		a.add("First evidence");
		await a.stop();
		a.settings.set("autolearn.autoContinue", true);
		a.settings.set("autolearn.minToolCalls", 2);
		a.settings.set("autolearn.intervalHours", 1);
		await a.stop(1);
		await a.stop(1);
		await a.stop(2, "aborted");
		a.host.getPlanModeState = () => ({ enabled: true });
		await a.stop();
		a.host.getPlanModeState = () => ({ enabled: false });
		a.host.getGoalModeState = () => ({ enabled: true });
		await a.stop();
		await a.start();
		a.host.getGoalModeState = () => ({ enabled: false });
		await a.stop();
		expect(a.prompts).toEqual([]);
		await a.stop(2);
		a.add("Second evidence");
		a.settings.set("autolearn.autoContinue", false);
		now += 3_600_000;
		await a.stop();
		expect(a.prompts).toHaveLength(1);
		a.settings.set("autolearn.autoContinue", true);
		a.host.reply = JSON.stringify({ lesson, evidence: "Second evidence" });
		await a.stop();
		expect(a.prompts).toHaveLength(2);
		expect(a.notices.join(" ")).toContain(lesson);
		expect(await fs.stat(a.file).catch(() => null)).toBeNull();
	});

	it("does not charge a disabled chat or one with an invalid cooldown", async () => {
		const a = open();
		a.add("Check the parser before importing files.");
		a.settings.set("autolearn.autoContinue", true);
		a.settings.set("autolearn.intervalHours", 0);
		await a.stop();
		expect(a.notices.join(" ")).toContain("autolearn.intervalHours");
		a.settings.set("autolearn.intervalHours", 24);
		a.host.getActiveToolNames = () => [];
		await a.stop();
		expect(a.prompts).toEqual([]);
		a.host.getActiveToolNames = () => ["learn"];
		await a.stop();
		expect(a.prompts).toHaveLength(1);
	});

	it("discards ungrounded proposals and skips blank input", async () => {
		const a = open();
		a.add("   ");
		await a.command();
		expect(a.prompts).toHaveLength(0);
		a.add("Something unrelated");
		a.host.reply = JSON.stringify({ lesson, evidence: "invented evidence" });
		expect(await a.command()).not.toContain(lesson);
		expect(await a.command("accept")).not.toContain("stored");
	});
});

describe("buildAutoLearnInstructions", () => {
	it("returns null when manage_skill is not in the active tool set", () => {
		expect(buildAutoLearnInstructions({ manageSkill: false, learn: false })).toBeNull();
		// learn without manage_skill still yields no guidance (manage_skill gates it).
		expect(buildAutoLearnInstructions({ manageSkill: false, learn: true })).toBeNull();
	});

	it("includes the learn addendum when the learn tool is present", () => {
		const text = buildAutoLearnInstructions({ manageSkill: true, learn: true });
		expect(text).toContain("manage_skill");
		expect(text).toContain("long-term memory");
	});

	it("omits the learn addendum when only manage_skill is present", () => {
		const text = buildAutoLearnInstructions({ manageSkill: true, learn: false });
		expect(text).toContain("manage_skill");
		expect(text).not.toContain("long-term memory");
	});
});
