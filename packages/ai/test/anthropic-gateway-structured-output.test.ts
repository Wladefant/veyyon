import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@veyyon/ai/api-registry";
import { type AuthGatewayServerHandle, startAuthGateway } from "@veyyon/ai/auth-gateway";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, registerMockApi } from "@veyyon/ai/providers/mock";

const model = createMockModel({ provider: "openrouter", id: "mock/structured-output" });
const bearer = crypto.randomUUID();
const format = { type: "json_schema", schema: { type: "object" } };
let dir: string;
let storage: AuthStorage;
let gateway: AuthGatewayServerHandle;

beforeAll(async () => {
	registerMockApi();
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-test-"));
	storage = await AuthStorage.create(path.join(dir, "auth.db"));
	storage.setRuntimeApiKey(model.provider, crypto.randomUUID());
	gateway = startAuthGateway({
		bind: "127.0.0.1:0",
		bearerTokens: [bearer],
		storage,
		resolveModel: id => (id === model.id ? model : undefined),
		version: "test",
	});
});

afterAll(async () => {
	await gateway.close();
	storage.close();
	await fs.rm(dir, { recursive: true, force: true });
	clearCustomApis();
});

function post(fields: Record<string, unknown>): Promise<Response> {
	return fetch(`${gateway.url}/v1/messages`, {
		method: "POST",
		headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: model.id,
			max_tokens: 64,
			messages: [{ role: "user", content: "Hello" }],
			...fields,
		}),
	});
}

describe("Anthropic gateway structured output", () => {
	for (const [field, fields] of [
		["output_config.format", { output_config: { format } }],
		["output_format", { output_format: format, stream: true }],
	] as const) {
		it(`rejects ${field} with HTTP 400`, async () => {
			const response = await post(fields);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				type: "error",
				error: {
					type: "invalid_request_error",
					message: expect.stringContaining(`${field} (structured output) is unsupported`),
				},
			});
		});
	}

	it("forwards messages with effort alone or no output configuration", async () => {
		for (const fields of [{}, { output_config: { effort: "high" } }]) {
			model.push({ content: ["Hello back"] });
			const response = await post(fields);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				type: "message",
				content: [{ type: "text", text: "Hello back" }],
			});
		}
	});
});
