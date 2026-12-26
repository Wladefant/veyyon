/** A real helper must prove its own process and the exact grant, even with fabricated caller records. */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentSession } from "../src/session/agent-session";
import { createMergeGateGrant } from "../src/session/merge-gate";
import {
	createMergeGateVerifier,
	MERGE_GATE_LIFETIME_MS,
	MERGE_GATE_PURPOSE,
	type MergeGateTarget,
	type MergeGateTicket,
} from "../src/session/merge-gate-ticket";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ type: "spki", format: "der" }).toString("hex");
const target = { repository: "Wladefant/veyyon", matchHeadCommit: "a".repeat(40) };

function makeSession(id: string): AgentSession {
	return {
		getAgentId: () => id,
		sessionManager: { getSessionId: () => `session-${id}` },
	} as unknown as AgentSession;
}

function register(id: string, parentId?: string, coldRestoredFromDisk = false): AgentSession {
	const session = makeSession(id);
	AgentRegistry.global().register({
		coldRestoredFromDisk,
		id,
		displayName: id,
		kind: parentId ? "sub" : "main",
		parentId,
		session,
		scope: "session-root",
	});
	return session;
}

function tree() {
	const root = register("root");
	register("parent", "root");
	const lane = register("lane", "parent");
	return { lane, policy: { ...target, root, landingOwnerId: "lane" } };
}

async function handoff(
	issue: (child: ChildProcess, challenge: string) => MergeGateTicket | undefined,
	request: MergeGateTarget = target,
	sessionFile = "",
) {
	const child = spawn(
		process.execPath,
		[
			path.join(import.meta.dirname, "fixtures/merge-gate-child.ts"),
			pin,
			request.repository,
			request.matchHeadCommit,
		],
		{
			env: { ...process.env, VEYYON_AGENT_ID: "root", VEYYON_SESSION_FILE: sessionFile },
			timeout: 5000,
			stdio: ["pipe", "pipe", "inherit"],
		},
	);
	try {
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const challenge = await lines.next();
		if (challenge.done) throw new Error("Helper exited before challenge");
		const ticket = issue(child, challenge.value);
		child.stdin.end(`${JSON.stringify(ticket ?? null)}\n`);
		const result = await lines.next();
		if (result.done) throw new Error("Helper exited before verification");
		return JSON.parse(result.value) as unknown;
	} finally {
		if (child.exitCode === null) child.kill();
	}
}

afterEach(() => AgentRegistry.resetGlobalForTests());

function verifySigned(change: { purpose?: string; ppid?: number; pid?: number; issuedAt?: number }, elapsed = 0) {
	const started = 100_000;
	const clock = spyOn(Date, "now").mockReturnValue(started);
	try {
		const verifier = createMergeGateVerifier(publicKey, target);
		const payload = JSON.stringify({
			...target,
			purpose: MERGE_GATE_PURPOSE,
			pid: process.pid,
			ppid: process.ppid,
			challenge: verifier.challenge,
			issuedAt: started + elapsed,
			landingOwnerId: "root",
			lineage: [{ agentId: "root", sessionId: "session-root" }],
			...change,
		});
		clock.mockReturnValue(started + elapsed);
		return verifier.verify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString("hex") });
	} finally {
		clock.mockRestore();
	}
}

describe("merge-gate verifier", () => {
	it("accepts issuance at challenge creation and through the last valid millisecond", () => {
		expect(verifySigned({})).toBeDefined();
		expect(verifySigned({}, MERGE_GATE_LIFETIME_MS - 1)).toBeDefined();
	});

	it("rejects issuance before the challenge", () => {
		expect(verifySigned({ issuedAt: 99_999 })).toBeUndefined();
	});

	it("rejects future issuance", () => {
		expect(verifySigned({ issuedAt: 100_001 })).toBeUndefined();
	});

	it("expires at the verifier deadline even for a newly issued ticket", () => {
		expect(verifySigned({}, MERGE_GATE_LIFETIME_MS)).toBeUndefined();
	});

	it("rejects a different parent process", () => {
		expect(verifySigned({ ppid: process.ppid + 1 })).toBeUndefined();
	});

	it("rejects a different process", () => {
		expect(verifySigned({ pid: process.pid + 1 })).toBeUndefined();
	});

	it("rejects a different purpose", () => {
		expect(verifySigned({ purpose: "other" })).toBeUndefined();
	});
});

describe("merge-gate subprocess", () => {
	for (const repository of ["Wladefant/.", "Wladefant/..", "-owner/repo", "owner-/repo", "bad_owner/repo"]) {
		it(`rejects repository ${repository}`, () => {
			const { lane, policy } = tree();
			expect(createMergeGateGrant(lane, { ...policy, repository }, privateKey)).toBeUndefined();
		});
	}

	for (const removed of [false, true]) {
		it(`denies a disk revival after ${removed ? "removal" : "displacement"} and a running turn`, () => {
			const registry = AgentRegistry.global();
			const root = register("root");
			const policy = { ...target, root, landingOwnerId: "lane" };
			register("lane", "root", true);
			if (removed) registry.unregister("lane");
			const revived = register("lane", "root", removed);
			registry.setStatus("lane", "idle");
			registry.setStatus("lane", "running");
			expect(registry.get("lane")?.coldRestoredFromDisk).toBe(false);
			expect(createMergeGateGrant(revived, policy, privateKey)).toBeUndefined();
			expect(createMergeGateGrant(register("lane", "root"), policy, privateKey)).toBeUndefined();
		});
	}

	it("rejects a replacement session on the same parent ref", () => {
		const { lane, policy } = tree();
		const registry = AgentRegistry.global();
		const parent = registry.get("parent");
		registry.detachSession("parent");
		registry.attachSession("parent", makeSession("parent"));
		expect(registry.get("parent")).toBe(parent);
		expect(createMergeGateGrant(lane, policy, privateKey)).toBeUndefined();
	});

	for (const state of ["coldRestoredFromDisk", "abortSettling", "aborted", "isDisposed"] as const) {
		it(`denies a lane with ${state}`, () => {
			const { lane, policy } = tree();
			const registry = AgentRegistry.global();
			if (state === "aborted") registry.setStatus("lane", state);
			else if (state === "isDisposed") Object.defineProperty(lane, state, { value: true });
			else registry.get("lane")![state] = true;
			expect(createMergeGateGrant(lane, policy, privateKey)).toBeUndefined();
		});
	}

	it("refuses a normally exited helper", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
		await once(child, "exit");
		expect(child.exitCode).toBe(0);
		expect(grant.issue(child, randomBytes(32).toString("hex"))).toBeUndefined();
	});

	it("proves every registered hop and consumes both grant and challenge once", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		const result = await handoff((child, challenge) => {
			const ticket = grant.issue(child, challenge);
			expect(grant.issue(child, challenge)).toBeUndefined();
			return ticket;
		});
		expect(result).toEqual([
			["lane", "parent", "root"].map(id => ({ agentId: id, sessionId: `session-${id}` })),
			null,
		]);
	});

	it("permits a named main session only under its own root grant", async () => {
		const { policy } = tree();
		const grant = createMergeGateGrant(policy.root, { ...policy, landingOwnerId: "root" }, privateKey)!;
		expect(await handoff(grant.issue)).toEqual([[{ agentId: "root", sessionId: "session-root" }], null]);
	});

	it("denies missing owners, unrelated roots, other lanes and abbreviated heads", () => {
		const { lane, policy } = tree();
		for (const change of [
			{ landingOwnerId: "" },
			{ landingOwnerId: "parent" },
			{ root: lane },
			{ matchHeadCommit: "aaaaaaa" },
		]) {
			expect(createMergeGateGrant(lane, { ...policy, ...change }, privateKey)).toBeUndefined();
		}
	});

	it("never infers ancestry from scope or a replacement with an identical ID", () => {
		const { lane, policy } = tree();
		const registry = AgentRegistry.global();
		registry.unregister("parent");
		expect(createMergeGateGrant(lane, policy, privateKey)).toBeUndefined();
		register("parent", "root");
		expect(createMergeGateGrant(lane, policy, privateKey)).toBeUndefined();
	});

	it("rechecks intermediate sessions before signing", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		AgentRegistry.global().detachSession("parent");
		expect(await handoff(grant.issue)).toEqual([null, null]);
	});

	it("denies a different repository or --match-head-commit", async () => {
		const { lane, policy } = tree();
		for (const change of [{ repository: "Wladefant/other" }, { matchHeadCommit: "b".repeat(40) }]) {
			const grant = createMergeGateGrant(lane, policy, privateKey)!;
			expect(await handoff(grant.issue, { ...target, ...change })).toEqual([null, null]);
		}
	});

	it("rejects a different signer even with self-asserted environment and JSONL identity", async () => {
		const { lane, policy } = tree();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "merge-gate-"));
		try {
			const file = path.join(dir, "root.jsonl");
			await fs.writeFile(file, JSON.stringify({ type: "session", id: "session-root" }));
			const forged = createMergeGateGrant(lane, policy, generateKeyPairSync("ed25519").privateKey)!;
			expect(await handoff(forged.issue, target, file)).toEqual([null, null]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects a ticket issued for another challenge", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		expect(await handoff(child => grant.issue(child, randomBytes(32).toString("hex")))).toEqual([null, null]);
	});

	it("rejects a matching challenge relayed to another process", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		const verifier = createMergeGateVerifier(publicKey, target);
		await handoff(child => {
			const ticket = grant.issue(child, verifier.challenge);
			expect(ticket).toBeDefined();
			expect(verifier.verify(ticket)).toBeUndefined();
			return ticket;
		});
	});

	it("refuses an expired grant even if the lane is still live", async () => {
		const { lane, policy } = tree();
		const grant = createMergeGateGrant(lane, policy, privateKey)!;
		await handoff((child, challenge) => {
			const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
			try {
				expect(grant.issue(child, challenge)).toBeUndefined();
			} finally {
				clock.mockRestore();
			}
			return undefined;
		});
	});
});
