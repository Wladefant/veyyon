import { appendFileSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

// A wire peer, never a provider. The CLI launches this fixture instead of contacting Google.
const scenario = path.basename(process.cwd());
const id = "test-session";
const trace = (value: string) => appendFileSync("trace.txt", `${value}\n`);
const send = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const update = (sessionId: string, text: string) =>
	send({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
	});
trace("spawn");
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
			if (scenario === "unsigned") {
				send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
			} else {
				reply({ sessionId: id, configOptions: [model] });
			}
			break;
		case "session/set_config_option":
			if (
				scenario !== "model-not-applied" &&
				message.params.sessionId === id &&
				message.params.configId === "model"
			) {
				model.currentValue = message.params.value;
			}
			reply({ configOptions: [model] });
			break;
		case "session/prompt":
			promptId = message.id;
			if (scenario === "selected-model") update(id, `${model.currentValue}: `);
			if (scenario === "cancel" || scenario === "cancel-forced") {
				if (scenario === "cancel-forced") {
					const helper = Bun.spawn([process.execPath, "-e", "await Bun.sleep(20000)"], {
						stdin: "ignore",
						stdout: "inherit",
						stderr: "ignore",
					});
					trace(`helper:${helper.pid}`);
				}
				update(id, "ready to cancel");
			} else if (scenario === "error") {
				send({ id: promptId, error: { code: -32603, message: "sensitive error payload" } });
			} else {
				if (
					["GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_HOME", "SSH_CONNECTION"].some(
						key => process.env[key],
					)
				) {
					send({ id: promptId, error: { code: -32603, message: "ambient override inherited" } });
					break;
				}
				update("unrelated-session", "discard this");
				update(id, message.params.prompt[0].text);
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
			if (scenario !== "cancel-forced" && message.params.sessionId === id) {
				send({ id: promptId, result: { stopReason: "cancelled" } });
			}
			break;
		case "session/close":
			reply({});
			break;
		default:
			if (message.id === "permission") {
				update(id, message.result?.outcome?.optionId === "deny" ? " denied" : " not denied");
				send({ id: promptId, result: { stopReason: "end_turn" } });
			}
	}
}
