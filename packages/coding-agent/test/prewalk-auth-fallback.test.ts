import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { parseArgs } from "@veyyon/coding-agent/cli/args";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { buildSessionOptions } from "@veyyon/coding-agent/main";
import { TempDir } from "@veyyon/utils";

describe("Prewalk launch credentials", () => {
	const strong = "anthropic/claude-sonnet-4-5";
	const cheap = "anthropic/claude-sonnet-4-6";
	const unavailable = "openai/gpt-5-mini";
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = TempDir.createSync("prewalk-auth-");
		auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		registry.hasConfiguredAuth = model => model.provider === "anthropic";
	});

	afterEach(() => {
		auth.close();
		dir.removeSync();
	});

	for (const role of ["cheap", "strong"]) {
		for (const enabled of [true, false]) {
			it(`warns and skips Prewalk from ${enabled ? "settings" : "--prewalk"} without ${role} credentials`, async () => {
				const settings = Settings.isolated({
					"prewalk.enabled": enabled,
					"prewalk.cheapModel": role === "cheap" ? unavailable : cheap,
					"prewalk.strongModel": role === "strong" ? unavailable : `${strong}:high`,
				});
				const parsed = parseArgs(enabled ? [] : ["--prewalk"]);
				let stderr = "";
				const capture = spyOn(process.stderr, "write").mockImplementation(chunk => {
					stderr += String(chunk);
					return true;
				});
				try {
					const options = await buildSessionOptions(parsed, [], undefined, registry, settings);
					expect(options.prewalk).toBeUndefined();
					expect(options.model).toBeUndefined();
					expect(options.thinkingLevel).toBeUndefined();
					expect(options.thinkingSource).toBeUndefined();
					expect(settings.get("prewalk.enabled")).toBe(enabled);
					expect(stderr).toContain("Prewalk disabled");
					expect(stderr).toContain(unavailable);
				} finally {
					capture.mockRestore();
				}
			});
		}
	}

	it("still requires credentials for a plan-yolo target", async () => {
		const parsed = parseArgs(["--plan-yolo", "--plan-yolo-into", unavailable]);
		await expect(buildSessionOptions(parsed, [], undefined, registry, Settings.isolated({}))).rejects.toThrow(
			/api key/i,
		);
	});
});
