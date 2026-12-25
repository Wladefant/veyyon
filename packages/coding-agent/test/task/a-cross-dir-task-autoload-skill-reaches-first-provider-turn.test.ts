import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { runTrustCommand } from "@veyyon/coding-agent/cli/trust-cli";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import "@veyyon/coding-agent/discovery";
import { reset as resetCapabilityCaches } from "@veyyon/coding-agent/discovery/capability";
import { clearCache as clearFsCache } from "@veyyon/coding-agent/discovery/capability/fs";
import {
	clearVeyyonExtensionCliRoots,
	injectVeyyonExtensionCliRoots,
} from "@veyyon/coding-agent/discovery/veyyon-extension-roots";
import { loadSkills } from "@veyyon/coding-agent/extensibility/skills";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { TaskTool } from "@veyyon/coding-agent/task";
import { YIELD_TOOL_NAME } from "@veyyon/coding-agent/task/subprocess-tool-registry";
import type { TaskParams } from "@veyyon/coding-agent/task/types";
import { getAgentDir, TempDir } from "@veyyon/utils";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";
import { makeToolSession } from "../helpers/tool-session";

useIsolatedAgentDir();

const AGENT_NAME = "qa-cross-dir-autoload";
const PARENT_SKILL_NAME = "qa-parent-only-762";
const CHILD_SKILL_NAME = "qa-child-only-762";
const PARENT_SKILL_BODY = "QA_PARENT_ONLY_SKILL_BODY_762: must never leak into the child tree.";
const CHILD_SKILL_BODY = "QA_CHILD_ONLY_SKILL_BODY_762: preserve this exact cross-dir autoload instruction.";
const TASK_PROMPT = "Complete the temporary cross-directory QA task after reading its autoloaded skill.";

interface AnthropicMessage {
	role: string;
	content: unknown;
}

interface AnthropicRequest {
	system: unknown;
	messages: AnthropicMessage[];
}

function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				part !== null &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "text" &&
				"text" in part &&
				typeof part.text === "string",
		)
		.map(part => part.text)
		.join("\n");
}

function yieldToolResponse(): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_mock_cross_dir_autoload",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_mock_yield", name: YIELD_TOOL_NAME, input: {} },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: '{"result":{"data":"done"}}' },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function writeTrustedProjectSkill(
	repoRoot: string,
	agentDir: string,
	skillName: string,
	skillBody: string,
): Promise<string> {
	const relativeSkillPath = path.posix.join(".agents", "skills", skillName, "SKILL.md");
	const skillFile = path.join(repoRoot, ".agents", "skills", skillName, "SKILL.md");
	await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
	await fs.mkdir(path.dirname(skillFile), { recursive: true });
	await fs.writeFile(
		skillFile,
		`---\nname: ${skillName}\ndescription: Temporary cross-directory regression skill\nhide: true\n---\n\n${skillBody}\n`,
	);
	const approved = await runTrustCommand({
		cwd: repoRoot,
		agentDir,
		action: "approve",
		paths: [relativeSkillPath],
	});
	expect(approved.decision).toBe("trusted");
	expect(approved.outOfScope).toEqual([]);
	expect(approved.unreadable).toEqual([]);
	return skillFile;
}

describe("cross-directory Task tool skill autoload provider-context boundary", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		clearVeyyonExtensionCliRoots();
		clearFsCache();
		resetCapabilityCaches();
	});

	afterEach(() => {
		clearVeyyonExtensionCliRoots();
		clearFsCache();
		resetCapabilityCaches();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("discovers and sends the child tree autoloaded skill in the first provider request through TaskTool", async () => {
		const temp = TempDir.createSync("@veyyon-task-cross-dir-autoload-");
		const originalFetch = globalThis.fetch;
		let auth: AuthStorage | undefined;
		try {
			const rootDir = temp.path();
			const parentTree = path.join(rootDir, "parent-tree");
			const childTree = path.join(rootDir, "child-tree");
			const artifactsDir = path.join(rootDir, "artifacts");
			const extRoot = path.join(rootDir, "agent-ext");
			const agentFile = path.join(extRoot, "agents", `${AGENT_NAME}.md`);
			const agentDir = getAgentDir();
			await fs.mkdir(artifactsDir, { recursive: true });
			await fs.mkdir(path.dirname(agentFile), { recursive: true });

			await writeTrustedProjectSkill(parentTree, agentDir, PARENT_SKILL_NAME, PARENT_SKILL_BODY);
			await writeTrustedProjectSkill(childTree, agentDir, CHILD_SKILL_NAME, CHILD_SKILL_BODY);
			clearFsCache();
			resetCapabilityCaches();

			const parentLoaded = await loadSkills({ cwd: parentTree, agentDir });
			expect(parentLoaded.skills.map(candidate => candidate.name)).toContain(PARENT_SKILL_NAME);
			expect(parentLoaded.skills.map(candidate => candidate.name)).not.toContain(CHILD_SKILL_NAME);

			await fs.writeFile(
				agentFile,
				[
					"---",
					`name: ${AGENT_NAME}`,
					"description: Temporary cross-directory autoload regression agent",
					`tools: [${YIELD_TOOL_NAME}]`,
					"model: anthropic/claude-sonnet-4-5",
					"blocking: true",
					`autoloadSkills: [${CHILD_SKILL_NAME}]`,
					"skillList: none",
					"---",
					"",
					"Complete the task using the autoloaded skill.",
					"",
				].join("\n"),
			);
			injectVeyyonExtensionCliRoots([extRoot], rootDir, parentTree);

			auth = await AuthStorage.create(path.join(rootDir, "auth.db"));
			auth.setRuntimeApiKey("anthropic", "mock-only-key");
			const modelRegistry = new ModelRegistry(auth, path.join(rootDir, "models.yml"));
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"async.enabled": false,
				"agent.batch": false,
				"agent.isolation.mode": "none",
				"agent.maxRuntimeMs": 15_000,
				"agent.agents": { [AGENT_NAME]: { enabled: true } },
			});

			const providerRequests: string[] = [];
			globalThis.fetch = asGlobalFetch(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.startsWith("https://api.anthropic.com/v1/messages")) {
					throw new Error(`Unexpected request escaped provider-only mock: ${url}`);
				}
				const rawBody = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
				if (typeof rawBody !== "string") throw new Error("Anthropic request body was not text");
				providerRequests.push(rawBody);
				return yieldToolResponse();
			});

			const parentSession = makeToolSession({
				cwd: parentTree,
				hasUI: false,
				skills: parentLoaded.skills,
				authStorage: auth,
				modelRegistry,
				settings,
				getSessionFile: () => path.join(parentTree, "parent.jsonl"),
				getArtifactsDir: () => artifactsDir,
				getSessionSpawns: () => "*",
			});

			clearFsCache();
			resetCapabilityCaches();

			const tool = await TaskTool.create(parentSession);
			const params: TaskParams = {
				agent: AGENT_NAME,
				name: "CrossDir762",
				task: TASK_PROMPT,
				cwd: childTree,
			};
			const result = await tool.execute("tc-cross-dir-762", params);

			expect(result.isError).toBeFalsy();
			expect(providerRequests).toHaveLength(1);
			const firstRequest = JSON.parse(providerRequests[0]!) as AnthropicRequest;
			const requestMessages = firstRequest.messages.map(message => ({
				role: message.role,
				text: textContent(message.content),
			}));
			const combinedMessages = requestMessages.map(message => message.text).join("\n");
			const systemText = textContent(firstRequest.system);

			const childSkillMessages = requestMessages.filter(message => message.text.includes(CHILD_SKILL_BODY));
			expect(childSkillMessages).toHaveLength(1);
			expect(combinedMessages).toContain(TASK_PROMPT);
			expect(systemText).not.toContain(CHILD_SKILL_BODY);
			expect(combinedMessages).not.toContain(PARENT_SKILL_BODY);
			expect(systemText).not.toContain(PARENT_SKILL_BODY);
		} finally {
			globalThis.fetch = originalFetch;
			clearVeyyonExtensionCliRoots();
			auth?.close();
			temp.removeSync();
		}
	}, 30_000);
});
