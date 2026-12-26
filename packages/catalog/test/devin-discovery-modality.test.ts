import { expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { fetchDevinModels } from "../src/discovery/devin";
import { GetCliModelConfigsResponseSchema } from "../src/discovery/devin-gen/exa/api_server_pb/api_server_pb";

async function discoverInput(modelUid: string, nestedSupport?: boolean) {
	const response = create(GetCliModelConfigsResponseSchema, {
		clientModelConfigs: [
			{
				modelUid,
				supportsImages: true,
				modelInfo: nestedSupport === undefined ? undefined : { modelFeatures: { supportsImages: nestedSupport } },
			},
		],
	});
	const models = await fetchDevinModels({
		fetch: async () => new Response(toBinary(GetCliModelConfigsResponseSchema, response)),
	});
	return models?.find(model => model.id === modelUid)?.input;
}

for (const id of ["swe-1-6", "swe-1-6-fast"]) {
	test(`${id} accepts text only despite advertised image support`, async () => {
		expect(await discoverInput(id)).toEqual(["text"]);
		expect(await discoverInput(id, true)).toEqual(["text"]);
	});
}

for (const id of ["swe-1-7", "swe-1-7-lightning", "opus-4-7", "gpt-5-5"]) {
	test(`${id} retains advertised image support`, async () => {
		expect(await discoverInput(id)).toEqual(["text", "image"]);
	});
}

test("nested image support overrides the top-level flag", async () => {
	expect(await discoverInput("swe-1-7", false)).toEqual(["text"]);
});
