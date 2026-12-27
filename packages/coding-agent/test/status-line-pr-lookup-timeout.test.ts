/**
 * Regression: StatusLineComponent#lookupPr previously called `gh pr view`
 * through Bun's raw `$` with no signal or non-interactive env. A stalled
 * `gh` (keychain prompt, network hang, auth deadlock) wedged the child
 * forever — `#prLookupInFlight` was set before the await and never reset,
 * so the PR segment stayed permanently in-flight and the child process
 * leaked. See #4234.
 *
 * Contract: `#lookupPr` MUST delegate to `git.github.run(cwd, args, signal)`
 * with an `AbortSignal` (regressing to raw `$` drops the signal entirely),
 * and the finally-block MUST clear `#prLookupInFlight` on both success and
 * rejection so the segment never wedges after a single failure.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@veyyon/coding-agent/config/settings";
import type { StatusLineSettings } from "@veyyon/coding-agent/modes/terminal/components/status-line/index";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import * as git from "@veyyon/coding-agent/utils/git";
import { stripAnsi } from "@veyyon/utils/strip-ansi";
import { StatusLineComponent } from "../src/modes/terminal/components/status-line/component";
import { makeStatusLineProducer } from "./helpers/status-line-session";

const gitSegmentSettings: StatusLineSettings = {
	preset: "custom",
	leftSegments: ["pr"],
	rightSegments: ["session_name"],
};

function makeSession(cwd: string) {
	// No model resolved yet: these cases are about the PR lookup's abort plumbing,
	// which runs whatever the model segment can print.
	return makeStatusLineProducer({
		cwd: () => cwd,
		contextUsage: undefined,
		sessionName: "pr-lookup-timeout test",
	});
}

let repoDir: string;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	await initTheme();
});

afterAll(() => {
	resetSettingsForTest();
});

beforeEach(async () => {
	// StatusLineComponent reads file-backed HEAD state directly from `.git/HEAD`
	// (keeping the Git process layer out of eager startup), so give each test a
	// real feature-branch git directory on disk instead of stubbing `git.head.resolveSync`.
	repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), "status-line-pr-lookup-"));
	const gitDir = path.join(repoDir, ".git");
	await fsp.mkdir(path.join(gitDir, "refs", "heads", "feature"), { recursive: true });
	await fsp.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/feature/x\n");
	await fsp.writeFile(
		path.join(gitDir, "refs", "heads", "feature", "x"),
		"0123456789abcdef0123456789abcdef01234567\n",
	);

	// Keep the synchronous "main" default-branch seed without spawning `git` or
	// firing an unrelated default-branch repaint callback.
	vi.spyOn(git.branch, "default").mockResolvedValue(null);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fsp.rm(repoDir, { recursive: true, force: true });
});

describe("StatusLineComponent PR lookup timeout guard", () => {
	it("routes gh pr view through git.github.run with a bounded abort signal", async () => {
		const { promise: ghCalled, resolve: markGhCalled } = Promise.withResolvers<{
			cwd: string;
			args: readonly string[];
			signal: AbortSignal | undefined;
		}>();
		const { promise: ghUnblock, resolve: releaseGh } = Promise.withResolvers<void>();
		const { promise: lookupSettled, resolve: markLookupSettled } = Promise.withResolvers<void>();
		let invoked = false;
		let returned = false;

		vi.spyOn(git.github, "run").mockImplementation(async (cwd, args, signal) => {
			invoked = true;
			markGhCalled({ cwd, args, signal });
			await ghUnblock;
			returned = true;
			return { exitCode: 1, stdout: "", stderr: "" };
		});

		const component = new StatusLineComponent(makeSession(repoDir));
		component.updateSettings(gitSegmentSettings);
		component.watchGitState(() => {
			if (returned) markLookupSettled();
		});
		try {
			// Render triggers `#lookupPr` → git.github.run.
			component.renderQuietLine(80);

			const call = await ghCalled;
			expect(call.cwd).toBe(repoDir);
			expect(call.args).toEqual(["pr", "view", "--json", "number,url"]);

			// The regression fires when no signal is threaded through: the child
			// runs forever and cannot be aborted. A signal that hasn't fired at
			// call time is enough — `withScopedTimeoutSignal(GIT_COMMAND_TIMEOUT_MS)`
			// is the shape produced by the fix, and any regression to raw `$`
			// drops the signal entirely.
			expect(call.signal).toBeInstanceOf(AbortSignal);
			expect(call.signal?.aborted).toBe(false);
		} finally {
			releaseGh();
			if (invoked) await lookupSettled;
			component.dispose();
		}
	});

	it("clears #prLookupInFlight when git.github.run rejects (e.g. timeout abort)", async () => {
		// If the abort/timeout path leaves `#prLookupInFlight = true`, every
		// subsequent render skips the lookup (even after cache invalidation) and
		// the PR segment freezes. The finally-block must reset it whether the
		// helper resolves or throws.
		let callCount = 0;
		let firstRejected = false;
		let secondResolved = false;
		const { promise: firstSettled, resolve: markFirstSettled } = Promise.withResolvers<void>();
		const { promise: secondSettled, resolve: markSecondSettled } = Promise.withResolvers<void>();

		vi.spyOn(git.github, "run").mockImplementation(async () => {
			callCount += 1;
			if (callCount === 1) {
				firstRejected = true;
				throw new Error("simulated timeout");
			}
			secondResolved = true;
			return {
				exitCode: 0,
				stdout: JSON.stringify({ number: 42, url: "https://github.com/x/y/pull/42" }),
				stderr: "",
			};
		});

		const component = new StatusLineComponent(makeSession(repoDir));
		component.updateSettings(gitSegmentSettings);
		component.watchGitState(() => {
			if (secondResolved) {
				markSecondSettled();
			} else if (firstRejected) {
				markFirstSettled();
			}
		});
		try {
			// First render fires the rejecting lookup.
			component.renderQuietLine(80);
			await firstSettled;
			expect(callCount).toBe(1);
			expect(stripAnsi(component.renderQuietLine(80) ?? "")).not.toContain("#42");

			// Invalidate the per-branch negative cache (which does not touch
			// `#prLookupInFlight`). A second render must now reach `git.github.run`
			// and paint `#42`, proving `#prLookupInFlight` was released in `finally`.
			component.invalidate();
			component.renderQuietLine(80);
			await secondSettled;

			expect(callCount).toBe(2);
			expect(stripAnsi(component.renderQuietLine(80) ?? "")).toContain("#42");
		} finally {
			component.dispose();
		}
	});
});
