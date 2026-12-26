/** A real helper must prove its own process and the exact grant, even with fabricated caller records. */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentSession } from "../src/session/agent-session";
import { createMergeGateGrant } from "../src/session/merge-gate";
import { createMergeGateVerifier, type MergeGateTarget, type MergeGateTicket } from "../src/session/merge-gate-ticket";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ type: "spki", format: "der" }).toString("hex");
const target = { repository: "Wladefant/veyyon", matchHeadCommit: "a".repeat(40) };

function register(id: string, parentId?: string): AgentSession {
	const session = {
		getAgentId: () => id,
		sessionManager: { getSessionId: () => `session-${id}` },
	} as unknown as AgentSession;
	AgentRegistry.global().register({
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

describe("merge-gate subprocess", () => {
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
