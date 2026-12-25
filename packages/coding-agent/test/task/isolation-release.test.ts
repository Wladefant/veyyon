import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as executorModule from "@veyyon/coding-agent/task/executor";
import { type IsolatedRunOptions, runIsolatedSubprocess } from "@veyyon/coding-agent/task/isolation-runner";
import type { SingleResult } from "@veyyon/coding-agent/task/types";
import * as worktreeModule from "@veyyon/coding-agent/task/worktree";
import * as natives from "@veyyon/natives";
import { postmortem } from "@veyyon/utils";

const tempRoots: string[] = [];

function buildResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "Do isolated work",
		assignment: "Do isolated work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		...overrides,
	};
}

function buildRunOptions(repoRoot: string, artifactsDir: string, agentId: string): IsolatedRunOptions {
	const baseline: worktreeModule.WorktreeBaseline = {
		root: {
			repoRoot,
			headCommit: "base",
			staged: "",
			unstaged: "",
			untracked: [],
			untrackedPatch: "",
		},
		nested: [],
	};
	return {
		baseOptions: {
			cwd: repoRoot,
			agent: {
				name: "task",
				description: "Task agent",
				systemPrompt: "test",
				source: "bundled",
			},
			task: "Do isolated work",
			index: 0,
			id: agentId,
		},
		context: { repoRoot, baseline },
		preferredBackend: undefined,
		agentId,
		mergeMode: "branch",
		artifactsDir,
		buildFailureResult: err => buildResult(agentId, { exitCode: 1, error: String(err) }),
	};
}

async function pathExists(targetPath: string): Promise<boolean> {
	return await fs.stat(targetPath).then(
		() => true,
		() => false,
	);
}

describe("isolated task release postmortem guard", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { force: true, recursive: true })));
	});

	it("keeps signal-exit teardown alive until the sandbox is removed and unregisters on completion", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-release-repo-"));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-release-artifacts-"));
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-release-sandbox-"));
		tempRoots.push(repoRoot, artifactsDir, sandbox);

		const cleanupStarted = Promise.withResolvers<void>();
		const finishCleanup = Promise.withResolvers<void>();
		const originalRegister = postmortem.register.bind(postmortem);
		const unregisters: Array<{ id: string; called: boolean }> = [];
		const registerSpy = vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			const realUnregister = originalRegister(id, callback, options);
			const entry = { id, called: false };
			unregisters.push(entry);
			return () => {
				entry.called = true;
				realUnregister();
			};
		});

		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: sandbox,
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(buildResult("ReleaseAfterDeadline"));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName: "veyyon/task/ReleaseAfterDeadline",
			baseSha: "base",
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
			cleanupStarted.resolve();
			await finishCleanup.promise;
			await fs.rm(sandbox, { recursive: true, force: true });
		});

		const runPromise = runIsolatedSubprocess(buildRunOptions(repoRoot, artifactsDir, "ReleaseAfterDeadline"));
		await cleanupStarted.promise;

		const registrationCall = registerSpy.mock.calls.find(([id]) => id === "isolation-release:ReleaseAfterDeadline");
		expect(registrationCall).toBeDefined();
		expect(registrationCall?.[2]).toEqual({
			exitOnly: true,
			deadlineMs: 120_000,
			waitMessage: "Finishing isolated task cleanup",
		});

		const entry = unregisters.find(item => item.id === "isolation-release:ReleaseAfterDeadline");
		expect(entry?.called).toBe(false);
		expect(await pathExists(sandbox)).toBe(true);

		let signalCleanupSettled = false;
		const awaitedCleanup = Promise.resolve(registrationCall?.[1](postmortem.Reason.SIGHUP, true)).then(() => {
			signalCleanupSettled = true;
		});
		await Promise.resolve();
		expect(signalCleanupSettled).toBe(false);

		finishCleanup.resolve();
		await awaitedCleanup;
		const outcome = await runPromise;

		expect(signalCleanupSettled).toBe(true);
		expect(await pathExists(sandbox)).toBe(false);
		expect(entry?.called).toBe(true);
		expect(outcome.branchName).toBe("veyyon/task/ReleaseAfterDeadline");
	});

	it("guards active capture through sandbox teardown and unregisters only after both settle", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-capture-repo-"));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-capture-artifacts-"));
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-capture-sandbox-"));
		tempRoots.push(repoRoot, artifactsDir, sandbox);

		const captureStarted = Promise.withResolvers<void>();
		const finishCapture = Promise.withResolvers<void>();
		const cleanupStarted = Promise.withResolvers<void>();
		const finishCleanup = Promise.withResolvers<void>();
		const originalRegister = postmortem.register.bind(postmortem);
		let unregistered = false;
		const registerSpy = vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			const realUnregister = originalRegister(id, callback, options);
			return () => {
				if (id === "isolation-release:CaptureAndCleanup") unregistered = true;
				realUnregister();
			};
		});

		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: sandbox,
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(buildResult("CaptureAndCleanup"));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
			captureStarted.resolve();
			await finishCapture.promise;
			return {
				branchName: "veyyon/task/CaptureAndCleanup",
				baseSha: "base",
				nestedPatches: [],
			};
		});
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
			cleanupStarted.resolve();
			await finishCleanup.promise;
		});

		const runPromise = runIsolatedSubprocess(buildRunOptions(repoRoot, artifactsDir, "CaptureAndCleanup"));
		await captureStarted.promise;

		const registrationCall = registerSpy.mock.calls.find(([id]) => id === "isolation-release:CaptureAndCleanup");
		expect(registrationCall).toBeDefined();
		expect(unregistered).toBe(false);

		let holdSettled = false;
		const holdPromise = Promise.resolve(registrationCall?.[1](postmortem.Reason.SIGTERM, true)).then(() => {
			holdSettled = true;
		});

		finishCapture.resolve();
		await cleanupStarted.promise;
		await Promise.resolve();
		expect(holdSettled).toBe(false);
		expect(unregistered).toBe(false);

		finishCleanup.resolve();
		await holdPromise;
		await runPromise;

		expect(holdSettled).toBe(true);
		expect(unregistered).toBe(true);
	});

	it("protects sandbox teardown when the subprocess throws and skips registration if setup fails", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-fail-repo-"));
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-fail-artifacts-"));
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-iso-fail-sandbox-"));
		tempRoots.push(repoRoot, artifactsDir, sandbox);

		const originalRegister = postmortem.register.bind(postmortem);
		let unregisteredOnThrow = false;
		const registerSpy = vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			const realUnregister = originalRegister(id, callback, options);
			return () => {
				if (id === "isolation-release:SubprocessThrow") unregisteredOnThrow = true;
				realUnregister();
			};
		});

		const ensureSpy = vi.spyOn(worktreeModule, "ensureIsolation").mockRejectedValueOnce(new Error("mount failed"));
		const setupFailure = await runIsolatedSubprocess(buildRunOptions(repoRoot, artifactsDir, "SetupFail"));
		expect(setupFailure.exitCode).toBe(1);
		expect(registerSpy.mock.calls.some(([id]) => id === "isolation-release:SetupFail")).toBe(false);

		ensureSpy.mockResolvedValueOnce({
			mergedDir: sandbox,
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(executorModule, "runSubprocess").mockRejectedValueOnce(new Error("subprocess crashed"));
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementationOnce(async () => {
			await fs.rm(sandbox, { recursive: true, force: true });
		});

		const runFailure = await runIsolatedSubprocess(buildRunOptions(repoRoot, artifactsDir, "SubprocessThrow"));
		expect(runFailure.exitCode).toBe(1);
		expect(await pathExists(sandbox)).toBe(false);
		expect(registerSpy.mock.calls.some(([id]) => id === "isolation-release:SubprocessThrow")).toBe(true);
		expect(unregisteredOnThrow).toBe(true);
	});
});
