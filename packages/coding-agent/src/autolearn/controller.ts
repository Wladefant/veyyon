import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { atomicWriteJson, prompt, tryWithFileLock } from "@veyyon/utils";
import type { Settings } from "../config/settings";
import { normalizeLearnedText } from "../memory/local";
import { autolearnPrompts } from "../prompts/autolearn/rows";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEvent } from "../session/agent-session-types";

const unavailable = "Enable Auto-Learn and a memory backend, then start a session with learn active.";

interface ReviewState {
	version: 1;
	cursor?: string;
	lastAuto?: number;
}

async function readState(file: string): Promise<ReviewState> {
	const raw = await fs.readFile(file, "utf8").catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (raw === undefined) return { version: 1 };
	const state: ReviewState = JSON.parse(raw);
	if (
		state?.version !== 1 ||
		(state.cursor !== undefined && typeof state.cursor !== "string") ||
		(state.lastAuto !== undefined && !Number.isFinite(state.lastAuto))
	)
		throw new Error("Invalid learning checkpoint");
	return state;
}

function activitySince(session: AgentSession, cursor?: string) {
	const branch = session.sessionManager.getBranch();
	const activity: { role: string; text: string }[] = [];
	let remaining = 32_000;
	let end: string | undefined;
	for (let i = cursor ? branch.findIndex(entry => entry.id === cursor) + 1 : 0; i < branch.length; i++) {
		const entry = branch[i];
		if (!entry || entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (message.role === "user" && message.attribution === "agent") continue;
		if (message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error"))
			continue;
		const raw =
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join(" ");
		const text = normalizeLearnedText(raw, 4000);
		if (!text) continue;
		if (text.length > remaining) break;
		activity.push({ role: message.role, text });
		remaining -= text.length;
		end = entry.id;
	}
	return { activity, end };
}

function proposalFrom(reply: string, activity: { text: string }[]) {
	const parsed: unknown = JSON.parse(reply);
	if (!parsed || typeof parsed !== "object" || !("lesson" in parsed) || !("evidence" in parsed)) return;
	const { lesson, evidence } = parsed;
	if (
		typeof lesson !== "string" ||
		typeof evidence !== "string" ||
		lesson.length > 500 ||
		evidence.length > 160 ||
		evidence.trim().length < 8 ||
		!activity.some(item => item.text.includes(evidence))
	)
		return;
	const memory = normalizeLearnedText(lesson, 500);
	if (
		!memory ||
		memory.includes("[REDACTED]") ||
		evidence.includes("[REDACTED]") ||
		/[\p{Cc}\p{Cf}]/u.test(memory + evidence)
	)
		return;
	return { memory, display: `Proposed lesson: ${memory}\nEvidence: “${evidence}”\n/learn accept or /learn reject` };
}

/**
 * Build the standing auto-learn guidance for the system prompt from the tools
 * actually present in the active set, or null when `manage_skill` is absent.
 *
 * Driven by tool presence rather than live settings: the `learn`/`manage_skill`
 * registry is built ONCE at session start (and only for top-level sessions), so
 * keying the guidance on `autolearn.enabled` would let a mid-session enable — or
 * an agent that filtered the tools out — inject guidance pointing at tools the
 * session never built. The `learn` addendum is included only when the `learn`
 * tool is present (it requires a memory backend).
 */
export function buildAutoLearnInstructions(available: { manageSkill: boolean; learn: boolean }): string | null {
	if (!available.manageSkill) return null;
	const parts = [autolearnPrompts["autolearn/guidance"].text.trim()];
	if (available.learn) parts.push(autolearnPrompts["autolearn/guidance-learn"].text.trim());
	return parts.join("\n\n");
}

export interface AutoLearnControllerOptions {
	session: AgentSession;
	settings: Settings;
	now?: () => number;
}

export class AutoLearnController {
	static readonly #controllers = new WeakMap<AgentSession, AutoLearnController>();
	readonly #now: () => number;
	#pending?: { id: string; backend: string; memory: string; display: string };
	#busy = false;
	readonly #session: AgentSession;
	readonly #settings: Settings;
	#toolCalls = 0;
	/**
	 * Whether the in-flight turn BEGAN while goal mode was active. Captured at
	 * agent_start because a `goal` tool can complete or drop the goal mid-turn,
	 * clearing the live flag before agent_end — so the end-of-turn state alone
	 * would let a goal-continuation turn slip through and get nudged.
	 */
	#turnStartedInGoalMode = false;

	constructor(options: AutoLearnControllerOptions) {
		this.#session = options.session;
		this.#settings = options.settings;
		this.#now = options.now ?? Date.now;
		AutoLearnController.#controllers.set(options.session, this);
		this.#session.subscribe(event => this.#onEvent(event));
	}

	static async command(session: AgentSession, args: string): Promise<string> {
		const controller = AutoLearnController.#controllers.get(session);
		if (!controller) return unavailable;
		if (args && args !== "accept" && args !== "reject") return "Usage: /learn [accept|reject]";
		return controller.#review(args, false);
	}

	#available(id: string, automatic: boolean): boolean {
		const backend = this.#settings.get("memory.backend");
		return (
			this.#session.sessionManager.getSessionId() === id &&
			this.#settings.get("autolearn.enabled") &&
			(!automatic || this.#settings.get("autolearn.autoContinue")) &&
			(backend === "local" || backend === "hindsight" || backend === "mnemopi") &&
			this.#session.hasBuiltInTool("learn") &&
			this.#session.getActiveToolNames().includes("learn")
		);
	}

	async #review(args: string, automatic: boolean): Promise<string> {
		const session = this.#session;
		const id = session.sessionManager.getSessionId();
		if (this.#busy) return "A learning review is already running.";
		if (this.#pending?.id !== id) this.#pending = undefined;
		if (args && !this.#pending) return "No pending lesson.";
		if (args === "reject") {
			this.#pending = undefined;
			return "Lesson discarded.";
		}
		if (!this.#available(id, automatic)) return unavailable;
		const backend = this.#settings.get("memory.backend");
		this.#busy = true;
		try {
			if (this.#pending) {
				if (!args) return this.#pending.display;
				if (backend !== this.#pending.backend) return "Memory backend changed. Reject this lesson first.";
				const tool = session.getToolByName("learn");
				if (!tool) return unavailable;
				const result = await tool.execute("learn-review", { memory: this.#pending.memory });
				this.#pending = undefined;
				return result.content.map(part => (part.type === "text" ? part.text : "")).join(" ");
			}
			const hours = this.#settings.get("autolearn.intervalHours");
			if (automatic && (!Number.isFinite(hours) || hours <= 0)) {
				session.emitNotice("error", "autolearn.intervalHours must be a positive number.", "learn");
				return "";
			}
			const dir = path.join(this.#settings.getAgentDir(), "autolearn");
			await fs.mkdir(dir, { recursive: true });
			const file = path.join(dir, `${createHash("sha256").update(id).digest("hex")}.json`);
			const result = await tryWithFileLock(file, async () => {
				const state = await readState(file);
				const now = this.#now();
				if (automatic && state.lastAuto !== undefined && now - state.lastAuto < hours * 3_600_000) return "";
				if (!this.#available(id, automatic)) return unavailable;
				const { activity, end } = activitySince(session, state.cursor);
				if (!end) return "No new chat activity.";
				// Reserve before dispatch so a failed provider or process restart cannot spend the interval twice.
				if (automatic) {
					state.lastAuto = now;
					await atomicWriteJson(file, state);
				}
				if (!this.#available(id, automatic)) return unavailable;
				const { replyText } = await session.runEphemeralTurn({
					promptText: prompt.render(autolearnPrompts["autolearn/nudge-autocontinue"].text, {
						activity: JSON.stringify(activity),
					}),
					isolatedReview: true,
					dedupeReply: false,
					signal: AbortSignal.timeout(120_000),
				});
				const proposal = proposalFrom(replyText, activity);
				await atomicWriteJson(file, { ...state, cursor: end });
				if (!proposal || !this.#available(id, automatic) || backend !== this.#settings.get("memory.backend"))
					return "No reusable lesson found.";
				this.#pending = { id, backend, ...proposal };
				if (automatic) session.emitNotice("info", proposal.display, "learn");
				return proposal.display;
			});
			return result.acquired ? result.value : "A learning review is already running.";
		} catch {
			return args ? "Could not save the lesson." : "Could not complete the learning review.";
		} finally {
			this.#busy = false;
		}
	}

	#onEvent(event: AgentSessionEvent): void | Promise<void> {
		if (event.type === "agent_start") {
			// Capture goal-mode state at the turn boundary, before any tool runs.
			this.#turnStartedInGoalMode = this.#session.getGoalModeState()?.enabled === true;
			return;
		}
		if (event.type === "tool_execution_end") {
			this.#toolCalls++;
			return;
		}
		if (event.type === "agent_end") {
			return this.#onAgentEnd(event);
		}
	}

	async #onAgentEnd(event: Extract<AgentSessionEvent, { type: "agent_end" }>): Promise<void> {
		// Snapshot and reset every turn: the counter describes only the
		// just-finished turn, so below-threshold, disabled, and plan-mode stops
		// must not let tool calls accumulate into a later turn.
		const toolCalls = this.#toolCalls;
		this.#toolCalls = 0;
		// Snapshot the turn-start goal flag alongside the counter so a turn that
		// observed no agent_start can never inherit a stale value.
		const startedInGoalMode = this.#turnStartedInGoalMode;
		this.#turnStartedInGoalMode = false;

		// Never nudge a turn that ended in an abort (ESC, cancel, etc.). The
		// abort flag on the session is unreliable by the time agent_end is
		// deferred to subscribers; read stopReason from the event messages.
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message && typeof message === "object" && "role" in message && message.role === "assistant") {
				if ("stopReason" in message && message.stopReason !== "stop") {
					return;
				}
				break;
			}
		}
		// Honor a live opt-out: the subscription outlives the setting, so re-check
		// the current flag rather than trusting install-time state.
		if (!this.#settings.get("autolearn.enabled")) return;
		const minToolCalls = this.#settings.get("autolearn.minToolCalls");
		if (toolCalls < minToolCalls) return;
		// Never interrupt plan-mode review.
		if (this.#session.getPlanModeState()?.enabled) return;
		// Never divert a goal loop. Skip when the turn STARTED in goal mode — a
		// `goal` tool may have completed/dropped the goal before this stop — or is
		// still in it: a passive nudge would ride the goal continuation, and
		// auto-continue would compete with it.
		if (startedInGoalMode || this.#session.getGoalModeState()?.enabled) return;

		if (this.#settings.get("autolearn.autoContinue")) await this.#review("", true);
	}
}
