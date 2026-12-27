/**
 * WHY: A local Windows binary-only build (`bun scripts/build-binary.ts`) ran with a
 * Bun runtime below `MIN_BUN_VERSION`, finished with exit 0 after gigabytes of work,
 * and wrote an executable that immediately failed at launch (`Bun runtime must be >=
 * 1.4.3 (found v1.4.2)`). Two further structural defects sat on the same build path:
 * child generator commands invoked bare `"bun"` through `PATH` instead of the active
 * `process.execPath`, and `compileCodingAgent` ran the 1,200+ entrypoint legacy-Pi
 * export `Bun.build` prepass in the same process right before `Bun.build({ compile })`,
 * keeping Pass 1's bundler memory committed inside the compiling process.
 *
 * THE CLASS THIS CLOSES:
 * 1. Building a standalone binary with any Bun version below `MIN_BUN_VERSION` —
 *    caught before codegen, before reading the stats archive, and before `Bun.build`.
 * 2. Child `bun` invocations drifting to a different `bun` on `PATH` (including
 *    Windows case-insensitive `Path`/`PATH` collisions) instead of `process.execPath`.
 * 3. Running the legacy-Pi export prepass in an isolated subprocess diverging from
 *    in-process export discovery, dropping structured `file:line:column` diagnostics,
 *    or leaking scratch IPC directories.
 *
 * WHAT IT DOES NOT CATCH: Full standalone executable compilation (`Bun.build({ compile })`),
 * Windows Job Object peak commit-charge measurement, or `--version`/RPC smoke execution
 * of a produced binary.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@veyyon/utils";
import { MIN_BUN_VERSION } from "@veyyon/utils/dirs";
import {
	assertSupportedBunVersion,
	compileCodingAgent,
	resolveBunSubprocess,
	runBunSubprocess,
} from "../scripts/compile-binary";
import {
	type BundledPiEntry,
	createLegacyPiVirtualModulePlugin,
	interpretPrepassSubprocessResult,
	resolveBundledPiExports,
	resolveBundledPiExportsInSubprocess,
} from "../scripts/legacy-pi-virtual-module";

const tempDirs: TempDir[] = [];

function createScratch(prefix: string): TempDir {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		tempDirs.pop()?.removeSync();
	}
});

describe("binary build Bun runtime version guard", () => {
	it("rejects Bun 1.4.2 against 1.4.3 and any runtime below the required floor", () => {
		for (const older of ["1.4.2", "1.3.14", "0.9.9", "1.4.3-canary.1"]) {
			expect(() => assertSupportedBunVersion(older, "1.4.3")).toThrow(
				new RegExp(`Bun runtime must be >= 1\\.4\\.3.*found v${older.replaceAll(".", "\\.")}`),
			);
		}
	});

	it("accepts Bun versions equal to or newer than the required floor", () => {
		for (const supported of ["1.4.3", "1.4.4", "1.5.0", "2.0.0"]) {
			expect(() => assertSupportedBunVersion(supported, "1.4.3")).not.toThrow();
		}
		expect(() => assertSupportedBunVersion(Bun.version, MIN_BUN_VERSION)).not.toThrow();
	});

	it("fails compileCodingAgent on an unsupported Bun runtime before reading build inputs", async () => {
		const scratch = createScratch("@veyyon-compile-bun-guard-");
		const statsArchive = path.join(scratch.path(), "apps", "stats", "src", "embedded-client.generated.txt");
		await fs.mkdir(path.dirname(statsArchive), { recursive: true });
		await fs.writeFile(statsArchive, "", "utf8");

		const baseOptions = {
			repoRoot: scratch.path(),
			entrypoint: path.join(scratch.path(), "cli.ts"),
			outfile: path.join(scratch.path(), "dist", "vey"),
			transformersVersion: "4.2.0",
		};

		await expect(compileCodingAgent({ ...baseOptions, minBunVersion: "99.0.0" })).rejects.toThrow(
			/Bun runtime must be >= 99\.0\.0/,
		);
		// Control: once the runtime floor passes, compileCodingAgent proceeds to the next preflight gate.
		await expect(compileCodingAgent({ ...baseOptions, minBunVersion: MIN_BUN_VERSION })).rejects.toThrow(
			/Embedded stats client archive is empty/,
		);
	});
});

describe("binary build child Bun pinning", () => {
	it("pins bare bun to execPath and prepends its directory on POSIX without mutating caller env", () => {
		const callerEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", KEEP: "1" };
		const resolved = resolveBunSubprocess(["bun", "run", "gen:mupdf"], callerEnv, "/opt/bun-1.4.3/bin/bun", "linux");

		expect(resolved.command).toEqual(["/opt/bun-1.4.3/bin/bun", "run", "gen:mupdf"]);
		expect(resolved.env.PATH).toBe("/opt/bun-1.4.3/bin:/usr/bin:/bin");
		expect(resolved.env.KEEP).toBe("1");
		expect(callerEnv.PATH).toBe("/usr/bin:/bin");
	});

	it("leaves non-bun commands unchanged while keeping the active Bun directory first on PATH", () => {
		const resolved = resolveBunSubprocess(
			["codesign", "--force", "--sign", "-", "/tmp/vey"],
			{ PATH: "/usr/bin" },
			"/opt/bun-1.4.3/bin/bun",
			"darwin",
		);
		expect(resolved.command).toEqual(["codesign", "--force", "--sign", "-", "/tmp/vey"]);
		expect(resolved.env.PATH).toBe("/opt/bun-1.4.3/bin:/usr/bin");
	});

	it("consolidates Windows Path/PATH keys with explicit override precedence and case-insensitive deduplication", () => {
		const mixed = resolveBunSubprocess(
			["bun", "--cwd=../../apps/stats", "run", "gen:stats"],
			{
				Path: "C:\\old\\bun;C:\\Windows\\System32",
				PATH: "C:\\extra\\bin;c:\\windows\\system32\\",
			},
			"C:\\custom\\bun-1.4.3\\bun.exe",
			"win32",
		);
		expect(mixed.command).toEqual(["C:\\custom\\bun-1.4.3\\bun.exe", "--cwd=../../apps/stats", "run", "gen:stats"]);
		const pathKeys = Object.keys(mixed.env).filter(key => key.toLowerCase() === "path");
		expect(pathKeys).toEqual(["Path"]);
		expect(mixed.env.Path).toBe("C:\\custom\\bun-1.4.3;C:\\extra\\bin;c:\\windows\\system32\\;C:\\old\\bun");

		const alreadyFirst = resolveBunSubprocess(
			["bun", "run", "gen:mupdf"],
			{ Path: "c:\\custom\\bun-1.4.3\\;C:\\Windows\\System32" },
			"C:\\custom\\bun-1.4.3\\bun.exe",
			"win32",
		);
		expect(alreadyFirst.env.Path).toBe("c:\\custom\\bun-1.4.3\\;C:\\Windows\\System32");

		const movedToFront = resolveBunSubprocess(
			["bun", "run", "gen:mupdf"],
			{ Path: "C:\\Windows\\System32;c:\\custom\\bun-1.4.3\\" },
			"C:\\custom\\bun-1.4.3\\bun.exe",
			"win32",
		);
		expect(movedToFront.env.Path).toBe("C:\\custom\\bun-1.4.3;C:\\Windows\\System32");
	});

	it("does not prepend a relative dot directory when execPath is non-absolute", () => {
		const resolved = resolveBunSubprocess(["bun", "run", "gen:mupdf"], { PATH: "/usr/bin" }, "bun", "linux");
		expect(resolved.command).toEqual(["bun", "run", "gen:mupdf"]);
		expect(resolved.env.PATH).toBe("/usr/bin");
	});

	it("executes process.execPath even when a shadow bun sits earlier on PATH", async () => {
		const scratch = createScratch("@veyyon-run-bun-pin-");
		const shadowBin = path.join(scratch.path(), "shadow-bin");
		const marker = path.join(scratch.path(), "observed.json");
		await fs.mkdir(shadowBin, { recursive: true });
		if (process.platform === "win32") {
			await fs.writeFile(path.join(shadowBin, "bun.cmd"), "@exit /b 42\r\n", "utf8");
		} else {
			const shadowBun = path.join(shadowBin, "bun");
			await fs.writeFile(shadowBun, "#!/bin/sh\nexit 42\n", "utf8");
			await fs.chmod(shadowBun, 0o755);
		}

		const existingPath =
			Object.entries(process.env).find(([key]) =>
				process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH",
			)?.[1] ?? "";
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${shadowBin}${path.delimiter}${existingPath}`,
		};
		const probeScript = [
			'const fs = require("node:fs");',
			'const pathKey = Object.keys(process.env).find(k => process.platform === "win32" ? k.toLowerCase() === "path" : k === "PATH") ?? "PATH";',
			`fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ execPath: process.execPath, pathValue: process.env[pathKey] ?? "" }));`,
		].join(" ");

		await runBunSubprocess(["bun", "-e", probeScript], { cwd: scratch.path(), env });

		const observed = JSON.parse(await fs.readFile(marker, "utf8")) as { execPath: string; pathValue: string };
		expect(observed.execPath).toBe(process.execPath);
		const pathEntries = observed.pathValue.split(path.delimiter);
		const firstEntry = pathEntries[0] ?? "";
		const secondEntry = pathEntries[1] ?? "";
		const normalize = (value: string): string => {
			const trimmed = value.replace(/[\\/]+$/, "") || value;
			return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
		};
		expect(normalize(firstEntry)).toBe(normalize(path.dirname(process.execPath)));
		expect(normalize(secondEntry)).toBe(normalize(shadowBin));

		await expect(runBunSubprocess(["bun", "-e", "process.exit(7)"], { cwd: scratch.path(), env })).rejects.toThrow(
			/exit code 7/,
		);
	});
});

describe("isolated legacy-Pi export prepass subprocess", () => {
	it("matches in-process export discovery across ESM, star-reexport, default, empty, and CommonJS fixtures", async () => {
		const scratch = createScratch("@veyyon-isolated-prepass-");
		const tempRoot = createScratch("@veyyon-isolated-prepass-tmp-").path();
		const fixtures: Record<string, string> = {
			"named.ts": "export const alpha = 1;\nexport function beta() { return 2; }\n",
			"star.ts": 'export * from "./named";\nexport const gamma = 3;\n',
			"default-and-named.ts": "export default { ok: true };\nexport const named = 4;\n",
			"empty.ts": "",
			"commonjs.cjs": "module.exports = { cjs: 1 };\n",
		};
		const entries: BundledPiEntry[] = [];
		for (const [name, content] of Object.entries(fixtures)) {
			const file = path.join(scratch.path(), name);
			await fs.writeFile(file, content, "utf8");
			entries.push({ key: `fixture/${name}`, importSpecifier: file });
		}

		const [inProcess, isolated] = await Promise.all([
			resolveBundledPiExports(entries, []),
			resolveBundledPiExportsInSubprocess(entries, [], { tempRoot }),
		]);

		const normalize = (modules: typeof inProcess) =>
			modules.map(module => ({
				...module,
				exports: module.exports === null ? null : [...module.exports].sort(),
			}));
		expect(normalize(isolated)).toEqual(normalize(inProcess));
		expect(normalize(isolated).find(module => module.key === "fixture/star.ts")?.exports).toEqual([
			"alpha",
			"beta",
			"gamma",
		]);
		expect(normalize(isolated).find(module => module.key === "fixture/commonjs.cjs")?.exports).toBeNull();
		expect(await fs.readdir(tempRoot)).toEqual([]);
	});

	it("preserves structured file:line:column diagnostics and cleans up temp files on failure", async () => {
		const scratch = createScratch("@veyyon-isolated-prepass-fail-");
		const tempRoot = createScratch("@veyyon-isolated-prepass-fail-tmp-").path();
		const file = path.join(scratch.path(), "duplicate.ts");
		await fs.writeFile(file, "export const repeated = 1;\nexport const repeated = 2;\n", "utf8");

		await expect(
			resolveBundledPiExportsInSubprocess([{ key: "fixture/duplicate", importSpecifier: file }], [], { tempRoot }),
		).rejects.toThrow(/duplicate\.ts:2:\d+: [^\n]*repeated/);
		expect(await fs.readdir(tempRoot)).toEqual([]);
	});

	it("cleans up temp files and surfaces spawn errors when the prepass executable cannot launch", async () => {
		const scratch = createScratch("@veyyon-isolated-prepass-spawn-err-");
		const tempRoot = createScratch("@veyyon-isolated-prepass-spawn-tmp-").path();
		const file = path.join(scratch.path(), "ok.ts");
		await fs.writeFile(file, "export const ok = 1;\n", "utf8");

		await expect(
			resolveBundledPiExportsInSubprocess([{ key: "fixture/ok", importSpecifier: file }], [], {
				execPath: path.join(scratch.path(), "nonexistent-bun-binary"),
				tempRoot,
			}),
		).rejects.toThrow(/ENOENT|not found|spawn/i);
		expect(await fs.readdir(tempRoot)).toEqual([]);
	});

	it("defaults createLegacyPiVirtualModulePlugin to subprocess isolation and honors execPath", async () => {
		const scratch = createScratch("@veyyon-plugin-default-isolate-");
		const tempRoot = createScratch("@veyyon-plugin-default-isolate-tmp-").path();

		await expect(
			createLegacyPiVirtualModulePlugin([], {
				execPath: path.join(scratch.path(), "nonexistent-bun-binary"),
				tempRoot,
			}),
		).rejects.toThrow(/ENOENT|not found|spawn/i);
		expect(await fs.readdir(tempRoot)).toEqual([]);
	});

	it("reports subprocess exit/signal/stderr instead of raw SyntaxError when output.json is truncated on crash", () => {
		expect(() =>
			interpretPrepassSubprocessResult('{"ok":true,"modules":[', {
				code: 137,
				signal: null,
				stderr: "fatal: out of memory",
			}),
		).toThrow("Bundled Pi export prepass subprocess failed (exit code 137)\nfatal: out of memory");

		expect(() =>
			interpretPrepassSubprocessResult('{"ok":', {
				code: null,
				signal: "SIGKILL",
				stderr: "killed while writing output",
			}),
		).toThrow("Bundled Pi export prepass subprocess failed (signal SIGKILL)\nkilled while writing output");

		expect(() =>
			interpretPrepassSubprocessResult('{"ok":true,"modules":[', {
				code: 0,
				signal: null,
				stderr: "",
			}),
		).toThrow(SyntaxError);
	});

	it("appends non-empty stderr to structured ok:false prepass failures", () => {
		expect(() =>
			interpretPrepassSubprocessResult(
				JSON.stringify({ ok: false, message: "Bundled Pi export pass failed:\nduplicate.ts:2:14: repeated" }),
				{
					code: 1,
					signal: null,
					stderr: "warning: bundler stderr detail",
				},
			),
		).toThrow("Bundled Pi export pass failed:\nduplicate.ts:2:14: repeated\nwarning: bundler stderr detail");

		expect(() =>
			interpretPrepassSubprocessResult(JSON.stringify({ ok: false, message: "export pass failed" }), {
				code: 1,
				signal: null,
				stderr: "",
			}),
		).toThrow(/^export pass failed$/);
	});
});
