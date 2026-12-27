/**
 * Where a project's long-term memory lives on disk. One owner, and it imports almost nothing.
 *
 * WHY THIS IS NOT IN `memories/index.ts`. It was, and that module is the memory SUBSYSTEM: extraction,
 * consolidation, the model calls that summarise a session. It imports `completeSimple` from
 * `@veyyon/ai`, the model registry and the settings, so it reaches 558 modules. `getMemoryRoot` is a
 * two-line path join, and asking for it dragged all of that in.
 *
 * Where that landed is worth recording, because it is the shape this whole class of defect takes.
 * `internal-urls/memory-protocol.ts` needs the root to resolve a `memory://` URL, so it paid 483 modules
 * that nothing else on its path reached. `tui/hyperlink.ts` imports the memory protocol to turn a path
 * into a clickable link, so a hyperlink formatter reached the model registry. `tui/index.ts` re-exports
 * the hyperlink module, `tools/web/fetch.ts` takes two names from that barrel, and `tools/fs/read.ts` imports
 * `fetch`. So reading a local file statically depended on the code that asks a model to summarise your
 * memory, through five hops, none of which looked wrong on its own.
 */

import * as path from "node:path";
// Owner, not the `@veyyon/utils` barrel: 1 module against 95.
import { getMemoriesDir } from "@veyyon/utils/dirs";

const WINDOWS_DRIVE_EXTENDED_PREFIX = /^\\\\[?]{1,2}\\([A-Za-z]:[\\/].*)$/;
const WINDOWS_UNC_EXTENDED_PREFIX = /^\\\\[?]{1,2}\\UNC[\\/]([^\\/]+)[\\/](.+)$/i;
const WINDOWS_DRIVE_EXTENDED_FORWARD_PREFIX = /^\/\/[?]\/([A-Za-z]:\/.*)$/;
const WINDOWS_UNC_EXTENDED_FORWARD_PREFIX = /^\/\/[?]\/UNC\/([^/]+)\/(.+)$/i;

/**
 * Strip Win32 extended-length prefixes (`\\?\`, `\\??\`, `//?/`, including UNC) and uppercase a
 * leading ASCII drive letter on Windows (`c:\...`, `c:/...`, `c:`), matching `@veyyon/utils/path`.
 *
 * Kept inline rather than importing `@veyyon/utils/path` so this module stays a two-import leaf
 * (`node:path` + `@veyyon/utils/dirs`) on the `tools/fs/read.ts` graph.
 */
function normalizeWindowsProjectPath(cwd: string): string {
	if (process.platform !== "win32") return cwd;

	let stripped = cwd;
	const uncMatch = WINDOWS_UNC_EXTENDED_PREFIX.exec(cwd);
	if (uncMatch) {
		stripped = `\\\\${uncMatch[1]}\\${uncMatch[2]}`;
	} else {
		const driveMatch = WINDOWS_DRIVE_EXTENDED_PREFIX.exec(cwd);
		if (driveMatch) {
			stripped = driveMatch[1];
		} else {
			const forwardUncMatch = WINDOWS_UNC_EXTENDED_FORWARD_PREFIX.exec(cwd);
			if (forwardUncMatch) {
				stripped = `//${forwardUncMatch[1]}/${forwardUncMatch[2]}`;
			} else {
				const forwardDriveMatch = WINDOWS_DRIVE_EXTENDED_FORWARD_PREFIX.exec(cwd);
				if (forwardDriveMatch) stripped = forwardDriveMatch[1];
			}
		}
	}

	if (stripped.length < 2 || stripped.charCodeAt(1) !== 58) return stripped;
	const code = stripped.charCodeAt(0);
	if (code < 97 || code > 122) return stripped;
	if (stripped.length > 2) {
		const next = stripped.charCodeAt(2);
		if (next !== 92 && next !== 47) return stripped;
	}
	return `${String.fromCharCode(code - 32)}${stripped.slice(1)}`;
}

/**
 * A project's memory root: `<agentDir>/memories/--<encoded cwd>--`.
 *
 * The cwd is part of the path because a worktree is a different project. Agents running in one see a
 * different root from the main session, which is why the memory protocol takes a snapshot per registered
 * session rather than assuming one root per process.
 */
export function getMemoryRoot(agentDir: string, cwd: string): string {
	return path.join(getMemoriesDir(agentDir), encodeProjectPath(cwd));
}

/**
 * One directory name per project path, flattened.
 *
 * The leading separator goes first so `/home/you/p` and `home/you/p` cannot produce different
 * directories for the same project, and every remaining separator and the Windows drive colon become
 * `-`. The `--` fences make the encoded name unmistakable in a directory listing and keep an encoded
 * path from colliding with any other name veyyon writes beside it.
 *
 * NOT REVERSIBLE, on purpose: `-` is a legal character in a path segment, so the mapping is many-to-one
 * and nothing should try to decode it. Read the project path from the session, never from this name.
 */
function encodeProjectPath(cwd: string): string {
	const normalized = normalizeWindowsProjectPath(cwd);
	return `--${normalized.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
