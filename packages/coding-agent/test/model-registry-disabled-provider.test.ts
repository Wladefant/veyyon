import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApiKeyOnce } from "@veyyon/ai/auth-retry";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { kNoAuth } from "@veyyon/coding-agent/config/auth-state";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@veyyon/coding-agent/config/settings";
import { removeSyncWithRetries, Snowflake } from "@veyyon/utils";

function stdoutCommand(value: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stdout.write(${JSON.stringify(value)})`)}`;
}

describe("ModelRegistry disabled providers", () => {
	let tempDir = "";
	let modelsPath = "";
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `veyyon-disabled-provider-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }), "utf8");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		if (!tempDir || !fs.existsSync(tempDir)) return;
		try {
			removeSyncWithRetries(tempDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
		}
	});

	test("find() returns undefined for disabled providers before and after catalog materialization while enabled providers resolve", async () => {
		await Settings.init({
			inMemory: true,
			overrides: { disabledProviders: ["anthropic"] },
		});

		const registry = new ModelRegistry(authStorage, modelsPath);

		// Lazy lookup path (before getAll() materializes #models).
		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(registry.find("openai", "gpt-4o")?.provider).toBe("openai");

		// Materialized lookup path (after getAll() populates #models).
		expect(registry.getAll().some(model => model.provider === "anthropic")).toBe(true);
		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(registry.find("openai", "gpt-4o")?.provider).toBe("openai");
	});

	test("find() matches disabled providers case-insensitively across built-in and mixed-case custom providers", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					MyCustom: {
						baseUrl: "https://my-custom.example/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "custom-chat", name: "Custom Chat" }],
					},
					EnabledCustom: {
						baseUrl: "https://enabled-custom.example/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "enabled-chat", name: "Enabled Chat" }],
					},
				},
			}),
			"utf8",
		);

		await Settings.init({
			inMemory: true,
			overrides: { disabledProviders: [" AnThRoPiC ", "mycustom"] },
		});

		const registry = new ModelRegistry(authStorage, modelsPath);

		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(registry.find("Anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(registry.find("MyCustom", "custom-chat")).toBeUndefined();
		expect(registry.find("EnabledCustom", "enabled-chat")?.provider).toBe("EnabledCustom");
		expect(registry.find("openai", "gpt-4o")?.provider).toBe("openai");
	});

	test("find() returns undefined for disabled keyless and OAuth-pinned providers while enabled ones resolve", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"local-keyless": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "local-1", name: "Local 1" }],
					},
					"enabled-keyless": {
						baseUrl: "http://127.0.0.1:11435/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "local-2", name: "Local 2" }],
					},
				},
			}),
			"utf8",
		);
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "oauth-disabled-token",
				refresh: "oauth-disabled-refresh",
				expires: Date.now() + 60_000,
			},
		]);
		await authStorage.set("openai", [
			{
				type: "oauth",
				access: "oauth-enabled-token",
				refresh: "oauth-enabled-refresh",
				expires: Date.now() + 60_000,
			},
		]);

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.pinOAuthAccountForRun("anthropic", 0)).toBe(true);
		expect(registry.pinOAuthAccountForRun("openai", 0)).toBe(true);

		await Settings.init({
			inMemory: true,
			overrides: { disabledProviders: ["local-keyless", "anthropic"] },
		});

		expect(registry.find("local-keyless", "local-1")).toBeUndefined();
		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(registry.find("enabled-keyless", "local-2")?.provider).toBe("enabled-keyless");
		expect(registry.find("openai", "gpt-4o")?.provider).toBe("openai");
	});

	test("getApiKeyForProvider(), getApiKey(), and resolver() return undefined for disabled providers while enabled providers return keys", async () => {
		await authStorage.set("anthropic", [{ type: "api_key", key: "sk-ant-disabled" }]);
		authStorage.setRuntimeApiKey("openai", "sk-openai-enabled");

		const registry = new ModelRegistry(authStorage, modelsPath);
		const anthropicModel = registry.find("anthropic", "claude-sonnet-4-5");
		const openaiModel = registry.find("openai", "gpt-4o");
		expect(anthropicModel).toBeDefined();
		expect(openaiModel).toBeDefined();
		if (!anthropicModel || !openaiModel) return;

		await Settings.init({
			inMemory: true,
			overrides: { disabledProviders: ["AnThRoPiC"] },
		});

		expect(await registry.getApiKeyForProvider("anthropic")).toBeUndefined();
		expect(await registry.getApiKeyForProvider("Anthropic")).toBeUndefined();
		expect(await registry.getApiKey(anthropicModel)).toBeUndefined();
		expect(await resolveApiKeyOnce(registry.resolver("anthropic"))).toBeUndefined();
		expect(await resolveApiKeyOnce(registry.resolver(anthropicModel))).toBeUndefined();

		expect(await registry.getApiKeyForProvider("openai")).toBe("sk-openai-enabled");
		expect(await registry.getApiKey(openaiModel)).toBe("sk-openai-enabled");
		expect(await resolveApiKeyOnce(registry.resolver("openai"))).toBe("sk-openai-enabled");
	});

	test("getApiKeyForProvider() returns undefined for disabled OAuth-pinned, keyless, and command-backed providers", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"keyless-disabled": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "m1", name: "M1" }],
					},
					"keyless-enabled": {
						baseUrl: "http://127.0.0.1:11435/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "m2", name: "M2" }],
					},
					"cmd-disabled": {
						baseUrl: "https://cmd-disabled.example/v1",
						api: "openai-completions",
						apiKey: `!${stdoutCommand("sk-cmd-disabled")}`,
						models: [{ id: "m3", name: "M3" }],
					},
					"cmd-enabled": {
						baseUrl: "https://cmd-enabled.example/v1",
						api: "openai-completions",
						apiKey: `!${stdoutCommand("sk-cmd-enabled")}`,
						models: [{ id: "m4", name: "M4" }],
					},
				},
			}),
			"utf8",
		);
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "oauth-pinned-disabled",
				refresh: "oauth-pinned-refresh",
				expires: Date.now() + 60_000,
			},
		]);
		await authStorage.set("openai", [
			{
				type: "oauth",
				access: "oauth-pinned-enabled",
				refresh: "oauth-pinned-refresh",
				expires: Date.now() + 60_000,
			},
		]);

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.pinOAuthAccountForRun("anthropic", 0)).toBe(true);
		expect(registry.pinOAuthAccountForRun("openai", 0)).toBe(true);

		await Settings.init({
			inMemory: true,
			overrides: { disabledProviders: ["anthropic", "keyless-disabled", "cmd-disabled"] },
		});

		const selectedCredentials: string[] = [];
		expect(
			await registry.getApiKeyForProvider("anthropic", undefined, {
				onCredentialSelected: id => selectedCredentials.push(id),
			}),
		).toBeUndefined();
		expect(selectedCredentials).toEqual([]);
		expect(await registry.getApiKeyForProvider("keyless-disabled")).toBeUndefined();
		expect(await registry.getApiKeyForProvider("cmd-disabled")).toBeUndefined();

		expect(await registry.getApiKeyForProvider("openai")).toBe("oauth-pinned-enabled");
		expect(await registry.getApiKeyForProvider("keyless-enabled")).toBe(kNoAuth);
		expect(await registry.getApiKeyForProvider("cmd-enabled")).toBe("sk-cmd-enabled");
	});

	test("toggling disabledProviders takes effect immediately for find() and getApiKeyForProvider()", async () => {
		authStorage.setRuntimeApiKey("anthropic", "sk-ant-live");
		const settings = await Settings.init({ inMemory: true });
		const registry = new ModelRegistry(authStorage, modelsPath);

		expect(registry.find("anthropic", "claude-sonnet-4-5")?.provider).toBe("anthropic");
		expect(await registry.getApiKeyForProvider("anthropic")).toBe("sk-ant-live");

		settings.set("disabledProviders", ["anthropic"]);
		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
		expect(await registry.getApiKeyForProvider("anthropic")).toBeUndefined();

		settings.set("disabledProviders", []);
		expect(registry.find("anthropic", "claude-sonnet-4-5")?.provider).toBe("anthropic");
		expect(await registry.getApiKeyForProvider("anthropic")).toBe("sk-ant-live");
	});
});
