import { describe, expect, it } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { fetchDevinModels } from "../src/discovery/devin";
import { GetCliModelConfigsResponseSchema } from "../src/discovery/devin-gen/exa/api_server_pb/api_server_pb";
import { ClientModelConfigSchema } from "../src/discovery/devin-gen/exa/codeium_common_pb/codeium_common_pb";
import type { DiscoveryFailure } from "../src/discovery/failure";

async function discover(
	clientModelConfigs: { modelUid: string; label?: string; disabledReason?: { shortReason: string } }[],
) {
	const response = create(GetCliModelConfigsResponseSchema, {
		clientModelConfigs: clientModelConfigs.map(config => create(ClientModelConfigSchema, config)),
	});
	const body = toBinary(GetCliModelConfigsResponseSchema, response);
	const failures: DiscoveryFailure[] = [];
	const models = await fetchDevinModels({
		baseUrl: "https://devin.example",
		fetch: async () => new Response(body),
		onFailure: failure => failures.push(failure),
	});
	return { models, failures };
}

describe("Devin catalog fallback", () => {
	it("preserves the seed when the endpoint returns no configs", async () => {
		const { models, failures } = await discover([]);
		expect(models).toBeNull();
		expect(failures[0]?.stage).toBe("payload");
	});

	it("preserves the seed when every config is disabled or lacks an ID", async () => {
		const { models, failures } = await discover([
			{ modelUid: "restricted", disabledReason: { shortReason: "Unavailable" } },
			{ modelUid: "   " },
		]);
		expect(models).toBeNull();
		expect(failures[0]?.stage).toBe("payload");
	});

	it("returns normalized models when a usable config remains", async () => {
		const { models, failures } = await discover([{ modelUid: "" }, { modelUid: " demo ", label: " Demo " }]);
		expect(models).toMatchObject([{ id: "demo", name: "Demo", api: "devin-agent" }]);
		expect(failures).toEqual([]);
	});
});
