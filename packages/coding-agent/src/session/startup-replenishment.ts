/**
 * Session startup topic replenishment wiring: the subagent lifecycle hooks supplied to
 * {@link ToolSession}, the native `task` tool executor that dispatches claimed tickets, and the
 * startup recovery reconciliation triggered once the session exists.
 */

import type { AgentToolContext } from "@veyyon/agent-core";
import { errorMessage, logger } from "@veyyon/utils";
import type { AgentRegistry } from "../registry/agent-registry";
import { type ClaimedTicket, type NativeActorSnapshot, TopicReplenishmentEngine } from "../task/topic-replenishment";
import type { Tool, ToolSession } from "../tools";
import type { AgentSession } from "./agent-session";
import { type CreateAgentSessionOptions, isInProcessChildSession, isSubagentSession } from "./factory-options";

/** The subagent lifecycle hooks {@link SessionReplenishment} supplies to {@link ToolSession}. */
export type ReplenishmentToolSessionHooks = Pick<
	ToolSession,
	"onSubagentStart" | "onSubagentStartFailed" | "onSubagentComplete" | "onSubagentSettled"
>;

/** What {@link SessionReplenishment} reads from session startup. */
export interface SessionReplenishmentInput {
	options: Pick<
		CreateAgentSessionOptions,
		"parentTaskPrefix" | "taskDepth" | "replenishmentEngine" | "replenishmentExecutor"
	>;
	agentRegistry: AgentRegistry;
	/** The owning session, once constructed. */
	session: () => Pick<AgentSession, "isDisposed"> | undefined;
	/** Live tool execution context resolved at dispatch time so approval and plan policy stay current. */
	getToolContext: () => AgentToolContext;
}

interface ReplenishmentTaskResultDetails {
	results?: readonly unknown[];
	async?: unknown;
	progress?: readonly unknown[];
}

/**
 * Owns a top-level session's {@link TopicReplenishmentEngine} lifecycle and routes subagent start,
 * start-failure, completion, and detached settlement events from {@link ToolSession} into it.
 *
 * Spawned and in-process child sessions skip engine creation in {@link start}, leaving all hooks
 * as no-ops so only a root session drives replenishment.
 */
export class SessionReplenishment {
	readonly #input: SessionReplenishmentInput;
	readonly #pendingDetachedReplenish = new Set<string>();
	#engine: TopicReplenishmentEngine | null = null;

	constructor(input: SessionReplenishmentInput) {
		this.#input = input;
	}

	/** Subagent lifecycle callbacks wired into {@link ToolSession}. */
	toolSessionHooks(): ReplenishmentToolSessionHooks {
		return {
			onSubagentStart: record => {
				this.#engine?.onWorkerStart(record);
			},
			onSubagentStartFailed: async record => {
				const engine = this.#engine;
				if (!engine) return;
				await engine.onWorkerStartFailed(record);
				if (record.ticketId) return;
				if (record.detached) {
					this.#pendingDetachedReplenish.add(record.agentId);
					return;
				}
				if (this.#input.session()?.isDisposed) return;
				void engine.replenish(this.#activeRoster()).catch(err => {
					logger.warn("TopicReplenishmentEngine: failed task recovery failed", {
						error: errorMessage(err),
					});
				});
			},
			onSubagentComplete: async (record, options) => {
				const engine = this.#engine;
				if (!engine) return;
				await engine.onWorkerComplete(
					{
						agentId: record.agentId,
						agentName: record.agentName,
						task: record.task,
						status: record.status,
						exitCode: record.exitCode,
						durationMs: record.durationMs,
						error: record.error,
						ticketId: record.ticketId,
						runId: record.runId,
						structuredResult: record.structuredResult,
					},
					this.#activeRoster(),
					options?.detached ? { deferReplenish: true } : undefined,
				);
				if (options?.detached) {
					this.#pendingDetachedReplenish.add(record.agentId);
				}
			},
			onSubagentSettled: async record => {
				if (!this.#pendingDetachedReplenish.delete(record.agentId)) return;
				const engine = this.#engine;
				if (!engine || this.#input.session()?.isDisposed) return;
				await engine.replenish(this.#activeRoster(record.agentId)).catch(err => {
					logger.warn("TopicReplenishmentEngine: post-settlement replenishment failed", {
						error: errorMessage(err),
					});
				});
			},
		};
	}

	/** Bind the native executor for `taskTool` and run session recovery on a top-level session. */
	start(taskTool: Tool | undefined): void {
		const { options } = this.#input;
		if (isInProcessChildSession(options) || isSubagentSession(options)) return;
		const productionExecutor =
			options.replenishmentExecutor ??
			(taskTool
				? async (ticket: ClaimedTicket) => {
						if (this.#input.session()?.isDisposed) {
							throw new Error(`Session disposed before dispatching ${ticket.id}`);
						}
						const toolCallId = `replenish-${ticket.id}-${Date.now().toString(36)}`;
						const result = await taskTool.execute(
							toolCallId,
							{
								task: ticket.prompt,
								ticketId: ticket.id,
								runId: ticket.runId,
								ledgerPath: ticket.ledgerPath,
							},
							undefined,
							undefined,
							this.#input.getToolContext(),
						);
						const details = result.details as ReplenishmentTaskResultDetails | undefined;
						const resultsCount = details?.results?.length ?? 0;
						const hasAsync = details?.async !== undefined;
						if (result.isError && resultsCount === 0) {
							const message = result.content
								.filter(part => part.type === "text")
								.map(part => part.text)
								.join("\n");
							throw new Error(message || `Native replenishment did not spawn a worker for ${ticket.id}`);
						}
						if (!result.isError && !hasAsync && resultsCount === 0 && (details?.progress?.length ?? 0) === 0) {
							throw new Error(`Native replenishment did not spawn a worker for ${ticket.id}`);
						}
						return result;
					}
				: undefined);

		const engine =
			options.replenishmentEngine ??
			new TopicReplenishmentEngine({
				executor: productionExecutor,
			});
		if (options.replenishmentEngine && !engine.executor && productionExecutor) {
			engine.setNativeExecutor(productionExecutor);
		}
		this.#engine = engine;

		void engine.onSessionRecovery(this.#activeRoster()).catch(err => {
			logger.warn("TopicReplenishmentEngine: session recovery failed", {
				error: errorMessage(err),
			});
		});
	}

	#activeRoster(excludeAgentId?: string): NativeActorSnapshot[] {
		return this.#input.agentRegistry
			.list()
			.filter(ref => excludeAgentId === undefined || ref.id !== excludeAgentId)
			.map(ref => ({
				id: ref.id,
				status: ref.status,
				role: ref.kind,
				agentName: ref.displayName,
				task: ref.activity,
			}));
	}
}
