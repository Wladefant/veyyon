import { expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { streamDevin } from "@veyyon/ai/providers/devin";
import { buildModel } from "@veyyon/catalog/build";
import { GetUserJwtResponseSchema } from "@veyyon/catalog/discovery/devin-gen/exa/auth_pb/auth_pb";

for (const [temperature, floor, expected] of [
	[0, undefined, 0.0001],
	[0.00001, undefined, 0.0001],
	[0.25, undefined, 0.25],
	[undefined, undefined, 0.4],
	[0.1, 0.2, 0.2],
	[0, 0, 0.0001],
	[0, -1, 0.0001],
	[0, Number.NaN, 0.0001],
] as const) {
	test(`Devin sends ${expected} for temperature ${temperature} and floor ${floor}`, async () => {
		const model = buildModel({
			id: "devin-temperature",
			name: "Devin",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://devin.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16384,
			maxTokens: 1024,
			compat: { temperatureFloor: floor },
		});
		if (floor === 0 || floor === -1 || Number.isNaN(floor)) {
			expect(model.compat.temperatureFloor).toBe(0.0001);
		}
		const auth = create(GetUserJwtResponseSchema, { userJwt: crypto.randomUUID() });
		let payload: unknown;
		await streamDevin(
			// Exercise the transport independently of catalog normalization.
			floor === undefined ? model : { ...model, compat: { ...model.compat, temperatureFloor: floor } },
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{
				apiKey: crypto.randomUUID(),
				temperature,
				fetch: (async (input: string | URL | Request) =>
					String(input).includes("GetUserJwt")
						? new Response(toBinary(GetUserJwtResponseSchema, auth))
						: new Response(new Uint8Array([2, 0, 0, 0, 2, 123, 125]))) as typeof fetch,
				onPayload(request) {
					payload = request;
				},
			},
		).result();
		expect(payload).toMatchObject({ configuration: { temperature: expected, firstTemperature: expected } });
	});
}
