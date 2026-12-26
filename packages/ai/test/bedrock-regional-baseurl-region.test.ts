import { describe, expect, test } from "bun:test";
import { streamBedrock } from "@veyyon/ai/providers/amazon-bedrock";
import type { FetchImpl, Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { withEnv } from "../../utils/test/helpers/restore-global";

function bedrockModel(id: string, baseUrl: string): Model<"bedrock-converse-stream"> {
	return buildModel({
		id,
		name: id,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1000000,
		maxTokens: 128000,
	});
}

const euHost = "bedrock-runtime.eu-central-1.amazonaws.com";
const placeholder = "bedrock-runtime.us-east-1.amazonaws.com";
const arn = "arn:aws:bedrock:us-east-2:1234567890:application-inference-profile/company-opus-48";

describe("Bedrock regional base URLs", () => {
	for (const [label, host, expected, id = "anthropic.claude-fable-5", region, ambient = "us-east-1"] of [
		["custom region beats ambient", euHost, euHost],
		["custom region beats geo", euHost, euHost, "us.anthropic.claude-fable-5"],
		["FIPS", "bedrock-runtime-fips.us-west-2.amazonaws.com", "bedrock-runtime-fips.us-west-2.amazonaws.com"],
		["China", "bedrock-runtime.cn-north-1.amazonaws.com.cn", "bedrock-runtime.cn-north-1.amazonaws.com.cn"],
		["ARN beats endpoint", euHost, "bedrock-runtime.us-east-2.amazonaws.com", arn],
		["explicit region beats ARN and endpoint", euHost, "bedrock-runtime.us-west-1.amazonaws.com", arn, "us-west-1"],
		[
			"placeholder allows geo fallback",
			placeholder,
			"bedrock-runtime.eu-west-1.amazonaws.com",
			"eu.anthropic.claude-fable-5",
		],
		[
			"placeholder allows same-geo ambient",
			placeholder,
			euHost,
			"eu.anthropic.claude-fable-5",
			undefined,
			"eu-central-1",
		],
		["unrelated host is ignored", `${euHost}.example.org`, placeholder],
	] as const) {
		test(label, async () => {
			await withEnv(
				{ AWS_REGION: ambient, AWS_BEDROCK_SKIP_AUTH: "1", AWS_BEARER_TOKEN_BEDROCK: undefined },
				async () => {
					const hosts: string[] = [];
					let authorization = "";
					const customFetch: FetchImpl = Object.assign(
						async (input: string | URL | Request, init?: RequestInit) => {
							hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
							authorization =
								new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(
									"authorization",
								) ?? "";
							return new Response("nope", { status: 418 });
						},
						{ preconnect: fetch.preconnect },
					);
					await streamBedrock(
						bedrockModel(id, `https://${host}`),
						{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
						{ fetch: customFetch, region, maxTokens: 16 },
					).result();
					expect(hosts).toEqual([expected]);
					expect(authorization).toContain(`/${expected.split(".")[1]}/bedrock/aws4_request`);
				},
			);
		});
	}
});
