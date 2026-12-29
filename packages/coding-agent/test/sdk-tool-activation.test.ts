import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { CustomTool } from "@veyyon/coding-agent/extensibility/custom-tools/types";
import type { ToolDefinition } from "@veyyon/coding-agent/extensibility/extensions";
import { createAgentSession, type ExtensionFactory } from "@veyyon/coding-agent/sdk";
import type { CreateAgentSessionOptions } from "@veyyon/coding-agent/session/factory-options";
import { VIBE_TOOL_NAMES } from "@veyyon/coding-agent/tools/agent/vibe";
import { resolveInitialActiveToolNames } from "@veyyon/coding-agent/tools/core/loading/policy";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@veyyon/utils";
import { type } from "arktype";
import { isolatedAuthStorage } from "./helpers/isolated-auth-storage";

const toolActivationExtension: ExtensionFactory = pi => {
	pi.registerTool({
		name: "default_inactive_tool",
		label: "Default Inactive Tool",
		description: "Tool hidden from the initial active set unless explicitly requested.",
		parameters: type({}),
		defaultInactive: true,
		async execute() {
			return { content: [{ type: "text", text: "inactive" }] };
		},
	});
	pi.registerTool({
		name: "default_active_tool",
		label: "Default Active Tool",
		description: "Tool included in the initial active set.",
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: "active" }] };
		},
	});
};

type ActivationFlags = Pick<CustomTool, "hidden" | "defaultInactive">;

/** Every way a tool declares that it stays inactive until a session names it. */
const INACTIVE_FLAGS: Record<string, ActivationFlags> = {
	hidden_tool: { hidden: true },
	inactive_tool: { defaultInactive: true },
	hidden_not_inactive_tool: { hidden: true, defaultInactive: false },
};
/** Flags that leave a tool active by default. */
const ACTIVE_FLAGS: Record<string, ActivationFlags> = {
	plain_tool: {},
	explicitly_shown_tool: { hidden: false, defaultInactive: false },
};
const FLAGGED_TOOLS = Object.entries({ ...INACTIVE_FLAGS, ...ACTIVE_FLAGS });
const INACTIVE_TOOL_NAMES = Object.keys(INACTIVE_FLAGS);
const ACTIVE_TOOL_NAMES = Object.keys(ACTIVE_FLAGS);

const flaggedDefinition = (name: string, flags: ActivationFlags): ToolDefinition => ({
	name,
	label: name,
	description: `Tool ${name}.`,
	parameters: type({}),
	...flags,
	async execute() {
		return { content: [{ type: "text", text: name }] };
	},
});

const flaggedCustomTool = (name: string, flags: ActivationFlags): CustomTool => ({
	name,
	label: name,
	description: `Tool ${name}.`,
	parameters: type({}),
	...flags,
	async execute() {
		return { content: [{ type: "text", text: name }] };
	},
});

/** Each route a caller's tool takes into a session, registering all of {@link FLAGGED_TOOLS}. */
const TOOL_ROUTES: Record<string, (tempDir: string) => Partial<CreateAgentSessionOptions>> = {
	"SDK custom tools": () => ({ customTools: FLAGGED_TOOLS.map(([name, flags]) => flaggedCustomTool(name, flags)) }),
	"extension tools": () => ({
		extensions: [
			pi => {
				for (const [name, flags] of FLAGGED_TOOLS) pi.registerTool(flaggedDefinition(name, flags));
			},
		],
	}),
	"custom tool files": tempDir => ({
		preloadedCustomToolPaths: FLAGGED_TOOLS.map(([name, flags]) => {
			const file = path.join(tempDir, `${name}.ts`);
			const fields = { name, label: name, description: `Tool ${name}.`, ...flags };
			fs.writeFileSync(
				file,
				`export default pi => ({
	...${JSON.stringify(fields)},
	parameters: pi.zod.object({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
});
`,
			);
			return { path: file };
		}),
	}),
};

describe("createAgentSession defaultInactive tool activation", () => {
	const tempDirs: string[] = [];

	// Built once and shared by every session. `ModelRegistry` eagerly loads all
	// bundled + cached models and `discoverAuthStorage` opens the auth DB — the
	// dominant (~50ms) slice of a cold boot, and identical for every test here.
	// Injecting it drops each per-test boot to the ~4ms of activation-specific work
	// these tests vary, and skips the background model refresh the SDK would
	// otherwise start when it builds its own registry.
	let modelRegistry!: ModelRegistry;
	let registryAuthDir: string;

	const makeTempDir = (): string => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		return tempDir;
	};

	beforeAll(async () => {
		registryAuthDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-auth-${Snowflake.next()}`);
		fs.mkdirSync(registryAuthDir, { recursive: true });
		// NOT `discoverAuthStorage(registryAuthDir)`: that argument only sets the
		// per-profile dir, while credential sharing (on by default) sends the store
		// to the machine-wide `~/.veyyon/shared-auth`, so the temp dir buys nothing.
		modelRegistry = new ModelRegistry(await isolatedAuthStorage(registryAuthDir));
	});

	// Shared options for every session. `rules: []` and `workspaceTree` short-circuit
	// the two slow startup scans (rule discovery + native workspace walk, ~100ms each)
	// that are irrelevant to tool activation: these tests assert only which tools are
	// registered/active and that tool names appear in the system prompt. The shared
	// `modelRegistry` is injected here; each call still returns fresh
	// `settings`/`sessionManager` instances to keep tests isolated.
	const baseOptions = (tempDir: string): CreateAgentSessionOptions => ({
		cwd: tempDir,
		agentDir: tempDir,
		modelRegistry,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		rules: [],
		workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	});

	afterEach(() => {
		for (const tempDir of tempDirs.splice(0)) {
			removeSyncWithRetries(tempDir);
		}

		vi.restoreAllMocks();
	});

	afterAll(() => {
		removeSyncWithRetries(registryAuthDir);
	});

	it("excludes defaultInactive extension tools from the initial active set unless explicitly requested", async () => {
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			extensions: [toolActivationExtension],
		});

		try {
			expect(session.getAllToolNames()).toEqual(
				expect.arrayContaining(["default_active_tool", "default_inactive_tool"]),
			);
			expect(session.getActiveToolNames()).toContain("default_active_tool");
			expect(session.getActiveToolNames()).not.toContain("default_inactive_tool");
			expect(session.systemPrompt.join("\n")).not.toContain("default_active_tool");
			expect(session.systemPrompt.join("\n")).not.toContain("default_inactive_tool");
		} finally {
			await session.dispose();
		}
	});

	it("allows explicitly requested defaultInactive extension tools into the initial active set", async () => {
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			extensions: [toolActivationExtension],
			toolNames: ["read", "default_inactive_tool"],
		});

		try {
			expect(session.getActiveToolNames()).toEqual(
				expect.arrayContaining(["read", "default_active_tool", "default_inactive_tool"]),
			);
			expect(session.systemPrompt.join("\n")).not.toContain("default_inactive_tool");
		} finally {
			await session.dispose();
		}
	});

	// WHY: `hidden: true` promises a tool stays out unless a session names it, but every SDK custom
	// tool, and every hidden tool not also marked `defaultInactive`, was force-activated in the parent
	// session. Each route is swept with each flag, so a route that ignores either flag fails here.
	// Not covered: tools an RPC host or an MCP server adds after the session starts.
	for (const [route, options] of Object.entries(TOOL_ROUTES)) {
		it(`registers hidden and defaultInactive ${route} without activating them`, async () => {
			const tempDir = makeTempDir();
			const { session } = await createAgentSession({ ...baseOptions(tempDir), ...options(tempDir) });

			try {
				const active = session.getActiveToolNames();
				expect(session.getAllToolNames()).toEqual(expect.arrayContaining(FLAGGED_TOOLS.map(([name]) => name)));
				expect(active.filter(name => INACTIVE_TOOL_NAMES.includes(name))).toEqual([]);
				expect(active).toEqual(expect.arrayContaining(ACTIVE_TOOL_NAMES));
			} finally {
				await session.dispose();
			}
		});

		it(`activates only the hidden and defaultInactive ${route} that toolNames lists`, async () => {
			for (const requested of INACTIVE_TOOL_NAMES) {
				const tempDir = makeTempDir();
				const { session } = await createAgentSession({
					...baseOptions(tempDir),
					...options(tempDir),
					toolNames: ["read", requested],
				});

				try {
					const active = session.getActiveToolNames();
					expect(active.filter(name => INACTIVE_TOOL_NAMES.includes(name))).toEqual([requested]);
					expect(active).toEqual(expect.arrayContaining(["read", ...ACTIVE_TOOL_NAMES]));
				} finally {
					await session.dispose();
				}
			}
		});
	}

	it("does not implicitly activate hidden custom goal or yield tools when toolNames does not list them", async () => {
		const goalDir = makeTempDir();
		const { session: implicitGoalSession } = await createAgentSession({
			...baseOptions(goalDir),
			customTools: [flaggedCustomTool("goal", { hidden: true })],
			toolNames: [],
		});
		try {
			expect(implicitGoalSession.getAllToolNames()).toContain("goal");
			expect(implicitGoalSession.getActiveToolNames()).not.toContain("goal");
		} finally {
			await implicitGoalSession.dispose();
		}

		const explicitGoalDir = makeTempDir();
		const { session: explicitGoalSession } = await createAgentSession({
			...baseOptions(explicitGoalDir),
			customTools: [flaggedCustomTool("goal", { hidden: true })],
			toolNames: ["goal"],
		});
		try {
			expect(explicitGoalSession.getActiveToolNames()).toContain("goal");
		} finally {
			await explicitGoalSession.dispose();
		}

		const yieldDir = makeTempDir();
		const { session: implicitYieldSession } = await createAgentSession({
			...baseOptions(yieldDir),
			customTools: [flaggedCustomTool("yield", { hidden: true })],
			requireYieldTool: true,
			toolNames: ["read"],
		});
		try {
			expect(implicitYieldSession.getAllToolNames()).toContain("yield");
			expect(implicitYieldSession.getActiveToolNames()).toContain("read");
			expect(implicitYieldSession.getActiveToolNames()).not.toContain("yield");
		} finally {
			await implicitYieldSession.dispose();
		}

		const explicitYieldDir = makeTempDir();
		const { session: explicitYieldSession } = await createAgentSession({
			...baseOptions(explicitYieldDir),
			customTools: [flaggedCustomTool("yield", { hidden: true })],
			requireYieldTool: true,
			toolNames: ["read", "yield"],
		});
		try {
			expect(explicitYieldSession.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "yield"]));
		} finally {
			await explicitYieldSession.dispose();
		}
	});

	it("does not let persisted discovery selections reactivate hidden tools unless toolNames lists them", async () => {
		const hiddenGoalSessionManager = SessionManager.inMemory();
		hiddenGoalSessionManager.appendMCPToolSelection(["goal", "mcp__demo__active"]);
		const hiddenGoalDir = makeTempDir();
		const { session: hiddenGoalSession } = await createAgentSession({
			...baseOptions(hiddenGoalDir),
			sessionManager: hiddenGoalSessionManager,
			settings: Settings.isolated({ "tools.discoveryMode": "all" }),
			customTools: [flaggedCustomTool("goal", { hidden: true }), flaggedCustomTool("mcp__demo__active", {})],
			toolNames: ["read"],
		});
		try {
			expect(hiddenGoalSession.getAllToolNames()).toEqual(expect.arrayContaining(["goal", "mcp__demo__active"]));
			expect(hiddenGoalSession.getActiveToolNames()).not.toContain("goal");
			expect(hiddenGoalSession.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "mcp__demo__active"]));
		} finally {
			await hiddenGoalSession.dispose();
		}

		const hiddenMcpSessionManager = SessionManager.inMemory();
		hiddenMcpSessionManager.appendMCPToolSelection(["mcp__demo__example", "mcp__demo__active"]);
		const hiddenMcpDir = makeTempDir();
		const { session: hiddenMcpSession } = await createAgentSession({
			...baseOptions(hiddenMcpDir),
			sessionManager: hiddenMcpSessionManager,
			settings: Settings.isolated({ "tools.discoveryMode": "all" }),
			customTools: [
				flaggedCustomTool("mcp__demo__example", { hidden: true }),
				flaggedCustomTool("mcp__demo__active", {}),
			],
			toolNames: ["read"],
		});
		try {
			expect(hiddenMcpSession.getAllToolNames()).toEqual(
				expect.arrayContaining(["mcp__demo__example", "mcp__demo__active"]),
			);
			expect(hiddenMcpSession.getActiveToolNames()).not.toContain("mcp__demo__example");
			expect(hiddenMcpSession.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "mcp__demo__active"]));
		} finally {
			await hiddenMcpSession.dispose();
		}

		const explicitPersistedSessionManager = SessionManager.inMemory();
		explicitPersistedSessionManager.appendMCPToolSelection(["goal", "mcp__demo__example"]);
		const explicitPersistedDir = makeTempDir();
		const { session: explicitPersistedSession } = await createAgentSession({
			...baseOptions(explicitPersistedDir),
			sessionManager: explicitPersistedSessionManager,
			settings: Settings.isolated({ "tools.discoveryMode": "all" }),
			customTools: [
				flaggedCustomTool("goal", { hidden: true }),
				flaggedCustomTool("mcp__demo__example", { hidden: true }),
			],
			toolNames: ["read", "goal", "mcp__demo__example"],
		});
		try {
			expect(explicitPersistedSession.getActiveToolNames()).toEqual(
				expect.arrayContaining(["read", "goal", "mcp__demo__example"]),
			);
		} finally {
			await explicitPersistedSession.dispose();
		}
	});

	it("filters defaultInactive tools out of persisted and default discovery selections in resolveInitialActiveToolNames", () => {
		const registry = new Set(["read", "goal", "mcp__demo__example", "mcp__demo__active"]);
		const basePolicy = {
			requestedToolNames: ["read"],
			goalEnabled: false,
			hasRegistryTool: (name: string) => registry.has(name),
			mcpDiscoveryEnabled: true,
			discoveryDefaultServerToolNames: [] as string[],
			alwaysIncludeToolNames: [] as string[],
			effectiveDiscoveryMode: "mcp-only" as const,
			loadModeOf: () => undefined,
			essentialToolNames: ["read"],
			forceActiveToolNames: new Set<string>(),
			harnessToolAllowlist: undefined,
		};

		const persistedGoal = resolveInitialActiveToolNames({
			...basePolicy,
			goalEnabled: true,
			explicitToolNames: ["read"],
			defaultInactiveToolNames: new Set(["goal"]),
			persistedSelectedMCPToolNames: ["goal"],
			hasPersistedMCPToolSelection: true,
		});
		expect(persistedGoal.initialToolNames).toEqual(["read"]);
		expect(persistedGoal.initialSelectedMCPToolNames).toEqual([]);

		const persistedHiddenMcp = resolveInitialActiveToolNames({
			...basePolicy,
			explicitToolNames: ["read"],
			defaultInactiveToolNames: new Set(["mcp__demo__example"]),
			persistedSelectedMCPToolNames: ["mcp__demo__example", "mcp__demo__active"],
			hasPersistedMCPToolSelection: true,
		});
		expect(persistedHiddenMcp.initialToolNames).toEqual(["read", "mcp__demo__active"]);
		expect(persistedHiddenMcp.initialSelectedMCPToolNames).toEqual(["mcp__demo__active"]);

		const defaultServerHiddenMcp = resolveInitialActiveToolNames({
			...basePolicy,
			explicitToolNames: ["read"],
			defaultInactiveToolNames: new Set(["mcp__demo__example"]),
			discoveryDefaultServerToolNames: ["mcp__demo__example", "mcp__demo__active"],
			persistedSelectedMCPToolNames: [],
			hasPersistedMCPToolSelection: false,
		});
		expect(defaultServerHiddenMcp.defaultSelectedMCPToolNames).toEqual(["mcp__demo__active"]);
		expect(defaultServerHiddenMcp.initialSelectedMCPToolNames).toEqual(["mcp__demo__active"]);
		expect(defaultServerHiddenMcp.initialToolNames).toEqual(["read", "mcp__demo__active"]);

		const explicitHidden = resolveInitialActiveToolNames({
			...basePolicy,
			explicitToolNames: ["read", "goal", "mcp__demo__example"],
			requestedToolNames: ["read", "goal", "mcp__demo__example"],
			defaultInactiveToolNames: new Set(["goal", "mcp__demo__example"]),
			persistedSelectedMCPToolNames: ["goal", "mcp__demo__example"],
			hasPersistedMCPToolSelection: true,
		});
		expect(explicitHidden.initialSelectedMCPToolNames).toEqual(["goal", "mcp__demo__example"]);
		expect(explicitHidden.initialToolNames).toEqual(["read", "goal", "mcp__demo__example"]);
	});

	it("activates a mixed-case hidden custom tool when toolNames names it verbatim", async () => {
		const inactiveDir = makeTempDir();
		const { session: inactiveSession } = await createAgentSession({
			...baseOptions(inactiveDir),
			customTools: [flaggedCustomTool("MyTool", { hidden: true })],
		});
		try {
			expect(inactiveSession.getAllToolNames()).toContain("MyTool");
			expect(inactiveSession.getActiveToolNames()).not.toContain("MyTool");
		} finally {
			await inactiveSession.dispose();
		}

		const activeDir = makeTempDir();
		const { session: activeSession } = await createAgentSession({
			...baseOptions(activeDir),
			customTools: [flaggedCustomTool("MyTool", { hidden: true })],
			toolNames: ["MyTool", "SEARCH"],
		});
		try {
			expect(activeSession.getActiveToolNames()).toEqual(expect.arrayContaining(["MyTool", "search"]));
		} finally {
			await activeSession.dispose();
		}
	});

	it("uses the winning registry definition when an SDK tool shadows a hidden extension tool", async () => {
		const hiddenExtension: ExtensionFactory = pi => {
			pi.registerTool(flaggedDefinition("example", { hidden: true }));
		};
		const activeExtension: ExtensionFactory = pi => {
			pi.registerTool(flaggedDefinition("example", {}));
		};

		const defaultDir = makeTempDir();
		const { session: defaultSession } = await createAgentSession({
			...baseOptions(defaultDir),
			extensions: [hiddenExtension],
			customTools: [flaggedCustomTool("example", {})],
		});
		try {
			expect(defaultSession.getAllToolNames()).toContain("example");
			expect(defaultSession.getActiveToolNames()).toContain("example");
		} finally {
			await defaultSession.dispose();
		}

		const filteredDir = makeTempDir();
		const { session: filteredSession } = await createAgentSession({
			...baseOptions(filteredDir),
			extensions: [hiddenExtension],
			customTools: [flaggedCustomTool("example", {})],
			toolNames: ["read"],
		});
		try {
			expect(filteredSession.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "example"]));
		} finally {
			await filteredSession.dispose();
		}

		const hiddenSdkDir = makeTempDir();
		const { session: hiddenSdkSession } = await createAgentSession({
			...baseOptions(hiddenSdkDir),
			extensions: [activeExtension],
			customTools: [flaggedCustomTool("example", { hidden: true })],
		});
		try {
			expect(hiddenSdkSession.getAllToolNames()).toContain("example");
			expect(hiddenSdkSession.getActiveToolNames()).not.toContain("example");
		} finally {
			await hiddenSdkSession.dispose();
		}
	});

	it("activates the yield tool when requireYieldTool is set and toolNames is explicit", async () => {
		// Regression for #1408: plan-mode agents pass an explicit `toolNames` list
		// (e.g. `["read", "search", "lsp", "web_search"]`). Without this
		// invariant, `yield` ended up registered but not active, and the model
		// could not satisfy the idle-reminder contract that demands a `yield` call.
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			requireYieldTool: true,
			toolNames: ["read", "search", "web_search"],
		});

		try {
			expect(session.getActiveToolNames()).toContain("yield");
		} finally {
			await session.dispose();
		}
	});

	it("normalizes builtin toolNames before selecting the active SDK tools", async () => {
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			toolNames: ["read", "search", "SEARCH"],
		});

		try {
			const activeToolNames = session.getActiveToolNames();

			expect(activeToolNames).toContain("read");
			expect(activeToolNames).toContain("search");
			expect(activeToolNames).not.toContain("grep");
			expect(activeToolNames).not.toContain("glob");
			expect(activeToolNames).not.toContain("find");
		} finally {
			await session.dispose();
		}
	});

	it("keeps the hidden resolve tool registered for plan mode even when no deferrable tool is requested", async () => {
		// Regression for #1428: plan mode submits its finalized plan via
		// `resolve { action: "apply" }` dispatched through a standing handler
		// (interactive-mode.ts: `setStandingResolveHandler`). With an explicit
		// read-only `toolNames` (e.g. `read`, `search`, `web_search`)
		// the registry has no `deferrable` tool, so the previous gate dropped
		// `resolve` from the registry and plan mode silently activated without
		// it — leaving the agent stuck after drafting the plan.
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			toolNames: ["read", "search", "web_search"],
		});

		try {
			// Registered AND hidden. Plan mode dispatches `resolve { action: "apply" }` through the
			// standing handler, which looks the tool up by name in the registry, so registration is
			// the half that unblocks plan submission. The other half is that it stays OUT of the
			// active set: `resolve` is not a tool the model chooses, and advertising it in a
			// read-only session would offer an action the operator never asked for.
			expect(session.getToolByName("resolve")?.name).toBe("resolve");
			expect(session.getActiveToolNames()).not.toContain("resolve");
			expect(session.getActiveToolNames()).toContain("read");
		} finally {
			await session.dispose();
		}
	});

	it("drops the hidden resolve tool when neither a deferrable tool nor plan mode can use it", async () => {
		const tempDir = makeTempDir();

		const settings = Settings.isolated();
		settings.set("plan.enabled", false);

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			settings,
			toolNames: ["read", "search", "web_search"],
		});

		try {
			expect(session.getToolByName("resolve")).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	it("registers vibe tools only during explicit vibe activation", async () => {
		const tempDir = makeTempDir();
		const { session } = await createAgentSession(baseOptions(tempDir));
		const previousActiveToolNames = session.getActiveToolNames();

		try {
			for (const name of VIBE_TOOL_NAMES) {
				expect(session.getToolByName(name)).toBeUndefined();
			}

			await session.activateVibeTools(["read"]);
			for (const name of VIBE_TOOL_NAMES) {
				expect(session.getToolByName(name)).toBeDefined();
				expect(session.getActiveToolNames()).toContain(name);
			}

			await session.deactivateVibeTools(previousActiveToolNames);
			for (const name of VIBE_TOOL_NAMES) {
				expect(session.getToolByName(name)).toBeUndefined();
			}
			expect(session.getActiveToolNames()).toEqual(previousActiveToolNames);
		} finally {
			await session.dispose();
		}
	});

	it("does not register the xAI TTS tool unless enabled", async () => {
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
		});

		try {
			expect(session.getToolByName("tts")).toBeUndefined();
			expect(session.getAllToolNames()).not.toContain("tts");
			expect(session.getActiveToolNames()).not.toContain("tts");
		} finally {
			await session.dispose();
		}
	});

	it("registers the xAI TTS tool when enabled", async () => {
		const tempDir = makeTempDir();

		const { session } = await createAgentSession({
			...baseOptions(tempDir),
			settings: Settings.isolated({ "speechgen.enabled": true }),
		});

		try {
			expect(session.getToolByName("tts")).toBeDefined();
			expect(session.getActiveToolNames()).toContain("tts");
		} finally {
			await session.dispose();
		}
	});
});
