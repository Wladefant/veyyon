/**
 * WHY: On Windows NTFS, `lstat` and `stat` can return the base file or directory `Stats` for a
 * missing alternate data stream such as `file.ts:1-10;other.ts`, `file.ts:not-a-selector`,
 * `.artifacts:1-5`, `.artifacts:not-a-selector`, or `.artifacts:1-5;x`, while `open` fails with
 * `ENOENT`. Only `probeLiteralPathExists` verified selector-shaped file suffixes with a read-only
 * open; delimited-path literal probes (`probeLiteralExistsSync`, `probeLiteralExistsAsync`,
 * `probePartResolves*`), non-selector `probeLiteralPathExists` calls, `statCandidateWithSuffix`,
 * `resolveToolSearchScope`, and `executeFileSearch` trusted `lstat`/`stat` alone or skipped
 * directory hits. A semicolon-delimited read or search list whose first entry carried a line
 * selector and whose second entry had no colon or slash, or a missing colon suffix on a file or
 * directory, was therefore treated as an existing literal path and either crashed with `ENOENT` /
 * `Native directory scan failed ... (os error 2)` or falsely reported as present.
 *
 * CLASS CLOSED: every filesystem existence/stat probe that can receive a colon-suffixed path on
 * Windows confirms stream-shaped file and directory hits with a read-only open before reporting
 * them present, preserving bare directories, real NTFS alternate data streams (on files and
 * directories), non-missing permission errors (`EACCES`), and POSIX literal-colon semantics.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { ToolSession } from "@veyyon/coding-agent/tools";
import {
	probeLiteralPathExists,
	splitDelimitedPathEntry,
	splitDelimitedPathEntrySync,
	splitPathAndSelPreferringLiteral,
} from "@veyyon/coding-agent/tools/core/path-utils";
import {
	assertWindowsStreamOpenable,
	assertWindowsStreamOpenableSync,
	hasWindowsStreamColon,
} from "@veyyon/coding-agent/tools/core/windows-ntfs-stream";
import { ReadTool, readFilesystemTargets } from "@veyyon/coding-agent/tools/fs/read";
import { SuffixSearch, statCandidateWithSuffix } from "@veyyon/coding-agent/tools/fs/read-paths";
import { executeFileSearch } from "@veyyon/coding-agent/tools/search/file-search";
import { SearchTool } from "@veyyon/coding-agent/tools/search/search";
import { resolveToolSearchScope } from "@veyyon/coding-agent/tools/search/search-scope";
import { FileType, getSupportedLanguages } from "@veyyon/natives";
import { isNativeAddonUnavailable } from "@veyyon/natives/loader-state";
import { removeWithRetries } from "@veyyon/utils";
import { toolResultText } from "../helpers/tool-result-text";

const NATIVE_ADDON_MISSING_LOCAL = (() => {
	if (process.env.CI) return false;
	try {
		getSupportedLanguages();
		return false;
	} catch (err) {
		return isNativeAddonUnavailable(err);
	}
})();

function fsErrno(code: string, message: string): NodeJS.ErrnoException {
	const err: NodeJS.ErrnoException = new Error(message);
	err.code = code;
	return err;
}

describe("Windows NTFS stream probes (Refs #753)", () => {
	let tmpDir: string;
	let alphaFile: string;
	let betaFile: string;
	let archiveFile: string;
	let artifactsDir: string;
	let docsFile: string;
	const activeSpies: Array<{ mockRestore(): void }> = [];

	beforeEach(async () => {
		tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "win-ntfs-stream-"));
		alphaFile = path.join(tmpDir, "alpha.ts");
		betaFile = path.join(tmpDir, "beta.ts");
		archiveFile = path.join(tmpDir, "bundle.zip");
		artifactsDir = path.join(tmpDir, ".artifacts");
		docsFile = path.join(tmpDir, "apps", "site", "docs");
		await fsPromises.writeFile(
			alphaFile,
			"export const a1 = 1;\nexport const a2 = 2;\nexport const a3 = 3;\nexport const a4 = 4;\n",
			"utf8",
		);
		await fsPromises.writeFile(betaFile, "export const b1 = 10;\nexport const b2 = 20;\n", "utf8");
		await fsPromises.writeFile(
			archiveFile,
			new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
		);
		await fsPromises.mkdir(artifactsDir, { recursive: true });
		await fsPromises.writeFile(path.join(artifactsDir, "note.txt"), "artifact line\n", "utf8");
		await fsPromises.mkdir(path.dirname(docsFile), { recursive: true });
		await fsPromises.writeFile(docsFile, "docs entry\n", "utf8");
	});

	afterEach(async () => {
		while (activeSpies.length > 0) {
			activeSpies.pop()?.mockRestore();
		}
		await removeWithRetries(tmpDir);
	});

	function createSession(): ToolSession {
		return {
			cwd: tmpDir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"read.summarize.enabled": false,
				"search.contextBefore": 0,
				"search.contextAfter": 0,
			}),
		};
	}

	function stubMissingStreamStatsAsBaseEntries(
		entries: ReadonlyArray<{ basePath: string; baseStat: fs.Stats }>,
	): void {
		const matchers = entries.map(({ basePath, baseStat }) => ({
			prefix: `${path.resolve(basePath)}:`,
			baseStat,
		}));
		const matchBaseStat = (target: fs.PathLike): fs.Stats | undefined => {
			const resolvedTarget = path.resolve(String(target));
			for (const matcher of matchers) {
				if (resolvedTarget.startsWith(matcher.prefix)) return matcher.baseStat;
			}
			return undefined;
		};

		const origLstat = fs.promises.lstat.bind(fs.promises);
		const origLstatSync = fs.lstatSync.bind(fs);
		const origStat = fs.promises.stat.bind(fs.promises);
		const origStatSync = fs.statSync.bind(fs);
		const origFsPromisesStat = fsPromises.stat.bind(fsPromises);

		activeSpies.push(
			spyOn(fs.promises, "lstat").mockImplementation((async (target: fs.PathLike) => {
				const hit = matchBaseStat(target);
				if (hit) return hit;
				return origLstat(target);
			}) as typeof fs.promises.lstat),
			spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike) => {
				const hit = matchBaseStat(target);
				if (hit) return hit;
				return origLstatSync(target);
			}) as typeof fs.lstatSync),
			spyOn(fs.promises, "stat").mockImplementation((async (target: fs.PathLike) => {
				const hit = matchBaseStat(target);
				if (hit) return hit;
				return origStat(target);
			}) as typeof fs.promises.stat),
			spyOn(fsPromises, "stat").mockImplementation((async (target: fs.PathLike) => {
				const hit = matchBaseStat(target);
				if (hit) return hit;
				return origFsPromisesStat(target);
			}) as typeof fsPromises.stat),
			spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike) => {
				const hit = matchBaseStat(target);
				if (hit) return hit;
				return origStatSync(target);
			}) as typeof fs.statSync),
		);
	}

	describe("hasWindowsStreamColon", () => {
		it("ignores drive prefixes and flags colons beyond the drive root", () => {
			expect(hasWindowsStreamColon("C:\\repo\\file.ts")).toBe(false);
			expect(hasWindowsStreamColon("C:/repo/file.ts")).toBe(false);
			expect(hasWindowsStreamColon("C:")).toBe(false);
			expect(hasWindowsStreamColon("\\\\?\\C:\\repo\\file.ts")).toBe(false);
			expect(hasWindowsStreamColon("\\\\.\\C:\\repo\\file.ts")).toBe(false);
			expect(hasWindowsStreamColon("\\\\server\\share\\file.ts")).toBe(false);

			expect(hasWindowsStreamColon("C:\\repo\\file.ts:1-10")).toBe(true);
			expect(hasWindowsStreamColon("C:/repo/file.ts:1-10;other.ts")).toBe(true);
			expect(hasWindowsStreamColon("C:\\repo\\.artifacts:1-5")).toBe(true);
			expect(hasWindowsStreamColon("C:\\repo\\bundle.zip:member.txt")).toBe(true);
			expect(hasWindowsStreamColon("\\\\?\\C:\\repo\\file.ts:1-10")).toBe(true);
			expect(hasWindowsStreamColon("\\\\server\\share\\file.ts:raw")).toBe(true);
		});
	});

	describe("assertWindowsStreamOpenable and assertWindowsStreamOpenableSync", () => {
		it("rejects missing stream-shaped file and directory paths on win32 while skipping bare entries, non-file/dir stats, and non-win32 platforms", async () => {
			const fileStat = await fsPromises.stat(alphaFile);
			const dirStat = await fsPromises.stat(artifactsDir);
			const nonFileOrDirStat = { isFile: () => false, isDirectory: () => false };
			const missingFileStream = `${alphaFile}:1-2;beta.ts`;

			await expect(assertWindowsStreamOpenable(missingFileStream, fileStat, "win32")).rejects.toMatchObject({
				code: "ENOENT",
			});
			expect(() => assertWindowsStreamOpenableSync(missingFileStream, fileStat, "win32")).toThrow();

			for (const missingDirStream of [
				`${artifactsDir}:1-5`,
				`${artifactsDir}:not-a-selector`,
				`${artifactsDir}:1-5;x`,
			]) {
				await expect(assertWindowsStreamOpenable(missingDirStream, dirStat, "win32")).rejects.toMatchObject({
					code: "ENOENT",
				});
				expect(() => assertWindowsStreamOpenableSync(missingDirStream, dirStat, "win32")).toThrow();
			}

			await expect(assertWindowsStreamOpenable(alphaFile, fileStat, "win32")).resolves.toBeUndefined();
			expect(() => assertWindowsStreamOpenableSync(alphaFile, fileStat, "win32")).not.toThrow();

			await expect(assertWindowsStreamOpenable(artifactsDir, dirStat, "win32")).resolves.toBeUndefined();
			expect(() => assertWindowsStreamOpenableSync(artifactsDir, dirStat, "win32")).not.toThrow();

			await expect(
				assertWindowsStreamOpenable(missingFileStream, nonFileOrDirStat, "win32"),
			).resolves.toBeUndefined();
			expect(() => assertWindowsStreamOpenableSync(missingFileStream, nonFileOrDirStat, "win32")).not.toThrow();

			await expect(assertWindowsStreamOpenable(missingFileStream, fileStat, "linux")).resolves.toBeUndefined();
			expect(() => assertWindowsStreamOpenableSync(missingFileStream, fileStat, "linux")).not.toThrow();

			await expect(assertWindowsStreamOpenable(`${artifactsDir}:1-5`, dirStat, "linux")).resolves.toBeUndefined();
			expect(() => assertWindowsStreamOpenableSync(`${artifactsDir}:1-5`, dirStat, "linux")).not.toThrow();
		});

		it("propagates non-missing open errors (EACCES) so unreadable streams are not treated as missing", async () => {
			const fileStat = await fsPromises.stat(alphaFile);
			const dirStat = await fsPromises.stat(artifactsDir);
			const fileStreamPath = `${alphaFile}:1-2;beta.ts`;
			const dirStreamPath = `${artifactsDir}:1-5`;

			activeSpies.push(
				spyOn(fs.promises, "open").mockImplementation((async () => {
					throw fsErrno("EACCES", "EACCES: permission denied");
				}) as typeof fs.promises.open),
				spyOn(fs, "openSync").mockImplementation((() => {
					throw fsErrno("EACCES", "EACCES: permission denied");
				}) as typeof fs.openSync),
			);

			for (const [streamPath, stat] of [
				[fileStreamPath, fileStat],
				[dirStreamPath, dirStat],
			] as const) {
				await expect(assertWindowsStreamOpenable(streamPath, stat, "win32")).rejects.toMatchObject({
					code: "EACCES",
				});
				let syncErr: unknown;
				try {
					assertWindowsStreamOpenableSync(streamPath, stat, "win32");
				} catch (err) {
					syncErr = err;
				}
				expect(syncErr).toMatchObject({ code: "EACCES" });
			}
		});

		it.skipIf(process.platform !== "win32")(
			"accepts existing NTFS alternate data streams on both files and directories on Windows",
			async () => {
				const realFileStream = `${alphaFile}:custom`;
				await fsPromises.writeFile(realFileStream, "stream body\n", "utf8");
				const fileStreamStat = await fsPromises.lstat(realFileStream);

				await expect(assertWindowsStreamOpenable(realFileStream, fileStreamStat, "win32")).resolves.toBeUndefined();
				expect(() => assertWindowsStreamOpenableSync(realFileStream, fileStreamStat, "win32")).not.toThrow();

				const realDirStream = `${artifactsDir}:custom`;
				await fsPromises.writeFile(realDirStream, "directory stream body\n", "utf8");
				const dirStreamStat = await fsPromises.lstat(realDirStream);
				const baseDirStat = await fsPromises.stat(artifactsDir);

				await expect(assertWindowsStreamOpenable(realDirStream, dirStreamStat, "win32")).resolves.toBeUndefined();
				expect(() => assertWindowsStreamOpenableSync(realDirStream, dirStreamStat, "win32")).not.toThrow();
				await expect(assertWindowsStreamOpenable(realDirStream, baseDirStat, "win32")).resolves.toBeUndefined();
				expect(() => assertWindowsStreamOpenableSync(realDirStream, baseDirStat, "win32")).not.toThrow();
			},
		);
	});

	describe("delimited range lists and colon-suffixed reads and searches", () => {
		it("splits semicolon-delimited range lists and rejects missing colon suffixes across read, search-scope, and file-search", async () => {
			const reader = new ReadTool(createSession());
			const search = new SearchTool(createSession());

			for (const list of ["alpha.ts:raw:2-3;beta.ts", "alpha.ts:raw:2-3; beta.ts", "alpha.ts:raw;beta.ts"]) {
				const result = await reader.execute("read-semicolon-list", { path: list });
				const text = toolResultText(result);
				expect(text).toContain("Note: interpreted as 2 paths:");
				expect(text).toContain("export const a2 = 2;");
				expect(text).toContain("export const b1 = 10;");
			}

			await expect(reader.execute("read-missing-colon-suffix", { path: "alpha.ts:not-a-selector" })).rejects.toThrow(
				"Path 'alpha.ts:not-a-selector' not found",
			);
			await expect(reader.execute("read-missing-dir-suffix", { path: ".artifacts:not-a-selector" })).rejects.toThrow(
				"Path '.artifacts:not-a-selector' not found",
			);

			await expect(
				resolveToolSearchScope({
					rawPaths: ["alpha.ts:not-a-selector"],
					cwd: tmpDir,
					internalUrlAction: "search",
				}),
			).rejects.toThrow("Path not found: alpha.ts:not-a-selector");
			await expect(
				resolveToolSearchScope({
					rawPaths: [".artifacts:not-a-selector"],
					cwd: tmpDir,
					internalUrlAction: "search",
				}),
			).rejects.toThrow("Path not found: .artifacts:not-a-selector");

			await expect(
				search.execute("files-missing-docs-suffix", {
					type: "files",
					input: "apps\\site\\docs:not-a-selector",
				}),
			).rejects.toThrow("Path not found: apps/site/docs:not-a-selector");
			await expect(
				search.execute("files-missing-dir-suffix", {
					type: "files",
					input: ".artifacts:not-a-selector",
				}),
			).rejects.toThrow("Path not found: .artifacts:not-a-selector");
		});

		it.skipIf(NATIVE_ADDON_MISSING_LOCAL)(
			"searches semicolon-delimited range lists across every target",
			async () => {
				const search = new SearchTool(createSession());
				const searchResult = await search.execute("search-semicolon-list", {
					type: "text",
					input: "export const",
					path: "alpha.ts:1-2;beta.ts",
				});
				const searchText = toolResultText(searchResult);
				expect(searchText).toContain("a1 = 1");
				expect(searchText).toContain("a2 = 2");
				expect(searchText).not.toContain("a4 = 4");
				expect(searchText).toContain("b1 = 10");
			},
		);

		it.skipIf(process.platform !== "win32")(
			"splits semicolon range lists and rejects missing file and directory streams even when lstat/stat return the base entry",
			async () => {
				const alphaStat = await fsPromises.stat(alphaFile);
				const archiveStat = await fsPromises.stat(archiveFile);
				const dirStat = await fsPromises.stat(artifactsDir);
				const docsStat = await fsPromises.stat(docsFile);
				stubMissingStreamStatsAsBaseEntries([
					{ basePath: alphaFile, baseStat: alphaStat },
					{ basePath: archiveFile, baseStat: archiveStat },
					{ basePath: artifactsDir, baseStat: dirStat },
					{ basePath: docsFile, baseStat: docsStat },
				]);

				expect(await probeLiteralPathExists("alpha.ts:1-2;beta.ts", tmpDir)).toBe("missing");
				expect(await probeLiteralPathExists("alpha.ts:not-a-selector", tmpDir)).toBe("missing");
				expect(await probeLiteralPathExists("bundle.zip:member.txt", tmpDir)).toBe("missing");
				expect(await probeLiteralPathExists(".artifacts:1-5", tmpDir)).toBe("missing");
				expect(await probeLiteralPathExists(".artifacts:not-a-selector", tmpDir)).toBe("missing");
				expect(await probeLiteralPathExists(".artifacts:1-5;x", tmpDir)).toBe("missing");

				expect(await splitPathAndSelPreferringLiteral(".artifacts:1-5", tmpDir)).toEqual({
					path: ".artifacts",
					sel: "1-5",
				});
				expect(await statCandidateWithSuffix(tmpDir, ".artifacts:not-a-selector", new SuffixSearch())).toBeNull();
				const bareDirCandidate = await statCandidateWithSuffix(tmpDir, ".artifacts", new SuffixSearch());
				expect(bareDirCandidate?.absolutePath).toBe(artifactsDir);
				expect(bareDirCandidate?.stat.isDirectory()).toBe(true);

				expect(await splitDelimitedPathEntry("alpha.ts:1-2;beta.ts", tmpDir)).toEqual(["alpha.ts:1-2", "beta.ts"]);
				expect(splitDelimitedPathEntrySync("alpha.ts:1-2;beta.ts", tmpDir)).toEqual(["alpha.ts:1-2", "beta.ts"]);
				expect(readFilesystemTargets({ path: "alpha.ts:1-2;beta.ts" }, tmpDir)).toEqual([
					"alpha.ts:1-2",
					"beta.ts",
				]);

				expect(await splitDelimitedPathEntry(".artifacts:1-5;x", tmpDir)).toEqual([".artifacts:1-5", "x"]);
				expect(splitDelimitedPathEntrySync(".artifacts:1-5;x", tmpDir)).toEqual([".artifacts:1-5", "x"]);
				expect(readFilesystemTargets({ path: ".artifacts:1-5;x" }, tmpDir)).toEqual([".artifacts:1-5", "x"]);

				const reader = new ReadTool(createSession());
				for (const list of ["alpha.ts:1-2;beta.ts", "alpha.ts:1-2; beta.ts", "alpha.ts:raw;beta.ts"]) {
					const result = await reader.execute("read-win-list", { path: list });
					const text = toolResultText(result);
					expect(text).toContain("Note: interpreted as 2 paths:");
					expect(text).toContain("export const a1 = 1;");
					expect(text).toContain("export const b1 = 10;");
				}

				await expect(
					reader.execute("read-win-missing-suffix", { path: "alpha.ts:not-a-selector" }),
				).rejects.toThrow("Path 'alpha.ts:not-a-selector' not found");
				await expect(
					reader.execute("read-win-missing-dir-suffix", { path: ".artifacts:not-a-selector" }),
				).rejects.toThrow("Path '.artifacts:not-a-selector' not found");

				await expect(
					resolveToolSearchScope({
						rawPaths: ["alpha.ts:not-a-selector"],
						cwd: tmpDir,
						internalUrlAction: "search",
					}),
				).rejects.toThrow("Path not found: alpha.ts:not-a-selector");
				await expect(
					resolveToolSearchScope({
						rawPaths: [".artifacts:not-a-selector"],
						cwd: tmpDir,
						internalUrlAction: "search",
					}),
				).rejects.toThrow("Path not found: .artifacts:not-a-selector");

				const search = new SearchTool(createSession());
				await expect(
					search.execute("files-win-missing-docs-suffix", {
						type: "files",
						input: "apps\\site\\docs:not-a-selector",
					}),
				).rejects.toThrow("Path not found: apps/site/docs:not-a-selector");
				await expect(
					search.execute("files-win-missing-dir-suffix", {
						type: "files",
						input: ".artifacts:not-a-selector",
					}),
				).rejects.toThrow("Path not found: .artifacts:not-a-selector");

				const multiFilesResult = await search.execute("files-win-missing-and-valid", {
					type: "files",
					input: ".artifacts:not-a-selector;alpha.ts",
				});
				const multiFilesText = toolResultText(multiFilesResult);
				expect(multiFilesText).toContain("alpha.ts");
				expect(multiFilesText).toContain("Skipped missing paths: .artifacts:not-a-selector");

				const bareDirFilesResult = await executeFileSearch(
					createSession(),
					{ path: ".artifacts" },
					undefined,
					undefined,
					{
						nativeGlob: async () => ({
							matches: [{ path: "note.txt", fileType: FileType.File, mtime: 1 }],
							totalMatches: 1,
							timedOut: false,
						}),
					},
				);
				expect(bareDirFilesResult.details?.files).toEqual([".artifacts/note.txt"]);
				expect(toolResultText(bareDirFilesResult)).toContain("note.txt");
			},
		);

		it.skipIf(process.platform !== "win32" || NATIVE_ADDON_MISSING_LOCAL)(
			"reads directory range selectors and semicolon lists end to end even when lstat/stat return the base directory",
			async () => {
				const dirStat = await fsPromises.stat(artifactsDir);
				stubMissingStreamStatsAsBaseEntries([{ basePath: artifactsDir, baseStat: dirStat }]);

				const reader = new ReadTool(createSession());
				const dirSelectorResult = await reader.execute("read-win-dir-selector", { path: ".artifacts:1-5" });
				expect(toolResultText(dirSelectorResult)).toContain("note.txt");

				const dirListResult = await reader.execute("read-win-dir-list", { path: ".artifacts:1-5;alpha.ts" });
				const dirListText = toolResultText(dirListResult);
				expect(dirListText).toContain("Note: interpreted as 2 paths:");
				expect(dirListText).toContain("note.txt");
				expect(dirListText).toContain("export const a1 = 1;");
			},
		);
	});
});
