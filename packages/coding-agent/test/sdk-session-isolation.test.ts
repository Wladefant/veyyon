import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { Rule } from "@veyyon/coding-agent/discovery/capability/rule";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import { SecretObfuscator } from "@veyyon/coding-agent/secrets";
import { SessionSecretRuntime } from "@veyyon/coding-agent/secrets/session-runtime";
import { loadOrCreateVaultKey } from "@veyyon/coding-agent/secrets/vault-crypto";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { getSessionsDir, removeSyncWithRetries, Snowflake } from "@veyyon/utils";
import { requireBundledModel } from "../../agent/test/helpers";

function createTtsrRule(name: string): Rule {
	return {
		name,
		path: `/tmp/${name}.md`,
		content: "Avoid forbidden output",
		condition: ["forbidden"],
		scope: ["text"],
		_source: {
			provider: "test",
			providerName: "test",
			path: `/tmp/${name}.md`,
			level: "project",
		},
	};
}

const SECRET_ENV_PATTERNS = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH)(?:_|$)/i;

async function withClearedSecretEnv<T>(run: () => Promise<T>): Promise<T> {
	const removed: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < 8) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		removed.push([name, value]);
		delete process.env[name];
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of removed) {
			process.env[name] = value;
		}
	}
}

function getAssistantText(message: AssistantMessage | undefined): string {
	if (!message) throw new Error("Expected assistant message");
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join(" ");
}

describe("createAgentSession session storage isolation", () => {
	const tempDirs: string[] = [];
	// One shared, fully-populated (bundled models load synchronously in the
	// constructor) registry for every case. Passing it via options skips the
	// per-call discoverAuthStorage() SQLite open and the refreshInBackground()
	// network model probe inside createAgentSession — the two real wall-clock
	// sinks here. None of these cases assert on model discovery, so an
	// ambient-credential-free in-memory auth store keeps them deterministic.
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedAuthStorage = await AuthStorage.create(":memory:");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage);
	});

	afterAll(() => {
		sharedAuthStorage.close();
	});

	afterEach(async () => {
		for (const tempDir of tempDirs.splice(0)) {
			removeSyncWithRetries(tempDir);
		}
	});

	function spawnedOptions(agentId: string) {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-registration-${Snowflake.next()}-`));
		tempDirs.push(cwd);
		return {
			agentId,
			taskDepth: 1,
			cwd,
			agentDir: path.join(cwd, "agent"),
			globalConfigRoot: path.join(cwd, "config"),
			sessionManager: SessionManager.inMemory(cwd),
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
	}

	it("keeps a parking replacement registered when an ordinary close finalizes", async () => {
		const id = "sdk-parking-replacement";
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const { session: old } = await createAgentSession(spawnedOptions(id));
		const oldFinalizing = Promise.withResolvers<void>();
		const oldGate = Promise.withResolvers<void>();
		const newFinalizing = Promise.withResolvers<void>();
		const newGate = Promise.withResolvers<void>();
		const audit = vi
			.spyOn(SessionSecretRuntime.prototype, "flushAuditLog")
			.mockImplementationOnce(() => {
				oldFinalizing.resolve();
				return oldGate.promise;
			})
			.mockImplementationOnce(() => {
				newFinalizing.resolve();
				return newGate.promise;
			});
		const closing = old.dispose();
		let replacement: AgentSession | undefined;
		let parking: Promise<void> | undefined;
		try {
			await oldFinalizing.promise;
			({ session: replacement } = await createAgentSession(spawnedOptions(id)));
			registry.setStatus(id, "idle");
			lifecycle.adopt(id, { idleTtlMs: 0 });
			parking = lifecycle.park(id);
			await newFinalizing.promise;

			oldGate.resolve();
			await closing;
			newGate.resolve();
			await parking;

			expect(registry.get(id)?.status).toBe("parked");
			expect(registry.get(id)?.session).toBeNull();
		} finally {
			oldGate.resolve();
			newGate.resolve();
			try {
				await Promise.allSettled([closing, parking, replacement?.dispose()]);
			} finally {
				audit.mockRestore();
				registry.unregister(id);
			}
		}
	});

	it("keeps a replacement registered when displaced startup fails before attachment", async () => {
		const id = "sdk-startup-replacement";
		const registry = AgentRegistry.global();
		try {
			await expect(
				createAgentSession({
					...spawnedOptions(id),
					systemPrompt: () => {
						expect(registry.get(id)?.session).toBeNull();
						registry.register({ id, displayName: "replacement", kind: "sub", session: null });
						throw new Error("prompt failed");
					},
				}),
			).rejects.toThrow("prompt failed");
			expect(registry.get(id)?.displayName).toBe("replacement");
		} finally {
			registry.unregister(id);
		}
	});

	it("uses the provided agentDir for the default persistent session root", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-isolation-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const sessionFile = session.sessionFile;
			if (!sessionFile) {
				throw new Error("Expected session file path");
			}

			expect(sessionFile.startsWith(path.join(agentDir, "sessions"))).toBe(true);
			expect(sessionFile.startsWith(getSessionsDir())).toBe(false);
		} finally {
			await session.dispose();
		}
	});
	it("wires the discovered TTSR manager into the created session", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-ttsr-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		const rule = createTtsrRule("sdk-ttsr-rule");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(),
			rules: [rule],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(session.ttsrManager).toBeDefined();
			expect(session.ttsrManager?.checkDelta("forbidden", { source: "text" }).map(match => match.name)).toEqual([
				rule.name,
			]);
		} finally {
			await session.dispose();
		}
	});
	it("loads obfuscator only when secrets exist", async () => {
		await withClearedSecretEnv(async () => {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			const globalConfigRoot = path.join(tempDir, "global");
			fs.mkdirSync(globalConfigRoot, { recursive: true, mode: 0o700 });
			fs.mkdirSync(cwd, { recursive: true });

			const commonOptions = {
				cwd,
				agentDir,
				globalConfigRoot,
				modelRegistry: sharedModelRegistry,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			};

			const withoutSecrets = await createAgentSession(commonOptions);
			try {
				expect(withoutSecrets.session.obfuscator?.hasSecrets()).toBeFalsy();
			} finally {
				await withoutSecrets.session.dispose();
			}

			fs.mkdirSync(path.join(cwd, ".veyyon"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".veyyon", "secrets.yml"),
				"- type: plain\n  content: sdk-secret-token-123456\n",
			);

			const withSecrets = await createAgentSession(commonOptions);
			try {
				expect(withSecrets.session.obfuscator?.hasSecrets()).toBe(true);
			} finally {
				await withSecrets.session.dispose();
			}
		});
	});

	/** Stored credentials remain placeholders in SDK history before and after a reload. */
	it("keeps restored assistant messages obfuscated across reloads", async () => {
		await withClearedSecretEnv(async () => {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			const globalConfigRoot = path.join(tempDir, "global");
			fs.mkdirSync(globalConfigRoot, { recursive: true, mode: 0o700 });
			fs.mkdirSync(path.join(cwd, ".veyyon"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".veyyon", "secrets.yml"),
				"- type: plain\n  content: sdk-secret-token-123456\n",
			);

			const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

			const placeholderKey = await loadOrCreateVaultKey(globalConfigRoot);
			const obfuscator = new SecretObfuscator(
				[{ type: "plain", origin: "config", content: "sdk-secret-token-123456" }],
				{
					placeholderKey,
				},
			);
			const persistedText = obfuscator.obfuscate("token sdk-secret-token-123456");
			const initialManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
			initialManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: persistedText }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await initialManager.flush();
			const sessionFile = initialManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await initialManager.close();

			const resumedManager = await SessionManager.open(sessionFile, path.dirname(sessionFile));
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				globalConfigRoot,
				modelRegistry: sharedModelRegistry,
				sessionManager: resumedManager,
				model,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const initiallyRestored = getAssistantText(session.messages.at(-1) as AssistantMessage | undefined);
				expect(initiallyRestored).toBe(persistedText);
				expect(initiallyRestored).not.toContain("sdk-secret-token-123456");
				await session.reload();
				const reloaded = getAssistantText(session.messages.at(-1) as AssistantMessage | undefined);
				expect(reloaded).toBe(persistedText);
				expect(reloaded).not.toContain("sdk-secret-token-123456");
			} finally {
				await session.dispose();
			}
		});
	});
});
