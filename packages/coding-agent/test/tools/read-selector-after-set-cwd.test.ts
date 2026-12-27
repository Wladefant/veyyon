import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveToCwd } from "@veyyon/coding-agent/tools/core/path-utils";
import { ReadTool } from "@veyyon/coding-agent/tools/fs/read";
import { SetCwdTool } from "@veyyon/coding-agent/tools/fs/set-cwd";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { restorePlatform, setPlatform } from "../../../utils/test/helpers/platform-override";
import { toolResultText } from "../helpers/tool-result-text";
import { makeToolSessionAt } from "../helpers/tool-session";

describe("read selectors after changing the session cwd", () => {
	it("reads requested lines through portable, Windows, and drive-case selectors", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "read-selector-set-cwd-"));
		const start = path.join(root, "start");
		const destination = path.join(root, "destination");
		await fs.mkdir(start);
		await fs.mkdir(destination);
		// Plant a stale decoy at the original cwd so relative selector reads fail
		// loudly if resolution ever stays anchored to `start` after `set_cwd`.
		const staleFile = path.join(start, "rel", "file.ts");
		await fs.mkdir(path.dirname(staleFile));
		await fs.writeFile(staleFile, "stale one\nstale two\nstale three\nstale four\n", "utf8");
		const file = path.join(destination, "rel", "file.ts");
		await fs.mkdir(path.dirname(file));
		await fs.writeFile(file, "line one\nline two\nline three\nline four\n", "utf8");
		try {
			const manager = SessionManager.inMemory(start);
			const cwdEvents: Array<{ previous: string; next: string }> = [];
			manager.onCwdChanged((previous, next) => {
				cwdEvents.push({ previous, next });
			});
			const session = makeToolSessionAt(start, {
				setCwd: (cwd, options) => manager.setCwd(cwd, options),
			});
			Object.defineProperty(session, "cwd", { get: () => manager.getCwd(), configurable: true });
			const setCwdTool = new SetCwdTool(session);
			const setCwdPath =
				process.platform === "win32"
					? path
							.resolve(destination)
							.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
							.replaceAll("\\", "/")
					: destination;
			const moved = await setCwdTool.execute("set-cwd", { path: setCwdPath });
			expect(manager.getCwd()).toBe(path.resolve(destination));
			expect(toolResultText(moved)).toContain(path.resolve(destination));
			expect(cwdEvents).toEqual([{ previous: path.resolve(start), next: path.resolve(destination) }]);

			// Calling set_cwd again with canonical casing must be a no-op rather than
			// recording a duplicate move across Windows drive-letter case.
			const repeat = await setCwdTool.execute("set-cwd-repeat", { path: path.resolve(destination) });
			expect(manager.getCwd()).toBe(path.resolve(destination));
			expect(toolResultText(repeat)).toContain("Cwd stays at");
			expect(cwdEvents).toHaveLength(1);

			const reader = new ReadTool(session);
			const targets = [
				"rel/file.ts:2-3",
				`${file}:2-3`,
				...(process.platform === "win32"
					? [
							`${file.replaceAll("/", "\\")}:2-3`,
							`${file.replaceAll("\\", "/")}:2-3`,
							"rel\\file.ts:2-3",
							`${path
								.resolve(destination)
								.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
								.replaceAll("\\", "/")}/rel/file.ts:2-3`,
						]
					: []),
			];
			for (const target of targets) {
				const result = await reader.execute("read", { path: target });
				const text = toolResultText(result);
				expect(text).not.toContain("stale");
				expect(text).toContain("line two");
				expect(text).toContain("line three");
				expect(text).toContain("2:line two");
				expect(text).toContain("3:line three");
			}

			const rawRange = await reader.execute("read-raw", { path: "rel/file.ts:raw:2-3" });
			expect(toolResultText(rawRange)).toBe("line two\nline three");

			const multiRange = await reader.execute("read-multi", { path: "rel/file.ts:2-2,4-4" });
			const multiText = toolResultText(multiRange);
			expect(multiText).toContain("2:line two");
			expect(multiText).toContain("4:line four");
			expect(multiText).not.toContain("stale");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("normalizes lowercase Windows drive letters and extended-length prefixes directly in resolveToCwd", () => {
		setPlatform("win32");
		try {
			expect(resolveToCwd("c:/repo/src/file.ts", "C:\\other")).toBe("C:/repo/src/file.ts");
			expect(resolveToCwd("c:\\repo\\src\\file.ts", "C:\\other")).toBe("C:\\repo\\src\\file.ts");
			expect(resolveToCwd("rel/file.ts", "c:\\repo")).toBe("C:\\repo\\rel\\file.ts");
			expect(resolveToCwd("rel\\f.ts", "\\\\?\\c:\\repo")).toBe("C:\\repo\\rel\\f.ts");
			expect(resolveToCwd("rel/f.ts", "\\\\?\\c:\\repo")).toBe("C:\\repo\\rel\\f.ts");
			expect(resolveToCwd("rel\\f.ts", "\\\\?\\UNC\\server\\share")).toBe("\\\\server\\share\\rel\\f.ts");
			expect(resolveToCwd("/", "c:\\repo")).toBe("C:\\repo");
			expect(resolveToCwd("/", "\\\\?\\c:\\repo")).toBe("C:\\repo");
			expect(resolveToCwd("/", "\\\\?\\UNC\\server\\share")).toBe("\\\\server\\share");
			expect(resolveToCwd("\\\\?\\c:\\repo\\file.ts", "C:\\other")).toBe("C:\\repo\\file.ts");
		} finally {
			restorePlatform();
		}
	});

	it("normalizes an embedder session's raw Windows cwd directly in SetCwdTool", async () => {
		setPlatform("win32");
		try {
			const lowerSession = makeToolSessionAt("c:\\workspace\\proj", {
				setCwd: async () => "C:\\workspace\\proj",
			});
			lowerSession.cwd = "c:\\workspace\\proj";
			const lowerTool = new SetCwdTool(lowerSession);

			expect(lowerTool.formatApprovalDetails({ path: "c:/workspace/next" })).toEqual([
				"Working directory: C:\\workspace\\proj → C:/workspace/next",
			]);

			const noopResult = await lowerTool.execute("set-cwd-embedder-noop", { path: "C:\\workspace\\proj" });
			expect(noopResult.details?.previous).toBe("C:\\workspace\\proj");
			expect(toolResultText(noopResult)).toContain("Cwd stays at C:\\workspace\\proj");

			const verbatimSession = makeToolSessionAt("\\\\?\\c:\\workspace\\proj", {
				setCwd: async () => "C:\\workspace\\proj",
			});
			verbatimSession.cwd = "\\\\?\\c:\\workspace\\proj";
			const verbatimTool = new SetCwdTool(verbatimSession);
			const verbatimResult = await verbatimTool.execute("set-cwd-embedder-verbatim", {
				path: "C:\\workspace\\proj",
			});
			expect(verbatimResult.details?.previous).toBe("C:\\workspace\\proj");
			expect(toolResultText(verbatimResult)).toContain("Cwd stays at C:\\workspace\\proj");
		} finally {
			restorePlatform();
		}
	});
});
