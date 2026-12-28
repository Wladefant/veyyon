import { appendFileSync, mkdirSync, utimesSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

// A wire peer, never a provider. The CLI launches this fixture instead of contacting Google.
const scenario = path.basename(process.cwd());
const geminiArg = process.argv.indexOf("--gemini-dir");
const appDataArg = process.argv.indexOf("--app-data-dir");
const geminiDir = geminiArg < 0 ? undefined : process.argv[geminiArg + 1];
const appDataDir = appDataArg < 0 ? undefined : process.argv[appDataArg + 1];
const profile = geminiDir && appDataDir ? path.join(geminiDir, appDataDir) : undefined;
const account = geminiDir && appDataDir ? path.basename(geminiDir) : undefined;
const id = "test-session";
const trace = (value: string) => appendFileSync("trace.txt", `${value}\n`);
const send = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const sessionUpdate = (sessionId: string, update: object) =>
	send({ method: "session/update", params: { sessionId, update } });
const update = (sessionId: string, text: string) =>
	sessionUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
trace("spawn");
if (account) trace(`profile:${account}`);
const model = {
	id: "model",
	name: "Model",
	category: "model",
	type: "select",
	currentValue: "gemini-4-neon",
	options: [
		{
			group: "gemini",
			name: "Gemini",
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
			],
		},
	],
};
let promptId: number | string | undefined;
for await (const line of createInterface({ input: process.stdin })) {
	const message = JSON.parse(line);
	const reply = (result: object) => send({ id: message.id, result });
	trace(message.method ?? "response");
	switch (message.method) {
		case "initialize":
			reply({
				protocolVersion: scenario === "unsupported" ? 99 : 1,
				agentInfo: { name: "Antigravity ACP Server", version: "fixture" },
				agentCapabilities: { sessionCapabilities: { close: {} } },
			});
			break;
		case "session/new":
			if (message.params.mcpServers.length !== 0) throw new Error("Veyyon forwarded MCP servers");
			if (scenario === "unsigned" || (scenario === "profile-unsigned" && account === "agy-neon-01")) {
				send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
				break;
			}
			if (profile) {
				const alternate = account === "agy-neon-01" ? "agy-neon-02" : "agy-neon-01";
				const receiptProfile =
					scenario === "wrong-profile-same-address"
						? path.join(path.dirname(path.dirname(profile)), alternate, path.basename(profile))
						: profile;
				const logs = path.join(receiptProfile, "log");
				mkdirSync(logs, { recursive: true });
				const isolated =
					process.env.SSH_CONNECTION &&
					process.env.SSH_CONNECTION !== "not-a-real-ssh-connection" &&
					process.env.AGY_ACP_FORCE_FILE_STORAGE === "1";
				const signedInAs = scenario === "wrong-identity" || !isolated ? "wrong-account" : "agy-neon-01";
				const log = path.join(logs, `acp-server-fixture-${process.pid}.log`);
				appendFileSync(log, `INFO OAuth: authenticated successfully as ${signedInAs}@fixture.invalid\n`);
				if (scenario === "stale-identity") utimesSync(log, 0, 0);
			}
			reply({ sessionId: id, configOptions: [model] });
			break;
		case "session/set_config_option":
			if (
				scenario !== "model-not-applied" &&
				message.params.sessionId === id &&
				message.params.configId === "model"
			) {
				model.currentValue = message.params.value;
			}
			if (scenario === "out-of-phase") update(id, "private text from before the prompt");
			reply({ configOptions: [model] });
			break;
		case "session/prompt":
			promptId = message.id;
			if (scenario === "selected-model") update(id, `${model.currentValue}: `);
			if (scenario === "cancel" || scenario === "cancel-forced" || scenario === "cancel-stuck") {
				if (scenario === "cancel-forced") {
					const helper = Bun.spawn([process.execPath, "-e", "await Bun.sleep(20000)"], {
						stdin: "ignore",
						stdout: "inherit",
						stderr: "ignore",
					});
					trace(`helper:${helper.pid}`);
				} else if (scenario === "cancel-stuck") {
					setTimeout(() => process.exit(1), 30_000);
				}
				update(id, "ready to cancel");
			} else if (scenario === "error") {
				send({ id: promptId, error: { code: -32603, message: "sensitive error payload" } });
			} else if (scenario === "profile-quota" && account === "agy-neon-01") {
				send({ id: promptId, error: { code: 429, message: "Quota exhausted for agy-neon-01@fixture.invalid" } });
			} else if (scenario === "empty" || scenario === "out-of-phase") {
				reply({ stopReason: "end_turn", _meta: { private: "private terminal metadata" } });
				if (scenario === "out-of-phase") update(id, "private text from after the prompt");
			} else if (scenario === "blank") {
				update(id, "\t \n");
				update(id, "\u0000\u001b[0m");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "split-controls") {
				update(id, "\u001b[");
				update(id, "0m\u001b[");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "split-designator") {
				update(id, "\u001b(");
				update(id, "B");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "split-c1-controls") {
				update(id, "\u009b");
				update(id, "0m");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "long-split-control-string") {
				update(id, "\u001b]0;");
				update(id, "x".repeat(64 * 1024));
				update(id, "\u001b");
				update(id, "\\");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "bell-inside-control-strings") {
				for (const [esc, c1] of [
					["\u001bP", "\u0090"],
					["\u001bX", "\u0098"],
					["\u001b^", "\u009e"],
					["\u001b_", "\u009f"],
				]) {
					for (const chunk of [esc, "\u0007", "payload", "\u001b", "\\", c1, "\u0007payload\u009c"]) {
						update(id, chunk);
					}
				}
				reply({ stopReason: "end_turn" });
			} else if (scenario === "reply-after-controls") {
				update(id, "\u001b");
				update(id, "\n");
				update(id, "\u009dprivate title");
				update(id, "\u0007");
				update(id, "Actual");
				update(id, "\u001b]0;private title\u001b");
				update(id, "\\ answer");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "invalid-utf8") {
				process.stdout.write(
					'{"jsonrpc":"2.0","method":"session/update","params":' +
						`{"sessionId":"${id}","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"`,
				);
				process.stdout.write(Uint8Array.of(0xff));
				process.stdout.write('"}}}}\n');
				reply({ stopReason: "end_turn" });
			} else if (scenario === "response-both-outcomes") {
				update(id, "Partial reply");
				send({
					id: promptId,
					result: { stopReason: "end_turn" },
					error: { code: -32603, message: "private error payload" },
				});
			} else if (scenario === "response-no-outcome") {
				send({ id: promptId, _meta: "private response metadata" });
			} else if (scenario === "response-error-null") {
				send({ id: promptId, error: null, _meta: "private response metadata" });
			} else if (scenario === "response-error-fractional-code") {
				send({ id: promptId, error: { code: -32603.5, message: "private error payload" } });
			} else if (scenario === "response-error-nonstring-message") {
				send({ id: promptId, error: { code: -32603, message: { private: "private error payload" } } });
			} else if (scenario === "invalid-json" || scenario === "invalid-update" || scenario === "unknown-response") {
				if (scenario === "invalid-json") process.stdout.write('{"_meta":"private invalid JSON"\n');
				else if (scenario === "invalid-update") {
					sessionUpdate(id, { sessionUpdate: "agent_message_chunk", content: { type: "private invalid update" } });
				} else send({ id: "private unknown response ID", result: {} });
				reply({ stopReason: "end_turn" });
			} else if (scenario === "non-text") {
				sessionUpdate(id, {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: "private reasoning" },
				});
				sessionUpdate(id, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "resource_link", uri: "file:///repo/private", name: "private resource" },
				});
				update("unrelated-session", "private foreign reply");
				reply({ stopReason: "end_turn" });
			} else if (scenario === "refusal") {
				update(id, "Cannot perform this task.");
				reply({ stopReason: "refusal", _meta: { private: "private terminal metadata" } });
			} else if (scenario === "unknown-stop") {
				reply({ stopReason: "private stop metadata" });
			} else if (scenario === "adjacent-text") {
				update(id, "Normal reply \uD83D");
				update(id, "\uDE80");
				reply({ stopReason: "end_turn" });
			} else {
				if (
					["GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_HOME"].some(key => process.env[key]) ||
					process.env.SSH_CONNECTION === "not-a-real-ssh-connection"
				) {
					send({ id: promptId, error: { code: -32603, message: "ambient override inherited" } });
					break;
				}
				update("unrelated-session", "discard this");
				if (scenario !== "denied-only") update(id, message.params.prompt[0].text);
				send({
					id: "permission",
					method: "session/request_permission",
					params: {
						sessionId: id,
						toolCall: { toolCallId: "tool-1" },
						options: [
							{ kind: "allow_once", name: "Allow", optionId: "allow" },
							{ kind: "reject_once", name: "Deny", optionId: "deny" },
						],
					},
				});
			}
			break;
		case "session/cancel":
			if (scenario !== "cancel-forced" && scenario !== "cancel-stuck" && message.params.sessionId === id) {
				send({ id: promptId, result: { stopReason: "cancelled" } });
			}
			break;
		case "session/close":
			reply({});
			break;
		default:
			if (message.id === "permission") {
				if (scenario !== "denied-only") {
					update(id, message.result?.outcome?.optionId === "deny" ? " denied" : " not denied");
				}
				send({ id: promptId, result: { stopReason: "end_turn" } });
			}
	}
}
