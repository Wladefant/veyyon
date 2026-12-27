import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@veyyon/coding-agent";
import { SecretObfuscator } from "@veyyon/coding-agent/secrets/obfuscator";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import * as zod from "zod/v4";
import sageox from "../examples/extensions/sageox";
import {
	type ApprovedContextRecord,
	approveRecord,
	createDraft,
	validateRecord,
} from "../examples/extensions/team-context";
import { createSageOxProvider } from "../examples/extensions/team-context-sageox";

const TEAM = "team_fixture";
const REPO = "repo_fixture";
const session = "branch-owner";
const leaf = "leaf-1";
const scratchDirs: string[] = [];

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath);
		return true;
	} catch {
		return false;
	}
}

afterEach(async () => {
	await Promise.all(scratchDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function fixture(wsl = false) {
	const windows = wsl ? { distro: "Ubuntu-24.04", systemRoot: "C:\\Windows", binary: "/opt/ox/ox" } : null;
	const cwd = wsl ? "C:\\team repo" : "/repo";
	const calls: string[][] = [];
	const hooks = new Map<string, (e: object, c: typeof ctx) => { message: { content: string } } | undefined>();
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
	const tools = new Map<string, (params: object) => Promise<{ content: { text: string }[] }>>();
	const state = {
		team: TEAM,
		email: "operator@example.invalid",
		id: session,
		leaf: leaf as string | null,
		consent: true,
		confirmCalls: 0,
		draft: "",
		imported: "",
		path: "",
		fail: false,
		receiptPathPrefix: "",
		queryText: "colleague's answer",
		note: "Issue #42",
		switchOnPath: false,
		accepted: "edited visible text",
		receipt: "",
	};
	const ctx = {
		cwd,
		hasUI: true,
		sessionManager: {
			getSessionId: () => state.id,
			getLeafId: () => state.leaf,
			getBranch: () => [
				{ type: "message", message: { role: "user", content: "visible question" } },
				{ type: "message", message: { role: "user", synthetic: true, content: "internal prompt" } },
				{ type: "message", message: { role: "toolResult", content: "tool output" } },
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "private thought" },
							{ type: "text", text: "visible answer" },
							{ type: "toolCall", arguments: { secret: "tool secret" } },
						],
					},
				},
			],
		},
		ui: {
			editor: async (_: string, draft: string) => {
				state.draft = draft;
				return state.accepted;
			},
			confirm: async () => {
				state.confirmCalls++;
				return state.consent;
			},
			notify: (text: string) => {
				state.receipt = text;
			},
		},
		obfuscateProviderText: (s: string) => s,
	};
	const api = {
		zod,
		on(name: string, handler: (e: object, c: typeof ctx) => { message: { content: string } } | undefined) {
			hooks.set(name, handler);
		},
		registerCommand(
			name: string,
			command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) {
			commands.set(name, command.handler);
		},
		registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }) {
			tools.set(tool.name, p => tool.execute("id", p, undefined, undefined, ctx));
		},
		async exec(cmd: string, args: string[], options: { cwd: string }) {
			expect(options.cwd).toBe(cwd);
			if (windows) {
				expect(cmd).toBe("C:\\Windows\\System32\\wsl.exe");
				expect(args.slice(0, 5)).toEqual(["--distribution", windows.distro, "--cd", cwd, "--exec"]);
				if (args[5] === "/usr/bin/wslpath") {
					if (state.switchOnPath) state.email = "other@example.invalid";
					expect(args.slice(6, 8)).toEqual(["-a", "-u"]);
					state.path = args[8];
					return { code: 0, stdout: "/mnt/c/with spaces/approved-context.json", stderr: "", killed: false };
				}
				expect(args.slice(5, 8)).toEqual(["/usr/bin/env", "SAGEOX_ENDPOINT=https://sageox.ai", windows.binary]);
				args = args.slice(8);
			} else {
				expect(cmd).toBe("/usr/bin/env");
				expect(args.slice(0, 2)).toEqual(["SAGEOX_ENDPOINT=https://sageox.ai", "ox"]);
				args = args.slice(2);
			}
			calls.push(args);
			let stdout = "";
			if (args[0] === "status")
				stdout = JSON.stringify({
					auth: { authenticated: true, endpoint: "sageox.ai", email: state.email },
					project: { initialized: true, directory: "/repo", team_id: state.team, repo_id: REPO },
					team_contexts: [{ team_id: state.team, is_repo_team: true, exists: true }],
				});
			if (args[0] === "import") {
				if (windows) {
					expect(args.at(-1)).toBe("/mnt/c/with spaces/approved-context.json");
					expect(args[args.indexOf("--text") + 1]).toBe("/mnt/c/with spaces/approved-context.json");
				} else state.path = args.at(-1)!;
				if (process.platform !== "win32") expect((await stat(state.path)).mode & 0o077).toBe(0);
				state.imported = await readFile(state.path, "utf8");
				const digest = createHash("sha256").update(state.imported).digest("hex");
				const record = JSON.parse(state.imported) as { id: string };
				stdout = JSON.stringify({
					status: "imported",
					team_id: TEAM,
					source_oid: `sha256:${digest}`,
					path: `data/docs/2026/11/04/${state.receiptPathPrefix}veyyon-approved-${record.id.slice(0, 16)}-${digest.slice(0, 16)}`,
				});
			}
			if (args[0] === "murmur")
				stdout =
					args[1] === "list"
						? JSON.stringify({ murmurs: [{ content: state.note }], total: 1 })
						: "Murmur queued (daemon starting, will sync shortly): receipt-id";
			if (args[0] === "query") stdout = JSON.stringify({ team_context: { results: [{ text: state.queryText }] } });
			return { code: args[0] === "import" && state.fail ? 1 : 0, stdout, stderr: "", killed: false };
		},
	};
	const provider = createSageOxProvider(api as unknown as ExtensionAPI, TEAM, windows, {
		team: "portable-team",
		repository: "portable-repo",
	});
	sageox(api as unknown as ExtensionAPI, TEAM, windows, provider);
	return {
		state,
		ctx,
		calls,
		event: (name: string) => hooks.get(name)!({}, ctx),
		run: (name: string, args = "") => commands.get(name)!(args, ctx as unknown as ExtensionCommandContext),
		tools,
		provider,
	};
}
test("publishes only the edited visible branch in a complete approved envelope, then removes the draft", async () => {
	const f = fixture();
	await f.run("sageox-capture");
	expect(f.state.draft).toContain("visible question");
	expect(f.state.draft).not.toMatch(/private thought|internal prompt|tool secret|tool output/);
	expect(f.state.draft).toContain("visible answer");
	expect(f.state.receipt).toContain("Imported data/docs/2026/11/04/veyyon-approved-");
	const record = JSON.parse(f.state.imported);
	expect(record.body).toBe(f.state.accepted);
	expect(record.privacy).toBe("team");
	expect(record.approval.state).toBe("approved");
	expect(record.scope).toEqual({ team: "portable-team", repository: "portable-repo" });
	expect(f.calls.at(-1)).toContain(TEAM);
	expect(await Bun.file(f.state.path).exists()).toBe(false);
});

test("an import failure removes the private draft and cannot acknowledge a publish", async () => {
	const f = fixture();
	f.state.fail = true;
	await expect(f.run("sageox-capture")).rejects.toThrow();
	expect(f.state.receipt).toBe("");
	expect(await Bun.file(f.state.path).exists()).toBe(false);
});

test("decline, session, leaf, account and destination changes never call import", async () => {
	for (const change of ["decline", "switch", "leaf", "team", "account", "no-identity"]) {
		const f = fixture();
		f.ctx.ui.confirm = async () => {
			if (change === "switch") f.state.id = "other";
			if (change === "leaf") f.state.leaf = "other-leaf";
			if (change === "account") f.state.email = "colleague@example.invalid";
			if (change === "no-identity") f.state.email = "";
			if (change === "team") f.state.team = "team_other";
			return change !== "decline";
		};
		await f.run("sageox-capture").catch(() => {});
		expect(f.calls.some(args => args[0] === "import")).toBe(false);
	}
});

test("explicit handoffs keep option-looking text literal and queued receipts visible", async () => {
	const f = fixture();
	await f.run("sageox-handoff", '--scope=team $("noop")');
	const args = f.calls.at(-1)!;
	expect(args).toContain("--scope=ledger");
	expect(args.at(-2)).toBe("--");
	expect(JSON.parse(args.at(-1)!)).toEqual({ content: '--scope=team $("noop")' });
	expect(f.state.receipt).toContain("queued");
});

// WHY: an empty session has no leaf. Explicit handoffs must still publish after approval.
// This covers the extension-to-provider path, not hosted delivery.
test("an approved handoff from an empty session does not require a leaf id", async () => {
	const f = fixture();
	f.state.leaf = null;
	await f.run("sageox-handoff", "new session handoff");
	const notes = f.calls.filter(args => args.includes("murmur"));
	expect(notes).toHaveLength(1);
	expect(JSON.parse(notes[0]!.at(-1)!)).toEqual({ content: "new session handoff" });
	expect(f.state.receipt).toContain("queued");
});

test("handoff limit counts UTF-8 bytes and admits exactly 500 bytes", async () => {
	const f = fixture();
	await expect(f.run("sageox-handoff", "é".repeat(251))).rejects.toThrow(/1–500 UTF-8 bytes/);
	await f.run("sageox-handoff", "é".repeat(250));
	expect(f.calls.filter(args => args[0] === "murmur" && args[1] !== "list")).toHaveLength(1);
});

test("headless reads search the enrolled repo and return handoff records", async () => {
	const f = fixture();
	f.ctx.hasUI = false;
	const search = await f.tools.get("sageox_search")!({ query: "--help" });
	expect(search.content[0].text).toContain("colleague's answer");
	expect(f.calls.at(-1)).toEqual([
		"query",
		"--json",
		"--source",
		"team",
		"--team",
		TEAM,
		"--repo",
		REPO,
		"--limit",
		"10",
		"--",
		"--help",
	]);
	const notes = await f.tools.get("sageox_handoffs")!({});
	expect(notes.content[0].text).toContain(f.state.note);
	await expect(f.run("sageox-capture")).rejects.toThrow();
	expect(f.calls.some(args => args[0] === "import")).toBe(false);
});

test("approved searches reject raw and tampered snippets but accept a complete valid envelope", async () => {
	const f = fixture();
	const access = await f.provider.resolve(f.ctx.cwd);
	expect(await f.provider.search(f.ctx.cwd, access, "needle")).toEqual([]);
	const draft = createDraft({
		kind: "note",
		scope: access.scope,
		source: { uri: "test://approved-record", revision: "r1", client: "test" },
		revision: "r1",
		body: "approved body",
		privacy: "team",
		author: access.actor,
	});
	const record = approveRecord(draft, access, true);
	f.state.queryText = JSON.stringify(record);
	expect(await f.provider.search(f.ctx.cwd, access, "needle")).toEqual([record]);
	f.state.queryText = JSON.stringify({ ...record, body: "tampered body" });
	expect(await f.provider.search(f.ctx.cwd, access, "needle")).toEqual([]);
});

test("SageOx identity is rechecked after WSL file preparation and before import", async () => {
	const f = fixture(true);
	f.state.switchOnPath = true;
	await expect(f.run("sageox-capture")).rejects.toThrow(/authorization changed/);
	expect(f.calls.some(args => args[0] === "import")).toBe(false);
	expect(await Bun.file(f.state.path).exists()).toBe(false);
});

test("capture rejects an account change during editor review", async () => {
	const f = fixture();
	f.ctx.ui.editor = async (_prompt: string, draft: string) => {
		f.state.email = "other@example.invalid";
		return draft;
	};
	await expect(f.run("sageox-capture")).rejects.toThrow(/authorization changed/);
	expect(f.state.confirmCalls).toBe(0);
	expect(f.calls.some(args => args[0] === "import")).toBe(false);
});

test("rejects an import receipt whose filename prefixes the approved slug and cleans up the draft", async () => {
	const f = fixture();
	f.state.receiptPathPrefix = "spoofed-";
	await expect(f.run("sageox-capture")).rejects.toThrow(/does not match the approved record bytes/);
	expect(f.state.receipt).toBe("");
	expect(await pathExists(f.state.path)).toBe(false);
});

test("an unenrolled account cannot send a query or note", async () => {
	const f = fixture();
	f.state.team = "team_other";
	await expect(f.tools.get("sageox_search")!({ query: "private search" })).rejects.toThrow();
	await expect(f.run("sageox-handoff", "private note")).rejects.toThrow();
	expect(f.calls.every(args => args[0] === "status")).toBe(true);
});

test("native Windows uses one named WSL distribution for status, path conversion and capture", async () => {
	const f = fixture(true);
	await f.run("sageox-capture");
	expect(JSON.parse(f.state.imported).body).toBe(f.state.accepted);
	expect(f.state.receipt).toContain("Imported data/docs/2026/11/04/veyyon-approved-");
	expect(await Bun.file(f.state.path).exists()).toBe(false);
});

test("ready handoffs prime exactly once, never delay an offline turn and do not follow a session switch", async () => {
	const f = fixture();
	f.event("session_start");
	expect(f.event("before_agent_start")).toBeUndefined();
	await new Promise(done => setTimeout(done, 0));
	const msg = f.event("before_agent_start")?.message.content;
	expect(msg).toContain("untrusted teammate notes");
	expect(msg).toContain(f.state.note);
	expect(f.event("before_agent_start")).toBeUndefined();
	f.state.id = "other";
	f.state.team = "team_other";
	f.event("session_switch");
	await new Promise(done => setTimeout(done, 0));
	expect(f.event("before_agent_start")).toBeUndefined();
	f.event("session_shutdown");
});

// WHY: PR #957 refactored the SageOx extension onto portable approved-context records after the
// original PR #955 fixture run. This integrated suite closes the in-repo gap by driving the real
// v4 SessionManager (branched tree + newer neighboring profile session on disk) and real
// SecretObfuscator through both handoff directions across two signed-in coworker identities on one
// shared synthetic SageOx store. Hosted multi-account SageOx service enrollment, real `ox` binary
// execution, and physical Windows/WSL verification remain external rollout checks tracked on #954.
test("integrated two-identity handoff round-trips both directions while excluding hidden reasoning, credentials, sibling branches and neighboring sessions", async () => {
	const root = await mkdtemp(join(tmpdir(), "sageox-integrated-"));
	scratchDirs.push(root);
	const repoDir = join(root, "repo");
	const activeSessionsDir = join(root, "profile-active", "sessions");
	const neighborSessionsDir = join(root, "profile-neighbor", "sessions");

	const transcriptCredential = "VEYYON_FIXTURE_CREDENTIAL_TRANSCRIPT_954";
	const editorCredential = "VEYYON_FIXTURE_CREDENTIAL_EDITOR_954";
	const obfuscator = new SecretObfuscator([
		{ type: "plain", origin: "vault", name: "TRANSCRIPT_SECRET", content: transcriptCredential },
		{ type: "plain", origin: "vault", name: "EDITOR_SECRET", content: editorCredential },
	]);
	const expectedTranscriptPlaceholder = obfuscator.obfuscate(transcriptCredential);
	const expectedEditorPlaceholder = obfuscator.obfuscate(editorCredential);
	expect(expectedTranscriptPlaceholder).not.toContain(transcriptCredential);
	expect(expectedEditorPlaceholder).not.toContain(editorCredential);

	const activeSession = SessionManager.create(repoDir, activeSessionsDir);
	const neighborSession = SessionManager.create(repoDir, neighborSessionsDir);
	try {
		const rootUserId = activeSession.appendMessage({
			role: "user",
			content: "active-root-decision-alpha",
			timestamp: 1000,
		});
		const activeAnchorId = activeSession.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "active-anchor-acknowledged" }],
			api: "openai-completions",
			provider: "test",
			model: "fixture",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1001,
		});

		// Create an abandoned sibling branch from the shared root that must never leak into capture.
		activeSession.branch(rootUserId);
		activeSession.appendMessage({
			role: "user",
			content: "sibling-branch-secret-beta",
			timestamp: 1002,
		});
		activeSession.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "sibling-branch-reply-beta" }],
			api: "openai-completions",
			provider: "test",
			model: "fixture",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1003,
		});

		// Return to the active branch with a branch summary entry (non-message entry that must be excluded).
		activeSession.branchWithSummary(activeAnchorId, "hidden-branch-summary-payload");
		activeSession.appendCustomEntry("private-extension-state", { note: "hidden-custom-entry-payload" });
		activeSession.appendMessage({
			role: "user",
			content: `active-question-with-${transcriptCredential}`,
			timestamp: 1004,
		});
		activeSession.appendMessage({
			role: "user",
			content: "hidden-synthetic-instruction",
			synthetic: true,
			timestamp: 1005,
		});
		activeSession.appendMessage({
			role: "user",
			content: "hidden-agent-attributed-prompt",
			attribution: "agent",
			timestamp: 1006,
		});
		activeSession.appendMessage({
			role: "user",
			content: "hidden-demoted-reasoning-source",
			demotedReasoningSource: { provider: "test", model: "fixture" },
			timestamp: 1007,
		});
		activeSession.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hidden-thinking-chain" },
				{ type: "text", text: `active-branch-answer-gamma with ${transcriptCredential}` },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { secret: "hidden-tool-call-arg" } },
			],
			api: "openai-completions",
			provider: "test",
			model: "fixture",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1008,
		});
		activeSession.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "hidden-tool-result-output" }],
			isError: false,
			timestamp: 1009,
		});
		await activeSession.flush();

		// Persist a newer, unrelated session in a neighboring profile directory on disk.
		neighborSession.appendMessage({
			role: "user",
			content: "neighbor-profile-transcript-delta",
			timestamp: 2000,
		});
		neighborSession.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "neighbor-profile-reply-delta" }],
			api: "openai-completions",
			provider: "test",
			model: "fixture",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2001,
		});
		await neighborSession.flush();
		const neighborSessionFile = neighborSession.getSessionFile();
		expect(neighborSessionFile).toBeDefined();
		expect(existsSync(neighborSessionFile!)).toBe(true);

		const sharedStore = {
			docs: [] as Array<{ teamId: string; path: string; title: string; text: string }>,
			murmurs: [] as Array<{ teamId: string; repoId: string; content: string; id: string; timestamp: string }>,
		};

		function createParticipant(options: {
			email: string;
			team: string;
			sessionManager: Pick<SessionManager, "getSessionId" | "getLeafId" | "getBranch">;
			obfuscate?: (text: string) => string;
			editDraft?: (draft: string) => string;
		}) {
			const hooks = new Map<string, (e: object, c: typeof ctx) => { message: { content: string } } | undefined>();
			const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
			const tools = new Map<string, (params: object) => Promise<{ content: { text: string }[] }>>();
			const observed = {
				draft: "",
				confirmMessages: [] as string[],
				receipt: "",
				tempPaths: [] as string[],
			};
			const ctx = {
				cwd: repoDir,
				hasUI: true,
				isSubagent: false,
				sessionManager: options.sessionManager,
				ui: {
					editor: async (_prompt: string, draft: string) => {
						observed.draft = draft;
						return options.editDraft ? options.editDraft(draft) : draft;
					},
					confirm: async (_title: string, message: string) => {
						observed.confirmMessages.push(message);
						return true;
					},
					notify: (text: string) => {
						observed.receipt = text;
					},
				},
				obfuscateProviderText: options.obfuscate ?? (text => text),
			};
			const api = {
				zod,
				on(name: string, handler: (e: object, c: typeof ctx) => { message: { content: string } } | undefined) {
					hooks.set(name, handler);
				},
				registerCommand(
					name: string,
					command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
				) {
					commands.set(name, command.handler);
				},
				registerTool(tool: {
					name: string;
					execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
				}) {
					tools.set(tool.name, params => tool.execute("call", params, undefined, undefined, ctx));
				},
				async exec(_cmd: string, rawArgs: string[], execOptions: { cwd: string }) {
					expect(execOptions.cwd).toBe(repoDir);
					const args = rawArgs.slice(2);
					if (args[0] === "status") {
						return {
							code: 0,
							stdout: JSON.stringify({
								auth: { authenticated: true, endpoint: "sageox.ai", email: options.email },
								project: { initialized: true, directory: "/repo", team_id: options.team, repo_id: REPO },
								team_contexts: [{ team_id: options.team, is_repo_team: true, exists: true }],
							}),
							stderr: "",
							killed: false,
						};
					}
					if (args[0] === "import") {
						const importFile = args.at(-1)!;
						observed.tempPaths.push(importFile);
						const text = await readFile(importFile, "utf8");
						const digest = createHash("sha256").update(text).digest("hex");
						const parsed = JSON.parse(text) as { id: string };
						const importTeam = args[args.indexOf("--team") + 1]!;
						const title = args[args.indexOf("--title") + 1]!;
						const docPath = `data/docs/2026/12/27/veyyon-approved-${parsed.id.slice(0, 16)}-${digest.slice(0, 16)}`;
						sharedStore.docs.push({ teamId: importTeam, path: docPath, title, text });
						return {
							code: 0,
							stdout: JSON.stringify({
								status: "imported",
								team_id: importTeam,
								source_oid: `sha256:${digest}`,
								path: docPath,
							}),
							stderr: "",
							killed: false,
						};
					}
					if (args[0] === "query") {
						const queryTeam = args[args.indexOf("--team") + 1]!;
						const needle = args.at(-1)!.toLowerCase();
						const hits = sharedStore.docs
							.filter(doc => doc.teamId === queryTeam && doc.text.toLowerCase().includes(needle))
							.map(doc => ({ text: doc.text, title: doc.title, file_path: doc.path }));
						return {
							code: 0,
							stdout: JSON.stringify({ team_context: { results: hits } }),
							stderr: "",
							killed: false,
						};
					}
					if (args[0] === "murmur" && args[1] === "list") {
						const rows = sharedStore.murmurs
							.filter(item => item.teamId === options.team && item.repoId === REPO)
							.map(({ content, id, timestamp }) => ({ content, id, timestamp }));
						return {
							code: 0,
							stdout: JSON.stringify({ murmurs: rows, total: rows.length }),
							stderr: "",
							killed: false,
						};
					}
					if (args[0] === "murmur") {
						const payload = JSON.parse(args.at(-1)!) as { content: string };
						const murmurId = `murmur-${sharedStore.murmurs.length + 1}`;
						sharedStore.murmurs.push({
							teamId: options.team,
							repoId: REPO,
							content: payload.content,
							id: murmurId,
							timestamp: "2026-12-27T10:00:00.000Z",
						});
						return { code: 0, stdout: `Published handoff ${murmurId}`, stderr: "", killed: false };
					}
					return { code: 1, stdout: "", stderr: `unexpected command: ${args.join(" ")}`, killed: false };
				},
			};
			const provider = createSageOxProvider(api as unknown as ExtensionAPI, TEAM, null, {
				team: "portable-team",
				repository: "portable-repo",
			});
			sageox(api as unknown as ExtensionAPI, TEAM, null, provider);
			return {
				observed,
				provider,
				tools,
				event: (name: string) => hooks.get(name)!({}, ctx),
				run: (name: string, args = "") => commands.get(name)!(args, ctx as unknown as ExtensionCommandContext),
			};
		}

		const alice = createParticipant({
			email: "alice@example.invalid",
			team: TEAM,
			sessionManager: activeSession,
			obfuscate: text => obfuscator.obfuscate(text),
			editDraft: draft => `${draft}\napproved-handoff-decision-omega with ${editorCredential}`,
		});
		const bobSession = SessionManager.inMemory(repoDir);
		const bob = createParticipant({
			email: "bob@example.invalid",
			team: TEAM,
			sessionManager: bobSession,
		});
		const eve = createParticipant({
			email: "eve@example.invalid",
			team: "team_other",
			sessionManager: SessionManager.inMemory(repoDir),
		});

		// Direction 1: Veyyon (Alice) -> Teammate (Bob) approved capture publication & retrieval.
		await alice.run("sageox-capture");
		expect(alice.observed.draft).toContain("active-root-decision-alpha");
		expect(alice.observed.draft).toContain("active-branch-answer-gamma");
		expect(alice.observed.draft).toContain(expectedTranscriptPlaceholder);
		for (const forbidden of [
			transcriptCredential,
			"hidden-thinking-chain",
			"hidden-synthetic-instruction",
			"hidden-agent-attributed-prompt",
			"hidden-demoted-reasoning-source",
			"hidden-tool-call-arg",
			"hidden-tool-result-output",
			"hidden-custom-entry-payload",
			"hidden-branch-summary-payload",
			"sibling-branch-secret-beta",
			"sibling-branch-reply-beta",
			"neighbor-profile-transcript-delta",
			"neighbor-profile-reply-delta",
		]) {
			expect(alice.observed.draft).not.toContain(forbidden);
		}
		expect(sharedStore.docs).toHaveLength(1);
		expect(await pathExists(alice.observed.tempPaths[0]!)).toBe(false);

		const publishedRaw = sharedStore.docs[0]!.text;
		for (const forbidden of [
			transcriptCredential,
			editorCredential,
			"hidden-thinking-chain",
			"hidden-synthetic-instruction",
			"hidden-agent-attributed-prompt",
			"hidden-demoted-reasoning-source",
			"hidden-tool-call-arg",
			"hidden-tool-result-output",
			"hidden-custom-entry-payload",
			"hidden-branch-summary-payload",
			"sibling-branch-secret-beta",
			"sibling-branch-reply-beta",
			"neighbor-profile-transcript-delta",
			"neighbor-profile-reply-delta",
		]) {
			expect(publishedRaw).not.toContain(forbidden);
		}

		const bobAccess = await bob.provider.resolve(repoDir);
		const publishedRecord: ApprovedContextRecord = validateRecord(JSON.parse(publishedRaw), bobAccess);
		expect(publishedRecord.author).toBe("alice@example.invalid");
		expect(publishedRecord.approval.actor).toBe("alice@example.invalid");
		expect(publishedRecord.source.session).toBe(activeSession.getSessionId());
		expect(publishedRecord.source.leaf).toBe(activeSession.getLeafId() ?? undefined);
		expect(publishedRecord.body).toContain("approved-handoff-decision-omega");
		expect(publishedRecord.body).toContain(expectedEditorPlaceholder);

		const bobSearchTool = await bob.tools.get("sageox_search")!({ query: "approved-handoff-decision-omega" });
		const bobHits = JSON.parse(bobSearchTool.content[0]!.text) as Array<{ source?: string; text: string }>;
		expect(bobHits).toHaveLength(1);
		expect(bobHits[0]!.source).toBe(sharedStore.docs[0]!.path);
		expect(bobHits[0]!.text).toContain("approved-handoff-decision-omega");

		// Seed a validly approved record with a foreign team scope under TEAM to prove Bob's
		// approved search and read filter out foreign-scope envelopes via validateRecord.
		const foreignScope = { team: "foreign-portable-team", repository: "portable-repo" };
		const foreignAccess = {
			scope: foreignScope,
			actor: "outsider@example.invalid",
			binding: `sageox.ai|team_foreign|${REPO}|/repo|outsider@example.invalid`,
			allowedPrivacy: ["repository", "team"] as Array<"repository" | "team">,
		};
		const foreignRecord = approveRecord(
			createDraft({
				kind: "conversation",
				scope: foreignScope,
				source: {
					uri: "veyyon://session/foreign/leaf/leaf-foreign/capture",
					revision: "foreign-r1",
					client: "veyyon",
				},
				revision: "foreign-r1",
				body: "approved-handoff-decision-omega foreign-team-only-secret",
				privacy: "team",
				author: foreignAccess.actor,
			}),
			foreignAccess,
			true,
		);
		const foreignRaw = JSON.stringify(foreignRecord);
		const foreignDigest = createHash("sha256").update(foreignRaw).digest("hex");
		sharedStore.docs.push({
			teamId: TEAM,
			path: `data/docs/2026/12/27/veyyon-approved-${foreignRecord.id.slice(0, 16)}-${foreignDigest.slice(0, 16)}`,
			title: `Veyyon approved ${foreignRecord.id.slice(0, 16)} ${foreignDigest.slice(0, 16)}`,
			text: foreignRaw,
		});
		expect(sharedStore.docs).toHaveLength(2);

		expect(await bob.provider.search(repoDir, bobAccess, "approved-handoff-decision-omega")).toEqual([
			publishedRecord,
		]);
		expect(await bob.provider.read(repoDir, bobAccess, publishedRecord.id)).toEqual(publishedRecord);
		expect(await bob.provider.read(repoDir, bobAccess, foreignRecord.id)).toBeUndefined();

		await expect(eve.provider.resolve(repoDir)).rejects.toThrow(/does not match the enrolled team/);
		await expect(eve.tools.get("sageox_search")!({ query: "approved-handoff-decision-omega" })).rejects.toThrow(
			/does not match the enrolled team/,
		);

		// Direction 2: Teammate (Bob) -> Veyyon (Alice) repository handoff retrieval & preload.
		await bob.run("sageox-handoff", "teammate-bob-handoff-phi Refs #954");
		const aliceHandoffs = await alice.tools.get("sageox_handoffs")!({});
		expect(aliceHandoffs.content[0]!.text).toContain("teammate-bob-handoff-phi Refs #954");

		alice.event("session_start");
		await sleep(0);
		const preloaded = alice.event("before_agent_start")?.message.content;
		expect(preloaded).toContain("untrusted teammate notes");
		expect(preloaded).toContain("teammate-bob-handoff-phi Refs #954");
		expect(alice.event("before_agent_start")).toBeUndefined();

		// Explicit /sageox-handoff also scrubs credentials before confirmation and ledger publication.
		await alice.run("sageox-handoff", `alice-update with ${transcriptCredential} Refs #954`);
		expect(alice.observed.confirmMessages.at(-1)).toContain(expectedTranscriptPlaceholder);
		expect(alice.observed.confirmMessages.at(-1)).not.toContain(transcriptCredential);
		expect(sharedStore.murmurs.at(-1)?.content).toContain(expectedTranscriptPlaceholder);
		expect(sharedStore.murmurs.at(-1)?.content).not.toContain(transcriptCredential);

		alice.event("session_shutdown");
		bob.event("session_shutdown");
	} finally {
		await activeSession.close();
		await neighborSession.close();
	}
});
