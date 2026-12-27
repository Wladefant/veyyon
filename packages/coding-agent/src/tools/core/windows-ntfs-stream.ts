import * as fs from "node:fs";

// Read once. `process.platform` is a getter, and resolving it per call was
// measurably expensive on the hot path (`resolveToCwd` and NTFS stream probes),
// so it is cached once here and shared with `path-utils.ts`.
export const CURRENT_PLATFORM: NodeJS.Platform = process.platform;

/**
 * True when a resolved Windows path carries a colon beyond its drive prefix
 * (an NTFS alternate data stream suffix such as `file.ts:1-10`,
 * `file.ts:1-10;other.ts`, `dir:1-5`, or `archive.zip:member`).
 */
export function hasWindowsStreamColon(resolvedPath: string): boolean {
	let start = 0;
	if (/^[A-Za-z]:/.test(resolvedPath)) {
		start = 2;
	} else if (/^\\\\[?.]\\[A-Za-z]:/.test(resolvedPath)) {
		start = 6;
	}
	return resolvedPath.indexOf(":", start) !== -1;
}

/**
 * Windows `lstat`/`stat` can report the base file or directory for a missing
 * NTFS alternate data stream (`file.ts:1-10`, `file.ts:1-10;other.ts`,
 * `dir:1-5`, `archive.zip:member`). Confirm stream-shaped file and directory
 * hits with a read-only open before treating them as present, rethrowing the
 * underlying fs error when the stream cannot be opened.
 */
export async function assertWindowsStreamOpenable(
	resolvedPath: string,
	stat: Pick<fs.Stats, "isFile" | "isDirectory">,
	platform: NodeJS.Platform = CURRENT_PLATFORM,
): Promise<void> {
	if (platform !== "win32" || !(stat.isFile() || stat.isDirectory()) || !hasWindowsStreamColon(resolvedPath)) return;
	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(resolvedPath, "r");
	} finally {
		await handle?.close();
	}
}

/** Sync twin of {@link assertWindowsStreamOpenable}. */
export function assertWindowsStreamOpenableSync(
	resolvedPath: string,
	stat: Pick<fs.Stats, "isFile" | "isDirectory">,
	platform: NodeJS.Platform = CURRENT_PLATFORM,
): void {
	if (platform !== "win32" || !(stat.isFile() || stat.isDirectory()) || !hasWindowsStreamColon(resolvedPath)) return;
	let fd: number | undefined;
	try {
		fd = fs.openSync(resolvedPath, "r");
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}
