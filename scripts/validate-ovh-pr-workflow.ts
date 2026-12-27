import { deepStrictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

interface Step {
	id?: string;
	run?: string;
	shell?: string;
	name?: string;
	if?: string;
	uses?: string;
	with?: Record<string, string>;
	env?: Record<string, string>;
}

interface Job {
	name?: string;
	needs?: string | string[];
	if?: string;
	"timeout-minutes"?: number | string;
	"runs-on": string[];
	outputs?: Record<string, string>;
	steps: Step[];
}

interface Workflow {
	on: {
		pull_request?: { types: string[] };
		workflow_dispatch?: { inputs: Record<string, unknown> };
		push?: unknown;
	};
	concurrency?: { group: string; "cancel-in-progress": string };
	jobs: Record<string, Job>;
}

let passed = 0;
let failed = 0;
let assertions = 0;

function equal(actual: unknown, expected: unknown): void {
	assertions++;
	deepStrictEqual(actual, expected);
}

function check(name: string, run: () => void): void {
	try {
		run();
		passed++;
		console.log("PASS", name);
	} catch (error) {
		failed++;
		console.error("FAIL", name, error instanceof Error ? error.message : String(error));
	}
}

/**
 * Check workflow configuration and expressions with typed fixtures. The cleanup
 * contract executes the actual YAML shell body using a fake Git and reaper in
 * an isolated temporary directory, not a runner, checkout, or production job.
 * This remains a focused contract, not a general GitHub Actions emulator.
 */
function evaluate(expression: string | undefined, fixture: Record<string, unknown>): unknown {
	if (typeof expression !== "string") throw new Error("Missing workflow expression");
	const body = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
	return runInNewContext(body, fixture, { timeout: 1000 });
}

const repository = "Wladefant/veyyon";
const head = "a".repeat(40);
const base = "b".repeat(40);
const mergeCommit = "c".repeat(40);
const workflowCommit = "d".repeat(40);

function context({
	event = "pull_request",
	draft = false,
	fork = false,
	admission = "verified",
	typecheck = false,
	target = "",
	pinnedBase = "",
	prepared = "success",
	focusedTests = "",
	workflowChanged = "true",
	workflowOnly = "false",
	installed = "success",
	native = false,
	headRef = "feature/example",
	ref = "refs/heads/main",
	nativeReady = "false",
}: {
	event?: string;
	draft?: boolean;
	fork?: boolean;
	admission?: string;
	typecheck?: boolean;
	target?: string;
	pinnedBase?: string;
	prepared?: string;
	focusedTests?: string;
	workflowChanged?: string;
	workflowOnly?: string;
	installed?: string;
	native?: boolean;
	headRef?: string;
	ref?: string;
	nativeReady?: string;
} = {}): Record<string, unknown> {
	return {
		github: {
			repository,
			event_name: event,
			sha: mergeCommit,
			workflow_sha: workflowCommit,
			run_id: "12345",
			run_attempt: "1",
			ref,
			ref_name: ref.replace(/^refs\/heads\//, ""),
			workflow: "OVH CI",
			event:
				event === "pull_request"
					? {
							pull_request: {
								draft,
								head: { sha: head, ref: headRef, repo: { full_name: fork ? "fork/veyyon" : repository } },
								base: { sha: base },
							},
						}
					: {},
		},
		inputs:
			event === "workflow_dispatch"
				? { typecheck, target_sha: target, base_sha: pinnedBase, test_files: focusedTests, native }
				: {},
		vars: admission ? { OVH_CI_PR_ADMISSION: admission } : {},
		needs: {
			prepare: {
				result: prepared,
				outputs: { native_ready: nativeReady, workflow_only: workflowOnly },
			},
		},
		steps: {
			changed: { outputs: { workflow_changed: workflowChanged, workflow_only: workflowOnly } },
			install: { outcome: installed },
			native: { outputs: { native_ready: nativeReady } },
		},
		startsWith: (value: string, prefix: string) => value?.startsWith(prefix) ?? false,
		format: (pattern: string, ...values: string[]) =>
			pattern.replace(/\{(\d+)\}/g, (_, index: string) => values[Number(index)] ?? ""),
	};
}

function validate(workflow: Workflow): void {
	function eligibleJobs(fixture: Record<string, unknown>): string[] {
		return Object.entries(workflow.jobs)
			.filter(([, job]) => Boolean(evaluate(job.if, fixture)))
			.map(([name]) => name);
	}

	check("ready/open/update/reopen subscriptions without duplicate push trigger", () => {
		equal(workflow.on.pull_request?.types.slice().sort(), ["opened", "ready_for_review", "reopened", "synchronize"]);
		equal(workflow.on.push, undefined);
		equal(typeof workflow.on.workflow_dispatch?.inputs, "object");
	});

	check("PR updates cancel only earlier runs in their own merge-ref group", () => {
		const normalPr = context({ ref: "refs/pull/125/merge" });
		const tmpPr = context({ headRef: "tmp/branch", ref: "refs/pull/123/merge" });
		const anotherTmpPr = context({ headRef: "tmp/branch", ref: "refs/pull/124/merge" });
		equal(evaluate(workflow.concurrency?.group, normalPr), "OVH CI-refs/pull/125/merge");
		equal(evaluate(workflow.concurrency?.group, tmpPr), "OVH CI-refs/pull/123/merge");
		equal(evaluate(workflow.concurrency?.group, anotherTmpPr), "OVH CI-refs/pull/124/merge");
		equal(evaluate(workflow.concurrency?.["cancel-in-progress"], normalPr), true);
		equal(evaluate(workflow.concurrency?.["cancel-in-progress"], tmpPr), true);
	});

	check("same-ref tmp manual dispatches keep cancelling superseded runs", () => {
		const tmpDispatch = context({ event: "workflow_dispatch", ref: "refs/heads/tmp/branch", target: head });
		equal(evaluate(workflow.concurrency?.group, tmpDispatch), "OVH CI-tmp/branch");
		equal(evaluate(workflow.concurrency?.["cancel-in-progress"], tmpDispatch), true);
	});

	check("regular manual dispatches keep their groups without cancelling runs", () => {
		const pinnedDispatch = context({ event: "workflow_dispatch", target: head });
		const mainDispatch = context({ event: "workflow_dispatch" });
		equal(evaluate(workflow.concurrency?.group, pinnedDispatch), `OVH CI-${head}`);
		equal(evaluate(workflow.concurrency?.group, mainDispatch), "OVH CI-refs/heads/main");
		for (const fixture of [pinnedDispatch, mainDispatch]) {
			equal(evaluate(workflow.concurrency?.["cancel-in-progress"], fixture), false);
		}
	});

	check("PR runs never share a concurrency group with any manual dispatch", () => {
		const prs = [
			context({ ref: "refs/pull/125/merge" }),
			context({ headRef: "tmp/branch", ref: "refs/pull/123/merge" }),
		];
		const dispatches = [
			context({ event: "workflow_dispatch", ref: "refs/heads/tmp/branch", target: head }),
			context({ event: "workflow_dispatch", target: head }),
			context({ event: "workflow_dispatch" }),
		];
		for (const pr of prs) {
			for (const dispatch of dispatches) {
				equal(evaluate(workflow.concurrency?.group, pr) === evaluate(workflow.concurrency?.group, dispatch), false);
			}
		}
	});

	check("draft allocates no job even after admission is activated", () => {
		equal(eligibleJobs(context({ draft: true })), []);
	});

	for (const admission of ["", "pending", "false", "disabled"]) {
		check(`automatic admission fails closed: ${admission || "(unset)"}`, () => {
			equal(eligibleJobs(context({ admission })), []);
		});
	}

	check("admitted ready same-repository PR runs related-test path", () => {
		equal(eligibleJobs(context()), ["prepare", "test"]);
	});

	check("workflow-only PRs run the workflow validator without native or product test jobs", () => {
		const fixture = context({ workflowOnly: "true" });
		equal(eligibleJobs(fixture), ["prepare"]);
		for (const id of ["selection", "native", "planner"]) {
			const step = workflow.jobs.prepare!.steps.find(candidate => candidate.id === id);
			equal(evaluate(step?.if, fixture), false);
		}
	});

	check("automatic PR prepare has ten minutes and manual prepare has fifteen", () => {
		const limit = String(workflow.jobs.prepare!["timeout-minutes"]);
		equal(evaluate(limit, context()), 10);
		equal(evaluate(limit, context({ event: "workflow_dispatch" })), 15);
	});

	check("automatic PR shards keep five minutes and manual shards keep fifteen", () => {
		const limit = String(workflow.jobs.test!["timeout-minutes"]);
		equal(evaluate(limit, context()), 5);
		equal(evaluate(limit, context({ event: "workflow_dispatch" })), 15);
	});

	check("PR shard plans reserve two minutes for setup while manual plans keep their budget", () => {
		const planner = workflow.jobs.prepare!.steps.find(step => step.id === "planner");
		const testStep = workflow.jobs.test!.steps.find(step => step.name === "Run selected tests serially");
		equal(planner?.env?.OVH_FILE_CAP_MS, "120000");
		equal(testStep?.run?.includes("timeout --verbose --kill-after=5s 120s "), true);
		const dir = mkdtempSync(join(tmpdir(), "ovh-shard-budget-"));
		try {
			const input = join(dir, "selected.txt");
			const output = join(dir, "out");
			writeFileSync(input, "scripts/example.test.ts\n");
			for (const [event, expected] of [
				["pull_request", 180_000],
				["workflow_dispatch", 480_000],
			] as const) {
				const limit = evaluate(planner?.env?.OVH_TARGET_SHARD_MS, context({ event }));
				const run = spawnSync("node", ["scripts/ovh-test-shards.mjs", "--input", input, "--output", output], {
					env: {
						...process.env,
						GITHUB_OUTPUT: "",
						GITHUB_STEP_SUMMARY: "",
						OVH_TARGET_SHARD_MS: String(limit),
						OVH_FILE_CAP_MS: String(planner?.env?.OVH_FILE_CAP_MS ?? ""),
					},
					encoding: "utf8",
					timeout: 10_000,
				});
				if (run.status !== 0) throw new Error(run.stderr || "Shard planner failed");
				equal(JSON.parse(readFileSync(join(output, "plan.json"), "utf8")).targetDurationMs, expected);
				const balance = JSON.parse(readFileSync(join(output, "balance.json"), "utf8")) as {
					perFileCapMs: number;
					totalFiles: number;
					emptyShardCount: number;
				};
				equal(balance.perFileCapMs, 120_000);
				equal(balance.totalFiles, 1);
				equal(balance.emptyShardCount, 0);
				equal(run.stdout?.includes("OVH_SHARD_BALANCE "), true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("full CI has no PR trigger and retains main, tags and manual dispatch", () => {
		const source = new URL("../.github/workflows/ci.yml", import.meta.url);
		const full = Bun.YAML.parse(readFileSync(source, "utf8")) as Workflow;
		equal(full.on.pull_request, undefined);
		equal(full.on.push, { branches: ["main"], tags: ["v*"] });
		equal(Object.hasOwn(full.on, "workflow_dispatch"), true);
	});

	check("fork PR allocates no job", () => {
		equal(eligibleJobs(context({ fork: true })), []);
	});

	for (const event of ["push", "schedule", "pull_request_target"]) {
		check(`unexpected event allocates no job: ${event}`, () => {
			equal(eligibleJobs(context({ event })), []);
		});
	}

	for (const prepared of ["failure", "cancelled", "skipped"]) {
		check(`shards cannot start after preparation is ${prepared}`, () => {
			equal(evaluate(workflow.jobs.test!.if, context({ prepared })), false);
		});
	}

	check("controlled manual tests remain available while automatic admission is closed", () => {
		equal(eligibleJobs(context({ event: "workflow_dispatch", admission: "" })), ["prepare", "test"]);
	});

	check("full workspace typecheck remains an explicit manual-only choice", () => {
		equal(eligibleJobs(context({ event: "workflow_dispatch", admission: "", typecheck: true })), ["typecheck"]);
	});

	check("every job keeps the Veyyon runner labels and manual label default", () => {
		for (const job of Object.values(workflow.jobs)) {
			const runnerLabels = job["runs-on"];
			equal(runnerLabels.slice(0, 3), ["self-hosted", "Linux", "X64"]);
			equal(runnerLabels[3], "${{ inputs.runner_label || 'veyyon' }}");
		}
		const runnerLabel = workflow.on.workflow_dispatch?.inputs.runner_label as Record<string, unknown> | undefined;
		equal(runnerLabel?.default, "veyyon");
	});

	for (const [name, fixture, expected] of [
		["automatic PR", context(), head],
		["manual exact source", context({ event: "workflow_dispatch", target: head }), head],
		["manual workflow source", context({ event: "workflow_dispatch" }), mergeCommit],
	] as const) {
		check(`checkout and identity assertion use exact ${name} commit in every job`, () => {
			for (const job of Object.values(workflow.jobs)) {
				const checkout = job.steps.find(step => step.uses?.startsWith("actions/checkout@"));
				const identity = job.steps.find(step => step.name === "Record checkout identity");
				equal(evaluate(checkout?.with?.ref, fixture), expected);
				equal(evaluate(identity?.env?.EXPECTED_SHA, fixture), expected);
			}
		});
	}

	check("all cleanup jobs execute the workflow-pinned reaper for an older checked-out SHA", () => {
		for (const job of Object.values(workflow.jobs)) {
			const cleanup = job.steps.find(step => step.name === "Clean orphaned processes");
			equal(cleanup?.shell, "bash");
			equal(cleanup?.if, "always()");
			equal(
				evaluate(cleanup?.env?.WORKFLOW_SHA, context({ event: "workflow_dispatch", target: head })),
				workflowCommit,
			);
			equal(evaluate(cleanup?.env?.WORKFLOW_SHA, context({ event: "pull_request" })), head);
			if (typeof cleanup?.run !== "string") throw new Error("Cleanup command missing");
			const sandbox = mkdtempSync(join(tmpdir(), "veyyon-ovh-reaper-"));
			try {
				const bin = join(sandbox, "bin");
				mkdirSync(bin);
				const git = join(bin, "git");
				writeFileSync(
					git,
					`${[
						"#!/bin/sh",
						'if [ "$1" = "cat-file" ] && [ "$2" = "-e" ]; then',
						'  printf "cat:%s\\n" "$3" >> "$RUNNER_TEMP/trace"',
						'  [ "$TEST_MISSING_WORKFLOW_COMMIT" != "1" ] || exit 88',
						"  exit 0",
						"fi",
						'if [ "$1" = "show" ]; then',
						'  printf "show:%s\\n" "$2" >> "$RUNNER_TEMP/trace"',
						'  printf \'echo "executed:$1" >> "$RUNNER_TEMP/trace"\\n\'',
						"  exit 0",
						"fi",
						"exit 89",
					].join("\n")}\n`,
				);
				chmodSync(git, 0o755);
				const env = {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					RUNNER_TEMP: sandbox,
					WORKFLOW_SHA: workflowCommit,
				};
				const run = spawnSync("bash", ["-c", cleanup.run], {
					cwd: sandbox,
					env,
					encoding: "utf8",
					timeout: 10_000,
				});
				equal(run.status, 0);
				equal(readFileSync(join(sandbox, "trace"), "utf8").trim().split("\n"), [
					`cat:${workflowCommit}^{commit}`,
					`show:${workflowCommit}:scripts/ovh-process-group.sh`,
					"executed:--cleanup",
				]);
				writeFileSync(join(sandbox, "trace"), "");
				const missing = spawnSync("bash", ["-c", cleanup.run], {
					cwd: sandbox,
					env: { ...env, TEST_MISSING_WORKFLOW_COMMIT: "1" },
					encoding: "utf8",
					timeout: 10_000,
				});
				equal(missing.status === 0, false);
				equal(readFileSync(join(sandbox, "trace"), "utf8").trim(), `cat:${workflowCommit}^{commit}`);
			} finally {
				rmSync(sandbox, { recursive: true, force: true });
			}
		}
	});

	check("selection uses the PR event base or explicitly pinned manual base", () => {
		const selection = workflow.jobs.prepare!.steps.find(step => step.name === "Detect changed paths");
		equal(evaluate(selection?.env?.PINNED_BASE, context()), base);
		equal(evaluate(selection?.env?.PINNED_BASE, context({ event: "workflow_dispatch", pinnedBase: base })), base);
	});

	for (const [name, fixture, expected] of [
		["changed workflow", context(), true],
		["unrelated change", context({ workflowChanged: "false" }), false],
		["failed install", context({ installed: "failure" }), false],
		[
			"explicit focused tests",
			context({ event: "workflow_dispatch", focusedTests: '["scripts/example.test.ts"]' }),
			false,
		],
	] as const) {
		check(`configuration validator respects scope: ${name}`, () => {
			const step = workflow.jobs.prepare!.steps.find(
				candidate => candidate.name === "Validate OVH pull-request workflow",
			);
			equal(evaluate(step?.if, fixture), expected);
		});
	}
	check("build in prepare on any nonempty selection", () => {
		equal(workflow.jobs.prepare.outputs?.native_ready !== undefined, true);
		equal(evaluate(workflow.jobs.prepare.outputs?.native_ready, context({ nativeReady: "true" })), "true");
		equal(evaluate(workflow.jobs.prepare.outputs?.native_ready, context({ nativeReady: "false" })), "false");
		equal(workflow.jobs.prepare.outputs?.rust_changed, undefined);

		const steps = workflow.jobs.prepare.steps;
		const selectionIndex = steps.findIndex(step => step.id === "selection");
		const nativeIndex = steps.findIndex(step => step.id === "native");
		const plannerIndex = steps.findIndex(step => step.id === "planner");
		equal(nativeIndex > selectionIndex, true);
		equal(nativeIndex < plannerIndex, true);

		const nativeStep = steps[nativeIndex];
		equal(nativeStep?.env?.CARGO_BUILD_JOBS, "2");
		equal(nativeStep?.run?.includes("bun run ci:build:native"), true);
		equal(nativeStep?.run?.includes('-s "$RELATED_TESTS"') || nativeStep?.run?.includes("-s $RELATED_TESTS"), true);
		equal(nativeStep?.run?.includes("native_ready=true"), true);

		const shardNativeBuild = workflow.jobs.test.steps.find(step => step.run?.includes("ci:build:native"));
		equal(shardNativeBuild, undefined);
	});

	check("clear missing-binding failure", () => {
		const nativeStep = workflow.jobs.prepare.steps.find(step => step.id === "native");
		equal(nativeStep !== undefined, true);
		equal(nativeStep?.run?.includes("natives/bridge/bindings/native/veyyon_natives.linux-x64*.node"), true);
		equal(nativeStep?.run?.includes("::error::"), true);
		equal(
			nativeStep?.run?.includes('import { getSupportedLanguages } from "@veyyon/natives"; getSupportedLanguages()'),
			true,
		);

		const verifyStep = workflow.jobs.test.steps.find(
			step =>
				step.name === "Verify native addon" ||
				(typeof step.run === "string" &&
					step.run.includes("@veyyon/natives") &&
					step.run.includes("getSupportedLanguages")),
		);
		equal(verifyStep !== undefined, true);
		equal(verifyStep?.run?.includes("::error::"), true);
		equal(verifyStep?.run?.includes("exit 1"), true);
		equal(
			verifyStep?.run?.includes('import { getSupportedLanguages } from "@veyyon/natives"; getSupportedLanguages()'),
			true,
		);
	});

	check("artifact handoff", () => {
		const uploadStep = workflow.jobs.prepare.steps.find(
			step => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name?.includes("ovh-native-"),
		);
		equal(uploadStep !== undefined, true);
		equal(uploadStep?.with?.name, "ovh-native-${{ github.run_id }}-${{ github.run_attempt }}");
		equal(uploadStep?.with?.path, "natives/bridge/bindings/native/veyyon_natives.linux-x64*.node");
		equal(uploadStep?.with?.["if-no-files-found"], "error");
		equal(uploadStep?.with?.["retention-days"], 7);
		equal(evaluate(uploadStep?.if, context({ nativeReady: "true" })), true);
		equal(evaluate(uploadStep?.if, context({ nativeReady: "false" })), false);

		const downloadStep = workflow.jobs.test.steps.find(
			step => step.uses?.startsWith("actions/download-artifact@") && step.with?.name?.includes("ovh-native-"),
		);
		equal(downloadStep !== undefined, true);
		equal(downloadStep?.with?.name, "ovh-native-${{ github.run_id }}-${{ github.run_attempt }}");
		equal(uploadStep?.with?.name, downloadStep?.with?.name);
		equal(downloadStep?.with?.path, "natives/bridge/bindings/native");
		equal(evaluate(downloadStep?.if, context({ nativeReady: "true" })), true);
		equal(evaluate(downloadStep?.if, context({ nativeReady: "false" })), false);
	});

	check("a per-file timeout stays red but records the later files", () => {
		const step = workflow.jobs.test.steps.find(candidate => candidate.name === "Run selected tests serially");
		if (!step?.run) throw new Error("Missing shard test command");
		const sandbox = mkdtempSync(join(tmpdir(), "veyyon-ovh-shard-"));
		try {
			const bin = join(sandbox, "bin");
			const driver = join(sandbox, "scripts/test-sandbox");
			mkdirSync(bin);
			mkdirSync(driver, { recursive: true });
			const timeout = join(bin, "timeout");
			writeFileSync(
				timeout,
				[
					"#!/usr/bin/env bash",
					'if [[ "$1" == "--verbose" && "${!#}" == "hang.test.ts" ]]; then',
					'  echo "timeout: sending signal KILL to command bash" >&2',
					"  exit 137",
					"fi",
					'while [ "$1" != "bash" ]; do [ "$#" -gt 0 ] || exit 90; shift; done',
					'exec "$@"',
				].join("\n"),
			);
			chmodSync(timeout, 0o755);
			writeFileSync(
				join(driver, "run.sh"),
				[
					'case "${!#}" in',
					'  /bin/pwd) printf "%s\\n" "$PWD";;',
					'  skip.test.ts) printf " 0 pass\\n 1 skip\\n 0 fail\\nRan 1 test across 1 file.\\n";;',
					"  zero.test.ts) exit 0;;",
					"  *) exit 91;;",
					"esac",
				].join("\n"),
			);
			const bun = join(bin, "bun");
			writeFileSync(bun, "#!/bin/sh\nexit 0\n");
			chmodSync(bun, 0o755);
			const git = join(bin, "git");
			writeFileSync(git, `#!/bin/sh\necho ${head}\n`);
			chmodSync(git, 0o755);
			const shard = join(sandbox, "shard.txt");
			const receipt = join(sandbox, "receipt.txt");
			writeFileSync(shard, "hang.test.ts\nskip.test.ts\nzero.test.ts\n");
			const command = step.run
				.replaceAll("${{ matrix.index }}", "0")
				.replaceAll("${{ matrix.count }}", "1")
				.replaceAll("${{ matrix.files }}", "3")
				.replaceAll("${{ matrix.projected_ms }}", "4500");
			const run = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", command], {
				cwd: sandbox,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					RUNNER_TEMP: sandbox,
					SHARD_FILE: shard,
					RECEIPT: receipt,
					FLEET_ADAPTER: "false",
					GITHUB_STEP_SUMMARY: "",
					GITHUB_RUN_ID: "12345",
					GITHUB_RUN_ATTEMPT: "1",
				},
				encoding: "utf8",
				timeout: 10_000,
			});
			if (!run.stdout?.includes("OVH_FILE_TOTAL")) {
				throw new Error(`Missing shard totals (exit ${run.status}): ${run.stderr || run.stdout}`);
			}
			equal(run.status, 1);
			equal(run.stdout?.includes("Per-file timeout (120s): hang.test.ts"), true);
			equal(
				run.stdout?.includes("OVH_FILE_TOTAL selected=3 started=3 finished=3 zero_case=1 timed_out=1 skip=1"),
				true,
			);
			const receiptText = readFileSync(receipt, "utf8");
			equal(receiptText.match(/^started-test=.*$/gm), [
				"started-test=hang.test.ts",
				"started-test=skip.test.ts",
				"started-test=zero.test.ts",
			]);
			const testReceiptLines = receiptText.match(/^test=.*$/gm) ?? [];
			equal(testReceiptLines.length, 3);
			equal(
				testReceiptLines.map(line => line.replace(/elapsed_ms=\d+/, "elapsed_ms=<ms>")),
				[
					"test=hang.test.ts pass=0 fail=0 ran=0 exit=137 elapsed_ms=<ms> timeout=1",
					"test=skip.test.ts pass=0 fail=0 ran=1 exit=0 elapsed_ms=<ms> timeout=0",
					"test=zero.test.ts pass=0 fail=0 ran=0 exit=0 elapsed_ms=<ms> timeout=0",
				],
			);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	check("shard preflight order", () => {
		const steps = workflow.jobs.test.steps;
		const setupStartIndex = steps.findIndex(
			step => step.id === "setup_start" || step.name === "Mark shard setup start",
		);
		const checkoutIndex = steps.findIndex(step => step.uses?.startsWith("actions/checkout@"));
		const installIndex = steps.findIndex(step => step.id === "install" || step.uses?.includes("bun-install"));
		const downloadIndex = steps.findIndex(
			step => step.uses?.startsWith("actions/download-artifact@") && step.with?.name?.includes("ovh-native-"),
		);
		const verifyIndex = steps.findIndex(
			step =>
				step.name === "Verify native addon" ||
				(typeof step.run === "string" &&
					step.run.includes("@veyyon/natives") &&
					step.run.includes("getSupportedLanguages")),
		);
		const baselineIndex = steps.findIndex(
			step => typeof step.run === "string" && step.run.includes("bun scripts/git-baseline.ts --fetch"),
		);
		const bwrapIndex = steps.findIndex(step => step.id === "bwrap" || step.name === "Prepare bwrap runtime");
		const testIndex = steps.findIndex(step => step.name === "Run selected tests serially");

		equal(setupStartIndex !== -1, true);
		equal(checkoutIndex > setupStartIndex, true);
		equal(installIndex > checkoutIndex, true);
		equal(downloadIndex > installIndex, true);
		equal(verifyIndex > downloadIndex, true);
		equal(baselineIndex > verifyIndex, true);
		equal(bwrapIndex > baselineIndex, true);
		equal(testIndex > bwrapIndex, true);
	});

	check("shards record fixed setup timings separately from test execution", () => {
		const steps = workflow.jobs.test.steps;
		const setupStart = steps.find(step => step.id === "setup_start");
		const identity = steps.find(step => step.name === "Record checkout identity");
		const verify = steps.find(step => step.name === "Verify native addon");
		const bwrap = steps.find(step => step.id === "bwrap");
		const runStep = steps.find(step => step.name === "Run selected tests serially");

		equal(setupStart?.shell, "bash");
		equal(setupStart?.run?.includes("OVH_SETUP_START_MS"), true);
		equal(identity?.run?.includes("OVH_SETUP_CHECKOUT_MS"), true);
		equal(verify?.run?.includes("OVH_SETUP_NATIVE_DOWNLOAD_MS"), true);
		equal(verify?.run?.includes("OVH_SETUP_NATIVE_VERIFY_MS"), true);
		equal(bwrap?.run?.includes("OVH_SETUP_BWRAP_MS"), true);
		equal(bwrap?.run?.includes("OVH_SETUP_TOTAL_MS"), true);
		equal(runStep?.run?.includes("OVH_SHARD_SETUP"), true);
		equal(runStep?.run?.includes("setup-total-ms="), true);
		equal(runStep?.run?.includes("setup-cache-source="), true);
		equal(runStep?.run?.includes("setup-bun-source="), true);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression
		equal(runStep?.env?.OVH_SETUP_CACHE_SOURCE, "${{ steps.install.outputs.cache-source }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression
		equal(runStep?.env?.OVH_SETUP_BUN_SOURCE, "${{ steps.install.outputs.bun-source }}");
	});
}

// An optional YAML path supports an old-workflow negative control without
// modifying the checked-out source. The default always reads this repository's
// actual workflow. Parsing/shape errors are failures, never empty success.
try {
	if (process.argv.length > 3) throw new Error("Usage: bun scripts/validate-ovh-pr-workflow.ts [workflow.yml]");
	const source = process.argv[2] ?? new URL("../.github/workflows/ovh-ci.yml", import.meta.url);
	const workflow = Bun.YAML.parse(readFileSync(source, "utf8")) as Workflow;
	validate(workflow);
} catch (error) {
	failed++;
	console.error("FAIL workflow input", error instanceof Error ? error.message : String(error));
}

console.log(
	"OVH_WORKFLOW_VALIDATION cases=" +
		(passed + failed) +
		" pass=" +
		passed +
		" fail=" +
		failed +
		" assertions=" +
		assertions,
);
process.exitCode = failed === 0 && passed > 0 && assertions > 0 ? 0 : 1;
