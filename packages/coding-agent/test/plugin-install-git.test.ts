/**
 * Install-from-git tests for `PluginManager.install`.
 *
 * Strategy: spy on the six `@veyyon/utils` plugin-path getters so the
 * manager points at a temp directory tree, then spy on `Bun.spawn` so we can
 * simulate `bun install <git-spec>`'s side effects (writing the dep into
 * `plugins/package.json` under its real name, and dropping a matching
 * `node_modules/<name>/package.json`). This exercises the real
 * `PluginManager.install` end-to-end without hitting the network.
 *
 * `vi.spyOn` + `vi.restoreAllMocks()` is the same pattern used by
 * `test/tools/report-tool-issue.test.ts` (which spies on
 * `piUtils.getInstallId`), so we know namespace spying on `pi-utils` exports
 * propagates through to consumers of the barrel re-exports. The
 * `vi.spyOn(Bun, "spawn")` mock follows `test/git-process-config.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PluginManager } from "@veyyon/coding-agent/extensibility/plugins/manager";
import * as runtimeConfigModule from "@veyyon/kernel/loader/plugins/runtime-config";
import type { PluginRuntimeConfig, PluginRuntimeState } from "@veyyon/kernel/loader/plugins/types";
import * as piUtils from "@veyyon/utils";
import { removeWithRetries } from "@veyyon/utils";
import type { Subprocess } from "bun";

function textStream(text: string): ReadableStream<Uint8Array> {
	const body = new Response(text).body;
	if (!body) {
		throw new Error("Failed to create response stream");
	}
	return body;
}

function emptyStream(): ReadableStream<Uint8Array> {
	const body = new Response("").body;
	if (!body) {
		throw new Error("Failed to create empty response stream");
	}
	return body;
}

async function runCommand(command: string[], cwd: string): Promise<string> {
	const proc = Bun.spawn(command, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (exitCode !== 0) {
		throw new Error(`${command.join(" ")} failed (${exitCode}): ${stderr}`);
	}
	return stdout.trim();
}

// The real `Bun.spawn`, captured before any spy exists.
const realBunSpawn = Bun.spawn;

/**
 * Intercept the manager's `bun …` invocations and hand every other spawn back to
 * the real one.
 *
 * A mock that answered EVERY call in the process was answering calls that are not
 * this suite's: `node:child_process` routes through `Bun.spawn`, so the CPU-limit
 * support probe arrived here with an options object where the mock expected an argv
 * array, and its `expect(cmd[0]).toBe("bun")` failed on a command the case never
 * issued. Delegating keeps the assertions pointed at the argv the manager builds.
 */
function mockBunSpawn(handle: (cmd: string[]) => Subprocess): void {
	vi.spyOn(Bun, "spawn").mockImplementation(((first: unknown, options?: unknown) => {
		if (!Array.isArray(first) || first[0] !== "bun") {
			return (realBunSpawn as unknown as (cmd: unknown, options?: unknown) => Subprocess)(first, options);
		}
		return handle(first as string[]);
	}) as typeof Bun.spawn);
}

describe("PluginManager.install with git sources", () => {
	let tmpRoot: string;
	let pluginsDir: string;
	let pluginsNodeModules: string;
	let pluginsPkgJson: string;

	beforeEach(async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-plugin-git-"));
		pluginsDir = path.join(tmpRoot, "plugins");
		pluginsNodeModules = path.join(pluginsDir, "node_modules");
		pluginsPkgJson = path.join(pluginsDir, "package.json");
		await fs.mkdir(pluginsNodeModules, { recursive: true });

		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		vi.spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(pluginsNodeModules);
		vi.spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(pluginsPkgJson);
		vi.spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(tmpRoot, "veyyon-plugins.lock.json"));
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(tmpRoot);
		vi.spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(tmpRoot, "plugin-overrides.json"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(tmpRoot);
	});

	test("installs from github: shorthand and resolves real package name from deps diff", async () => {
		// Seed the plugins manifest so install()'s `depsBefore` snapshot is empty
		// rather than triggering #ensurePackageJson's bootstrap path.
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
		);

		mockBunSpawn((cmd: string[]) => {
			// Verify the manager forwards the spec verbatim to bun install.
			expect(cmd[0]).toBe("bun");
			expect(cmd[1]).toBe("install");
			expect(cmd[2]).toBe("github:foo/bar");

			// Simulate the on-disk side effects bun install produces for a git
			// source: a new dep keyed by the package's own `name` field, plus
			// the corresponding entry under node_modules.
			const prepare = (async () => {
				await Bun.write(
					pluginsPkgJson,
					JSON.stringify(
						{
							name: "veyyon-plugins",
							private: true,
							dependencies: { "real-name": "github:foo/bar" },
						},
						null,
						2,
					),
				);
				const installedDir = path.join(pluginsNodeModules, "real-name");
				await fs.mkdir(installedDir, { recursive: true });
				await Bun.write(
					path.join(installedDir, "package.json"),
					JSON.stringify({ name: "real-name", version: "0.1.0" }, null, 2),
				);
			})();

			return {
				pid: 1,
				stdout: emptyStream(),
				stderr: emptyStream(),
				exited: prepare.then(() => 0),
			} as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const result = await mgr.install("github:foo/bar");

		expect(result.name).toBe("real-name");
		expect(result.version).toBe("0.1.0");
		expect(result.enabled).toBe(true);
		expect(result.path).toBe(path.join(pluginsNodeModules, "real-name"));
	});

	test("normalizes non-GitHub shorthand before invoking bun install", async () => {
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
		);

		mockBunSpawn((cmd: string[]) => {
			expect(cmd[0]).toBe("bun");
			expect(cmd[1]).toBe("install");
			expect(cmd[2]).toBe("https://gitlab.com/group/sub/project#v1.0.0");

			const prepare = (async () => {
				await Bun.write(
					pluginsPkgJson,
					JSON.stringify(
						{
							name: "veyyon-plugins",
							private: true,
							dependencies: {
								"gitlab-plugin": "git+https://gitlab.com/group/sub/project.git#v1.0.0",
							},
						},
						null,
						2,
					),
				);
				const installedDir = path.join(pluginsNodeModules, "gitlab-plugin");
				await fs.mkdir(installedDir, { recursive: true });
				await Bun.write(
					path.join(installedDir, "package.json"),
					JSON.stringify({ name: "gitlab-plugin", version: "1.0.0" }, null, 2),
				);
			})();

			return {
				pid: 1,
				stdout: emptyStream(),
				stderr: emptyStream(),
				exited: prepare.then(() => 0),
			} as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const result = await mgr.install("gitlab:group/sub/project#v1.0.0");

		expect(result.name).toBe("gitlab-plugin");
		expect(result.version).toBe("1.0.0");
	});

	test("refreshes Bun's git cache before updating a re-installed github plugin (#3063)", async () => {
		// Seed plugins/package.json + node_modules with a previously-installed
		// github plugin. `findGitPackageName` matches the new install spec to
		// this existing dep (by repository identity), which is the signal the
		// manager uses to trigger the lockfile-refresh follow-up.
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify(
				{
					name: "veyyon-plugins",
					private: true,
					dependencies: { "stale-plugin": "github:foo/bar" },
				},
				null,
				2,
			),
		);
		const seedDir = path.join(pluginsNodeModules, "stale-plugin");
		await fs.mkdir(seedDir, { recursive: true });
		await Bun.write(
			path.join(seedDir, "package.json"),
			JSON.stringify({ name: "stale-plugin", version: "0.1.0" }, null, 2),
		);
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(cacheDir);

		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			if (cmd[1] === "install") {
				// `bun install <same spec>` is a no-op on the lockfile pin —
				// the manager must NOT rely on this call to refresh the commit.
				// Leave package.json and node_modules untouched so the test
				// fails loudly if the manager skips the follow-up `bun update`.
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: Promise.resolve(0),
				} as Subprocess;
			}
			if (cmd[1] === "pm") {
				const stdout = new Response(`${cacheDir}\n`).body;
				if (!stdout) throw new Error("Failed to create cache path stream");
				return {
					pid: 2,
					stdout,
					stderr: emptyStream(),
					exited: Promise.resolve(0),
				} as Subprocess;
			}
			// The follow-up call: simulate bun resolving the upstream HEAD to a
			// newer commit and bumping the on-disk version. The manager should
			// read the new version from package.json after this step returns.
			expect(cmd).toEqual(["bun", "update", "stale-plugin"]);
			const prepare = (async () => {
				await Bun.write(
					path.join(seedDir, "package.json"),
					JSON.stringify({ name: "stale-plugin", version: "0.1.6" }, null, 2),
				);
			})();
			return {
				pid: 3,
				stdout: emptyStream(),
				stderr: emptyStream(),
				exited: prepare.then(() => 0),
			} as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const result = await mgr.install("github:foo/bar");

		expect(result.version).toBe("0.1.6");
		expect(spawnedCommands).toEqual([
			["bun", "install", "github:foo/bar"],
			["bun", "pm", "cache"],
			["bun", "update", "stale-plugin"],
		]);
	});

	test("removes an existing pinned git dependency before installing the unpinned source (#4960)", async () => {
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify(
				{
					name: "veyyon-plugins",
					private: true,
					dependencies: { "replaced-plugin": "github:foo/bar#v1.0.0" },
				},
				null,
				2,
			),
		);
		const seedDir = path.join(pluginsNodeModules, "replaced-plugin");
		await fs.mkdir(seedDir, { recursive: true });
		await Bun.write(
			path.join(seedDir, "package.json"),
			JSON.stringify({ name: "replaced-plugin", version: "1.0.0" }, null, 2),
		);

		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			if (cmd[1] === "install") {
				expect(cmd).toEqual(["bun", "install", "github:foo/bar"]);
				const prepare = (async () => {
					const packageJson = await Bun.file(pluginsPkgJson).json();
					expect(packageJson.dependencies?.["replaced-plugin"]).toBeUndefined();

					await Bun.write(
						pluginsPkgJson,
						JSON.stringify(
							{
								name: "veyyon-plugins",
								private: true,
								dependencies: { "replaced-plugin": "github:foo/bar" },
							},
							null,
							2,
						),
					);
					await Bun.write(
						path.join(seedDir, "package.json"),
						JSON.stringify({ name: "replaced-plugin", version: "1.1.0" }, null, 2),
					);
				})();
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: prepare.then(() => 0),
				} as Subprocess;
			}

			if (cmd[1] === "pm") {
				expect(cmd).toEqual(["bun", "pm", "cache"]);
				return {
					pid: 3,
					stdout: textStream(path.join(tmpRoot, "no-such-bun-cache")),
					stderr: emptyStream(),
					exited: Promise.resolve(0),
				} as Subprocess;
			}

			expect(cmd).toEqual(["bun", "update", "replaced-plugin"]);
			return {
				pid: 2,
				stdout: emptyStream(),
				stderr: emptyStream(),
				exited: Promise.resolve(0),
			} as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const result = await mgr.install("github:foo/bar");

		expect(result.name).toBe("replaced-plugin");
		expect(result.version).toBe("1.1.0");
		expect(spawnedCommands[0]).toEqual(["bun", "install", "github:foo/bar"]);
		const packageJson = await Bun.file(pluginsPkgJson).json();
		expect(packageJson.dependencies).toEqual({ "replaced-plugin": "github:foo/bar" });
	});

	test("first-time github install does NOT run `bun update` (no existing pin to refresh)", async () => {
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
		);

		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			expect(cmd[1]).toBe("install");
			const prepare = (async () => {
				await Bun.write(
					pluginsPkgJson,
					JSON.stringify(
						{
							name: "veyyon-plugins",
							private: true,
							dependencies: { "fresh-plugin": "github:foo/bar" },
						},
						null,
						2,
					),
				);
				const installedDir = path.join(pluginsNodeModules, "fresh-plugin");
				await fs.mkdir(installedDir, { recursive: true });
				await Bun.write(
					path.join(installedDir, "package.json"),
					JSON.stringify({ name: "fresh-plugin", version: "0.1.6" }, null, 2),
				);
			})();
			return {
				pid: 1,
				stdout: emptyStream(),
				stderr: emptyStream(),
				exited: prepare.then(() => 0),
			} as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		await mgr.install("github:foo/bar");

		expect(spawnedCommands).toEqual([["bun", "install", "github:foo/bar"]]);
	});

	test("drains stdout/stderr concurrently with proc.exited (pipe-buffer deadlock, #4230)", async () => {
		// Model the OS-pipe semantics that caused the deadlock: `exited` cannot
		// resolve until both pipes have been read. If PluginManager.install
		// awaits `exited` before starting to drain either stream, this test
		// hangs — which we catch with Promise.race + a short timeout.
		await Bun.write(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
		);

		const makeGatedStream = (payload: string): { stream: ReadableStream<Uint8Array>; drained: Promise<void> } => {
			const { promise: drained, resolve: onDrained } = Promise.withResolvers<void>();
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new TextEncoder().encode(payload));
					controller.close();
					onDrained();
				},
			});
			return { stream, drained };
		};

		mockBunSpawn((cmd: string[]) => {
			expect(cmd).toEqual(["bun", "install", "github:foo/bar"]);
			const { stream: stdout, drained: stdoutDrained } = makeGatedStream("progress\n");
			const { stream: stderr, drained: stderrDrained } = makeGatedStream("");
			const exited = Promise.all([stdoutDrained, stderrDrained]).then(async () => {
				await Bun.write(
					pluginsPkgJson,
					JSON.stringify(
						{
							name: "veyyon-plugins",
							private: true,
							dependencies: { "real-name": "github:foo/bar" },
						},
						null,
						2,
					),
				);
				const installedDir = path.join(pluginsNodeModules, "real-name");
				await fs.mkdir(installedDir, { recursive: true });
				await Bun.write(
					path.join(installedDir, "package.json"),
					JSON.stringify({ name: "real-name", version: "0.1.0" }, null, 2),
				);
				return 0;
			});
			return { pid: 1, stdout, stderr, exited } as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const installed = await Promise.race([
			mgr.install("github:foo/bar"),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("install deadlocked")), 2000)),
		]);
		expect(installed.name).toBe("real-name");
	});

	test("refreshes Bun's cached git clone before updating an existing plugin (#5401)", async () => {
		const sourceDir = path.join(tmpRoot, "source");
		const httpRoot = path.join(tmpRoot, "http");
		const remoteDir = path.join(httpRoot, "testuser", "remote.git");
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(sourceDir, { recursive: true });
		await fs.mkdir(path.dirname(remoteDir), { recursive: true });
		await runCommand(["git", "init", "-b", "main"], sourceDir);
		await runCommand(["git", "config", "user.name", "Plugin test"], sourceDir);
		await runCommand(["git", "config", "user.email", "plugin-test@example.com"], sourceDir);
		await Bun.write(
			path.join(sourceDir, "package.json"),
			JSON.stringify({ name: "@test/pi-package", version: "1.0.0" }, null, 2),
		);
		await runCommand(["git", "add", "package.json"], sourceDir);
		await runCommand(["git", "commit", "-m", "version A"], sourceDir);
		await runCommand(["git", "clone", "--bare", sourceDir, remoteDir], tmpRoot);
		await runCommand(["git", "update-server-info"], remoteDir);

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
				const filePath = path.resolve(httpRoot, relativePath);
				if (!filePath.startsWith(`${httpRoot}${path.sep}`)) {
					return new Response("Not found", { status: 404 });
				}
				try {
					return new Response(await Bun.file(filePath).arrayBuffer(), {
						headers: { "Content-Type": "application/octet-stream" },
					});
				} catch {
					return new Response("Not found", { status: 404 });
				}
			},
		});

		try {
			await Bun.write(
				pluginsPkgJson,
				JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
			);
			await Bun.write(path.join(pluginsDir, "bunfig.toml"), `[install.cache]\ndir = ${JSON.stringify(cacheDir)}\n`);
			const spec = `git+http://127.0.0.1:${server.port}/testuser/remote.git#main`;
			const mgr = new PluginManager(tmpRoot);
			expect((await mgr.install(spec)).version).toBe("1.0.0");

			await Bun.write(
				path.join(sourceDir, "package.json"),
				JSON.stringify({ name: "@test/pi-package", version: "2.0.0" }, null, 2),
			);
			await runCommand(["git", "add", "package.json"], sourceDir);
			await runCommand(["git", "commit", "-m", "version B"], sourceDir);
			await runCommand(["git", "push", remoteDir, "main"], sourceDir);
			await runCommand(["git", "update-server-info"], remoteDir);

			const reinstalled = await mgr.install(spec);
			expect(reinstalled.version).toBe("2.0.0");
		} finally {
			await server.stop(true);
		}
	});

	/**
	 * A refused source installs nothing and says so.
	 *
	 * Both rows used to assert a phrase ("Invalid characters in plugin source") that no
	 * longer appears anywhere, so they were red while the refusal itself worked. The
	 * shape asserted here is the operator contract every refusal in `install` shares:
	 * the rejected input is echoed back, the message states nothing was installed, and
	 * it names the edit that fixes it. The manifest is read afterwards because a claim
	 * that nothing was installed is worth nothing on its own.
	 */
	const refusedSources: Array<{ source: string; because: string }> = [
		{ source: "Invalid Name With Spaces", because: "not a valid npm package name" },
		{ source: "github:foo/bar; rm -rf /", because: "contains shell punctuation" },
	];
	for (const { source, because } of refusedSources) {
		test(`refuses ${JSON.stringify(source)} and installs nothing`, async () => {
			await Bun.write(
				pluginsPkgJson,
				JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: {} }, null, 2),
			);
			const mgr = new PluginManager(tmpRoot);

			await expect(mgr.install(source)).rejects.toThrow(because);
			await expect(mgr.install(source)).rejects.toThrow(source);
			await expect(mgr.install(source)).rejects.toThrow("nothing was installed");
			await expect(mgr.install(source)).rejects.toThrow("Fix:");

			const manifest = JSON.parse(await Bun.file(pluginsPkgJson).text());
			expect(manifest.dependencies).toEqual({});
			expect(await fs.readdir(pluginsNodeModules)).toEqual([]);
		});
	}

	test("upgrades a git plugin by bare name from its recorded source, keeping it disabled", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { "ida-mcp": "github:HexRaysSA/ida-mcp#latest" } },
				null,
				2,
			),
		);
		const seedDir = path.join(pluginsNodeModules, "ida-mcp");
		await fs.mkdir(seedDir, { recursive: true });
		await fs.writeFile(path.join(seedDir, "package.json"), JSON.stringify({ name: "ida-mcp", version: "1.0.0" }));
		await fs.writeFile(
			path.join(tmpRoot, "veyyon-plugins.lock.json"),
			JSON.stringify({
				plugins: { "ida-mcp": { version: "1.0.0", enabledFeatures: null, enabled: false } },
				settings: {},
			}),
		);
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(cacheDir);

		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			const stdout = cmd[1] === "pm" ? textStream(`${cacheDir}\n`) : emptyStream();
			const prepare =
				cmd[1] === "update"
					? fs.writeFile(path.join(seedDir, "package.json"), JSON.stringify({ name: "ida-mcp", version: "2.0.0" }))
					: Promise.resolve();
			return { pid: 1, stdout, stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		const { from, plugin } = await new PluginManager(tmpRoot).upgrade("ida-mcp");

		expect(from).toBe("1.0.0");
		expect(plugin.version).toBe("2.0.0");
		expect(plugin.enabled).toBe(false);
		expect(spawnedCommands).toEqual([
			["bun", "install", "github:HexRaysSA/ida-mcp#latest"],
			["bun", "pm", "cache"],
			["bun", "update", "ida-mcp"],
		]);
		const lock = JSON.parse(await fs.readFile(path.join(tmpRoot, "veyyon-plugins.lock.json"), "utf8"));
		expect(lock.plugins["ida-mcp"]).toEqual({ version: "2.0.0", enabledFeatures: null, enabled: false });
	});

	test("upgrades an npm plugin by scoped name and prunes removed features", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: { "@acme/search": "^1.0.0" } }, null, 2),
		);
		const seedDir = path.join(pluginsNodeModules, "@acme", "search");
		await fs.mkdir(seedDir, { recursive: true });
		await fs.writeFile(
			path.join(seedDir, "package.json"),
			JSON.stringify({
				name: "@acme/search",
				version: "1.0.0",
				veyyon: { features: { web: {}, legacy: {} } },
			}),
		);
		await fs.writeFile(
			path.join(tmpRoot, "veyyon-plugins.lock.json"),
			JSON.stringify({
				plugins: { "@acme/search": { version: "1.0.0", enabledFeatures: ["web", "legacy"], enabled: true } },
				settings: {},
			}),
		);

		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			const prepare = fs.writeFile(
				path.join(seedDir, "package.json"),
				JSON.stringify({
					name: "@acme/search",
					version: "1.4.0",
					veyyon: { features: { web: {} } },
				}),
			);
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		const { from, plugin } = await new PluginManager(tmpRoot).upgrade("@acme/search");

		expect(from).toBe("1.0.0");
		expect(plugin.version).toBe("1.4.0");
		expect(plugin.enabledFeatures).toEqual(["web"]);
		expect(plugin.enabled).toBe(true);
		expect(spawnedCommands).toEqual([["bun", "install", "@acme/search"]]);
		const lock = JSON.parse(await fs.readFile(path.join(tmpRoot, "veyyon-plugins.lock.json"), "utf8"));
		expect(lock.plugins["@acme/search"]).toEqual({ version: "1.4.0", enabledFeatures: ["web"], enabled: true });
	});

	test("refuses to upgrade plugins that are missing, backed by local paths, or use unsupported specifiers", async () => {
		const spawnedCommands: string[][] = [];
		mockBunSpawn((cmd: string[]) => {
			spawnedCommands.push([...cmd]);
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(0) } as Subprocess;
		});

		await expect(new PluginManager(tmpRoot).upgrade("ida-mcp")).rejects.toThrow(/ida-mcp is not installed/);

		const localSpecs: Record<string, string> = {
			"local-dev": "../local-dev",
			"rel-dot": "./local",
			"abs-posix": "/opt/local-plugin",
			"home-local": "~/local-plugin",
			"win-backslash": "C:\\dev\\local-plugin",
			"win-slash": "C:/dev/local-plugin",
			"file-dep": "file:../local-dep",
			"link-dep": "link:../local-dep",
			"workspace-dep": "workspace:*",
			"portal-dep": "portal:../local-dep",
		};
		const unsupportedSpecs: Record<string, string> = {
			"aliased-dep": "npm:other-pkg@^1.0.0",
			"tarball-dep": "https://example.com/releases/pkg-1.0.0.tgz",
			"bare-subpath": "sub/local-pkg",
		};

		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { ...localSpecs, ...unsupportedSpecs } },
				null,
				2,
			),
		);
		await fs.writeFile(
			path.join(tmpRoot, "veyyon-plugins.lock.json"),
			JSON.stringify({
				plugins: { "linked-dev": { version: "0.1.0", enabledFeatures: null, enabled: true } },
				settings: {},
			}),
		);

		const mgr = new PluginManager(tmpRoot);
		await expect(mgr.upgrade("linked-dev")).rejects.toThrow(/linked from a local path/);

		for (const name of Object.keys(localSpecs)) {
			await expect(mgr.upgrade(name)).rejects.toThrow(/installed from a local path/);
		}
		for (const name of Object.keys(unsupportedSpecs)) {
			await expect(mgr.upgrade(name)).rejects.toThrow(/unsupported dependency specifier/);
		}

		expect(spawnedCommands).toEqual([]);
	});

	test("preserves disabled state atomically in one lockfile commit and rolls back when saving fails", async () => {
		const lockfilePath = path.join(tmpRoot, "veyyon-plugins.lock.json");
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { "ida-mcp": "github:HexRaysSA/ida-mcp#latest" } },
				null,
				2,
			),
		);
		const seedDir = path.join(pluginsNodeModules, "ida-mcp");
		await fs.mkdir(seedDir, { recursive: true });
		await fs.writeFile(path.join(seedDir, "package.json"), JSON.stringify({ name: "ida-mcp", version: "1.0.0" }));
		await fs.writeFile(
			lockfilePath,
			JSON.stringify({
				plugins: { "ida-mcp": { version: "1.0.0", enabledFeatures: ["disasm"], enabled: false } },
				settings: {},
			}),
		);
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(cacheDir);

		const realWriteRuntimeConfig = runtimeConfigModule.writePluginRuntimeConfig;
		const writtenStates: Array<PluginRuntimeState | undefined> = [];
		let failWrite = false;
		vi.spyOn(runtimeConfigModule, "writePluginRuntimeConfig").mockImplementation(
			async (targetPath: string, config: PluginRuntimeConfig) => {
				writtenStates.push(config.plugins["ida-mcp"] ? { ...config.plugins["ida-mcp"] } : undefined);
				if (failWrite) {
					throw new Error("simulated lockfile write failure");
				}
				return realWriteRuntimeConfig(targetPath, config);
			},
		);

		mockBunSpawn((cmd: string[]) => {
			const stdout = cmd[1] === "pm" ? textStream(`${cacheDir}\n`) : emptyStream();
			const prepare =
				cmd[1] === "update"
					? fs.writeFile(
							path.join(seedDir, "package.json"),
							JSON.stringify({
								name: "ida-mcp",
								version: "2.0.0",
								veyyon: { features: { disasm: {} } },
							}),
						)
					: Promise.resolve();
			return { pid: 1, stdout, stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);

		// First: fail the runtime config write — rollback restores v1.0.0 and enabled: false stays intact.
		failWrite = true;
		await expect(mgr.upgrade("ida-mcp")).rejects.toThrow("simulated lockfile write failure");
		expect(writtenStates).toEqual([{ version: "2.0.0", enabledFeatures: ["disasm"], enabled: false }]);

		const rolledBackPkg = JSON.parse(await fs.readFile(path.join(seedDir, "package.json"), "utf8")) as {
			version: string;
		};
		expect(rolledBackPkg.version).toBe("1.0.0");
		const lockAfterFailure = JSON.parse(await fs.readFile(lockfilePath, "utf8")) as PluginRuntimeConfig;
		expect(lockAfterFailure.plugins["ida-mcp"]).toEqual({
			version: "1.0.0",
			enabledFeatures: ["disasm"],
			enabled: false,
		});
		const listedAfterFailure = await mgr.list();
		expect(listedAfterFailure.find(p => p.name === "ida-mcp")?.enabled).toBe(false);

		// Second: allow the write — exactly one atomic write commits enabled: false directly (no enabled: true write).
		writtenStates.length = 0;
		failWrite = false;
		const { plugin } = await mgr.upgrade("ida-mcp");
		expect(plugin.version).toBe("2.0.0");
		expect(plugin.enabled).toBe(false);
		expect(writtenStates).toEqual([{ version: "2.0.0", enabledFeatures: ["disasm"], enabled: false }]);
	});

	test("filters explicit enabledFeatures to [] when upgraded manifest omits features, while null stays null", async () => {
		const lockfilePath = path.join(tmpRoot, "veyyon-plugins.lock.json");
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{
					name: "veyyon-plugins",
					private: true,
					dependencies: {
						"@acme/explicit": "^1.0.0",
						"@acme/defaults": "^1.0.0",
					},
				},
				null,
				2,
			),
		);
		const explicitDir = path.join(pluginsNodeModules, "@acme", "explicit");
		const defaultsDir = path.join(pluginsNodeModules, "@acme", "defaults");
		await fs.mkdir(explicitDir, { recursive: true });
		await fs.mkdir(defaultsDir, { recursive: true });
		await fs.writeFile(
			path.join(explicitDir, "package.json"),
			JSON.stringify({
				name: "@acme/explicit",
				version: "1.0.0",
				veyyon: { features: { legacy: {} } },
			}),
		);
		await fs.writeFile(
			path.join(defaultsDir, "package.json"),
			JSON.stringify({
				name: "@acme/defaults",
				version: "1.0.0",
				veyyon: { features: { legacy: {} } },
			}),
		);
		await fs.writeFile(
			lockfilePath,
			JSON.stringify({
				plugins: {
					"@acme/explicit": { version: "1.0.0", enabledFeatures: ["legacy"], enabled: true },
					"@acme/defaults": { version: "1.0.0", enabledFeatures: null, enabled: true },
				},
				settings: {},
			}),
		);

		mockBunSpawn((cmd: string[]) => {
			const targetDir = cmd[2] === "@acme/explicit" ? explicitDir : defaultsDir;
			const targetName = cmd[2] === "@acme/explicit" ? "@acme/explicit" : "@acme/defaults";
			const prepare = fs.writeFile(
				path.join(targetDir, "package.json"),
				JSON.stringify({ name: targetName, version: "2.0.0", veyyon: {} }),
			);
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		const mgr = new PluginManager(tmpRoot);
		const explicitUpgrade = await mgr.upgrade("@acme/explicit");
		expect(explicitUpgrade.plugin.enabledFeatures).toEqual([]);

		const defaultsUpgrade = await mgr.upgrade("@acme/defaults");
		expect(defaultsUpgrade.plugin.enabledFeatures).toBeNull();

		const lock = JSON.parse(await fs.readFile(lockfilePath, "utf8")) as PluginRuntimeConfig;
		expect(lock.plugins["@acme/explicit"]).toEqual({ version: "2.0.0", enabledFeatures: [], enabled: true });
		expect(lock.plugins["@acme/defaults"]).toEqual({ version: "2.0.0", enabledFeatures: null, enabled: true });
	});
});
