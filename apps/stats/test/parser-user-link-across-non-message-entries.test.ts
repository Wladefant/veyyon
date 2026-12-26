import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSessionFile } from "@veyyon/stats/parser";

const model = "claude-fable-5";
const provider = "anthropic";

async function checkLink(intermediate: object[], parentId: string, target: string | null) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stats-user-link-"));
	try {
		const sessionFile = path.join(dir, "session.jsonl");
		const entries = [
			{ type: "message", id: "user", parentId: null, message: { role: "user", content: "Hello" } },
			...intermediate,
			{
				type: "message",
				id: "reply",
				parentId,
				message: { role: "assistant", api: "anthropic-messages", model, provider, content: [] },
			},
		];
		const lines = entries.map(entry => JSON.stringify({ timestamp: "2026-07-12T00:00:00Z", ...entry }));
		await fs.writeFile(sessionFile, `${lines.join("\n")}\n`);
		const result = await parseSessionFile(sessionFile);
		expect(result.userLinks).toEqual(target === null ? [] : [{ sessionFile, entryId: target, model, provider }]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("assistant reply links", () => {
	it("links the user across model and thinking changes", async () => {
		await checkLink(
			[
				{ type: "model_change", id: "model", parentId: "user", provider, modelId: model },
				{ type: "thinking_level_change", id: "thinking", parentId: "model", thinkingLevel: "high" },
			],
			"thinking",
			"user",
		);
	});

	it("stops at a tool result", async () => {
		await checkLink(
			[{ type: "message", id: "tool", parentId: "user", message: { role: "toolResult", content: [] } }],
			"tool",
			"tool",
		);
	});

	it("omits a link for a cycle of non-message entries", async () => {
		await checkLink(
			[
				{ type: "custom", id: "a", parentId: "b" },
				{ type: "custom", id: "b", parentId: "a" },
			],
			"a",
			null,
		);
	});

	it("links a direct reply", async () => {
		await checkLink([], "user", "user");
	});
});
