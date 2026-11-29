import { describe, expect, it } from "bun:test";
import { loadPolicy } from "./upstream-radar";
import type { OmpClass } from "./upstream-status";
import type { Facts, Ports, State, SyncPlan } from "./upstream-sync";
import { run } from "./upstream-sync";

const sha = "1234567890abcdef1234567890abcdef12345678";
const facts: Facts = {
	sha,
	date: "2026-10-01",
	subject: "fix: preserve account routing",
	files: ["packages/ai/src/auth.ts"],
	added: 2,
};
const cleanPlan: SyncPlan = {
	tip: "abcdefabcdefabcdefabcdefabcdefabcdefabcd",
	behind: 1,
	ahead: 0,
	tree: "tree",
	conflicts: [],
};

function ports(): Ports & { opened: number; classified: number; digests: number } {
	const data: { tsv: string; state: State | null } = {
		tsv: "upstream_sha12\tdate\tsubject\tarea\tverdict\timpact\thigh_risk_review\tcluster\tdepends_on\tconfidence\treason\n",
		state: null,
	};
	const result: Ports & { opened: number; classified: number; digests: number } = {
		opened: 0,
		classified: 0,
		digests: 0,
		readData: async () => ({ ...data, parent: null }),
		facts: async () => [facts],
		tip: async () => sha,
		classes: async () => {
			result.classified++;
			return new Map([[sha, "missing" as OmpClass]]);
		},
		forkPaths: async () => new Set(["packages/ai/src/auth.ts"]),
		digestExists: async () => false,
		postDigest: async () => {
			result.digests++;
			return "digest-url";
		},
		writeData: async () => "data-commit",
		syncPlan: async () => cleanPlan,
		syncExisting: async () => ({ openPr: null, branchExists: false }),
		openSync: async () => {
			result.opened++;
			return "sync-pr-url";
		},
		upstreamFailure: "git fetch upstream failed: HTTP 404",
	};
	return result;
}

describe("unreachable santhreal upstream", () => {
	it("continues oh-my-pi classification and produces its digest", async () => {
		const p = ports();
		const out = await run(p, loadPolicy(), true);
		expect(p.classified).toBe(1);
		expect(out.rows).toBe(1);
		expect(p.digests).toBe(1);
		expect(out.sync).toContain("santhreal/veyyon unavailable");
		expect(out.watermark).toBe(sha);
	});

	it("never opens a stale santhreal sync PR", async () => {
		const p = ports();
		await run(p, loadPolicy(), true);
		expect(p.opened).toBe(0);
	});
});
