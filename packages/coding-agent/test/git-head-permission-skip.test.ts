import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveRepository, resolveRepositorySync } from "../src/utils/git-head";

describe("repository discovery past inaccessible .git entries", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const code of ["EACCES", "EPERM"]) {
		test(`sync and async walks find the parent after ${code}`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-permission-"));
			try {
				const child = path.join(root, "child");
				fs.mkdirSync(path.join(root, ".git"));
				fs.mkdirSync(path.join(child, ".git"), { recursive: true });

				// Deny the first probe even when the runner can bypass filesystem permissions.
				const deny = (): never => {
					throw Object.assign(new Error(code), { code });
				};
				spyOn(fs, "statSync").mockImplementationOnce(deny);
				expect(resolveRepositorySync(child)?.repoRoot).toBe(root);
				spyOn(fs.promises, "stat").mockImplementationOnce(deny);
				expect((await resolveRepository(child))?.repoRoot).toBe(root);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
