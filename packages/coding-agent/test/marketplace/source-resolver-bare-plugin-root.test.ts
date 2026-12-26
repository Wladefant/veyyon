import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	resolvePluginSource,
	validatePluginSource,
} from "@veyyon/coding-agent/extensibility/plugins/marketplace/source-resolver";

let tmpDir: string;
let marketplaceClonePath: string;

beforeAll(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "marketplace-bare-"));
	marketplaceClonePath = path.join(tmpDir, "market");
	const plugins = path.join(marketplaceClonePath, "plugins");
	await fs.mkdir(path.join(plugins, "hello-plugin"), { recursive: true });
	await fs.mkdir(path.join(plugins, "sub", "hello-plugin"), { recursive: true });
	await fs.mkdir(path.join(tmpDir, "outside"));
	await fs.symlink(path.join(tmpDir, "outside"), path.join(plugins, "linked"), "junction");
});

afterAll(async () => {
	await fs.rm(tmpDir, { recursive: true, force: true });
});

for (const pluginRoot of ["plugins", "./plugins"]) {
	test(`preview and install accept bare paths under ${pluginRoot}`, async () => {
		const context = { marketplaceClonePath, tmpDir, catalogMetadata: { pluginRoot } };
		for (const source of ["hello-plugin", "sub/hello-plugin"]) {
			const entry = { name: "hello-plugin", source };
			const dir = path.join(marketplaceClonePath, "plugins", source);
			expect(await validatePluginSource(entry, context)).toBe(dir);
			expect(await resolvePluginSource(entry, context)).toEqual({ dir });
		}
	});
}

async function expectRejected(
	source: string,
	pluginRoot?: string,
	reason: string | RegExp = `Relative plugin source paths must start with "./" — got: "${source}"`,
) {
	const context = {
		marketplaceClonePath,
		tmpDir,
		catalogMetadata: pluginRoot === undefined ? undefined : { pluginRoot },
	};
	const entry = { name: "sample", source };
	await expect(validatePluginSource(entry, context)).rejects.toThrow(reason);
	await expect(resolvePluginSource(entry, context)).rejects.toThrow(reason);
}

test("bare paths require a non-empty pluginRoot", async () => {
	await expectRejected("plugins/foo");
	await expectRejected("plugins/foo", "");
});

test("bare paths reject traversal, absolute paths and URL schemes", async () => {
	for (const source of [
		"",
		"../outside",
		"../../escape",
		"sub/../../outside",
		"sub/../hello-plugin",
		"sub\\..\\outside",
		"/etc/passwd",
		"C:\\outside",
		"\\outside",
		"https://example.org/plugin",
	]) {
		await expectRejected(source, "plugins");
	}
});

test("bare paths cannot follow a symlink outside the marketplace", async () => {
	await expectRejected("linked", "plugins", /outside marketplace root/);
});
