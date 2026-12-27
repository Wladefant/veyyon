import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	analyzeShardBalance,
	DEFAULT_PER_FILE_CAP_MS,
	type DurationManifest,
	formatBalanceSummary,
	mergeIsolatedTimings,
	parseOvhTimingLines,
	parseSelectedLines,
	planContiguousBaseline,
	planShards,
	resolveFileDurations,
	runCli,
	type ShardBalanceAnalysis,
	type TestShardPlan,
} from "./ovh-test-shards.mjs";

function isShardPlan(value: unknown): value is TestShardPlan {
	return typeof value === "object" && value !== null && "shards" in value && "targetDurationMs" in value;
}

function isBalanceAnalysis(value: unknown): value is ShardBalanceAnalysis {
	return typeof value === "object" && value !== null && "baseline" in value && "slowestShardMs" in value;
}

describe("OVH test shard planner", () => {
	it("uses deterministic LPT placement with least-loaded index tie breaks", () => {
		const durations = { a: 9, b: 8, c: 7, d: 6, e: 5, f: 4 };
		const plan = planShards(["f", "e", "d", "c", "b", "a"], durations, 10);
		expect(plan.shardCount).toBe(4);
		expect(plan.shards.map(shard => shard.files)).toEqual([["a"], ["b"], ["c", "f"], ["d", "e"]]);
		expect(planShards(["a", "b", "c", "d", "e", "f"], durations, 10)).toEqual(plan);
	});

	it("handles empty selection with one empty shard", () => {
		expect(planShards([], {}, 480000)).toEqual({
			targetDurationMs: 480000,
			shardCount: 1,
			shards: [{ index: 0, durationMs: 0, files: [] }],
		});
	});

	it("assigns more than 200 files exactly once", () => {
		const files = Array.from({ length: 257 }, (_, index) => `tests/${String(index).padStart(3, "0")}.test.ts`);
		const durations = Object.fromEntries(files.map((file, index) => [file, index + 1]));
		const plan = planShards(files, durations, 480000);
		const assigned = plan.shards.flatMap(shard => shard.files);
		expect(assigned).toHaveLength(files.length);
		expect(new Set(assigned).size).toBe(files.length);
	});

	it("uses the fallback duration for unmeasured files", () => {
		expect(planShards(["unknown"], {}, 480000, 449).shards[0].durationMs).toBe(449);
	});

	it("rejects duplicate, unsafe, non-positive and non-finite inputs", () => {
		expect(() => planShards(["a", "a"], { a: 1 })).toThrow(/duplicate/);
		for (const file of ["../a", "/a", "a\\b", "a//b", ""]) expect(() => planShards([file], { [file]: 1 })).toThrow();
		for (const duration of [-1, NaN, Infinity, "3"])
			expect(() => planShards(["a"], { a: duration as number })).toThrow(/duration/);
		for (const target of [0, -1, NaN, Infinity]) expect(() => planShards([], {}, target)).toThrow(/target/);
	});

	it("rejects plans requiring more than 255 shards", () => {
		const files = Array.from({ length: 256 }, (_, index) => `f${index}`);
		const durations = Object.fromEntries(files.map(file => [file, 1]));
		expect(() => planShards(files, durations, 1)).toThrow(/255/);
	});

	it("parses LF and CRLF selected lists and rejects blank entries", () => {
		expect(parseSelectedLines("a\nb\n")).toEqual(["a", "b"]);
		expect(parseSelectedLines("a\r\nb\r\n")).toEqual(["a", "b"]);
		expect(() => parseSelectedLines("a\n\nb")).toThrow(/empty/);
	});
});

// WHY: dividing total duration by targetMs let one file >= targetMs inflate shardCount and emit empty
// shards or extra serial runner jobs. Closes the oversized-file shard-count inflation class; it does not
// split tests within a single file.
describe("OVH shard sizing for oversized files", () => {
	it("places a single file above targetMs in one shard with zero empty shards", () => {
		const plan = planShards(["packages/a/heavy.test.ts"], { "packages/a/heavy.test.ts": 360_000 }, 180_000);
		expect(plan.shardCount).toBe(1);
		expect(plan.shards).toEqual([{ index: 0, durationMs: 360_000, files: ["packages/a/heavy.test.ts"] }]);
	});

	it("gives each oversized file one dedicated shard without spawning empty or superfluous shards", () => {
		const durations = {
			"packages/a/huge.test.ts": 500_000,
			"packages/b/small-1.test.ts": 2_000,
			"packages/b/small-2.test.ts": 2_000,
			"packages/b/small-3.test.ts": 2_000,
		};
		const plan = planShards(Object.keys(durations), durations, 180_000);
		expect(plan.shardCount).toBe(2);
		expect(plan.shards).toEqual([
			{ index: 0, durationMs: 500_000, files: ["packages/a/huge.test.ts"] },
			{
				index: 1,
				durationMs: 6_000,
				files: ["packages/b/small-1.test.ts", "packages/b/small-2.test.ts", "packages/b/small-3.test.ts"],
			},
		]);

		const twoHuge = planShards(
			["big-a.test.ts", "big-b.test.ts"],
			{ "big-a.test.ts": 200_000, "big-b.test.ts": 200_000 },
			180_000,
		);
		expect(twoHuge.shardCount).toBe(2);
		expect(twoHuge.shards.every(shard => shard.files.length === 1)).toBe(true);
	});

	it("handles files exactly at targetMs and zero-duration selections without empty shards", () => {
		const exact = planShards(["a.test.ts", "b.test.ts"], { "a.test.ts": 180_000, "b.test.ts": 500 }, 180_000);
		expect(exact.shardCount).toBe(2);
		expect(exact.shards.map(shard => shard.files)).toEqual([["a.test.ts"], ["b.test.ts"]]);

		const zero = planShards(["a.test.ts", "b.test.ts"], { "a.test.ts": 0, "b.test.ts": 0 }, 180_000);
		expect(zero.shardCount).toBe(1);
		expect(zero.shards[0]?.files).toEqual(["a.test.ts", "b.test.ts"]);
	});
});

// WHY: duration balancing needs an apples-to-apples comparison against naive contiguous package-order sharding
// plus explicit surfacing of single files exceeding target or per-file timeout caps. Closes silent imbalance
// regressions and unflagged cap outliers; it does not predict runner contention variance.
describe("OVH shard balance analysis and baseline comparison", () => {
	it("quantifies slowest-shard reduction vs contiguous package-grouped sharding and flags cap outliers", () => {
		const durations: Record<string, number> = {
			"packages/alpha/heavy-1.test.ts": 130_000,
			"packages/alpha/heavy-2.test.ts": 55_000,
			"packages/alpha/heavy-3.test.ts": 50_000,
			"packages/beta/light-1.test.ts": 2_000,
			"packages/beta/light-2.test.ts": 2_000,
			"packages/beta/light-3.test.ts": 2_000,
			"packages/gamma/light-4.test.ts": 2_000,
			"packages/gamma/light-5.test.ts": 2_000,
			"packages/gamma/light-6.test.ts": 2_000,
		};
		const files = Object.keys(durations);
		const plan = planShards(files, durations, 100_000);
		expect(plan.shardCount).toBe(3);

		const baseline = planContiguousBaseline(files, durations, plan.shardCount);
		expect(baseline.shards.map(shard => shard.files)).toEqual([
			["packages/alpha/heavy-1.test.ts", "packages/alpha/heavy-2.test.ts", "packages/alpha/heavy-3.test.ts"],
			["packages/beta/light-1.test.ts", "packages/beta/light-2.test.ts", "packages/beta/light-3.test.ts"],
			["packages/gamma/light-4.test.ts", "packages/gamma/light-5.test.ts", "packages/gamma/light-6.test.ts"],
		]);

		const balance = analyzeShardBalance(plan, durations, {
			perFileCapMs: DEFAULT_PER_FILE_CAP_MS,
			measuredFiles: files.slice(0, 7),
		});
		expect(balance.totalFiles).toBe(9);
		expect(balance.uniqueFiles).toBe(9);
		expect(balance.measuredFileCount).toBe(7);
		expect(balance.unmeasuredFileCount).toBe(2);
		expect(balance.emptyShardCount).toBe(0);
		expect(balance.slowestShardMs).toBe(130_000);
		expect(balance.baseline.slowestShardMs).toBe(235_000);
		expect(balance.slowestShardSavedMs).toBe(105_000);
		expect(balance.imbalanceRatio).toBeLessThan(balance.baseline.imbalanceRatio);
		expect(balance.filesExceedingTarget).toEqual([{ file: "packages/alpha/heavy-1.test.ts", durationMs: 130_000 }]);
		expect(balance.filesExceedingPerFileCap).toEqual([
			{ file: "packages/alpha/heavy-1.test.ts", durationMs: 130_000 },
		]);
		expect(formatBalanceSummary(balance)).toContain(
			"OVH_SHARD_BALANCE shards=3 files=9 measured=7 unmeasured=2 slowest_ms=130000",
		);
		expect(formatBalanceSummary(balance)).toContain("baseline_slowest_ms=235000 saved_ms=105000");
		expect(formatBalanceSummary(balance)).toContain("oversized_target=1 oversized_file_cap=1");
	});

	it("rejects duplicate files across shards and invalid per-file caps", () => {
		const duplicatePlan: TestShardPlan = {
			targetDurationMs: 1000,
			shardCount: 2,
			shards: [
				{ index: 0, durationMs: 10, files: ["a.test.ts"] },
				{ index: 1, durationMs: 10, files: ["a.test.ts"] },
			],
		};
		expect(() => analyzeShardBalance(duplicatePlan, { "a.test.ts": 10 })).toThrow(/duplicate/);
		const validPlan = planShards(["a.test.ts"], { "a.test.ts": 10 }, 1000);
		expect(() => analyzeShardBalance(validPlan, { "a.test.ts": 10 }, { perFileCapMs: 0 })).toThrow(/perFileCapMs/);
	});
});

// WHY: isolated bwrap timings already include sandbox and runtime startup, while legacy v1 timings do not.
// Closes double-scaling isolated durations and poisoning the corpus with timed-out, failed, or zero-case runs;
// it does not validate that a log originated from a specific OVH runner host.
describe("OVH isolated timing resolution and log/receipt ingestion", () => {
	const baseManifest: DurationManifest = {
		version: 1,
		metadata: {
			default_unknown_duration_ms: 449,
			target_shard_duration_ms: 480_000,
		},
		durations: {
			"packages/a/legacy-fast.test.ts": 200,
			"packages/a/legacy-slow.test.ts": 4_000,
			"packages/a/both.test.ts": 3_000,
		},
		isolated_durations: {
			"packages/a/both.test.ts": 2_450,
		},
	};

	it("prefers isolated_durations verbatim, scales legacy durations, and applies fallback to unmeasured files", () => {
		const resolved = resolveFileDurations(
			[
				"packages/a/both.test.ts",
				"packages/a/legacy-fast.test.ts",
				"packages/a/legacy-slow.test.ts",
				"packages/b/unmeasured.test.ts",
			],
			baseManifest,
		);
		expect(resolved.durations).toEqual({
			"packages/a/both.test.ts": 2_450,
			"packages/a/legacy-fast.test.ts": 1_500,
			"packages/a/legacy-slow.test.ts": 8_000,
			"packages/b/unmeasured.test.ts": 1_500,
		});
		expect(resolved.isolatedFiles).toEqual(["packages/a/both.test.ts"]);
		expect(resolved.legacyScaledFiles).toEqual(["packages/a/legacy-fast.test.ts", "packages/a/legacy-slow.test.ts"]);
		expect(resolved.unmeasuredFiles).toEqual(["packages/b/unmeasured.test.ts"]);
		expect(resolved.measuredFiles).toEqual([
			"packages/a/both.test.ts",
			"packages/a/legacy-fast.test.ts",
			"packages/a/legacy-slow.test.ts",
		]);
	});

	it("parses OVH_FILE_END logs and ovh-receipt.txt timing lines and rejects escaping paths", () => {
		const logText = [
			"2026-12-27T07:00:01.1234567Z OVH_FILE_END ordinal=1 exit=0 elapsed_ms=2345 pass=4 skip=1 fail=0 ran=5 timeout=0 file=packages/a/one.test.ts",
			"OVH_FILE_END ordinal=2 exit=124 elapsed_ms=120001 pass=0 skip=0 fail=0 ran=0 timeout=1 file=packages/a/hang.test.ts",
			"test=packages/b/two.test.ts pass=3 fail=0 ran=3 exit=0 elapsed_ms=1810 timeout=0",
			"test=packages/b/old-format.test.ts pass=1 fail=0 ran=1 exit=0",
		].join("\n");
		expect(parseOvhTimingLines(logText)).toEqual([
			{
				file: "packages/a/one.test.ts",
				elapsedMs: 2345,
				exitCode: 0,
				pass: 4,
				skip: 1,
				fail: 0,
				ran: 5,
				timedOut: false,
				source: "log",
			},
			{
				file: "packages/a/hang.test.ts",
				elapsedMs: 120001,
				exitCode: 124,
				pass: 0,
				skip: 0,
				fail: 0,
				ran: 0,
				timedOut: true,
				source: "log",
			},
			{
				file: "packages/b/two.test.ts",
				elapsedMs: 1810,
				exitCode: 0,
				pass: 3,
				skip: 0,
				fail: 0,
				ran: 3,
				timedOut: false,
				source: "receipt",
			},
		]);
		expect(() =>
			parseOvhTimingLines(
				"OVH_FILE_END ordinal=1 exit=0 elapsed_ms=100 pass=1 skip=0 fail=0 ran=1 timeout=0 file=../escape.test.ts",
			),
		).toThrow(/invalid timing path/);
	});

	it("merges only clean passing isolated timings with max deduplication and optional pruning", () => {
		const records = parseOvhTimingLines(
			[
				"OVH_FILE_END ordinal=1 exit=0 elapsed_ms=1900 pass=2 skip=0 fail=0 ran=2 timeout=0 file=packages/b/new.test.ts",
				"OVH_FILE_END ordinal=2 exit=0 elapsed_ms=3100 pass=2 skip=0 fail=0 ran=2 timeout=0 file=packages/b/new.test.ts",
				"OVH_FILE_END ordinal=3 exit=1 elapsed_ms=500 pass=0 skip=0 fail=1 ran=1 timeout=0 file=packages/b/failed.test.ts",
				"OVH_FILE_END ordinal=4 exit=0 elapsed_ms=520 pass=0 skip=0 fail=1 ran=1 timeout=0 file=packages/b/exit0-fail.test.ts",
				"OVH_FILE_END ordinal=5 exit=0 elapsed_ms=400 pass=0 skip=0 fail=0 ran=0 timeout=0 file=packages/b/zero.test.ts",
				"OVH_FILE_END ordinal=6 exit=124 elapsed_ms=120050 pass=0 skip=0 fail=0 ran=0 timeout=1 file=packages/b/hang.test.ts",
				"test=packages/b/oversized.test.ts pass=1 fail=0 ran=1 exit=0 elapsed_ms=125000 timeout=0",
			].join("\n"),
		);
		const snapshotBefore = JSON.stringify(baseManifest);
		const result = mergeIsolatedTimings(baseManifest, records, {
			validFiles: ["packages/b/new.test.ts", "packages/b/oversized.test.ts"],
			sourceRunId: "52071427825",
		});
		expect(JSON.stringify(baseManifest)).toBe(snapshotBefore);
		expect(result.manifest.isolated_durations).toEqual({
			"packages/b/new.test.ts": 3100,
			"packages/b/oversized.test.ts": 125000,
		});
		expect(result.manifest.metadata.isolated_unique_files).toBe(2);
		expect(result.manifest.metadata.isolated_min_duration_ms).toBe(3100);
		expect(result.manifest.metadata.isolated_max_duration_ms).toBe(125000);
		expect(result.manifest.metadata.isolated_source_run_id).toBe("52071427825");
		expect(result.summary).toEqual({
			acceptedRecords: 3,
			uniqueUpdatedFiles: 2,
			skippedTimedOut: 1,
			skippedFailed: 2,
			skippedZeroCase: 1,
			prunedFiles: ["packages/a/both.test.ts"],
			timedOutFiles: ["packages/b/hang.test.ts"],
			filesExceedingPerFileCap: [{ file: "packages/b/oversized.test.ts", durationMs: 125000 }],
		});
	});
});

// WHY: a valid planner invocation can emit a stale or incomplete shard plan while --verify stays green.
// This checks every output that the workflow consumes; it does not measure the accuracy of duration estimates.
describe("OVH shard planner writes the selected plan", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), "ovh-plan-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("writes shard files, plan JSON, balance JSON, GitHub matrix and step summary", async () => {
		const input = path.join(dir, "selected.txt");
		const output = path.join(dir, "shards");
		const githubOutput = path.join(dir, "github-output");
		const stepSummary = path.join(dir, "step-summary.md");
		await writeFile(input, "b.test.ts\na.test.ts\n");
		await writeFile(githubOutput, "previous=value\n");
		const plan = await runCli(["--input", input, "--output", output], {
			GITHUB_OUTPUT: githubOutput,
			GITHUB_STEP_SUMMARY: stepSummary,
			OVH_FILE_CAP_MS: "120000",
		});
		if (!isShardPlan(plan)) throw new Error("expected shard plan");
		expect(plan.shards.flatMap(shard => shard.files)).toEqual(["a.test.ts", "b.test.ts"]);
		expect(JSON.parse(await readFile(path.join(output, "plan.json"), "utf8"))).toEqual(plan);
		const balance = JSON.parse(await readFile(path.join(output, "balance.json"), "utf8")) as ShardBalanceAnalysis;
		expect(balance.totalFiles).toBe(2);
		expect(balance.uniqueFiles).toBe(2);
		expect(balance.perFileCapMs).toBe(120_000);
		expect(balance.emptyShardCount).toBe(0);
		for (const shard of plan.shards) {
			expect(await readFile(path.join(output, `shard-${shard.index}.txt`), "utf8")).toBe(
				shard.files.join("\n") + (shard.files.length ? "\n" : ""),
			);
		}
		const lines = (await readFile(githubOutput, "utf8")).trimEnd().split("\n");
		expect(lines[0]).toBe("previous=value");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[1]!.slice("matrix=".length))).toEqual({
			include: plan.shards.map(shard => ({
				index: shard.index,
				count: plan.shardCount,
				files: shard.files.length,
				projected_ms: shard.durationMs,
			})),
		});
		const summaryMd = await readFile(stepSummary, "utf8");
		expect(summaryMd).toContain("### OVH CI Shard Balance Plan");
		expect(summaryMd).toContain("| 0 | 2 | 3000 |");
	});

	it("splits 400 unmeasured files across multiple shards under isolated file budget", async () => {
		const input = path.join(dir, "selected-400.txt");
		const output = path.join(dir, "shards-400");
		const files = Array.from(
			{ length: 400 },
			(_, index) => `tests/unmeasured-ovh-shard-budget-${String(index).padStart(3, "0")}.test.ts`,
		);
		await writeFile(input, `${files.join("\n")}\n`);
		const plan = await runCli(["--input", input, "--output", output]);
		if (!isShardPlan(plan)) throw new Error("expected shard plan");
		expect(plan.targetDurationMs).toBe(480000);
		expect(plan.shardCount).toBe(2);
		expect(plan.shards).toHaveLength(2);
		expect(plan.shards.map(shard => shard.durationMs)).toEqual([300000, 300000]);
		const assigned = plan.shards.flatMap(shard => shard.files);
		expect(assigned).toHaveLength(400);
		expect(new Set(assigned)).toEqual(new Set(files));
		for (const shard of plan.shards) {
			const shardLines = (await readFile(path.join(output, `shard-${shard.index}.txt`), "utf8"))
				.trimEnd()
				.split("\n");
			expect(shardLines).toEqual(shard.files);
		}
	});

	it("supports --compare and --ingest-timings end to end on custom manifests", async () => {
		const manifestFile = path.join(dir, "durations.json");
		const updatedManifestFile = path.join(dir, "durations-updated.json");
		const selectedFile = path.join(dir, "selected.txt");
		const logFile = path.join(dir, "shard-0.log");
		const receiptFile = path.join(dir, "ovh-receipt.txt");
		const manifest: DurationManifest = {
			version: 1,
			metadata: { default_unknown_duration_ms: 449, target_shard_duration_ms: 180_000 },
			durations: {
				"packages/a/heavy.test.ts": 70_000,
				"packages/a/medium.test.ts": 30_000,
				"packages/b/light.test.ts": 500,
			},
		};
		await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
		await writeFile(
			selectedFile,
			`${["packages/a/heavy.test.ts", "packages/a/medium.test.ts", "packages/b/light.test.ts"].join("\n")}\n`,
		);

		const compared = await runCli([
			"--compare",
			selectedFile,
			"--manifest",
			manifestFile,
			"--target-ms",
			"100000",
			"--file-cap-ms",
			"120000",
		]);
		if (!isBalanceAnalysis(compared)) throw new Error("expected shard balance analysis");
		expect(compared.shardCount).toBe(2);
		expect(compared.filesExceedingTarget).toEqual([{ file: "packages/a/heavy.test.ts", durationMs: 140_000 }]);
		expect(compared.filesExceedingPerFileCap).toEqual([{ file: "packages/a/heavy.test.ts", durationMs: 140_000 }]);

		await writeFile(
			logFile,
			"OVH_FILE_END ordinal=1 exit=0 elapsed_ms=4200 pass=3 skip=0 fail=0 ran=3 timeout=0 file=packages/b/light.test.ts\n",
		);
		await writeFile(
			receiptFile,
			"test=packages/a/heavy.test.ts pass=2 fail=0 ran=2 exit=0 elapsed_ms=95000 timeout=0\n",
		);

		await runCli([
			"--ingest-timings",
			logFile,
			"--ingest-timings",
			receiptFile,
			"--manifest",
			manifestFile,
			"--output",
			updatedManifestFile,
			"--source-run-id",
			"999001",
		]);
		const written = JSON.parse(await readFile(updatedManifestFile, "utf8")) as DurationManifest;
		expect(written.isolated_durations).toEqual({
			"packages/a/heavy.test.ts": 95_000,
			"packages/b/light.test.ts": 4_200,
		});
		expect(written.metadata.isolated_source_run_id).toBe("999001");

		const recompared = await runCli([
			"--compare",
			selectedFile,
			"--manifest",
			updatedManifestFile,
			"--target-ms",
			"100000",
			"--file-cap-ms",
			"120000",
		]);
		if (!isBalanceAnalysis(recompared)) throw new Error("expected updated balance analysis");
		expect(recompared.filesExceedingPerFileCap).toEqual([]);
		expect(recompared.slowestShardMs).toBe(95_000);
	});

	it("rejects conflicting or incomplete CLI flag combinations", async () => {
		const input = path.join(dir, "selected.txt");
		await writeFile(input, "a.test.ts\n");
		await expect(runCli(["--input", input, "--compare", input])).rejects.toThrow(/usage/);
		await expect(runCli(["--compare"])).rejects.toThrow(/missing value/);
		await expect(runCli(["--ingest-timings", input, "--target-ms", "1000"])).rejects.toThrow(/target-ms/);
		await expect(
			runCli(["--ingest-timings", input, "--output", path.join(dir, "out.json"), "--write"]),
		).rejects.toThrow(/cannot be combined/);
	});
});

// WHY: a shard whose test list is missing or short once passed as "no related tests" and hid unrun tests.
// Closes the class "plan says N tests, file disagrees"; it does not exercise the workflow shell itself.
describe("OVH shard file verification (--verify)", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), "ovh-verify-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("accepts a file whose line count equals the plan, including an empty plan", async () => {
		const file = path.join(dir, "shard-0.txt");
		await writeFile(file, "a.test.ts\nb.test.ts\n");
		expect(await runCli(["--verify", file, "--expected", "2"])).toBe(2);
		await writeFile(file, "");
		expect(await runCli(["--verify", file, "--expected", "0"])).toBe(0);
	});

	it("rejects a missing file when tests were planned", async () => {
		await expect(runCli(["--verify", path.join(dir, "shard-1.txt"), "--expected", "3"])).rejects.toThrow(/missing/);
	});

	it("rejects an empty or short file when tests were planned, and a non-empty file when none were", async () => {
		const file = path.join(dir, "shard-0.txt");
		await writeFile(file, "");
		await expect(runCli(["--verify", file, "--expected", "1"])).rejects.toThrow(
			/lists 0 tests but the plan selected 1/,
		);
		await writeFile(file, "a.test.ts\n");
		await expect(runCli(["--verify", file, "--expected", "2"])).rejects.toThrow(
			/lists 1 tests but the plan selected 2/,
		);
		await expect(runCli(["--verify", file, "--expected", "0"])).rejects.toThrow(
			/lists 1 tests but the plan selected 0/,
		);
	});

	it("rejects a malformed expected count", async () => {
		const file = path.join(dir, "shard-0.txt");
		await writeFile(file, "a.test.ts\n");
		for (const bad of ["", "-1", "1.5", "x"])
			await expect(runCli(["--verify", file, "--expected", bad])).rejects.toThrow(/usage/);
	});
});
