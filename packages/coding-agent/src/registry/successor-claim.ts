import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { errorMessage, logger } from "@veyyon/utils";

/** Hash the ID rather than treating a caller-supplied predecessor ID as a filesystem path. */
export function checkpointPath(directory: string, id: string): string {
	return path.join(directory, `${createHash("sha256").update(id).digest("hex")}.checkpoint.json`);
}

/** Exclusive creation reserves the predecessor even if the writer crashed before writing claim contents. */
export function hasSuccessorClaimInDir(directory: string | null | undefined, id: string): boolean {
	if (!directory) return false;
	const claim = `${checkpointPath(directory, id)}.claim`;
	try {
		return lstatSync(claim, { throwIfNoEntry: false }) !== undefined;
	} catch (error) {
		logger.warn("Cannot rule out a successor claim", { id, error: errorMessage(error) });
		return true;
	}
}

/** Exclusive creation reserves the predecessor even if the writer crashed before writing claim contents. */
export function hasSuccessorClaim(sessionFile: string | null | undefined, id: string): boolean {
	if (!sessionFile) return false;
	return hasSuccessorClaimInDir(path.dirname(sessionFile), id);
}

export function assertUnclaimed(sessionFile: string | null | undefined, id: string): void {
	if (hasSuccessorClaim(sessionFile, id)) {
		throw new Error(`Agent "${id}" has a successor claim and cannot be revived. Read history://${id}.`);
	}
}
