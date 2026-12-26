import { expect, test } from "bun:test";
import { requestRemoteCompaction } from "@veyyon/agent-core/compaction/remote-summarizer";
import { requireBundledModel } from "./helpers";

const CHAT = "https://example.test/v1/chat/completions";

async function captureHeaders(headers: Record<string, string>, endpoint = CHAT): Promise<Headers> {
	let sent = new Headers();
	await requestRemoteCompaction(endpoint, { systemPrompt: "system", prompt: "prompt" }, undefined, {
		apiKey: crypto.randomUUID(),
		model: { ...requireBundledModel("openai", "gpt-5.1"), headers },
		fetch: async (_url, init) => {
			sent = new Headers(init?.headers);
			return Response.json(
				endpoint === CHAT ? { choices: [{ message: { content: "summary" } }] } : { summary: "summary" },
			);
		},
	});
	return sent;
}

for (const name of ["authorization", "AUTHORIZATION"]) {
	test(`chat compaction replaces default authorization with model ${name}`, async () => {
		const value = `Bearer ${crypto.randomUUID()}`;
		const sent = await captureHeaders({ [name]: value });
		expect(sent.get("Authorization")).toBe(value);
	});
}

test("chat compaction replaces the default content type with model Content-Type", async () => {
	const sent = await captureHeaders({ "Content-Type": "application/vnd.example+json" });
	expect(sent.get("content-type")).toBe("application/vnd.example+json");
});

test("custom summarizers receive only the default JSON header", async () => {
	const sent = await captureHeaders(
		{ "Content-Type": "text/plain", "X-Model": "example" },
		"https://example.test/summary",
	);
	expect(Object.fromEntries(sent)).toEqual({ "content-type": "application/json" });
});
