/**
 * Every workflow job declares its own deadline.
 *
 * WHY THIS SUITE EXISTS. A job with no `timeout-minutes` inherits GitHub's default of 360
 * minutes, so a step that stops making progress holds a runner slot for six hours and reports
 * nothing while it does. That is not a hypothetical: the `Changelog entry` job, which normally
 * answers in seconds, sat in one step for over an hour with no output and no verdict. It matters
 * beyond the wasted slot, because a release waits for `CI` and `Checks` to CONCLUDE on the tagged
 * commit (`REQUIRED_WORKFLOWS` in `scripts/release-ship.ts`): a job that can hang for six hours is
 * a release that can hang for six hours, and the operator sees a spinner rather than a failure.
 *
 * WHAT IT CLOSES. Not the one job that hung: every job in every workflow, including the ones
 * added after this was written. The job table is read from the workflow files at run time, so a
 * new job with no deadline turns this red rather than inheriting the six-hour default in silence.
 *
 * WHAT IT DOES NOT CATCH. A deadline that is merely generous. The upper bound below rejects a
 * number large enough to be indistinguishable from no deadline, but a 30-minute cap on a job that
 * should answer in one still passes. It also says nothing about STEP-level timeouts, and nothing
 * about a job that fails fast for the wrong reason.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const WORKFLOWS = path.join(import.meta.dir, "..", ".github", "workflows");

/**
 * The longest deadline any job may declare.
 *
 * The nightly sweep runs one process per test file across the whole tree and is the reason this
 * is not tighter. A job that wants more than this is either doing something the CI account cannot
 * afford or has no bound in practice, and either answer belongs in review rather than in a
 * default.
 */
const MAX_MINUTES = 120;

interface WorkflowJob {
	workflow: string;
	job: string;
	timeout: unknown;
}

/** Every job in every workflow, read from disk so a new one cannot arrive unnoticed. */
function workflowJobs(): WorkflowJob[] {
	const jobs: WorkflowJob[] = [];
	for (const file of fs.readdirSync(WORKFLOWS).sort()) {
		if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
		const doc = Bun.YAML.parse(fs.readFileSync(path.join(WORKFLOWS, file), "utf8")) as {
			jobs?: Record<string, { "timeout-minutes"?: unknown }>;
		};
		for (const [job, body] of Object.entries(doc.jobs ?? {})) {
			jobs.push({ workflow: file, job, timeout: body?.["timeout-minutes"] });
		}
	}
	return jobs;
}

/**
 * Extract every concrete minute count a job's `timeout-minutes` can evaluate to.
 *
 * Accepts either a finite numeric literal or a single GitHub Actions ternary
 * expression whose two outcomes are explicit integer literals
 * (`${{ <cond> && <int> || <int> }}`, with no `|` inside `<cond>` so the
 * expression cannot short-circuit to a non-numeric value). Any other string —
 * missing fallback, variable reference, or unparseable expression — returns
 * `undefined` and fails closed as an undeclared deadline.
 */
function declaredDeadlineMinutes(timeout: unknown): number[] | undefined {
	if (typeof timeout === "number" && Number.isFinite(timeout)) return [timeout];
	if (typeof timeout !== "string") return undefined;
	const match = /^\$\{\{\s*([^|]+?)\s*&&\s*(\d+)\s*\|\|\s*(\d+)\s*\}\}$/.exec(timeout.trim());
	if (!match) return undefined;
	const condition = match[1]?.trim() ?? "";
	if (condition.length === 0 || condition.includes("{{") || condition.includes("}}")) return undefined;
	return [Number(match[2]), Number(match[3])];
}

describe("every workflow job has a deadline", () => {
	it("finds the workflows it claims to read", () => {
		const jobs = workflowJobs();
		// A sweep that silently reads nothing is the failure mode this guards: the assertions
		// below all pass over an empty list.
		expect(jobs.length).toBeGreaterThan(20);
		expect([...new Set(jobs.map(entry => entry.workflow))]).toContain("ci.yml");
	});

	it("declares timeout-minutes on every job, so none inherits the six-hour default", () => {
		const withoutDeadline = workflowJobs()
			.filter(entry => declaredDeadlineMinutes(entry.timeout) === undefined)
			.map(entry => `${entry.workflow}: ${entry.job}`);

		expect(
			withoutDeadline,
			"a job with no timeout-minutes runs for up to 360 minutes on a stuck step, and a release " +
				"waiting on CI or Checks waits with it. Give each job the smallest deadline its slowest " +
				"honest run fits inside.",
		).toEqual([]);
	});

	it("keeps every deadline inside a bound a stuck job cannot hide behind", () => {
		const outOfRange = workflowJobs()
			.filter(entry => declaredDeadlineMinutes(entry.timeout)?.some(minutes => minutes < 1 || minutes > MAX_MINUTES))
			.map(entry => `${entry.workflow}: ${entry.job} -> ${String(entry.timeout)}`);

		expect(outOfRange, `a deadline must be between 1 and ${MAX_MINUTES} minutes`).toEqual([]);
	});

	describe("declaredDeadlineMinutes", () => {
		it("accepts finite numbers and bounded two-branch GitHub Actions expressions", () => {
			expect(declaredDeadlineMinutes(15)).toEqual([15]);
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ github.event_name == 'pull_request' && 10 || 15 }}")).toEqual([10, 15]);
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ github.event_name == 'pull_request' && 5 || 15 }}")).toEqual([5, 15]);
		});

		it("fails closed on missing, non-finite, unguarded, or variable-backed deadlines", () => {
			expect(declaredDeadlineMinutes(undefined)).toBeUndefined();
			expect(declaredDeadlineMinutes(Number.NaN)).toBeUndefined();
			expect(declaredDeadlineMinutes(Number.POSITIVE_INFINITY)).toBeUndefined();
			expect(declaredDeadlineMinutes("15")).toBeUndefined();
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ inputs.timeout }}")).toBeUndefined();
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ github.event_name == 'pull_request' && 10 }}")).toBeUndefined();
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ inputs.timeout || 15 }}")).toBeUndefined();
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ a || b && 10 || 15 }}")).toBeUndefined();
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			expect(declaredDeadlineMinutes("${{ a && 10 }} ${{ b || 15 }}")).toBeUndefined();
		});

		it("surfaces every branch of a conditional expression to the range check", () => {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			const overLimit = declaredDeadlineMinutes("${{ github.event_name == 'pull_request' && 5 || 360 }}");
			expect(overLimit).toEqual([5, 360]);
			expect(overLimit?.some(minutes => minutes < 1 || minutes > MAX_MINUTES)).toBe(true);

			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression fixture
			const zeroBranch = declaredDeadlineMinutes("${{ github.event_name == 'pull_request' && 0 || 15 }}");
			expect(zeroBranch).toEqual([0, 15]);
			expect(zeroBranch?.some(minutes => minutes < 1 || minutes > MAX_MINUTES)).toBe(true);
		});
	});
});
