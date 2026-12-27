import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback } from "@veyyon/agent-core";
import * as natives from "@veyyon/natives";
import { formatGroupedPaths, isEnoent, trimTrailingSlashes, untilAborted } from "@veyyon/utils";
import { isTimeoutError } from "@veyyon/utils/abortable";
import { scopedTimeoutSignal } from "@veyyon/utils/scoped-timeout";
import { InternalUrlRouter } from "../../internal-urls";
import {
	artifactFooter,
	type TruncationSummary,
	truncateHead,
	truncationSummary,
} from "../../session/streaming-output";

import type { ToolSession } from "..";
import { applyListLimit } from "../core/list-limit";
import { inlineBudgetFor, saveOutputArtifact } from "../core/output-artifact";
import type { OutputMeta } from "../core/output-notice";
import {
	expandDelimitedPathEntries,
	formatPathRelativeToCwd,
	hasGlobPathChars,
	isSshUrl,
	normalizePathLikeInput,
	parseFindPattern,
	partitionExistingPaths,
	resolveExplicitFindPatterns,
	resolveToCwd,
	toPathList,
} from "../core/path-utils";
import { ToolError, throwIfAborted } from "../core/tool-errors";
import { toolResult } from "../core/tool-result";
import { assertWindowsStreamOpenable } from "../core/windows-ntfs-stream";

export interface FileSearchInput {
	path?: string;
	hidden?: boolean;
	gitignore?: boolean;
	limit?: number;
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 200;
const DEFAULT_GLOB_TIMEOUT_MS = 5000;
// The native walk stops itself at the deadline and returns what it found. This
// backstop ends the call when the walk cannot reach its next deadline check,
// such as a directory read blocked on an unresponsive network mount.
const GLOB_BACKSTOP_GRACE_MS = 1000;

// File paths are far denser than match lines (no content per result), and
// results are mtime-sorted with the most recently modified file on top, so a
// 4 KB head window delivers the relevant files without spending 8 KB on paths
// the agent will never read.
const FILE_SEARCH_INLINE_MAX_BYTES = 4 * 1024;

interface FileSearchResultEntry {
	path: string;
	mtime: number;
}

/**
 * Deterministic file-search comparator matching native semantics:
 * mtime descending (most recent first), then normalized displayed path ascending.
 */
function compareFileSearchResults(a: FileSearchResultEntry, b: FileSearchResultEntry): number {
	const mtimeDiff = b.mtime - a.mtime;
	if (mtimeDiff !== 0) {
		return mtimeDiff;
	}
	let leftIndex = 0;
	let rightIndex = 0;
	while (leftIndex < a.path.length && rightIndex < b.path.length) {
		const left = a.path.codePointAt(leftIndex)!;
		const right = b.path.codePointAt(rightIndex)!;
		if (left !== right) return left - right;
		leftIndex += left > 0xffff ? 2 : 1;
		rightIndex += right > 0xffff ? 2 : 1;
	}
	if (leftIndex === a.path.length && rightIndex === b.path.length) return 0;
	return leftIndex === a.path.length ? -1 : 1;
}

export interface FileSearchDetails {
	truncation?: TruncationSummary;
	resultLimitReached?: number;
	meta?: OutputMeta;
	// Fields for TUI rendering
	scopePath?: string;
	fileCount?: number;
	files?: string[];
	truncated?: boolean;
	error?: string;
	/** Working directory at search time. Used by the renderer to resolve relative
	 * file paths to absolute paths for OSC 8 hyperlinks. */
	cwd?: string;
	/** User-supplied paths whose base directory was missing on disk. The tool
	 * skipped these and continued with the surviving entries; surfaced as a
	 * non-fatal warning in the renderer and in the model-facing text. */
	missingPaths?: string[];
}

/**
 * Pluggable operations for the file-pattern search engine.
 * Override these to delegate file search to remote systems (e.g., SSH).
 */
export interface FileSearchOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Optional stat for distinguishing files vs directories. */
	stat?: (
		absolutePath: string,
	) => Promise<{ isFile(): boolean; isDirectory(): boolean }> | { isFile(): boolean; isDirectory(): boolean };
	/** Find files matching glob pattern. Returns relative paths. */
	glob: (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => Promise<string[]> | string[];
}

export interface FileSearchOptions {
	/** Custom operations for non-local filesystems. */
	operations?: FileSearchOperations;
	/** Remap slash-only paths to the session cwd before root-search validation. */
	rootPathAlias?: boolean;
	/** Native glob binding. Override only in tests. */
	nativeGlob?: typeof natives.glob;
	/** Native and user-facing scan timeout. Override only in tests. */
	timeoutMs?: number;
}

interface FileSearchTarget {
	searchPath: string;
	globPattern: string;
	hasGlob: boolean;
}

/** One native walk: a root, the glob it matches, and whether it keeps directories only. */
interface FileSearchWalk {
	searchPath: string;
	globPattern: string;
	hasGlob: boolean;
	dirsOnly: boolean;
}

/**
 * True when `pattern` can stand as one member of a `{a,b}` alternation and mean
 * what it means alone: its braces balance and it holds no `,` outside them.
 * A bracket class can hold a brace or a comma that is a member rather than
 * syntax, so a pattern with one keeps its own walk.
 */
function isAlternationMember(pattern: string): boolean {
	if (pattern.includes("[")) return false;
	let depth = 0;
	for (const char of pattern) {
		if (char === "{") {
			depth += 1;
		} else if (char === "}") {
			depth -= 1;
			if (depth < 0) return false;
		} else if (char === "," && depth === 0) {
			return false;
		}
	}
	return depth === 0;
}

/**
 * Plans one walk per root. Glob entries that share a root and a file-type
 * filter join one `{a,b}` alternation, so `*a*;*b*` reads the tree once rather
 * than once per entry in walks that run in parallel and contend for the same
 * directories. A glob that ends in `/` names directories, as it does in a
 * shell: no walked path ends in a separator, so the glob loses the slash and
 * its walk keeps directories only.
 */
function planWalks(targets: FileSearchTarget[]): FileSearchWalk[] {
	const walks: FileSearchWalk[] = [];
	const joined = new Map<string, { walk: FileSearchWalk; patterns: Set<string> }>();
	for (const target of targets) {
		const dirsOnly = target.hasGlob && target.globPattern.endsWith("/");
		const globPattern = dirsOnly ? trimTrailingSlashes(target.globPattern) : target.globPattern;
		const walk: FileSearchWalk = { searchPath: target.searchPath, globPattern, hasGlob: target.hasGlob, dirsOnly };
		if (!target.hasGlob || !isAlternationMember(globPattern)) {
			walks.push(walk);
			continue;
		}
		const key = `${dirsOnly ? "dirs" : "all"}:${target.searchPath}`;
		const group = joined.get(key);
		if (group) {
			group.patterns.add(globPattern);
			continue;
		}
		joined.set(key, { walk, patterns: new Set([globPattern]) });
		walks.push(walk);
	}
	for (const { walk, patterns } of joined.values()) {
		if (patterns.size > 1) walk.globPattern = `{${[...patterns].join(",")}}`;
	}
	return walks;
}

export async function executeFileSearch(
	session: ToolSession,
	params: FileSearchInput,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback<FileSearchDetails>,
	options?: FileSearchOptions,
): Promise<AgentToolResult<FileSearchDetails>> {
	const customOps = options?.operations;
	const rootPathAlias = options?.rootPathAlias === true;
	const { path: pathInput, limit, hidden, gitignore } = params;

	throwIfAborted(signal);
	// Native scans receive the abort signal directly and must settle before
	// execute returns. Custom operations have no signal API, so retain their
	// immediate-abort wrapper.
	const immediateAbortSignal = customOps?.glob ? signal : undefined;
	return untilAborted(immediateAbortSignal, async () => {
		const formatScopePath = (targetPath: string): string => formatPathRelativeToCwd(targetPath, session.cwd);
		const scopedPaths = toPathList(pathInput);
		const effectivePaths = scopedPaths.length > 0 ? scopedPaths : ["."];
		const rawPatternInputs = customOps
			? effectivePaths
			: await expandDelimitedPathEntries(effectivePaths, session.cwd, { splitter: parseFindPattern });
		const rawPatterns = rawPatternInputs.map(input => normalizePathLikeInput(input).replace(/\\/g, "/"));
		const aliasResolvedPatterns = rootPathAlias
			? rawPatterns.map(pattern => (/^\/+$/.test(pattern) ? "." : pattern))
			: rawPatterns;
		if (aliasResolvedPatterns.some(pattern => /^\/+$/.test(pattern))) {
			throw new ToolError("Searching from root directory '/' is not allowed");
		}
		const internalRouter = InternalUrlRouter.instance();
		const normalizedPatterns: string[] = [];
		for (const rawPattern of aliasResolvedPatterns) {
			if (!internalRouter.canHandle(rawPattern)) {
				normalizedPatterns.push(rawPattern);
				continue;
			}
			if (isSshUrl(rawPattern)) {
				throw new ToolError(
					`File search cannot operate on a remote ssh:// path: ${rawPattern}. ssh:// has no local file to scan; use \`read ${rawPattern}\` to list or inspect the remote path.`,
				);
			}
			if (hasGlobPathChars(rawPattern)) {
				throw new ToolError(`File patterns are not supported for internal URLs: ${rawPattern}`);
			}
			const resource = await internalRouter.resolve(rawPattern, {
				cwd: session.cwd,
				settings: session.settings,
				signal,
				localProtocolOptions: session.localProtocolOptions,
				skills: session.skills,
				pathOnly: true,
			});
			if (!resource.sourcePath) {
				throw new ToolError(`Cannot find internal URL without a backing file: ${rawPattern}`);
			}
			normalizedPatterns.push(resource.sourcePath);
		}
		if (normalizedPatterns.some(pattern => pattern.length === 0)) {
			throw new ToolError("`input` must contain non-empty globs or paths");
		}

		// Tolerate missing entries in a multi-path call: skip ones whose base
		// directory is gone, and only error if every entry is missing. Single
		// missing path keeps the original ENOENT semantics — the user explicitly
		// asked about that one path, so silent empty results would be misleading.
		let missingPaths: string[] = [];
		let effectivePatterns = normalizedPatterns;
		if (normalizedPatterns.length > 1 && !customOps) {
			const partition = await partitionExistingPaths(normalizedPatterns, session.cwd, parseFindPattern);
			if (partition.valid.length === 0) {
				throw new ToolError(`Path not found: ${partition.missing.join(", ")}`);
			}
			effectivePatterns = partition.valid;
			missingPaths = partition.missing;
		}

		const multiPattern = await resolveExplicitFindPatterns(effectivePatterns, session.cwd);
		const isSingle = !multiPattern;
		const targets: FileSearchTarget[] = multiPattern
			? multiPattern.targets.map(target => ({
					searchPath: resolveToCwd(target.basePath, session.cwd),
					globPattern: target.globPattern,
					hasGlob: target.hasGlob,
				}))
			: [
					(() => {
						const parsed = parseFindPattern(effectivePatterns[0] ?? ".");
						return {
							searchPath: resolveToCwd(parsed.basePath, session.cwd),
							globPattern: parsed.globPattern,
							hasGlob: parsed.hasGlob,
						};
					})(),
				];
		const scopePath = multiPattern?.scopePath ?? formatScopePath(targets[0].searchPath);

		for (const target of targets) {
			if (target.searchPath === "/") {
				throw new ToolError("Searching from root directory '/' is not allowed");
			}
		}

		const requestedLimit = limit ?? DEFAULT_LIMIT;
		if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) {
			throw new ToolError("Limit must be a positive number");
		}
		const effectiveLimit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(requestedLimit)));
		// A request above the hard cap is reduced; say so, so `limit=1000` does not read as "200 is all there is".
		const clampNotice =
			requestedLimit > MAX_LIMIT
				? `Requested limit ${requestedLimit} clamped to the max of ${MAX_LIMIT}`
				: undefined;
		const includeHidden = hidden ?? true;
		const useGitignore = gitignore ?? true;
		const timeoutMs = options?.timeoutMs ?? DEFAULT_GLOB_TIMEOUT_MS;
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new TypeError("Glob timeout must be a positive number");
		}
		const deadlineAt = Date.now() + timeoutMs;
		const scopedTimeout = scopedTimeoutSignal(timeoutMs + GLOB_BACKSTOP_GRACE_MS, signal);
		const combinedSignal = scopedTimeout.signal;
		const formatMatchPath = (matchPath: string, base: string, fileType?: natives.FileType): string => {
			const hadTrailingSlash = matchPath.endsWith("/") || matchPath.endsWith("\\");
			const absolutePath = path.isAbsolute(matchPath) ? matchPath : path.resolve(base, matchPath);
			return formatPathRelativeToCwd(absolutePath, session.cwd, {
				trailingSlash: fileType === natives.FileType.Dir || hadTrailingSlash,
			});
		};

		const missingPathsNote =
			missingPaths.length > 0 ? `Skipped missing paths: ${missingPaths.join(", ")}` : undefined;

		const buildResult = async (
			files: string[],
			opts?: { notice?: string; forceTruncated?: boolean; timedOut?: boolean },
		): Promise<AgentToolResult<FileSearchDetails>> => {
			const notice = opts?.notice;
			const forceTruncated = opts?.forceTruncated ?? false;
			if (files.length === 0) {
				const details: FileSearchDetails = {
					scopePath,
					fileCount: 0,
					files: [],
					truncated: forceTruncated,
					cwd: session.cwd,
					missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
				};
				// A timed-out empty result is an incomplete scan, not a verified
				// absence — never emit the definitive "No files found" claim next
				// to a timeout notice (the two statements contradict each other).
				const parts = opts?.timedOut ? [] : ["No files found matching pattern"];
				if (notice) parts.push(notice);
				if (missingPathsNote) parts.push(missingPathsNote);
				// Zero results is useless regardless of notices: the follow-up
				// call has already corrected course by the time compaction runs.
				return toolResult(details).text(parts.join("\n")).useless().done();
			}

			const listLimit = applyListLimit(files, { limit: effectiveLimit });
			const limited = listLimit.items;
			const limitMeta = listLimit.meta;
			const baseOutput = formatGroupedPaths(limited);
			const trailingNotes: string[] = [];
			if (notice) trailingNotes.push(notice);
			if (clampNotice) trailingNotes.push(clampNotice);
			if (missingPathsNote) trailingNotes.push(missingPathsNote);
			const rawOutput = trailingNotes.length > 0 ? `${baseOutput}\n\n${trailingNotes.join("\n")}` : baseOutput;
			// Head-truncate at the file-search byte budget and save the full output
			// to an artifact for recovery. Results are mtime-sorted, so the head
			// carries the most recently modified files — the tail is the least
			// useful part to lose.
			const budget = inlineBudgetFor(session, FILE_SEARCH_INLINE_MAX_BYTES);
			const headTruncation = truncateHead(rawOutput, {
				maxBytes: budget,
				maxLines: Number.MAX_SAFE_INTEGER,
			});
			let output = headTruncation.content;
			let spillArtifactId: string | undefined;
			if (headTruncation.truncated) {
				spillArtifactId = await saveOutputArtifact(session, "search-files", rawOutput);
				if (spillArtifactId) {
					const sep = output.endsWith("\n") ? "" : "\n";
					output += `${sep}${artifactFooter(spillArtifactId)}`;
				}
			}
			const truncation = headTruncation;

			const details: FileSearchDetails = {
				scopePath,
				fileCount: limited.length,
				files: limited,
				truncated: Boolean(forceTruncated || limitMeta.resultLimit || truncation.truncated),
				resultLimitReached: limitMeta.resultLimit?.reached,
				truncation: truncation.truncated ? truncationSummary(truncation) : undefined,
				cwd: session.cwd,
				missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
			};

			// Double the reached count up to the cap; at the cap no larger limit exists, so drop the advice
			// rather than name a value that clamps straight back.
			const reached = limitMeta.resultLimit?.reached;
			const resultLimit =
				reached === undefined
					? undefined
					: { reached, suggestion: reached < MAX_LIMIT ? Math.min(reached * 2, MAX_LIMIT) : null };
			const resultBuilder = toolResult(details).text(output).limits({ resultLimit });
			if (truncation.truncated) {
				resultBuilder.truncation(truncation, { direction: "head" });
			}

			return resultBuilder.done();
		};

		// Each user path keeps its own root, and the roots are walked concurrently.
		// Collapsing multiple paths to a shared base would force the walker to
		// traverse and stat every unrelated sibling under that ancestor; per-path
		// roots keep each scan bounded to exactly what the user asked for. Entries
		// that share a root share its walk (`planWalks`).
		if (customOps?.glob) {
			const operations = customOps;
			const perTarget = await Promise.all(
				targets.map(async target => {
					if (!(await operations.exists(target.searchPath))) {
						if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
						return [] as string[];
					}
					if (!target.hasGlob && operations.stat) {
						const stat = await operations.stat(target.searchPath);
						if (stat.isFile()) return [formatScopePath(target.searchPath)];
					}
					const results = await operations.glob(target.globPattern, target.searchPath, {
						ignore: ["**/node_modules/**", "**/.git/**"],
						limit: effectiveLimit,
					});
					return results.map(matchPath => formatMatchPath(matchPath, target.searchPath));
				}),
			);
			const seen = new Set<string>();
			const merged: string[] = [];
			for (const group of perTarget) {
				for (const entry of group) {
					if (seen.has(entry)) continue;
					seen.add(entry);
					merged.push(entry);
				}
			}
			return await buildResult(merged);
		}

		const onUpdateMatches: string[] = [];
		const updateIntervalMs = 200;
		let lastUpdate = 0;
		const emitUpdate = () => {
			if (!onUpdate) return;
			const now = Date.now();
			if (now - lastUpdate < updateIntervalMs) return;
			lastUpdate = now;
			const details: FileSearchDetails = {
				scopePath,
				fileCount: onUpdateMatches.length,
				files: onUpdateMatches.slice(),
				truncated: false,
			};
			onUpdate({
				content: [{ type: "text", text: onUpdateMatches.join("\n") }],
				details,
			});
		};
		const streamed = new Set<string>();
		const makeOnMatch =
			(base: string) =>
			(err: Error | null, match: natives.GlobMatch | null): void => {
				if (err || combinedSignal.aborted || !match?.path) return;
				const relativePath = formatMatchPath(match.path, base, match.fileType);
				if (streamed.has(relativePath)) return;
				streamed.add(relativePath);
				onUpdateMatches.push(relativePath);
				emitUpdate();
			};

		const nativeGlob = options?.nativeGlob ?? natives.glob;
		let timedOut = false;
		const runWalk = async (target: FileSearchWalk): Promise<Array<{ path: string; mtime: number }>> => {
			throwIfAborted(signal);
			let stat: fs.Stats;
			try {
				stat = await fs.promises.stat(target.searchPath);
				await assertWindowsStreamOpenable(target.searchPath, stat);
			} catch (err) {
				if (isEnoent(err)) {
					if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
					return [];
				}
				throw err;
			}
			if (!target.hasGlob && stat.isFile()) {
				return [{ path: formatScopePath(target.searchPath), mtime: stat.mtimeMs }];
			}
			if (!stat.isDirectory()) {
				if (isSingle) throw new ToolError(`Path is not a directory: ${target.searchPath}`);
				return [];
			}
			try {
				const result = await untilAborted(combinedSignal, () =>
					nativeGlob(
						{
							pattern: target.globPattern,
							path: target.searchPath,
							fileType: target.dirsOnly ? natives.FileType.Dir : undefined,
							hidden: includeHidden,
							maxResults: effectiveLimit,
							sortByMtime: true,
							gitignore: useGitignore,
							// parseFindPattern explicitly prepends "**/" when the user's
							// pattern begins with a glob (so `*.ts` becomes `**/*.ts`).
							// Anything that arrives here without "**/" was scoped to a
							// single directory by the user (e.g. `dir/*`); disable the
							// native auto-recursion so `dir/*` does not silently match
							// `dir/sub/nested.ts`.
							recursive: false,
							timeoutMs: Math.max(0, deadlineAt - Date.now()),
							signal: combinedSignal,
						},
						makeOnMatch(target.searchPath),
					),
				);
				throwIfAborted(signal);
				if (result.timedOut) timedOut = true;
				const out: Array<{ path: string; mtime: number }> = [];
				for (const match of result.matches) {
					if (!match.path) continue;
					out.push({
						path: formatMatchPath(match.path, target.searchPath, match.fileType),
						mtime: match.mtime ?? 0,
					});
				}
				return out;
			} catch (error) {
				// The backstop yields the matches of the walks that finished; a
				// real cancellation propagates with its reason.
				//
				// `!signal?.aborted` is required: an operator interrupt that lands
				// in the same window is a cancellation even though the scoped
				// signal also shows a timeout reason.
				if (isTimeoutError(error) && !signal?.aborted) {
					timedOut = true;
					return [];
				}
				throw error;
			}
		};

		let perWalk: Array<Array<{ path: string; mtime: number }>>;
		try {
			const settledWalks = await Promise.allSettled(planWalks(targets).map(runWalk));
			perWalk = settledWalks.map(result => {
				if (result.status === "rejected") throw result.reason;
				return result.value;
			});
		} finally {
			scopedTimeout.cancel();
		}

		// Merge per-walk results: native glob already ranks each walk's own
		// matches by mtime and caps them at the limit, so a global mtime re-sort
		// plus dedup yields the correct top-N across all roots. A walk that
		// reached the deadline contributes the matches it found by then.
		const seen = new Set<string>();
		const merged: FileSearchResultEntry[] = [];
		for (const group of perWalk) {
			for (const entry of group) {
				if (seen.has(entry.path)) continue;
				seen.add(entry.path);
				merged.push(entry);
			}
		}
		merged.sort(compareFileSearchResults);
		const sortedPaths = merged.map(entry => entry.path);
		if (!timedOut) return await buildResult(sortedPaths);

		const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
		// Walk cost tracks directory-tree size, not pattern specificity: a
		// mtime-ranked scan cannot early-exit, so a "narrow" pattern over a
		// huge tree still times out. Say so instead of implying the pattern
		// was too broad.
		const notice =
			sortedPaths.length > 0
				? `File search timed out after ${seconds}s; returning ${sortedPaths.length} partial matches — results are incomplete, scope to a deeper directory instead of retrying blindly`
				: `File search timed out after ${seconds}s before finding any matches — the scan is incomplete, NOT proof of absence. The walk is bounded by directory size, not pattern width; scope the search to a deeper directory (e.g. \`sub/dir/*.ext\` instead of \`*.ext\` at a huge root).`;
		return await buildResult(sortedPaths, { notice, forceTruncated: true, timedOut: true });
	});
}

// =============================================================================
// TUI Renderer
// =============================================================================

export interface FileSearchRenderArgs {
	input?: string;
	limit?: number;
}
