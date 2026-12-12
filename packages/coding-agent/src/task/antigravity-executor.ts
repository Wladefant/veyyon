import path from "node:path";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { errorMessage, logger, scopedTimeoutSignal } from "@veyyon/utils";
import { sessionFileName } from "@veyyon/utils/session-file";
import { type AntigravityProfile, runAntigravityCliTurn } from "../cli/antigravity-cli";
import { EXIT_INTERRUPTED } from "../cli/exit-codes";
import { truncateTail } from "../session/streaming-output";
import { normalizeSchema } from "../tools/core/jtd-to-json-schema";
import { finalizeSubprocessOutput, writeOutputArtifact } from "./executor";
import {
	type AgentDefinition,
	MAX_OUTPUT_BYTES,
	MAX_OUTPUT_LINES,
	type SingleResult,
	type TaskStartupPhase,
} from "./types";

interface AntigravityTask {
	binary: string;
	profile: AntigravityProfile;
	cwd: string;
	agent: Pick<AgentDefinition, "name" | "source" | "systemPrompt">;
	model: string;
	assignment: string;
	context?: string;
	outputSchema?: unknown;
	artifactsDir: string;
	id: string;
	index: number;
	signal?: AbortSignal;
	maxRuntimeMs: number;
	onStartupPhase?: (phase: TaskStartupPhase) => void;
}

/** An ACP turn, not an AgentSession. No parent tools, auth, or grants cross this boundary. */
export async function runAntigravityTask(options: AntigravityTask): Promise<SingleResult> {
	const { agent, assignment, context, cwd, id, index, model, artifactsDir, outputSchema } = options;
	const startedAt = Date.now();
	const schema = normalizeSchema(outputSchema);
	if (schema.error) throw new Error(schema.error);
	const task = [
		agent.systemPrompt.trim(),
		context ? `Shared context:\n${context}` : "",
		`Assignment:\n${assignment}`,
		schema.normalized !== undefined
			? `Return only JSON matching this schema:\n${JSON.stringify(schema.normalized)}`
			: "",
	]
		.filter(Boolean)
		.join("\n\n");

	options.onStartupPhase?.("open-transcript");
	// Keep the journal readable, but don't add native session_init metadata that could make it revivable.
	const transcript = await SessionManager.open(path.join(artifactsDir, sessionFileName(id)), undefined, undefined, {
		initialCwd: cwd,
		suppressBreadcrumb: true,
		exclusiveOwner: true,
		requireNew: true,
	});
	const timeout = options.maxRuntimeMs > 0 ? scopedTimeoutSignal(options.maxRuntimeMs, options.signal) : undefined;
	const signal = timeout?.signal ?? options.signal ?? new AbortController().signal;
	try {
		transcript.appendMessage({ role: "user", content: task, timestamp: Date.now() });
		await transcript.ensureOnDisk();
		options.onStartupPhase?.("resolve-model");
		const chunks: string[] = [];
		const statuses: string[] = [];
		let resolvedModel: string | undefined;
		const code = await runAntigravityCliTurn({
			binary: options.binary,
			profile: options.profile,
			cwd,
			model,
			prompt: task,
			signal,
			text: chunk => chunks.push(chunk),
			status: status => statuses.push(status),
			onReady: confirmedModel => {
				resolvedModel = confirmedModel;
				options.onStartupPhase?.("ready");
			},
		});
		const aborted = code === EXIT_INTERRUPTED;
		const abortReason = aborted
			? timeout?.signal.aborted && !options.signal?.aborted
				? "Antigravity task timed out."
				: "Antigravity task cancelled."
			: undefined;
		const reply = chunks.join("");
		const failure = abortReason ?? (code === 0 ? "" : statuses.join("\n"));
		const { rawOutput, exitCode, stderr } =
			reply.trim() || code !== 0
				? finalizeSubprocessOutput({
						rawOutput: reply,
						exitCode: code,
						stderr: failure,
						doneAborted: aborted,
						signalAborted: aborted,
						outputSchema,
					})
				: { rawOutput: "", exitCode: 1, stderr: "Antigravity completed without returning a text result." };
		transcript.appendCustomMessageEntry(
			"antigravity-result",
			[rawOutput, stderr].filter(Boolean).join("\n\n"),
			true,
			undefined,
			"agent",
		);
		const {
			content: output,
			truncated = false,
			totalLines,
		} = truncateTail(rawOutput, {
			maxBytes: MAX_OUTPUT_BYTES,
			maxLines: MAX_OUTPUT_LINES,
		});
		const artifact = await writeOutputArtifact(artifactsDir, id, rawOutput, totalLines);
		return {
			id,
			index,
			task,
			assignment,
			agent: agent.name,
			agentSource: agent.source,
			exitCode,
			output,
			truncated,
			stderr,
			error: stderr || undefined,
			aborted,
			abortReason,
			terminalOutcome: aborted ? "cancelled" : exitCode === 0 ? "completed" : "failed",
			durationMs: Date.now() - startedAt,
			modelOverride: model,
			resolvedModel,
			tokens: 0,
			requests: 0,
			...artifact,
		};
	} finally {
		timeout?.cancel();
		await transcript
			.close()
			.catch(error => logger.warn("Closing the Antigravity transcript failed", { error: errorMessage(error) }));
	}
}
