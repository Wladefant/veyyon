import { type KeyObject, randomBytes, verify } from "node:crypto";

export interface MergeGateTarget {
	readonly repository: string;
	readonly matchHeadCommit: string;
}

export interface MergeGateIdentity {
	readonly agentId: string;
	readonly sessionId: string;
}

export interface MergeGateTicket {
	readonly payload: string;
	readonly signature: string;
}

export const MERGE_GATE_LIFETIME_MS = 30_000;
export const MERGE_GATE_PURPOSE = "veyyon.merge.v1";

export interface MergeGateClaims extends MergeGateTarget {
	readonly purpose: typeof MERGE_GATE_PURPOSE;
	readonly pid: number;
	readonly ppid: number;
	readonly challenge: string;
	readonly issuedAt: number;
	readonly landingOwnerId: string;
	readonly lineage: readonly MergeGateIdentity[];
}

export function isMergeGateTarget(target: MergeGateTarget): boolean {
	return (
		typeof target.repository === "string" &&
		/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/(?!\.\.?$)[A-Za-z0-9._-]+$/.test(target.repository) &&
		typeof target.matchHeadCommit === "string" &&
		/^[0-9a-f]{40}$/.test(target.matchHeadCommit)
	);
}

/** Run in the installed helper. The pin and the actual merge arguments come from outside the ticket. */
export function createMergeGateVerifier(publicKey: KeyObject, target: MergeGateTarget) {
	const challenge = randomBytes(32).toString("hex");
	const started = Date.now();
	const { repository, matchHeadCommit } = target;
	let used = false;
	return {
		challenge,
		verify(ticket: unknown): readonly MergeGateIdentity[] | undefined {
			if (used) return undefined;
			used = true;
			try {
				if (
					publicKey.type !== "public" ||
					publicKey.asymmetricKeyType !== "ed25519" ||
					!isMergeGateTarget({ repository, matchHeadCommit }) ||
					!ticket ||
					typeof ticket !== "object" ||
					!("payload" in ticket && "signature" in ticket)
				)
					return undefined;
				const { payload, signature } = ticket;
				if (
					typeof payload !== "string" ||
					typeof signature !== "string" ||
					!/^[0-9a-f]{128}$/.test(signature) ||
					!verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "hex"))
				)
					return undefined;
				const claims: MergeGateClaims = JSON.parse(payload);
				const now = Date.now();
				if (
					claims.purpose !== MERGE_GATE_PURPOSE ||
					claims.pid !== process.pid ||
					claims.ppid !== process.ppid ||
					claims.challenge !== challenge ||
					claims.repository !== repository ||
					claims.matchHeadCommit !== matchHeadCommit ||
					!Number.isSafeInteger(claims.issuedAt) ||
					claims.issuedAt < started ||
					claims.issuedAt > now ||
					now - started >= MERGE_GATE_LIFETIME_MS ||
					!Array.isArray(claims.lineage) ||
					!claims.landingOwnerId ||
					claims.lineage[0]?.agentId !== claims.landingOwnerId ||
					!claims.lineage.every(
						(id: MergeGateIdentity) =>
							typeof id.agentId === "string" &&
							id.agentId.trim() &&
							typeof id.sessionId === "string" &&
							id.sessionId.trim(),
					)
				)
					return undefined;
				return claims.lineage;
			} catch {
				return undefined;
			}
		},
	};
}
