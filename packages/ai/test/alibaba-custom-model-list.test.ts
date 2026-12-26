import { expect, test } from "bun:test";
import { loginAlibabaCodingPlan } from "../src/registry/alibaba-coding-plan";

const proxy = "https://proxy.invalid/custom/v1";

test("custom Alibaba login accepts a proxy offering only its own models", async () => {
	const key = crypto.randomUUID();
	const answers = ["3", `${proxy}///`, key];
	const credentials = await loginAlibabaCodingPlan({
		onPrompt: async () => answers.shift() ?? "",
		fetch: async (url, init) => {
			expect(String(url)).toBe(`${proxy}/models`);
			expect(init?.method).toBe("GET");
			expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${key}`);
			return Response.json({ data: [{ id: "proxy-model" }] });
		},
	});
	expect(credentials.enterpriseUrl).toBe(proxy);
	expect(credentials.access).toBe(key);
});

test("custom Alibaba login rejects unauthorized model listing", async () => {
	const answers = ["3", proxy, crypto.randomUUID()];
	await expect(
		loginAlibabaCodingPlan({
			onPrompt: async () => answers.shift() ?? "",
			fetch: async url => new Response(null, { status: String(url) === `${proxy}/models` ? 401 : 404 }),
		}),
	).rejects.toThrow("Alibaba Coding Plan API key validation failed (401)");
});

for (const [choice, host] of [
	["", "coding-intl"],
	["2", "coding"],
] as const) {
	test(`Alibaba ${host} retains the chat validation probe`, async () => {
		const base = `https://${host}.dashscope.aliyuncs.com/v1`;
		const answers = [choice, crypto.randomUUID()];
		const credentials = await loginAlibabaCodingPlan({
			onPrompt: async () => answers.shift() ?? "",
			fetch: async (url, init) => {
				expect(String(url)).toBe(`${base}/chat/completions`);
				expect(init?.method).toBe("POST");
				expect(JSON.parse(String(init?.body))).toMatchObject({ model: "qwen3.5-plus" });
				return Response.json({});
			},
		});
		expect(credentials.enterpriseUrl).toBe(base);
	});
}
