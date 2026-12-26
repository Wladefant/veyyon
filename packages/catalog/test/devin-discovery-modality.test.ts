import { expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { fetchDevinModels } from "../src/discovery/devin";
import { GetCliModelConfigsResponseSchema } from "../src/discovery/devin-gen/exa/api_server_pb/api_server_pb";

async function discoverInput(
	modelUid: string,
	supportsImages = true,
	modelFeatures?: { supportsImages?: boolean; supportsThinking?: boolean },
) {
	const response = create(GetCliModelConfigsResponseSchema, {
		clientModelConfigs: [
			{
				modelUid,
				supportsImages,
				modelInfo: modelFeatures && { modelFeatures },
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
		expect(await discoverInput(id, true, { supportsImages: true })).toEqual(["text"]);
	});
}

for (const id of ["swe-1-7", "swe-1-7-lightning", "opus-4-7", "gpt-5-5"]) {
	test(`${id} retains advertised image support`, async () => {
		expect(await discoverInput(id)).toEqual(["text", "image"]);
	});
}

test("opus-4-7 retains top-level image support when only thinking is set in model features", async () => {
	expect(await discoverInput("opus-4-7", true, { supportsThinking: true })).toEqual(["text", "image"]);
});

test("nested image support is sufficient without top-level support", async () => {
	expect(await discoverInput("swe-1-7", false, { supportsImages: true })).toEqual(["text", "image"]);
});

test("models without either image flag accept text only", async () => {
	expect(await discoverInput("swe-1-7", false)).toEqual(["text"]);
});
