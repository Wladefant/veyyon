import { expect, it } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { streamDevin } from "@veyyon/ai/providers/devin";
import { frameConnectMessage } from "@veyyon/ai/utils/connect-frames";
import { buildModel } from "@veyyon/catalog/build";
import { GetChatMessageResponseSchema } from "@veyyon/catalog/discovery/devin-gen/exa/api_server_pb/api_server_pb";
import { GetUserJwtResponseSchema } from "@veyyon/catalog/discovery/devin-gen/exa/auth_pb/auth_pb";
import { StopReason } from "@veyyon/catalog/discovery/devin-gen/exa/codeium_common_pb/codeium_common_pb";

const model = buildModel({
	id: "devin-test",
	name: "Devin Test",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://devin.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 2, output: 8, cacheRead: 1, cacheWrite: 4 },
	contextWindow: 8192,
	maxTokens: 1024,
});

async function readUsage(cacheReadTokens: bigint, cacheWriteTokens: bigint) {
	const auth = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: model.id }));
	const message = create(GetChatMessageResponseSchema, {
		deltaText: "hello",
		stopReason: StopReason.STOP_PATTERN,
		usage: { inputTokens: 100n, outputTokens: 20n, cacheReadTokens, cacheWriteTokens },
	});
	const frame = frameConnectMessage(toBinary(GetChatMessageResponseSchema, message), 0);
	const fetchImpl = (async (input: string | URL | Request) =>
		new Response(String(input).includes("GetUserJwt") ? auth : frame)) as typeof fetch;
	const result = await streamDevin(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
		{ apiKey: model.id, fetch: fetchImpl },
	).result();
	expect(result.stopReason).toBe("stop");
	return result.usage;
}

it("includes Devin cache reads and writes in the token total", async () => {
	expect(await readUsage(30n, 5n)).toMatchObject({
		input: 100,
		output: 20,
		cacheRead: 30,
		cacheWrite: 5,
		totalTokens: 155,
	});
});

it("counts only input and output when Devin reports no cache usage", async () => {
	expect((await readUsage(0n, 0n)).totalTokens).toBe(120);
});

it("prices each Devin token category once at its own rate", async () => {
	const { cost } = await readUsage(30n, 5n);
	expect(cost.input).toBeCloseTo(0.0002, 10);
	expect(cost.output).toBeCloseTo(0.00016, 10);
	expect(cost.cacheRead).toBeCloseTo(0.00003, 10);
	expect(cost.cacheWrite).toBeCloseTo(0.00002, 10);
	expect(cost.total).toBeCloseTo(0.00041, 10);
});
