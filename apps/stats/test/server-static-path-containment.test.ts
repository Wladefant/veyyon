import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { handleStatic } from "../src/server";

describe("stats static path containment", () => {
	let fixture: string;
	let root: string;

	beforeAll(async () => {
		fixture = await fs.mkdtemp(path.join(os.tmpdir(), "stats-static-"));
		root = path.join(fixture, "client");
		await fs.mkdir(path.join(root, "assets"), { recursive: true });
		await fs.writeFile(path.join(fixture, "secret.txt"), "sibling");
		await fs.writeFile(path.join(root, "index.html"), "dashboard");
		await fs.writeFile(path.join(root, "assets", "app bundle.js"), "asset");
	});

	afterAll(async () => {
		await fs.rm(fixture, { recursive: true, force: true });
	});

	// URL parsers can remove dot segments before dispatch. Exercise the original paths.
	it.each(["/../secret.txt", "/%2e%2e/secret.txt", "/..%5csecret.txt", "/assets/../../secret.txt", "/..%2fmissing"])(
		"rejects %s without serving a sibling or the SPA",
		async requestPath => {
			const response = await handleStatic(root, requestPath);
			expect(response.status).toBe(403);
			expect(await response.text()).toBe("Forbidden");
		},
	);

	it.each(["/%E0%A4%A", "/%00index.html"])("rejects malformed path %s", async requestPath => {
		expect((await handleStatic(root, requestPath)).status).toBe(400);
	});

	it.each(["/", "/models"])("serves the dashboard at %s", async requestPath => {
		const response = await handleStatic(root, requestPath);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("dashboard");
	});

	it("serves decoded assets and skips directories", async () => {
		const response = await handleStatic(root, "/assets/app%20bundle.js");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("asset");
		expect((await handleStatic(root, "/assets")).status).toBe(404);
	});

	it("blocks a directory link to a sibling file", async () => {
		await fs.symlink(fixture, path.join(root, "linked"), "junction");
		expect((await handleStatic(root, "/linked/secret.txt")).status).toBe(403);
	});
});
