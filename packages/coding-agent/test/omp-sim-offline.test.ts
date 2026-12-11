import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { emptyUsage, getBundledModel } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { restoreEnv } from "../../utils/test/helpers/restore-global";

test("the bundled catalog labels Neon as a simulator, not a live model", () => {
	expect(getBundledModel("omp-sim", "gemini-4-neon")).toMatchObject({
		provider: "omp-sim",
		name: "Neon (Offline Simulator)",
	});
});

describe("resuming a saved offline Neon session", () => {
	const offline = getBundledModel("omp-sim", "gemini-4-neon");
	const live = getBundledModel("anthropic", "claude-sonnet-4-5");
	const offlineQuestion = "This question must stay offline.";
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let savedUrl: string | undefined;
	let savedLive: string | undefined;

	beforeEach(async () => {
		savedUrl = process.env.VEYYON_OMP_SIM_URL;
		savedLive = process.env.VEYYON_OMP_SIM_LIVE;
		delete process.env.VEYYON_OMP_SIM_URL;
		delete process.env.VEYYON_OMP_SIM_LIVE;
		tempDir = TempDir.createSync("@veyyon-neon-resume-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey(live.provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(() => {
		restoreEnv("VEYYON_OMP_SIM_URL", savedUrl);
		restoreEnv("VEYYON_OMP_SIM_LIVE", savedLive);
		authStorage.close();
		tempDir.removeSync();
	});

	async function saveOfflineTranscript(role = "default"): Promise<string> {
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		try {
			if (role !== "default") manager.appendModelChange(`${live.provider}/${live.id}`, "default");
			manager.appendModelChange(`${offline.provider}/${offline.id}`, role);
			manager.appendMessage({ role: "user", content: offlineQuestion, timestamp: 1 });
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Offline answer." }],
				api: offline.api,
				provider: offline.provider,
				model: offline.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: 2,
			});
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a saved Neon transcript");
			return file;
		} finally {
			await manager.close();
		}
	}

	function start(sessionManager: SessionManager) {
		const settings = Settings.isolated({ defaultModel: `${live.provider}/${live.id}` });
		return createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			settings,
			sessionManager,
			authStorage,
			modelRegistry,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
	}

	test.each(["default", "task"])(
		"startup refuses unavailable Neon saved for %s instead of using a live default",
		async role => {
			const file = await saveOfflineTranscript(role);
			const manager = await SessionManager.open(file, path.dirname(file));
			try {
				await expect(
					start(manager).then(async ({ session }) => {
						await session.dispose();
					}),
				).rejects.toThrow("VEYYON_OMP_SIM_URL");
			} finally {
				await manager.close();
			}
		},
	);

	test("a failed switch to unavailable Neon keeps the previous live session and its history", async () => {
		const target = await saveOfflineTranscript();
		process.env.VEYYON_OMP_SIM_URL = "https://example.com";
		const { session } = await start(SessionManager.create(tempDir.path(), path.dirname(target)));
		try {
			const previousFile = session.sessionFile;
			const previousMessages = [...session.messages];
			expect(session.model).toMatchObject({ provider: live.provider, id: live.id });
			await expect(session.switchSession(target)).rejects.toThrow("VEYYON_OMP_SIM_URL");
			expect(session.sessionFile).toBe(previousFile);
			expect(session.messages).toEqual(previousMessages);
			expect(session.model).toMatchObject({ provider: live.provider, id: live.id });
		} finally {
			await session.dispose();
		}
	});

	test("a switched Neon session keeps its next turn offline after the previous live fallback expires", async () => {
		const target = await saveOfflineTranscript();
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		authStorage.setRuntimeApiKey(fallback.provider, "test-key");
		const { session } = await start(SessionManager.create(tempDir.path(), path.dirname(target)));
		const requests: string[] = [];
		const mock = createMockModel();
		session.settings.override("retry.fallbackChains", {
			[`${live.provider}/*`]: [`${fallback.provider}/${fallback.id}`],
		});
		session.agent.streamFn = (model, context, options) => {
			requests.push(model.id);
			mock.push(
				requests.length === 1
					? { throw: "503 Service Unavailable retry-after-ms=600000" }
					: { content: ["Test reply."] },
			);
			return mock.stream(model, context, options);
		};
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			await session.prompt("Use a live fallback in the previous session.");
			await session.waitForIdle();
			expect(requests).toEqual([live.id, fallback.id]);
			expect(session.model?.id).toBe(fallback.id);

			process.env.VEYYON_OMP_SIM_URL = "http://127.0.0.1:8123";
			expect(await session.switchSession(target)).toBe(true);
			expect(session.model?.provider).toBe(offline.provider);
			now += 600_001;
			await session.prompt("Continue the offline conversation.");
			await session.waitForIdle();
			expect(requests).toEqual([live.id, fallback.id, offline.id]);
			expect(session.model?.provider).toBe(offline.provider);
		} finally {
			clock.mockRestore();
			await session.dispose();
		}
	});
});
