import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Exercise the actual workflow expressions on the admitted Linux CI host.
test("OVH workflow enforces tmp cancellation and bounded job deadlines", () => {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const output = execFileSync(process.execPath, ["scripts/validate-ovh-pr-workflow.ts"], {
		cwd: root,
		encoding: "utf8",
		timeout: 30_000,
	});
	expect(output).toContain("PASS only superseded tmp runs cancel on the same source ref");
	expect(output).toContain("PASS automatic PR prepare has ten minutes and manual prepare has fifteen");
	expect(output).toContain("PASS automatic PR shards keep five minutes and manual shards keep fifteen");
	expect(output).toMatch(/OVH_WORKFLOW_VALIDATION cases=\d+ pass=\d+ fail=0 assertions=\d+/);
});
