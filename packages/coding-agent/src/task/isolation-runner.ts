/**
 * Reusable isolation lifecycle for spawned agent execution.
 *
 * Both `TaskTool` and the eval `agent()` bridge spawn agents that can run
 * inside a copy-on-write worktree, capture their changes, and (optionally)
 * apply those changes back to the parent repo. The orchestration is identical
 * for both callers; this module hosts the shared lifecycle so eval `agent()`
 * does not need to round-trip through `TaskTool.#runSpawn`.
 *
 * Shape:
 *   1. {@link prepareIsolationContext} — resolve git root + capture baseline.
 *   2. {@link runIsolatedSubprocess}    — start worktree, run, capture
 *                                        branch/patch, tear worktree down.
 *   3. {@link mergeIsolatedChanges}     — apply captured changes back to the
 *                                        parent repo (skip when the caller
 *                                        opted out).
 *
 * Step 1 happens once per top-level call (the baseline is cloned per spawn
 * before mutation); steps 2 and 3 are per-spawn.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
import * as natives from "@veyyon/natives";
import { errorMessage, logger, postmortem, prompt } from "@veyyon/utils";
import { toolsPrompts } from "../prompts/tools/rows";
import type { ToolSession } from "../tools";
import * as git from "../utils/git";
import type { ExecutorOptions } from "./executor";
import { runSubprocess } from "./executor";
import { findLinkedWorktreeAdminDirs, withRetentionLifecycleLock, writeRetainedBackend } from "./isolation-ownership";
import type { SingleResult } from "./types";
import * as worktree from "./worktree";
import {
	applyNestedPatches,
	type CommitToBranchResult,
	captureBaseline,
	captureDeltaPatch,
	cleanupIsolation,
	cleanupTaskBranches,
	commitToBranch,
	ensureIsolation,
	getRepoRoot,
	type IsolationHandle,
	isolationModeName,
	type NestedRepoPatch,
	TASK_BRANCH_PREFIX,
	type WorktreeBaseline,
} from "./worktree";

type IsoBackendKind = natives.IsoBackendKind;

/** Which isolation outcome `isolation-summary.md` should describe. */
export type IsolationSummaryKind =
	| "captured"
	| "capture-error"
	| "nested-apply-failed"
	| "not-applied"
	| "branch-merge-failed"
	| "merge-error";

/** Context for `isolation-summary.md`; unused fields are simply absent. */
export interface IsolationSummaryContext {
	kind: IsolationSummaryKind;
	branchName?: string;
	/** Root patch path, only when it holds changes. */
	rootPatchPath?: string;
	nestedCount?: number;
	nestedPatchPaths?: readonly string[];
	error?: string;
	conflict?: string;
}

/**
 * Render one isolation outcome as the model-facing suffix appended to a task
 * result. Always starts with a blank line so it separates from the output it
 * follows.
 */
export function renderIsolationSummary(context: IsolationSummaryContext): string {
	return `\n\n${prompt.render(toolsPrompts["tools/isolation-summary"].text, { ...context })}`;
}

/**
 * Decide the fate of a half-built task branch after apply-back threw.
 *
 * Returns the branch name when it carries at least one commit past `baseSha` —
 * the caller must keep it, because the isolation worktree that also held those
 * objects is about to be torn down. Returns `undefined` after deleting a branch
 * that is absent, empty, or still pinned at the baseline, preserving the
 * original stale-branch cleanup for the cases where nothing is at stake.
 *
 * `revList.range` throws when the branch does not exist, which is the common
 * "commitToBranch failed before it created anything" path; that is treated as
 * "nothing to rescue" only after confirming the ref is absent. Other probe
 * failures preserve the branch because deleting it could lose the only reachable
 * copy of the agent's commits.
 */
async function rescueTaskBranch(repoRoot: string, branchName: string, baseSha: string): Promise<string | undefined> {
	try {
		const carriedCommits = (await git.revList.range(repoRoot, baseSha, branchName)).length;
		if (carriedCommits > 0) return branchName;
	} catch {
		try {
			if (await git.ref.exists(repoRoot, `refs/heads/${branchName}`)) return branchName;
		} catch {
			// An inconclusive recovery probe must never risk deleting the only ref.
			return branchName;
		}
	}
	await git.branch.tryDelete(repoRoot, branchName);
	return undefined;
}

/** Resolved repo + baseline used by every isolated spawn in a single call. */
export interface IsolationContext {
	repoRoot: string;
	baseline: WorktreeBaseline;
}

/**
 * Resolve the git repo root and capture the worktree baseline used to diff
 * each isolated spawn against. Throws when the cwd is not inside a git
 * repository; callers surface the error as a task-tool failure.
 */
export async function prepareIsolationContext(cwd: string): Promise<IsolationContext> {
	const repoRoot = await getRepoRoot(cwd);
	const baseline = await captureBaseline(repoRoot);
	return { repoRoot, baseline };
}

/** Build a commit-message callback for branch/nested commits; `undefined` ⇒ fall back to generic message. */
export type BuildCommitMessage = () => undefined | ((diff: string) => Promise<string | null>);

/**
 * Construct the commit-message factory used by isolation branch commits and
 * nested-repo patch commits. Returns a closure that, each time it's called,
 * either yields an AI-backed `(diff) => Promise<string|null>` callback (when
 * `task.isolation.commits === "ai"` and a model registry is available) or
 * `undefined` so the caller falls back to a generic commit message.
 *
 * Centralized so `TaskTool` and the eval `agent()` bridge share one wiring;
 * a drift here previously meant the two callers built subtly different
 * generators for the same setting.
 */
export function makeIsolationCommitMessage(session: ToolSession): BuildCommitMessage {
	return () => {
		const style = session.settings.get("agent.isolation.commits");
		if (style !== "ai" || !session.modelRegistry) return undefined;
		const registry = session.modelRegistry;
		const settings = session.settings;
		const sessionId = session.getSessionId?.() ?? undefined;
		// The generator, its model helper and the commit prompt table load on the first AI commit: a
		// session that registers the task tool and never commits an isolated agent's changes with a
		// model-written message never evaluates them.
		return async (diff: string) => {
			const { generateCommitMessage } = await import("../utils/commit-message-generator");
			return generateCommitMessage(
				diff,
				registry,
				settings,
				() => text => session.obfuscateProviderText?.(text) ?? text,
				sessionId,
			);
		};
	};
}

export interface IsolatedRunOptions {
	/**
	 * Base run options handed to the agent subprocess. This helper sets
	 * `worktree`, clears `preloadedExtensionPaths` / `preloadedCustomToolPaths`
	 * (isolated runs re-discover inside the worktree), and forwards everything
	 * else unchanged.
	 */
	baseOptions: ExecutorOptions;
	/** Context returned by {@link prepareIsolationContext}. Baseline is cloned per spawn. */
	context: IsolationContext;
	/** PAL backend hint from `parseIsolationMode(...)` (undefined ⇒ resolver picks). */
	preferredBackend: IsoBackendKind | undefined;
	/** Stable id used as the isolation worktree namespace and as the branch suffix. */
	agentId: string;
	/** Merge mode driving how changes are captured ("branch" commits, "patch" diffs). */
	mergeMode: "patch" | "branch";
	/** Output dir for `${agentId}.patch` artifacts (patch mode and branch-mode commit failures). */
	artifactsDir: string;
	/** Human description carried onto the branch commit (branch mode). */
	description?: string;
	/** Build a commit-message callback (`task.isolation.commits === "ai"`). */
	buildCommitMessage?: BuildCommitMessage;
	/**
	 * Construct a `SingleResult` when isolation setup throws — the caller has
	 * the full metadata (index, agent, assignment, modelOverride) needed to
	 * build a result shape consistent with their non-isolated path.
	 */
	buildFailureResult: (err: unknown) => SingleResult;
}

/**
 * Persist each captured nested patch to `artifactsDir` so later recovery can find it.
 *
 * Each destination is reserved exclusively with `fs.open(..., 'wx')` before writing.
 * Tracking occurs only after exclusive create succeeds, ensuring pre-existing files
 * (and collision data on EEXIST) are preserved rather than overwritten or mistakenly
 * unlinked. On mid-write failure (e.g. ENOSPC), the owned handle is closed and only
 * newly-created files are unlinked best-effort.
 */
export async function persistNestedPatches(
	artifactsDir: string,
	agentId: string,
	nestedPatches: readonly NestedRepoPatch[],
): Promise<string[]> {
	const created: string[] = [];
	try {
		for (const [index, nestedPatch] of nestedPatches.entries()) {
			const destination = path.join(
				artifactsDir,
				`${agentId}.nested-${index}-${nestedPatch.relativePath.replace(/[^a-zA-Z0-9._-]/g, "_") || "root"}.patch`,
			);
			// Reserve the destination exclusively: 'wx' fails with EEXIST if destination
			// already exists, preserving pre-existing collision data without tracking.
			const handle = await fs.open(destination, "wx");
			created.push(destination);
			try {
				await handle.writeFile(nestedPatch.patch, "utf8");
			} finally {
				await handle.close();
			}
		}
	} catch (error) {
		// Clean up only owned newly-created files; pre-existing files that caused EEXIST
		// were never added to `created` and remain untouched.
		await Promise.all(created.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
		throw error;
	}
	return created;
}

export interface IsolationPatchArtifacts {
	patchPath: string;
	hasRootChanges: boolean;
	nestedPatches: NestedRepoPatch[];
	nestedPatchPaths: string[];
}

/** Capture the isolation delta and write root and nested patches to disk before teardown. */
async function writeIsolationPatch(
	isolationDir: string,
	baseline: WorktreeBaseline,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchArtifacts> {
	const delta = await captureDeltaPatch(isolationDir, baseline);
	const patchPath = path.join(artifactsDir, `${agentId}.patch`);
	await Bun.write(patchPath, delta.rootPatch);
	const nestedPatchPaths = await persistNestedPatches(artifactsDir, agentId, delta.nestedPatches);
	return {
		patchPath,
		hasRootChanges: delta.rootPatch.trim().length > 0,
		nestedPatches: delta.nestedPatches,
		nestedPatchPaths,
	};
}

/**
 * Move a retained isolation workspace out of its deterministic
 * (`repoRoot` + agent id) slot into a globally unique sibling, so a later
 * isolated run with the same id cannot be blocked by the retained slot:
 * `ensureIsolation` claims the deterministic base dir atomically and refuses
 * replacement if it already exists. The `m` mount moves along, and retained
 * sibling names remain recognizable so `veyyon worktree clear` still
 * classifies and reclaims them once metadata permits. Mounting backends
 * record a sidecar so cleanup unmounts before recursive removal instead of
 * traversing — and failing on — the live mount.
 */
export interface RetainedWorkspace {
	/** Workspace path to report (unique sibling on success, original dir when the move fails). */
	dir: string;
	/**
	 * False when cleanup metadata is missing that `clear` would need: the
	 * move failed, or a mounting backend's sidecar could not be written
	 * (plausible under the same disk pressure that forced retention). The
	 * error must then say the mount needs a manual unmount instead of
	 * advertising plain `worktree clear`.
	 */
	sidecarOk: boolean;
}

/**
 * A copy backend such as Rcopy materialises a linked git worktree, whose registration in the
 * source repository records the path it was created at. After the slot moves, re-point that
 * registration, or the deterministic slot path stays "registered but missing" and the next
 * isolated run with the same id fails. Callers invoke this only for a registration verified,
 * before the move, to belong to this checkout. Best effort: a workspace without a `.git` file
 * is not a linked worktree, and a failed repair is logged because the retained copy is intact.
 */
async function relinkMovedWorktree(mergedDir: string): Promise<void> {
	try {
		if (!(await fs.stat(path.join(mergedDir, ".git"))).isFile()) return;
	} catch {
		return;
	}
	try {
		await git.worktree.repair(mergedDir, mergedDir);
	} catch (err) {
		logger.warn("could not re-link the retained isolation worktree", { mergedDir, error: errorMessage(err) });
	}
}

export async function retainIsolationWorkspace(
	isolationDir: string,
	backend?: natives.IsoBackendKind,
): Promise<RetainedWorkspace> {
	const baseDir = path.dirname(isolationDir);
	let retainedBase = baseDir;
	const needsSidecar = backend !== undefined;
	// Projfs owns process-local handles keyed by the original root. Moving that
	// live root would detach it from the only process that can stop it.
	if (backend !== natives.IsoBackendKind.Projfs) {
		retainedBase = `${baseDir}.retained-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(16)}`;
	}

	return await withRetentionLifecycleLock(baseDir, retainedBase, async () => {
		// Decide ownership BEFORE the move, while the checkout still sits at the path its registration
		// names. A copy backend can inherit a source worktree's `.git` pointer whose registration
		// names the source: repairing that would re-point the live source registration at this copy.
		const ownsRegistration = (await findLinkedWorktreeAdminDirs(baseDir).catch(() => [])).some(
			registration => registration.backlink === path.resolve(isolationDir, ".git"),
		);
		if (backend !== natives.IsoBackendKind.Projfs) {
			// Retry transient Windows AV/indexer locks before conceding the slot.
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await fs.rename(baseDir, retainedBase);
					break;
				} catch {
					if (attempt === 2) {
						retainedBase = baseDir;
						break;
					}
					await setTimeout(25);
				}
			}
		}
		if (retainedBase !== baseDir && ownsRegistration) {
			await relinkMovedWorktree(path.join(retainedBase, path.basename(isolationDir)));
		}
		if (needsSidecar && backend !== undefined) {
			try {
				await writeRetainedBackend(retainedBase, backend);
			} catch {
				return { dir: path.join(retainedBase, path.basename(isolationDir)), sidecarOk: false };
			}
		}
		return { dir: path.join(retainedBase, path.basename(isolationDir)), sidecarOk: true };
	});
}

/** Context for `isolation-error.md`: the `result.error` text for a run whose changes could not be captured or landed. */
type IsolationErrorContext = {
	kind: "merge-failed" | "patch-capture-failed" | "nested-capture-failed";
	message: string;
	captureError?: string;
	rescueBranch?: string;
	/** Set when the workspace was kept because its changes could not be written out. */
	retainedDir?: string;
	/**
	 * Set when the retained mount's unmount metadata is missing: cleanup
	 * cannot unmount before removal, so the message must direct a manual
	 * unmount instead of advertising plain `worktree clear`.
	 */
	sidecarMissing?: boolean;
};

function renderIsolationError(context: IsolationErrorContext): string {
	return prompt.render(toolsPrompts["tools/isolation-error"].text, context);
}

const ISOLATION_TEARDOWN_DEADLINE_MS = 120_000;

/**
 * Keep signal-driven process exit alive while an isolated task finishes
 * capturing its output and tearing down its sandbox, unregistering as soon as
 * normal teardown settles.
 */
async function runWithExitTeardown<T>(agentId: string, work: () => Promise<T>): Promise<T> {
	const { promise: settled, resolve: markSettled } = Promise.withResolvers<void>();
	// Session teardown has only a short grace period. Once the subprocess has
	// stopped, let a signal exit wait for the final capture and backend stop
	// rather than abandoning a large sandbox or its results.
	const unregister = postmortem.register(`isolation-release:${agentId}`, () => settled, {
		exitOnly: true,
		deadlineMs: ISOLATION_TEARDOWN_DEADLINE_MS,
		waitMessage: "Finishing isolated task cleanup",
	});
	try {
		return await work();
	} finally {
		unregister();
		markSettled();
	}
}

/**
 * Run a spawned agent inside an isolation worktree and capture its changes.
 *
 * Branch mode: on success, commits the diff onto `veyyon/task/${agentId}` and
 * returns `branchName` + `nestedPatches`. On commit failure the still-live
 * isolation diff is written to `${artifactsDir}/${agentId}.patch`, the task
 * branch is kept when it already carries commits (deleted otherwise), and
 * `result.error` carries the merge-failure message plus recovery hint.
 *
 * Patch mode: on success, writes `${artifactsDir}/${agentId}.patch` and
 * returns `patchPath` + `nestedPatches`.
 *
 * Failure paths preserve the underlying `SingleResult` whenever possible so
 * the caller can still surface the spawned agent's output; only isolation setup
 * itself routes through {@link IsolatedRunOptions.buildFailureResult}.
 *
 * The isolation handle is always torn down in `finally`.
 */
export async function runIsolatedSubprocess(opts: IsolatedRunOptions): Promise<SingleResult> {
	let handle: IsolationHandle | undefined;
	let retainWorkspace = false;
	let taskBaseline: WorktreeBaseline;
	let result: SingleResult;
	try {
		taskBaseline = structuredClone(opts.context.baseline);
		handle = await ensureIsolation(opts.context.repoRoot, opts.agentId, opts.preferredBackend);
		const isolationDir = handle.mergedDir;
		// An explicit mode the host cannot honour runs on the next backend and
		// says so; `auto` (preferredBackend undefined) asked the resolver to pick,
		// so its choice is not a fallback.
		const isolationFallback =
			opts.preferredBackend !== undefined && handle.fellBack
				? {
						requested: isolationModeName(opts.preferredBackend),
						actual: isolationModeName(handle.backend),
						reason: handle.fallbackReason ?? "the requested backend is unavailable on this host",
					}
				: undefined;
		if (isolationFallback) {
			logger.warn("Isolation mode fell back to another backend", {
				agentId: opts.agentId,
				...isolationFallback,
			});
		}
		const subprocessResult = await runSubprocess({
			...opts.baseOptions,
			worktree: isolationDir,
			preloadedExtensionPaths: undefined,
			preloadedNamedExtensionPaths: undefined,
			preloadedCustomToolPaths: undefined,
		});
		result = isolationFallback ? { ...subprocessResult, isolationFallback } : subprocessResult;
	} catch (err) {
		if (handle) {
			const activeHandle = handle;
			await runWithExitTeardown(opts.agentId, () => cleanupIsolation(activeHandle));
		}
		return { ...opts.buildFailureResult(err), isolated: true };
	}

	const activeHandle = handle;
	const isolationDir = activeHandle.mergedDir;
	return await runWithExitTeardown(opts.agentId, async () => {
		try {
			if (opts.mergeMode === "branch" && result.exitCode === 0) {
				let commitResult: CommitToBranchResult | null = null;
				try {
					commitResult = await commitToBranch(
						isolationDir,
						taskBaseline,
						opts.agentId,
						opts.description,
						opts.buildCommitMessage?.(),
					);
				} catch (mergeErr) {
					const baseSha = taskBaseline.root.headCommit;
					const branchName = `${TASK_BRANCH_PREFIX}${opts.agentId}`;
					const rescueBranch = await rescueTaskBranch(opts.context.repoRoot, branchName, baseSha);
					const msg = errorMessage(mergeErr);
					try {
						const patchResult = await writeIsolationPatch(
							isolationDir,
							taskBaseline,
							opts.artifactsDir,
							opts.agentId,
						);
						return {
							...result,
							...patchResult,
							error: renderIsolationError({
								kind: "merge-failed",
								message: msg,
								rescueBranch,
							}),
							isolated: true,
						};
					} catch (patchErr) {
						retainWorkspace = true;
						const patchMsg = errorMessage(patchErr);
						const retained = await retainIsolationWorkspace(isolationDir, activeHandle.backend);
						return {
							...result,
							error: renderIsolationError({
								kind: "merge-failed",
								message: msg,
								captureError: patchMsg,
								rescueBranch,
								retainedDir: retained.dir,
								sidecarMissing: !retained.sidecarOk,
							}),
							isolated: true,
						};
					}
				}
				try {
					const nestedPatchPaths = await persistNestedPatches(
						opts.artifactsDir,
						opts.agentId,
						commitResult?.nestedPatches ?? [],
					);
					return {
						...result,
						branchName: commitResult?.branchName,
						branchBaseSha: commitResult?.baseSha,
						nestedPatches: commitResult?.nestedPatches,
						nestedPatchPaths,
						isolated: true,
					};
				} catch (persistErr) {
					retainWorkspace = true;
					const persistMsg = errorMessage(persistErr);
					const retained = await retainIsolationWorkspace(isolationDir, activeHandle.backend);
					return {
						...result,
						branchName: commitResult?.branchName,
						branchBaseSha: commitResult?.baseSha,
						nestedPatches: commitResult?.nestedPatches,
						error: renderIsolationError({
							kind: "nested-capture-failed",
							message: persistMsg,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
						isolated: true,
					};
				}
			}
			if (result.exitCode === 0) {
				try {
					const patchResult = await writeIsolationPatch(
						isolationDir,
						taskBaseline,
						opts.artifactsDir,
						opts.agentId,
					);
					return {
						...result,
						...patchResult,
						isolated: true,
					};
				} catch (patchErr) {
					retainWorkspace = true;
					const msg = errorMessage(patchErr);
					const retained = await retainIsolationWorkspace(isolationDir, activeHandle.backend);
					return {
						...result,
						error: renderIsolationError({
							kind: "patch-capture-failed",
							message: msg,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
						isolated: true,
					};
				}
			}
			return { ...result, isolated: true };
		} catch (err) {
			return { ...opts.buildFailureResult(err), isolated: true };
		} finally {
			if (!retainWorkspace) {
				await cleanupIsolation(activeHandle);
			}
		}
	});
}

export interface IsolationMergeOptions {
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
}

export interface IsolationMergeOutcome {
	/** Trailing summary appended to the spawned agent's result text. May be empty. */
	summary: string;
	/**
	 * Tri-state apply outcome:
	 * - `true`  — merge ran (or had nothing to apply) and left the repo clean.
	 * - `false` — merge attempted and failed; artifacts are preserved.
	 * - `null`  — caller skipped the merge phase entirely (e.g. `apply=false`).
	 */
	changesApplied: boolean | null;
	/**
	 * One plain line stating why the merge did not land, present exactly when
	 * `changesApplied === false`. A caller copies it onto `SingleResult.error`
	 * so `classifyAgentOutcome` reports `merge-failed` instead of reading a
	 * green completion whose work is not in the tree.
	 */
	failure?: string;
	hadAnyChanges: boolean;
	/** True iff the root branch actually merged — gates nested-repo patch application. */
	mergedBranchForNestedPatches: boolean;
}

/**
 * Apply changes captured by {@link runIsolatedSubprocess} back to the parent
 * repo: patch apply (patch mode) or cherry-pick + cleanup (branch mode).
 *
 * The caller decides whether to run this at all — eval `agent()` with
 * `apply=False` skips this step and surfaces the patch artifact / branch name
 * instead.
 *
 * When the run recorded an `isolationFallback`, the summary opens with a
 * notification naming the requested and actual backends, so the reader learns
 * the explicit mode was not honoured without reading a log.
 */
export async function mergeIsolatedChanges(opts: IsolationMergeOptions): Promise<IsolationMergeOutcome> {
	const outcome = await mergeRootChanges(opts);
	const fallback = opts.result.isolationFallback;
	if (!fallback) return outcome;
	return {
		...outcome,
		summary: `\n\n<system-notification>Isolation fell back from ${fallback.requested} to ${fallback.actual}: ${fallback.reason}</system-notification>${outcome.summary}`,
	};
}

function patchArtifactsList(result: SingleResult): string {
	const files = [
		result.patchPath ? `- ${result.patchPath}` : null,
		...(result.nestedPatchPaths ?? []).map(p => `- ${p}`),
	].filter(Boolean);
	return files.length > 0 ? `\n\nPatch artifacts:\n${files.join("\n")}` : "";
}
function nestedPreservedList(paths?: readonly string[]): string {
	return paths?.length ? `\nCaptured nested patches preserved at:\n${paths.map(p => `- ${p}`).join("\n")}` : "";
}

async function mergeRootChanges(opts: IsolationMergeOptions): Promise<IsolationMergeOutcome> {
	const { result, repoRoot, mergeMode } = opts;
	try {
		if (mergeMode === "branch") {
			if (!result.branchName && result.exitCode === 0 && !result.aborted && result.error) {
				return {
					summary: `\n\n<system-notification>Branch merge failed while capturing the task branch: ${result.error}\nTask outputs are preserved but changes were not applied.${patchArtifactsList(result)}</system-notification>`,
					changesApplied: false,
					failure: `Merge failed: ${result.error}`,
					hadAnyChanges: false,
					mergedBranchForNestedPatches: false,
				};
			}
			const canApplyNestedOnly =
				!result.branchName && result.exitCode === 0 && !result.aborted && (result.nestedPatches?.length ?? 0) > 0;
			if (!result.branchName || result.exitCode !== 0 || result.aborted) {
				const nestedList = nestedPreservedList(result.nestedPatchPaths);
				return {
					summary: canApplyNestedOnly
						? `\n\nNo root changes to apply; nested repository patches captured.${nestedList}`
						: "\n\nNo changes to apply.",
					changesApplied: true,
					hadAnyChanges: canApplyNestedOnly,
					mergedBranchForNestedPatches: canApplyNestedOnly,
				};
			}
			const mergeResult = await worktree.mergeTaskBranches(repoRoot, [
				{
					branchName: result.branchName,
					taskId: result.id,
					description: result.description,
					baseSha: result.branchBaseSha,
				},
			]);
			const mergedBranchForNestedPatches = mergeResult.merged.includes(result.branchName);
			const changesApplied = mergeResult.failed.length === 0;
			const hadAnyChanges = changesApplied && mergeResult.merged.length > 0;

			let summary: string;
			let failure: string | undefined;
			if (changesApplied) {
				summary = hadAnyChanges ? `\n\nMerged branch: ${result.branchName}` : "\n\nNo changes to apply.";
			} else {
				summary = renderIsolationSummary({
					kind: "branch-merge-failed",
					branchName: result.branchName,
					conflict: mergeResult.conflict,
					nestedPatchPaths: result.nestedPatchPaths,
				});
				failure = `Merge failed: branch ${result.branchName} did not merge${mergeResult.conflict ? ` (${mergeResult.conflict})` : ""}; the branch remains for manual resolution`;
			}
			if (mergeResult.stashConflict) {
				summary += `\n\n<system-notification>${mergeResult.stashConflict}</system-notification>`;
			}

			// Clean up the merged branch (keep failed ones for manual resolution)
			if (changesApplied) {
				await cleanupTaskBranches(repoRoot, [result.branchName]);
			}
			return { summary, changesApplied, failure, hadAnyChanges, mergedBranchForNestedPatches };
		}

		// Patch mode: apply the patch from a successful run. A failed or
		// aborted run has nothing to apply and must not block the result.
		let changesApplied: boolean;
		let hadAnyChanges: boolean;
		const succeeded = result.exitCode === 0 && !result.error && !result.aborted;
		if (!succeeded) {
			changesApplied = true;
			hadAnyChanges = false;
		} else if (!result.patchPath) {
			changesApplied = false;
			hadAnyChanges = false;
		} else {
			const patchText = await Bun.file(result.patchPath).text();
			if (!patchText.trim()) {
				changesApplied = true;
				hadAnyChanges = false;
			} else {
				const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
				// Idempotence: declare a no-op only when the reverse patch applies AND
				// the forward patch does not. `--reverse --check` alone can theoretically
				// succeed if the file happens to carry the postimage at another location
				// via git-apply's fuzz factor; requiring the forward check to fail
				// removes that ambiguity while still catching true already-applied
				// runs. Reads only — neither call touches the worktree, unlike
				// `--3way --check`, which exits 0 even when the real apply would
				// leave conflict markers and unmerged index entries.
				const [alreadyApplied, forwardApplies] = await Promise.all([
					git.patch.canApplyText(repoRoot, normalized, { reverse: true }),
					git.patch.canApplyText(repoRoot, normalized),
				]);
				hadAnyChanges = false;
				if (alreadyApplied && !forwardApplies) {
					changesApplied = true;
				} else if (forwardApplies) {
					changesApplied = true;
					try {
						await git.patch.applyText(repoRoot, normalized);
						hadAnyChanges = true;
					} catch {
						changesApplied = false;
					}
				} else {
					changesApplied = false;
				}
			}
		}

		let summary: string;
		let failure: string | undefined;
		if (changesApplied) {
			summary = hadAnyChanges ? "\n\nApplied patches: yes" : "\n\nNo changes to apply.";
		} else {
			summary = renderIsolationSummary({
				kind: "not-applied",
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			});
			failure = result.patchPath
				? `Merge failed: the patch did not apply to the parent tree; it is preserved at ${result.patchPath}`
				: "Merge failed: the run produced no patch artifact to apply";
		}
		return { summary, changesApplied, failure, hadAnyChanges, mergedBranchForNestedPatches: false };
	} catch (mergeErr) {
		const msg = errorMessage(mergeErr);
		return {
			summary: renderIsolationSummary({
				kind: "merge-error",
				error: msg,
				branchName: result.branchName,
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			}),
			changesApplied: false,
			failure: `Merge failed: ${msg}`,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		};
	}
}

export interface NestedPatchApplyOptions {
	/** Spawned agent result carrying `nestedPatches`/`exitCode`/`aborted`. */
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/** Parent merge outcome — patch mode skips nested apply when this is `false`. */
	changesApplied: boolean | null;
	/** Branch mode gates nested apply on whether the root branch merged. */
	mergedBranchForNestedPatches: boolean;
	/** Optional AI commit-message callback for nested commits; falls back to a generic message. */
	commitMessage?: (diff: string) => Promise<string | null>;
	/**
	 * Receives the error when the nested apply itself throws. The returned
	 * summary already reports the failure to the reader; a caller that also
	 * has to mark the run as failed (the task tool sets `SingleResult.error`)
	 * reads it here rather than parsing the summary text.
	 */
	onApplyFailure?: (error: unknown) => void;
}

/**
 * Apply nested-repo patches after the parent merge phase. Centralizes the
 * three-way gate (exitCode/aborted, patch-mode failed parent, branch-mode
 * branch-merged) and the non-fatal failure handling so `TaskTool` and the
 * eval `agent()` bridge use one implementation.
 *
 * Returns a system-notification suffix to append to the parent merge summary,
 * or an empty string when nothing was applied or the nested apply succeeded.
 */
export async function applyEligibleNestedPatches(opts: NestedPatchApplyOptions): Promise<string> {
	const { result, repoRoot, mergeMode, changesApplied, mergedBranchForNestedPatches, commitMessage } = opts;
	if (mergeMode === "patch" && changesApplied === false) return "";
	const nestedPatches = result.nestedPatches ?? [];
	const eligible =
		nestedPatches.length > 0 &&
		result.exitCode === 0 &&
		!result.aborted &&
		(mergeMode !== "branch" || mergedBranchForNestedPatches);
	if (!eligible) return "";
	try {
		const warnings = await applyNestedPatches(repoRoot, nestedPatches, commitMessage);
		if (warnings.length === 0) return "";
		return `\n\n<system-notification>${warnings.join("\n")}</system-notification>`;
	} catch (error) {
		// Nested patch failures do not undo the parent merge; the caller decides
		// whether they fail the run.
		opts.onApplyFailure?.(error);
		const msg = errorMessage(error);
		return renderIsolationSummary({
			kind: "nested-apply-failed",
			error: msg,
			nestedPatchPaths: result.nestedPatchPaths,
		});
	}
}
