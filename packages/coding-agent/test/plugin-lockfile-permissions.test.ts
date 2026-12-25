import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PluginManager } from "@veyyon/coding-agent/extensibility/plugins/manager";
import { MarketplaceManager } from "@veyyon/coding-agent/extensibility/plugins/marketplace/manager";
import { writePluginRuntimeConfig } from "@veyyon/kernel/loader/plugins/runtime-config";
import * as piUtils from "@veyyon/utils";
import { removeWithRetries } from "@veyyon/utils";

/** POSIX mode bits of a file; meaningless on Windows, where mode tests are skipped. */
async function modeOf(file: string): Promise<number> {
	return (await fs.stat(file)).mode & 0o777;
}

describe("plugin runtime lockfile permissions", () => {
	let tmpRoot: string;
	let pluginsDir: string;
	let lockfile: string;

	beforeEach(async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-plugin-lock-"));
		pluginsDir = path.join(tmpRoot, "plugins");
		lockfile = path.join(pluginsDir, "veyyon-plugins.lock.json");

		spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(lockfile);
		spyOn(piUtils, "getProjectDir").mockReturnValue(tmpRoot);
		spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(tmpRoot, "plugin-overrides.json"));
	});

	afterEach(async () => {
		mock.restore();
		await removeWithRetries(tmpRoot);
	});

	test("creates and overwrites lockfile atomically without leaving temp siblings", async () => {
		await new PluginManager(tmpRoot).setPluginSetting("veyyon-commit", "apiToken", "first-secret");
		expect(JSON.parse(await fs.readFile(lockfile, "utf8"))).toEqual({
			plugins: {},
			settings: { "veyyon-commit": { apiToken: "first-secret" } },
		});

		await new PluginManager(tmpRoot).setPluginSetting("veyyon-commit", "apiToken", "second-secret");
		expect(JSON.parse(await fs.readFile(lockfile, "utf8"))).toEqual({
			plugins: {},
			settings: { "veyyon-commit": { apiToken: "second-secret" } },
		});
		expect((await fs.readdir(pluginsDir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	test("refuses to replace a directory target with a runtime lockfile", async () => {
		await fs.mkdir(lockfile, { recursive: true });

		await expect(writePluginRuntimeConfig(lockfile, { plugins: {}, settings: {} })).rejects.toThrow(
			/Refusing to write .*directory/,
		);
		expect((await fs.lstat(lockfile)).isDirectory()).toBe(true);
	});

	// A setting a plugin marks `secret` is a credential the user asked to be
	// masked. A lockfile an earlier install left world-readable must not receive
	// it: the write publishes a new owner-only file instead of rewriting that inode.
	test.skipIf(process.platform === "win32")(
		"a plugin setting replaces a world-readable lockfile with an owner-only fresh inode",
		async () => {
			await fs.mkdir(pluginsDir, { recursive: true });
			await fs.writeFile(lockfile, JSON.stringify({ plugins: {}, settings: {} }));
			await fs.chmod(lockfile, 0o644);
			const beforeInode = (await fs.stat(lockfile)).ino;

			await new PluginManager(tmpRoot).setPluginSetting("veyyon-commit", "apiToken", "sk-live-secret");

			expect(await fs.readFile(lockfile, "utf8")).toContain("sk-live-secret");
			expect(await modeOf(lockfile)).toBe(0o600);
			expect((await fs.stat(lockfile)).ino).not.toBe(beforeInode);
			expect((await fs.readdir(pluginsDir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
		},
	);

	test.skipIf(process.platform === "win32")(
		"the marketplace plugin state replaces a world-readable lockfile with an owner-only fresh inode",
		async () => {
			const installPath = path.join(pluginsDir, "cache", "veyyon-commit");
			await fs.mkdir(installPath, { recursive: true });
			await fs.writeFile(
				path.join(installPath, "package.json"),
				JSON.stringify({ name: "veyyon-commit", version: "1.0.0" }),
			);
			const installedRegistryPath = path.join(pluginsDir, "installed_plugins.json");
			await fs.writeFile(
				installedRegistryPath,
				JSON.stringify({
					version: 2,
					plugins: {
						"veyyon-commit@sample": [
							{
								scope: "user",
								installPath,
								version: "1.0.0",
								installedAt: "2026-01-01T00:00:00Z",
								lastUpdated: "2026-01-01T00:00:00Z",
							},
						],
					},
				}),
			);

			await fs.mkdir(pluginsDir, { recursive: true });
			await fs.writeFile(
				lockfile,
				JSON.stringify({
					plugins: { "veyyon-commit": { version: "1.0.0", enabledFeatures: null, enabled: true } },
					settings: { "veyyon-commit": { apiToken: "sk-live-secret" } },
				}),
			);
			await fs.chmod(lockfile, 0o644);
			const beforeInode = (await fs.stat(lockfile)).ino;

			const manager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(pluginsDir, "marketplaces.json"),
				installedRegistryPath,
				marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
				pluginsCacheDir: path.join(pluginsDir, "cache", "plugins"),
			});
			await manager.setPluginEnabled("veyyon-commit@sample", false);

			expect(await modeOf(lockfile)).toBe(0o600);
			expect((await fs.stat(lockfile)).ino).not.toBe(beforeInode);
			expect((await fs.readdir(pluginsDir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
			const runtime = JSON.parse(await fs.readFile(lockfile, "utf8"));
			expect(runtime.plugins["veyyon-commit"].enabled).toBe(false);
			expect(runtime.settings["veyyon-commit"].apiToken).toBe("sk-live-secret");
		},
	);

	test.skipIf(process.platform === "win32")(
		"a symlinked lockfile replaces its target with a fresh owner-only inode and leaves the link intact",
		async () => {
			const targetDir = path.join(tmpRoot, "target");
			const targetFile = path.join(targetDir, "real-lock.json");
			await fs.mkdir(pluginsDir, { recursive: true });
			await fs.mkdir(targetDir, { recursive: true });
			await fs.writeFile(targetFile, JSON.stringify({ plugins: {}, settings: {} }));
			await fs.chmod(targetFile, 0o644);
			const beforeInode = (await fs.stat(targetFile)).ino;
			await fs.symlink(targetFile, lockfile);

			await writePluginRuntimeConfig(lockfile, {
				plugins: {},
				settings: { "veyyon-commit": { apiToken: "sk-symlink-secret" } },
			});

			expect((await fs.lstat(lockfile)).isSymbolicLink()).toBe(true);
			expect(await modeOf(targetFile)).toBe(0o600);
			expect((await fs.stat(targetFile)).ino).not.toBe(beforeInode);
			expect(JSON.parse(await fs.readFile(targetFile, "utf8")).settings["veyyon-commit"].apiToken).toBe(
				"sk-symlink-secret",
			);
			expect((await fs.readdir(targetDir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
		},
	);

	test.skipIf(process.platform === "win32")("refuses a symlinked lockfile pointing at a directory", async () => {
		const targetDir = path.join(tmpRoot, "dir-target");
		await fs.mkdir(pluginsDir, { recursive: true });
		await fs.mkdir(targetDir, { recursive: true });
		await fs.symlink(targetDir, lockfile);

		await expect(writePluginRuntimeConfig(lockfile, { plugins: {}, settings: {} })).rejects.toThrow(
			/Refusing to write .*directory/,
		);
		expect((await fs.lstat(lockfile)).isSymbolicLink()).toBe(true);
		expect((await fs.lstat(targetDir)).isDirectory()).toBe(true);
	});
});
