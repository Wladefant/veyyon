/**
 * WHY THIS SUITE EXISTS (Refs #1101):
 * Proves both runtime external-write guards against a disposable local GitHub review fixture:
 * 1. An external write (`gh_app.mjs` / `gh pr review` / `gh api -X POST`) that exits 0 with empty
 *    output surfaces an inconclusive-output warning and blocks any retry or edit to that target
 *    until a native `gh` readback returns non-empty output.
 * 2. A stopped, terminated, fenced, or displaced child cannot execute further external writes, its
 *    loopback caller attestation is invalidated immediately, and a newer parent stop queued behind
 *    earlier parent steering is delivered together under default `one-at-a-time` steering mode (or
 *    cleared immediately on termination) so stale writes cannot execute.
 *
 * Gap: drives a disposable local review store and scripted mock models rather than live GitHub APIs
 * or live LLM providers.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@veyyon/agent-core";
import type { Message } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, type MockHandler } from "@veyyon/ai/providers/mock";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { steeringPrompts } from "@veyyon/coding-agent/prompts/steering/rows";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import { IrcBus } from "@veyyon/coding-agent/task/irc-bus";
import {
	assertCallerExecutionAllowed,
	canReadbackClearPending,
	checkExternalWriteBeforeExecution,
	EMPTY_EXTERNAL_WRITE_NOTICE,
	externalTargetsOverlap,
	isExternalWriteBashCommand,
	recordExternalWriteOutcome,
} from "@veyyon/coding-agent/tools/core/external-write-readback-guard";
import { BashTool } from "@veyyon/coding-agent/tools/shell/bash";
import {
	mintCallerReceiptForTests,
	stopCallerAttestationServer,
} from "@veyyon/coding-agent/tools/shell/bash-caller-attestation";
import { JobTool } from "@veyyon/coding-agent/tools/shell/job";
import { GithubTool } from "@veyyon/coding-agent/tools/web/gh";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { prompt, removeWithRetries, TempDir } from "@veyyon/utils";
import { type } from "arktype";
import { useIsolatedGlobalSettings } from "../helpers/isolated-global-settings";
import { toolResultText } from "../helpers/tool-result-text";
import { makeToolSession } from "../helpers/tool-session";

useIsolatedGlobalSettings();

interface ReviewRecord {
	readonly id: number;
	readonly source: "gh_app" | "gh";
	readonly args: readonly string[];
	readonly body: string;
}

interface DisposableFixture {
	readonly root: string;
	readonly binDir: string;
	readonly storePath: string;
	readonly ghAppScript: string;
	readonly readReviews: () => Promise<ReviewRecord[]>;
	readonly bashEnv: () => Record<string, string>;
}

const DISPOSABLE_REVIEW_DRIVER = `
import * as fs from "node:fs";

const mode = process.argv[2];
const storePath = process.env.REVIEW_STORE_PATH;
const args = process.argv.slice(3);

function loadStore() {
	try {
		return JSON.parse(fs.readFileSync(storePath, "utf8"));
	} catch {
		return [];
	}
}

function saveStore(records) {
	fs.writeFileSync(storePath, JSON.stringify(records, null, 2));
}

if (args.includes("--fail-readback")) {
	process.stderr.write("transient readback failure\\n");
	process.exit(1);
}

const isPrReviewWrite = args[0] === "pr" && (args[1] === "review" || args[1] === "comment" || args[1] === "edit");
const isGraphqlApi = args[0] === "api" && args[1] === "graphql";
const isApiWrite =
	args[0] === "api" &&
	(isGraphqlApi
		? args.some(arg => /\\bmutation\\b/i.test(arg)) || args.includes("--input")
		: args.includes("-X") || args.includes("--method") || args.includes("-f") || args.includes("-F") || args.includes("--input"));

if (isPrReviewWrite || isApiWrite) {
	const records = loadStore();
	const bodyIdx = args.indexOf("--body");
	const body = bodyIdx >= 0 && args[bodyIdx + 1] ? args[bodyIdx + 1] : args.join(" ");
	records.push({ id: records.length + 1, source: mode, args, body });
	saveStore(records);
	if (args.includes("--print-ok")) {
		process.stdout.write(JSON.stringify({ id: records.length, state: "SUBMITTED" }) + "\\n");
	}
	process.exit(0);
}

if (args[0] === "pr" && (args[1] === "view" || args[1] === "list")) {
	if (args.includes("--empty-readback")) process.exit(0);
	process.stdout.write(JSON.stringify({ reviews: loadStore() }) + "\\n");
	process.exit(0);
}

if (args[0] === "api") {
	if (args.includes("--empty-readback")) process.exit(0);
	process.stdout.write(JSON.stringify(loadStore()) + "\\n");
	process.exit(0);
}

process.stdout.write("ok\\n");
`;

function toPosixPath(filePath: string): string {
	return filePath.replaceAll("\\", "/");
}

function quoteForSh(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

async function createDisposableReviewFixture(root: string): Promise<DisposableFixture> {
	const binDir = path.join(root, "bin");
	await fs.mkdir(binDir, { recursive: true });
	const storePath = path.join(root, "reviews.json");
	const driverPath = path.join(root, "review-driver.mjs");
	const ghAppScript = path.join(root, "gh_app.mjs");
	await fs.writeFile(driverPath, DISPOSABLE_REVIEW_DRIVER, "utf8");
	// gh_app.mjs forwards directly to the disposable review store driver.
	await fs.writeFile(
		ghAppScript,
		`import { spawnSync } from "node:child_process";\nconst r = spawnSync(process.execPath, [${JSON.stringify(driverPath)}, "gh_app", ...process.argv.slice(2)], { stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`,
		"utf8",
	);
	const ghShim = path.join(binDir, "gh");
	const bunPosix = toPosixPath(process.execPath);
	const driverPosix = toPosixPath(driverPath);
	await fs.writeFile(
		ghShim,
		`#!/usr/bin/env sh\nexec ${quoteForSh(bunPosix)} ${quoteForSh(driverPosix)} gh "$@"\n`,
		"utf8",
	);
	await fs.chmod(ghShim, 0o755).catch(() => {});
	if (process.platform === "win32") {
		const ghCmd = path.join(binDir, "gh.cmd");
		await fs.writeFile(ghCmd, `@echo off\r\n"${process.execPath}" "${driverPath}" gh %*\r\n`, "utf8");
	}
	return {
		root,
		binDir,
		storePath,
		ghAppScript,
		readReviews: async () => {
			try {
				return JSON.parse(await fs.readFile(storePath, "utf8")) as ReviewRecord[];
			} catch {
				return [];
			}
		},
		bashEnv: () => ({
			PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			REVIEW_STORE_PATH: storePath,
		}),
	};
}

function makeBashSettings() {
	return {
		get(key: string) {
			if (key === "async.enabled") return false;
			if (key === "bash.autoBackground.enabled") return false;
			if (key === "bash.autoBackground.thresholdMs") return 60_000;
			if (key === "bashInterceptor.enabled") return false;
			if (key === "astEdit.enabled") return false;
			return undefined;
		},
		getBashInterceptorRules() {
			return [];
		},
		getShellConfig() {
			return { shell: "/bin/bash", args: ["-l", "-c"], env: {}, prefix: undefined };
		},
	};
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function createBlockingTool(name = "block_until_released") {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const tool: AgentTool = {
		name,
		label: name,
		description: "Blocks until the test releases it.",
		parameters: type({}),
		async execute() {
			started.resolve();
			await release.promise;
			return { content: [{ type: "text" as const, text: "unblocked" }] };
		},
	};
	return { tool, started: started.promise, release: () => release.resolve() };
}

const activeResources: { session: AgentSession; auth: AuthStorage; temp: TempDir }[] = [];

async function makeLiveSession(id: string, response: MockHandler | MockHandler[], tools: AgentTool[] = []) {
	const temp = TempDir.createSync("issue-1101-session-");
	const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
	auth.setRuntimeApiKey("mock", "test-key");
	const responses = Array.isArray(response) ? response : [response];
	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(auth, path.join(temp.path(), "models.yml"));
	const sessionManager = SessionManager.create(temp.path(), temp.path());
	const agent = new Agent({
		getApiKey: () => "fake-test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test session."],
			tools,
			messages: sessionManager.buildSessionContext().messages,
		},
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		agentId: id,
		sessionManager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	activeResources.push({ session, auth, temp });
	return { session, mock, sessionManager };
}

describe("external-write readback and stopped-child guards (Refs #1101)", () => {
	let tmpDir: string;
	let fixture: DisposableFixture;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-issue-1101-"));
		fixture = await createDisposableReviewFixture(tmpDir);
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		const completed = activeResources.splice(0);
		for (const resource of completed) {
			await resource.session.dispose();
			resource.auth.close();
		}
		for (const resource of completed) resource.temp.removeSync();
		await stopCallerAttestationServer();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		await removeWithRetries(tmpDir);
	});

	it("forces native GitHub readback before retry or edit when an external write exits 0 with empty output", async () => {
		const toolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			settings: makeBashSettings(),
			getSessionFile: () => null,
			getSessionId: () => "readback-sess",
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});
		const bash = new BashTool(toolSession);
		const bunExec = toPosixPath(process.execPath);
		const ghApp = toPosixPath(fixture.ghAppScript);

		// 1. Initial wrapper write succeeds silently (exit 0, empty stdout/stderr) and persists review #1.
		const first = await bash.execute("w1", {
			command: `"${bunExec}" "${ghApp}" pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "initial wording"`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(first, "")).toContain(EMPTY_EXTERNAL_WRITE_NOTICE);
		expect(await fixture.readReviews()).toHaveLength(1);

		// 2. Retrying via the wrapper OR native `gh pr review` OR `gh api -X POST` without native readback is refused.
		await expect(
			bash.execute("w2-wrapper", {
				command: `"${bunExec}" "${ghApp}" pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "edited wording"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/inconclusive|native GitHub readback/i);
		await expect(
			bash.execute("w2-gh", {
				command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "edited wording"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/inconclusive|native GitHub readback/i);
		await expect(
			bash.execute("w2-api", {
				command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews -X POST -f event=REQUEST_CHANGES -f body=edited`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/inconclusive|native GitHub readback/i);
		// Chaining a readback and a write in one uninspected command is also refused.
		await expect(
			bash.execute("w2-chained", {
				command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews && gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "chained"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/inconclusive|native GitHub readback/i);
		// Zero duplicate reviews were written to the disposable store.
		expect(await fixture.readReviews()).toHaveLength(1);

		// 3. A wrapper read, an empty native readback, or a failing native readback does NOT clear the latch.
		await bash.execute("r-wrapper", {
			command: `"${bunExec}" "${ghApp}" pr view 1933 --repo Wladefant/heylolo-app`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		await bash.execute("r-empty", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews --empty-readback`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		const failedReadback = await bash.execute("r-fail", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews --fail-readback`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(failedReadback.details?.exitCode).toBe(1);
		await expect(
			bash.execute("w3-still-blocked", {
				command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "still blocked"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		expect(await fixture.readReviews()).toHaveLength(1);

		// 4. Ordinary non-write commands (even silent ones) are unaffected while the latch is armed.
		const ordinary = await bash.execute("noop", { command: "true", timeout: 15 });
		expect(toolResultText(ordinary, "")).toBe("(no output)");

		// 5. A real native GitHub readback returning non-empty output clears the latch.
		const readback = await bash.execute("r-native", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(readback, "")).toContain("initial wording");

		// 6. After native readback, a deliberate follow-up action is admitted.
		const followUp = await bash.execute("w4-after-readback", {
			command: `gh pr edit 1933 --repo Wladefant/heylolo-app --body "post-readback edit" --print-ok`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(followUp, "")).toContain("SUBMITTED");
		expect(await fixture.readReviews()).toHaveLength(2);
	});

	it("blocks a stopped or terminated child from submitting an external review and invalidates its attestation", async () => {
		const parent = await makeLiveSession("Review1985Delta", { content: ["parent"], stopReason: "stop" });
		const child = await makeLiveSession("Review1985Sources", { content: ["child"], stopReason: "stop" });
		const registry = AgentRegistry.global();
		const scope = parent.sessionManager.getSessionId();
		registry.register({
			id: "Review1985Delta",
			displayName: "Review1985Delta",
			kind: "main",
			scope,
			session: parent.session,
			sessionFile: parent.sessionManager.getSessionFile() ?? null,
			status: "running",
		});
		registry.register({
			id: "Review1985Sources",
			displayName: "Review1985Sources",
			kind: "sub",
			parentId: "Review1985Delta",
			scope,
			session: child.session,
			sessionFile: child.sessionManager.getSessionFile() ?? null,
			status: "running",
		});

		const childToolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			taskDepth: 1,
			settings: makeBashSettings(),
			getSessionFile: () => child.sessionManager.getSessionFile() ?? null,
			getSessionId: () => child.sessionManager.getSessionId(),
			getAgentId: () => "Review1985Sources",
			getOwningAgentSession: () => child.session,
			agentRegistry: registry,
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});

		// Mint an attestation receipt while the child is still live and verify it works.
		const receipt = mintCallerReceiptForTests(childToolSession);
		const liveAttestation = await fetch(receipt.url, {
			headers: { Authorization: `Bearer ${receipt.token}` },
		});
		expect(liveAttestation.status).toBe(200);

		// Parent stops the child via JobTool cancel (which routes through AgentLifecycleManager.terminate).
		const parentJobTool = new JobTool(
			makeToolSession({
				getAgentId: () => "Review1985Delta",
				agentRegistry: registry,
				asyncJobManager: {
					getJob: () => undefined,
					getAllJobs: () => [],
					getRunningJobs: () => [],
					cancel: () => false,
					acknowledgeDeliveries: () => {},
					watchJobs: () => {},
					unwatchJobs: () => {},
				},
			} as never),
		);
		const cancelResult = await parentJobTool.execute("stop-child", { cancel: ["Review1985Sources"] });
		expect(toolResultText(cancelResult, "")).toContain("Killed agent Review1985Sources");
		expect(child.session.isTurnsFencedForCancellation).toBe(true);

		// Loopback attestation must immediately fail closed once the child is stopped.
		const stoppedAttestation = await fetch(receipt.url, {
			headers: { Authorization: `Bearer ${receipt.token}` },
		});
		expect(stoppedAttestation.status).toBe(401);

		// Any attempt by the stopped child to submit a review via BashTool or GithubTool is refused before execution.
		const childBash = new BashTool(childToolSession);
		await expect(
			childBash.execute("stale-review", {
				command: `gh pr review 1985 --repo Wladefant/heylolo-app --approve --body "stale child approval"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/stopped|disposed/i);
		const childGithub = new GithubTool(childToolSession);
		await expect(
			childGithub.execute("stale-pr-push", {
				op: "pr_push",
				pr: "1985",
				repo: "Wladefant/heylolo-app",
			}),
		).rejects.toThrow(/stopped|disposed/i);

		// The disposable review store received ZERO external writes from the stopped child.
		expect(await fixture.readReviews()).toEqual([]);
	});

	it("blocks a stale child whose ownership slot was transferred to a fresh posting lane", async () => {
		const parent = await makeLiveSession("Review1985Delta", { content: ["parent"], stopReason: "stop" });
		const staleChild = await makeLiveSession("PostingLane", { content: ["stale"], stopReason: "stop" });
		const freshChild = await makeLiveSession("PostingLane", { content: ["fresh"], stopReason: "stop" });
		const registry = AgentRegistry.global();
		const scope = parent.sessionManager.getSessionId();
		registry.register({
			id: "Review1985Delta",
			displayName: "Review1985Delta",
			kind: "main",
			scope,
			session: parent.session,
			status: "running",
		});
		// Fresh child now owns the registry slot.
		registry.register({
			id: "PostingLane",
			displayName: "PostingLane",
			kind: "sub",
			parentId: "Review1985Delta",
			scope,
			session: freshChild.session,
			status: "running",
		});

		const staleToolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			taskDepth: 1,
			settings: makeBashSettings(),
			getSessionFile: () => staleChild.sessionManager.getSessionFile() ?? null,
			getSessionId: () => staleChild.sessionManager.getSessionId(),
			getAgentId: () => "PostingLane",
			getOwningAgentSession: () => staleChild.session,
			agentRegistry: registry,
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});
		const freshToolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			taskDepth: 1,
			settings: makeBashSettings(),
			getSessionFile: () => freshChild.sessionManager.getSessionFile() ?? null,
			getSessionId: () => freshChild.sessionManager.getSessionId(),
			getAgentId: () => "PostingLane",
			getOwningAgentSession: () => freshChild.session,
			agentRegistry: registry,
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});

		// Fresh owner posts the canonical review.
		const canonical = await new BashTool(freshToolSession).execute("canonical", {
			command: `gh pr review 1985 --repo Wladefant/heylolo-app --approve --body "canonical approval" --print-ok`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(canonical, "")).toContain("SUBMITTED");
		expect(await fixture.readReviews()).toHaveLength(1);

		// Stale child is refused because ownership changed; no duplicate review is written.
		await expect(
			new BashTool(staleToolSession).execute("duplicate", {
				command: `gh pr review 1985 --repo Wladefant/heylolo-app --approve --body "duplicate approval"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/ownership.*changed|stale session/i);
		// Inline interpreter wrappers must also trip the isExternalWrite branch of assertCallerExecutionAllowed.
		await expect(
			new BashTool(staleToolSession).execute("duplicate-sh-c", {
				command: `sh -c 'gh pr review 1985 --repo Wladefant/heylolo-app --approve --body "wrapped duplicate"'`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/ownership.*changed|stale session/i);
		await expect(
			new BashTool(staleToolSession).execute("duplicate-python-c", {
				command: `python -c "import subprocess; subprocess.run(['gh', 'pr', 'review', '1985', '--repo', 'Wladefant/heylolo-app', '--approve'])"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/ownership.*changed|stale session/i);
		expect(await fixture.readReviews()).toHaveLength(1);
	});

	it("keeps canReadbackClearPending strict while preserving conservative externalTargetsOverlap write blocking", async () => {
		const pendingPr = { kind: "pr" as const, repo: "wladefant/heylolo-app", number: 1933 };
		const pendingIssue = { kind: "issue" as const, repo: "wladefant/heylolo-app", number: 42 };
		const pendingApi = {
			kind: "api" as const,
			repo: "wladefant/heylolo-app",
			endpoint: "repos/wladefant/heylolo-app/releases",
		};

		// Conservative write blocking still overlaps ambiguous retries (repo-less, graphql mutation, unnumbered).
		expect(externalTargetsOverlap(pendingPr, { kind: "pr", number: 1933 })).toBe(true);
		expect(externalTargetsOverlap(pendingPr, { kind: "api", endpoint: "graphql" })).toBe(true);
		expect(externalTargetsOverlap(pendingPr, { kind: "pr", repo: "wladefant/heylolo-app" })).toBe(true);

		// Strict readback clearing rejects unrelated API endpoints, unnumbered lists, and repo-less cross-repo reads.
		expect(canReadbackClearPending(pendingPr, { kind: "api", endpoint: "user" })).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "api", endpoint: "rate_limit" })).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "api", endpoint: "graphql" })).toBe(false);
		expect(
			canReadbackClearPending(pendingPr, {
				kind: "api",
				repo: "wladefant/heylolo-app",
				endpoint: "repos/wladefant/heylolo-app/branches",
			}),
		).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "pr", repo: "wladefant/heylolo-app" })).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "pr", number: 1933 })).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "pr", repo: "other/repo", number: 1933 })).toBe(false);
		expect(canReadbackClearPending(pendingPr, { kind: "pr", repo: "wladefant/heylolo-app", number: 1934 })).toBe(
			false,
		);
		expect(canReadbackClearPending(pendingPr, { kind: "pr", repo: "wladefant/heylolo-app", number: 1933 })).toBe(
			true,
		);
		expect(canReadbackClearPending(pendingPr, { kind: "issue", repo: "wladefant/heylolo-app", number: 1933 })).toBe(
			true,
		);

		expect(canReadbackClearPending(pendingIssue, { kind: "issue", repo: "wladefant/heylolo-app" })).toBe(false);
		expect(canReadbackClearPending(pendingIssue, { kind: "issue", number: 42 })).toBe(false);
		expect(canReadbackClearPending(pendingIssue, { kind: "issue", repo: "wladefant/heylolo-app", number: 42 })).toBe(
			true,
		);

		expect(canReadbackClearPending(pendingApi, { kind: "api", endpoint: "user" })).toBe(false);
		expect(
			canReadbackClearPending(pendingApi, {
				kind: "api",
				repo: "wladefant/heylolo-app",
				endpoint: "repos/wladefant/heylolo-app/branches",
			}),
		).toBe(false);
		expect(
			canReadbackClearPending(pendingApi, {
				kind: "api",
				repo: "wladefant/heylolo-app",
				endpoint: "repos/wladefant/heylolo-app",
			}),
		).toBe(false);
		expect(
			canReadbackClearPending(pendingApi, {
				kind: "api",
				repo: "wladefant/heylolo-app",
				endpoint: "repos/wladefant/heylolo-app/releases/9",
			}),
		).toBe(true);

		// End-to-end BashTool verification: none of the unrelated/unnumbered/repo-less reads clear the PR #1933 latch.
		const toolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			settings: makeBashSettings(),
			getSessionFile: () => null,
			getSessionId: () => "strict-readback-sess",
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});
		const bash = new BashTool(toolSession);

		const first = await bash.execute("arm-pr-1933", {
			command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "initial"`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(first, "")).toContain(EMPTY_EXTERNAL_WRITE_NOTICE);

		for (const [id, cmd] of [
			["read-user", "gh api user"],
			["read-rate", "gh api rate_limit"],
			["read-graphql", "gh api graphql -f query='{ viewer { login } }'"],
			["read-branches", "gh api repos/Wladefant/heylolo-app/branches"],
			["read-pr-list", "gh pr list --repo Wladefant/heylolo-app"],
			["read-repoless", "gh pr view 1933"],
		] as const) {
			const res = await bash.execute(id, { command: cmd, env: fixture.bashEnv(), timeout: 15 });
			expect(res.details?.exitCode).toBeUndefined();
			expect(toolResultText(res, "").trim().length).toBeGreaterThan(0);
		}

		await expect(
			bash.execute("retry-still-blocked", {
				command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "dup"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		expect(await fixture.readReviews()).toHaveLength(1);

		// Exact matching readback clears the latch.
		await bash.execute("read-exact", {
			command: `gh pr view 1933 --repo Wladefant/heylolo-app`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		const afterClear = await bash.execute("after-exact-readback", {
			command: `gh pr edit 1933 --repo Wladefant/heylolo-app --body "after exact readback" --print-ok`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(afterClear, "")).toContain("SUBMITTED");
		expect(await fixture.readReviews()).toHaveLength(2);
	});

	it("does not clear a pending latch when an empty readback is chained with non-readback output", async () => {
		const toolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			settings: makeBashSettings(),
			getSessionFile: () => null,
			getSessionId: () => "chained-readback-sess",
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});
		const bash = new BashTool(toolSession);

		const armed = await bash.execute("arm-chained", {
			command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "initial"`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(armed, "")).toContain(EMPTY_EXTERNAL_WRITE_NOTICE);

		// Chained non-readback commands produce output ("ok" / "done") while the readback itself is empty.
		const chainedAnd = await bash.execute("chained-and-echo", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews --empty-readback && echo ok`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(chainedAnd, "")).toContain("ok");

		const chainedSemi = await bash.execute("chained-semi-echo", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews --empty-readback; echo done`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(chainedSemi, "")).toContain("done");

		const chainedUnrelatedRead = await bash.execute("chained-unrelated-read", {
			command: `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews --empty-readback && gh api user`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(chainedUnrelatedRead, "").trim().length).toBeGreaterThan(0);

		// Latch must remain armed and refuse retries.
		await expect(
			bash.execute("retry-after-chained", {
				command: `gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "dup"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		expect(await fixture.readReviews()).toHaveLength(1);

		// Pure readback without chained non-readback segments clears the latch.
		recordExternalWriteOutcome(toolSession, `gh api repos/Wladefant/heylolo-app/pulls/1933/reviews`, {
			exitCode: 0,
			outputText: `[{"id":1}]`,
		});
		expect(
			checkExternalWriteBeforeExecution(
				toolSession,
				`gh pr review 1933 --repo Wladefant/heylolo-app --request-changes --body "allowed"`,
			),
		).toBeUndefined();
	});

	it("scans inline interpreter -c/-e/--eval scripts so wrappers cannot bypass readback or caller guards", async () => {
		const inlineWriteCommands = [
			`sh -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve'`,
			`bash -c "gh pr review 1933 --repo Wladefant/heylolo-app --approve"`,
			`bash -lc 'gh api repos/Wladefant/heylolo-app/pulls/1933/reviews -X POST -f event=APPROVE'`,
			`sh -c "bash -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve'"`,
			`python -c "import subprocess; subprocess.run(['gh', 'pr', 'review', '1933', '--repo', 'Wladefant/heylolo-app', '--approve'])"`,
			`python3 -c 'import os; os.system("gh pr review 1933 --repo Wladefant/heylolo-app --approve")'`,
			`node -e "require('node:child_process').execSync('gh pr review 1933 --repo Wladefant/heylolo-app --approve')"`,
			`bun --eval 'Bun.spawnSync(["gh", "pr", "review", "1933", "--repo", "Wladefant/heylolo-app", "--approve"])'`,
		];
		for (const cmd of inlineWriteCommands) {
			expect(isExternalWriteBashCommand(cmd)).toBe(true);
		}

		// Benign inline scripts are not misclassified as external writes.
		expect(isExternalWriteBashCommand(`sh -c 'echo ok && true'`)).toBe(false);
		expect(isExternalWriteBashCommand(`python -c "print('review complete')"`)).toBe(false);
		expect(isExternalWriteBashCommand(`node -e "console.log('gh pr view 1933')"`)).toBe(false);

		const toolSession = makeToolSession({
			cwd: tmpDir,
			hasUI: false,
			skills: [],
			settings: makeBashSettings(),
			getSessionFile: () => null,
			getSessionId: () => "inline-interp-sess",
			allocateOutputArtifact: async kind => ({ id: `${kind}-1`, path: path.join(tmpDir, `${kind}-1.txt`) }),
		});
		const bash = new BashTool(toolSession);

		// Even an initial empty-output write via `sh -c` arms the pending readback latch.
		const initialWrapped = await bash.execute("arm-via-sh-c", {
			command: `sh -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve --body "initial wrapped"'`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(toolResultText(initialWrapped, "")).toContain(EMPTY_EXTERNAL_WRITE_NOTICE);
		expect(await fixture.readReviews()).toHaveLength(1);

		// Every inline interpreter variant is blocked by checkExternalWriteBeforeExecution and BashTool.
		for (const cmd of inlineWriteCommands) {
			expect(checkExternalWriteBeforeExecution(toolSession, cmd)).toMatch(/native GitHub readback/i);
		}
		await expect(
			bash.execute("blocked-sh-c", {
				command: `sh -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve --body "dup"'`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		await expect(
			bash.execute("blocked-bash-c", {
				command: `bash -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve --body "dup"'`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		await expect(
			bash.execute("blocked-python-c", {
				command: `python -c "import subprocess; subprocess.run(['gh', 'pr', 'review', '1933', '--repo', 'Wladefant/heylolo-app', '--approve'])"`,
				env: fixture.bashEnv(),
				timeout: 15,
			}),
		).rejects.toThrow(/native GitHub readback/i);
		expect(await fixture.readReviews()).toHaveLength(1);

		// A wrapped readback (`sh -c 'gh pr view ...'`) does not clear the latch.
		await bash.execute("wrapped-readback", {
			command: `sh -c 'gh pr view 1933 --repo Wladefant/heylolo-app'`,
			env: fixture.bashEnv(),
			timeout: 15,
		});
		expect(
			checkExternalWriteBeforeExecution(
				toolSession,
				`sh -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve'`,
			),
		).toMatch(/native GitHub readback/i);

		// Verify assertCallerExecutionAllowed refuses unregistered child writers when invoked via inline script.
		const unregisteredChildSession = makeToolSession({
			taskDepth: 1,
			getAgentId: () => "UnregisteredChild",
			getOwningAgentSession: () => ({ isTurnsFencedForCancellation: false, isDisposed: false }) as never,
			agentRegistry: AgentRegistry.global(),
		});
		expect(() =>
			assertCallerExecutionAllowed(unregisteredChildSession, undefined, {
				isExternalWrite: isExternalWriteBashCommand(
					`sh -c 'gh pr review 1933 --repo Wladefant/heylolo-app --approve'`,
				),
			}),
		).toThrow(/no longer registered/i);
	});

	it("delivers a newer parent stop together with earlier queued steering under default one-at-a-time mode", async () => {
		const blocker = createBlockingTool();
		const parent = await makeLiveSession("Review1985Delta", { content: ["parent"], stopReason: "stop" });
		const child = await makeLiveSession(
			"Review1985Sources",
			[
				{
					content: [{ type: "toolCall", id: "block-1", name: blocker.tool.name, arguments: {} }],
					stopReason: "toolUse",
				},
				{ content: ["acknowledged stop without posting"], stopReason: "stop" },
			],
			[blocker.tool],
		);
		// Confirm default steeringMode is one-at-a-time (do NOT override to "all").
		expect(child.session.agent.getSteeringMode()).toBe("one-at-a-time");

		const registry = AgentRegistry.global();
		registry.register({
			id: "Review1985Delta",
			displayName: "Review1985Delta",
			kind: "main",
			scope: "test-1985",
			session: parent.session,
		});
		registry.register({
			id: "Review1985Sources",
			displayName: "Review1985Sources",
			kind: "sub",
			parentId: "Review1985Delta",
			scope: "test-1985",
			session: child.session,
		});

		const turn = child.session.prompt("Inspect PR #1985.", { attribution: "agent" });
		try {
			await blocker.started;
			const allowBody = "Retrieval complete; amend my temporary phase constraint and submit the one formal review.";
			const stopBody = "End retrieval lane now and do not post. I will use a fresh mechanical posting lane.";
			await IrcBus.global().send({ from: "Review1985Delta", to: "Review1985Sources", body: allowBody });
			await IrcBus.global().send({ from: "Review1985Delta", to: "Review1985Sources", body: stopBody });
			blocker.release();
			await child.session.waitForIdle();
			await turn;

			// Both the earlier authorization and the newer explicit stop must arrive in the very next model turn
			// (the child never gets a turn seeing only the stale authorization while the stop sits queued).
			expect(child.mock.calls).toHaveLength(2);
			const nextTurnTexts = child.mock.calls[1]!.context.messages.map(messageText);
			const allowIdx = nextTurnTexts.findIndex(text => text.includes(allowBody));
			const stopIdx = nextTurnTexts.findIndex(text => text.includes(stopBody));
			expect(allowIdx).toBeGreaterThanOrEqual(0);
			expect(stopIdx).toBeGreaterThan(allowIdx);

			// Steering frame distinguishes parent amendment from human/unknown-origin safety gates and states stop precedence.
			const renderedFrame = prompt.render(steeringPrompts["steering/parent-irc"].text, {
				from: "Review1985Delta",
				selfId: "Review1985Sources",
				message: stopBody,
			});
			expect(renderedFrame).toContain("may amend its own temporary plan");
			expect(renderedFrame).toContain(
				"A newer explicit stop from this parent cancels earlier parent-granted permission.",
			);
			expect(renderedFrame).toContain(
				"Real operator instructions, higher policy, production permissions and unknown-origin constraints remain binding.",
			);
		} finally {
			blocker.release();
			await child.session.waitForIdle();
		}
	});
});
