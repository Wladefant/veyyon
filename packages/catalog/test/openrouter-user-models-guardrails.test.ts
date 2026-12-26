import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { openrouterModelManagerOptions } from "../src/provider-models/openai-compat";

const baseUrl = "https://openrouter.ai/api/v1";
const apiKey = randomUUID();

async function discover(config: { apiKey?: string; baseUrl?: string }, status = 200) {
	const requests: { url: string; authorization: string | null }[] = [];
	const failures: string[] = [];
	const options = openrouterModelManagerOptions({
		...config,
		fetch: async (input, init) => {
			const url = String(input);
			requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
			const scoped = url === `${baseUrl}/models/user`;
			if (scoped && status !== 200) return new Response(null, { status });
			const ids = scoped ? ["allowed"] : ["allowed", "prohibited"];
			return Response.json({ data: ids.map(id => ({ id, supported_parameters: ["tools"] })) });
		},
	});
	const models = await options.fetchDynamicModels?.({ onFailure: failure => failures.push(failure.url) });
	return { requests, models, failures };
}

describe("OpenRouter workspace guardrails", () => {
	it("uses only the authenticated roster for keyed discovery", async () => {
		const { requests, models } = await discover({ apiKey });
		expect(requests).toEqual([{ url: `${baseUrl}/models/user`, authorization: `Bearer ${apiKey}` }]);
		expect(models?.map(model => model.id)).toEqual(["allowed"]);
	});

	it("uses the public catalog without credentials", async () => {
		const { requests } = await discover({});
		expect(requests).toEqual([{ url: `${baseUrl}/models`, authorization: null }]);
	});

	it("keeps the standard path on custom hosts", async () => {
		const proxy = "https://openrouter.ai.example.test/api/v1";
		const { requests } = await discover({ apiKey, baseUrl: `${proxy}/` });
		expect(requests).toEqual([{ url: `${proxy}/models`, authorization: `Bearer ${apiKey}` }]);
	});

	for (const status of [401, 403]) {
		it(`returns null without retrying the public catalog on HTTP ${status}`, async () => {
			const { requests, models, failures } = await discover(
				{ apiKey, baseUrl: "HTTPS://OpenRouter.AI:443/api/v1///" },
				status,
			);
			expect(models).toBeNull();
			expect(requests.map(request => request.url)).toEqual([`${baseUrl}/models/user`]);
			expect(failures).toEqual([`${baseUrl}/models/user`]);
		});
	}
});
