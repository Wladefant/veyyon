import { ChildProcess } from "node:child_process";
import { type KeyObject, sign } from "node:crypto";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "./agent-session";
import {
	isMergeGateTarget,
	MERGE_GATE_LIFETIME_MS,
	MERGE_GATE_PURPOSE,
	type MergeGateClaims,
	type MergeGateIdentity,
	type MergeGateTarget,
	type MergeGateTicket,
} from "./merge-gate-ticket";

export interface MergeGatePolicy extends MergeGateTarget {
	readonly root: AgentSession;
	readonly landingOwnerId: string;
}

interface LiveIdentity extends MergeGateIdentity {
	readonly ref: AgentRef;
	readonly session: AgentSession;
}

/** Walk only original spawn edges, ending at the specific root the host owns. */
function liveLineage(caller: AgentSession, policy: MergeGatePolicy): LiveIdentity[] | undefined {
	try {
		const registry = AgentRegistry.global();
		let ref = registry.get(policy.landingOwnerId);
		if (!ref || ref.session !== caller || !ref.scope?.trim()) return undefined;
		const scope = ref.scope;
		const lineage: LiveIdentity[] = [];
		const seen = new Set<AgentRef>();
		while (ref && !seen.has(ref)) {
			seen.add(ref);
			const session = ref.session;
			if (
				ref.scope !== scope ||
				ref.coldRestoredFromDisk ||
				ref.abortSettling ||
				(ref.status !== "running" && ref.status !== "idle") ||
				!session ||
				session.isDisposed ||
				session.isTurnsFencedForCancellation ||
				session.getAgentId() !== ref.id
			)
				return undefined;
			const sessionId = session.sessionManager.getSessionId();
			if (!sessionId?.trim()) return undefined;
			lineage.push({ ref, session, agentId: ref.id, sessionId });
			if (ref.kind === "main") {
				if (ref.parentId !== undefined || session !== policy.root || scope !== sessionId) return undefined;
				return registry.mainInScope(scope) === ref ? lineage : undefined;
			}
			if (ref.kind !== "sub") return undefined;
			ref = registry.registeredParent(ref);
		}
	} catch {
		// A session may be tearing down. Its identity cannot be attested.
		return undefined;
	}
	return undefined;
}

/** Trusted SDK host only. Keep the key and grant out of agent-controlled tool arguments. */
export function createMergeGateGrant(caller: AgentSession, policy: MergeGatePolicy, privateKey: KeyObject) {
	const grant = { ...policy };
	if (
		typeof grant.landingOwnerId !== "string" ||
		!grant.landingOwnerId.trim() ||
		!isMergeGateTarget(grant) ||
		privateKey?.type !== "private" ||
		privateKey.asymmetricKeyType !== "ed25519"
	)
		return undefined;
	const original = liveLineage(caller, grant);
	if (!original) return undefined;
	const started = Date.now();
	let used = false;
	return {
		issue(child: ChildProcess, challenge: string): MergeGateTicket | undefined {
			if (used) return undefined;
			used = true;
			const issuedAt = Date.now();
			if (
				issuedAt < started ||
				issuedAt - started >= MERGE_GATE_LIFETIME_MS ||
				!(child instanceof ChildProcess) ||
				!child.pid ||
				child.killed ||
				child.exitCode !== null ||
				child.signalCode !== null ||
				typeof challenge !== "string" ||
				!/^[0-9a-f]{64}$/.test(challenge)
			)
				return undefined;
			const current = liveLineage(caller, grant);
			if (!current || current.length !== original.length) return undefined;
			for (const [index, identity] of current.entries()) {
				const prior = original[index]!;
				if (
					identity.ref !== prior.ref ||
					identity.session !== prior.session ||
					identity.sessionId !== prior.sessionId ||
					identity.agentId !== prior.agentId
				)
					return undefined;
			}
			const payload = JSON.stringify({
				purpose: MERGE_GATE_PURPOSE,
				pid: child.pid,
				ppid: process.pid,
				challenge,
				issuedAt,
				repository: grant.repository,
				matchHeadCommit: grant.matchHeadCommit,
				landingOwnerId: grant.landingOwnerId,
				lineage: current.map(({ agentId, sessionId }) => ({ agentId, sessionId })),
			} satisfies MergeGateClaims);
			return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString("hex") };
		},
	};
}
