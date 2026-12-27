import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { type } from "@veyyon/ai/utils/schema/arktype";
import { lazy } from "@veyyon/utils/abortable";
import { atomicWriteJson } from "@veyyon/utils/atomic-write";
import { isEexist } from "@veyyon/utils/fs-error";
import { checkpointPath } from "../registry/successor-claim";
import {
	type DispatchReceipt,
	type LaneContinuitySnapshot,
	mergeDispatchReceipts,
	mergeParentAmendments,
	type ParentAmendment,
} from "./continuity-receipts";
import type { AgentDefinition, SingleResult } from "./types";

const checkpointSchema = lazy(() => {
	const dispatchReceiptSchema = type({
		key: "string",
		toolName: "string",
		toolCallId: "string",
		action: "string",
		receipt: "string",
		"agentId?": "string",
		"headSha?": "string",
		timestamp: "number",
	});

	const parentAmendmentSchema = type({
		id: "string",
		from: "string",
		body: "string",
		sentAt: "number",
	});

	return type({
		version: "3",
		sliceId: "string",
		agentId: "string",
		generation: "0 | 1 | 2",
		workflow: "string",
		cancellationAcknowledged: "boolean",
		results: type({ agentId: "string", output: "string", stderr: "string", "error?": "string" }).array(),
		"dispatchReceipts?": dispatchReceiptSchema.array(),
		"parentAmendments?": parentAmendmentSchema.array(),
	});
});

export type SuccessorCheckpoint = typeof checkpointSchema.value.infer;

/** Pin the selected task contract. A changed contract requires a new slice, not a silent migration. */
export function successorWorkflow(input: {
	agent: AgentDefinition;
	assignment: string;
	context: string | undefined;
	cwd: string;
	outputSchema: unknown;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				// Description and source/file paths are discovery metadata, not the child's behavior.
				name: input.agent.name,
				systemPrompt: input.agent.systemPrompt,
				tools: input.agent.tools,
				spawns: input.agent.spawns,
				model: input.agent.model,
				thinkingLevel: input.agent.thinkingLevel,
				output: input.agent.output,
				blocking: input.agent.blocking,
				autoloadSkills: input.agent.autoloadSkills,
				contextVariant: input.agent.contextVariant,
				skillList: input.agent.skillList,
				readSummarize: input.agent.readSummarize,
				assignment: input.assignment,
				context: input.context,
				cwd: input.cwd,
				outputSchema: input.outputSchema,
			}),
		)
		.digest("hex");
}

/**
 * One exclusive, permanent claim per checkpoint. A crash after claiming fails closed:
 * neither another process nor an invocation retry can start a second successor.
 * This is dispatch exclusion, not a transaction around the model's external actions.
 */
export async function claimSuccessorCheckpoint(
	directory: string,
	predecessorId: string,
	successorId: string,
	workflow: string,
): Promise<SuccessorCheckpoint> {
	const file = checkpointPath(directory, predecessorId);
	let checkpoint: SuccessorCheckpoint;
	try {
		const parsed = checkpointSchema.value(JSON.parse(await fs.readFile(file, "utf8")));
		if (parsed instanceof type.errors || parsed.agentId !== predecessorId || parsed.cancellationAcknowledged !== true)
			throw new Error("Invalid checkpoint");
		checkpoint = parsed;
	} catch {
		throw new Error(
			`successor-checkpoint-unavailable: no valid acknowledged version 3 checkpoint for ${predecessorId}; spawn a fresh lane and read history://${predecessorId} before continuing`,
		);
	}
	if (checkpoint.generation >= 2) {
		throw new Error(`successor-limit: slice ${checkpoint.sliceId} already used its two successors`);
	}
	if (checkpoint.workflow !== workflow) {
		throw new Error(
			`successor-workflow-changed: ${predecessorId} requires its pinned task, agent contract and cwd; spawn a fresh lane and read history://${predecessorId} before continuing`,
		);
	}
	let claim: fs.FileHandle;
	try {
		claim = await fs.open(`${file}.claim`, "wx", 0o600);
	} catch (error) {
		if (isEexist(error)) {
			throw new Error(`successor-claimed: ${predecessorId} already has a successor claim; do not repeat its work`);
		}
		throw error;
	}
	try {
		await claim.writeFile(
			JSON.stringify({
				predecessorId,
				successorId,
				sliceId: checkpoint.sliceId,
				generation: checkpoint.generation + 1,
				workflow,
			}),
		);
		await claim.sync();
	} finally {
		await claim.close();
	}
	return checkpoint;
}

/** Release only this invocation's claim after an explicit refusal before dispatch. */
export async function releasePreDispatchSuccessorClaim(
	directory: string,
	predecessorId: string,
	successorId: string,
): Promise<boolean> {
	const file = `${checkpointPath(directory, predecessorId)}.claim`;
	let claim: unknown;
	try {
		claim = JSON.parse(await fs.readFile(file, "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
	if (typeof claim !== "object" || claim === null || Array.isArray(claim)) return false;
	const record = claim as Record<string, unknown>;
	if (record.predecessorId !== predecessorId || record.successorId !== successorId) return false;
	await fs.unlink(file);
	return true;
}

/** Save the settled lane's result before reporting it to the parent, using the existing crash-safe writer. */
export async function writeSuccessorCheckpoint(
	directory: string,
	result: SingleResult,
	workflow: string,
	predecessor?: SuccessorCheckpoint,
	continuity?: Partial<LaneContinuitySnapshot>,
): Promise<void> {
	const dispatchReceipts: DispatchReceipt[] = mergeDispatchReceipts(
		predecessor?.dispatchReceipts ?? [],
		continuity?.dispatchReceipts ?? [],
	);
	const parentAmendments: ParentAmendment[] = mergeParentAmendments(
		predecessor?.parentAmendments ?? [],
		continuity?.parentAmendments ?? [],
	);
	const checkpoint: SuccessorCheckpoint = {
		version: 3,
		sliceId: predecessor?.sliceId ?? result.id,
		agentId: result.id,
		generation: predecessor ? (predecessor.generation === 0 ? 1 : 2) : 0,
		workflow,
		cancellationAcknowledged: result.cancellationAcknowledged === true,
		results: [
			...(predecessor?.results ?? []),
			{
				agentId: result.id,
				output: result.output,
				stderr: result.stderr,
				error: result.error,
			},
		],
		...(dispatchReceipts.length > 0 ? { dispatchReceipts } : {}),
		...(parentAmendments.length > 0 ? { parentAmendments } : {}),
	};
	await atomicWriteJson(checkpointPath(directory, result.id), checkpoint);
}
