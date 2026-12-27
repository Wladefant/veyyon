/**
 * Construct every registered tool, the hidden ones included, for a suite that sweeps them.
 *
 * A tool the sweep cannot construct is a hole, not a pass, so the session turns on every feature
 * that gates a factory: `ask` needs a UI, `debug`, the four memory tools, `learn`, `manage_skill`
 * and the two Argot tools read settings, `irc` needs a registry and an agent id,
 * `search_tool_bm25` needs the three discovery callbacks, `ssh` resolves its hosts from `ssh.json`
 * and `debug` its adapters from `dap.json`, both in the profile directory the caller supplies.
 */
import "../../../utils/test/helpers/real-data-tripwire";
import type * as FsPromisesModule from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type * as AgentRegistryModule from "@veyyon/coding-agent/registry/agent-registry";
import type * as SecretRequestModule from "@veyyon/coding-agent/tools/agent/secret-request";
import type * as ToolsIndexModule from "@veyyon/coding-agent/tools/index";
import type * as GithubToolModule from "@veyyon/coding-agent/tools/web/gh";
import type * as ArgotModule from "argot";
import { makeToolSession } from "./tool-session";

type Tool = ToolsIndexModule.Tool;
type ToolFactory = ToolsIndexModule.ToolFactory;
type ToolSession = ToolsIndexModule.ToolSession;

// Link the filesystem and production imports after the tripwire runs.
const fs = require("node:fs/promises") as typeof FsPromisesModule;
const { AgentRegistry } = require(
	fileURLToPath(import.meta.resolve("@veyyon/coding-agent/registry/agent-registry")),
) as typeof AgentRegistryModule;
const { SecretRequestTool } = require(
	fileURLToPath(import.meta.resolve("@veyyon/coding-agent/tools/agent/secret-request")),
) as typeof SecretRequestModule;
const { BUILTIN_TOOLS, HIDDEN_TOOLS } = require(
	fileURLToPath(import.meta.resolve("@veyyon/coding-agent/tools/index")),
) as typeof ToolsIndexModule;
const { GithubTool } = require(
	fileURLToPath(import.meta.resolve("@veyyon/coding-agent/tools/web/gh")),
) as typeof GithubToolModule;
const { ArgotSession } = require(fileURLToPath(import.meta.resolve("argot"))) as typeof ArgotModule;

/**
 * Settings the sweep session answers, so a tool gated behind a feature flag is swept rather than
 * skipped. Everything else falls to its own default.
 */
const SWEEP_SETTINGS: Record<string, unknown> = {
	"argot.enabled": true,
	"autolearn.enabled": true,
	"debug.enabled": true,
	"memory.backend": "mnemopi",
	// Off by default: starting servers is expensive. The sweep still has to construct `lsp`, so it
	// turns the gate on rather than dropping the tool.
	"lsp.enabled": true,
	"lsp.tool": true,
	// "auto" resolves to "off" below the tool-count threshold, which would drop `search_tool_bm25`
	// out of the sweep.
	"tools.discoveryMode": "all",
};

/**
 * Constructs the two tools whose factories can return null without a `gh` CLI or a secret intake
 * broker. The sweep reads their schemas without making a GitHub call or opening a broker.
 * A factory that throws still counts as a construction failure.
 */
const CONSTRUCTOR_FALLBACKS: Partial<Record<string, (session: ToolSession) => Tool>> = {
	github: session => new GithubTool(session),
	secret_request: session => new SecretRequestTool(session),
};

export async function constructToolForSchemaSweep(
	name: string,
	factory: ToolFactory,
	session: ToolSession,
): Promise<Tool | null> {
	const tool = await factory(session);
	if (tool || !Object.hasOwn(CONSTRUCTOR_FALLBACKS, name)) return tool;
	return CONSTRUCTOR_FALLBACKS[name]!(session);
}

export interface EveryToolSweep {
	/** Every tool a factory returned, in factory order. */
	tools: Tool[];
	/** Factory names that threw. */
	unconstructable: string[];
	/** Factory names that returned null for this session. */
	notRegistered: string[];
}

/** Construct every tool in `BUILTIN_TOOLS` and `HIDDEN_TOOLS` against a session rooted at `profileDir`. */
export async function constructEveryTool(profileDir: string): Promise<EveryToolSweep> {
	// One host is all `loadSshTool` needs to register the tool; without it the factory returns null
	// and `ssh` drops out of the sweep.
	await fs.writeFile(path.join(profileDir, "ssh.json"), JSON.stringify({ hosts: { probe: { host: "127.0.0.1" } } }));
	// `debug` is gated the same way on a resolvable adapter command, so a host with no debugger
	// installed would drop it out of the sweep. This binary is the adapter.
	await fs.writeFile(
		path.join(profileDir, "dap.json"),
		JSON.stringify({ adapters: { probe: { command: process.execPath, languages: ["javascript"] } } }),
	);
	const argotSession = new ArgotSession();
	const session = makeToolSession({
		// `dap.json` sits here, and `getAdapterConfigs` reads it from the session cwd.
		cwd: profileDir,
		hasUI: true,
		agentRegistry: new AgentRegistry(),
		getAgentId: () => "Main",
		getArgotSession: () => argotSession,
		isToolDiscoveryEnabled: () => true,
		getSelectedDiscoveredToolNames: () => [],
		activateDiscoveredTools: async () => [],
		settings: {
			get: (key: string) => SWEEP_SETTINGS[key],
			getAgentDir: () => profileDir,
		},
	});
	const sweep: EveryToolSweep = { tools: [], unconstructable: [], notRegistered: [] };
	for (const [name, factory] of Object.entries({ ...BUILTIN_TOOLS, ...HIDDEN_TOOLS })) {
		let tool: Tool | null;
		try {
			tool = await constructToolForSchemaSweep(name, factory, session);
		} catch {
			sweep.unconstructable.push(name);
			continue;
		}
		if (tool) sweep.tools.push(tool);
		else sweep.notRegistered.push(name);
	}
	return sweep;
}
