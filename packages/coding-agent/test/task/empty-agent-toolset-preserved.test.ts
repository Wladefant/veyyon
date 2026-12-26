import { describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { parseAgentFields, parseModelList } from "../../src/discovery/helpers";
import { resolveChildToolNames } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";

describe("explicit empty agent toolsets", () => {
	const fields = { name: "pure", description: "no tools" };

	it("keeps only yield for empty array and CSV tool lists", () => {
		expect(parseAgentFields({ ...fields, tools: [] })?.tools).toEqual(["yield"]);
		expect(parseAgentFields({ ...fields, tools: "" })?.tools).toEqual(["yield"]);
	});

	it("leaves omitted tools unrestricted", () => {
		expect(parseAgentFields({ name: "default", description: "unrestricted" })!.tools).toBeUndefined();
	});

	it("adds only irc to an empty child list and preserves the default for omitted tools", () => {
		const agent: AgentDefinition = { ...fields, systemPrompt: "", source: "project" };
		const settings = Settings.isolated();
		expect(resolveChildToolNames({ ...agent, tools: [] }, false, settings)).toEqual(["irc"]);
		expect(resolveChildToolNames({ ...agent, tools: undefined }, false, settings)).toBeUndefined();
	});

	it("keeps empty non-tool lists undefined", () => {
		for (const empty of [[], ""]) {
			const parsed = parseAgentFields({ ...fields, spawns: empty, autoloadSkills: empty, skillList: empty });
			expect(parseModelList(empty)).toBeUndefined();
			expect(parsed?.spawns).toBeUndefined();
			expect(parsed?.autoloadSkills).toBeUndefined();
			expect(parsed?.skillList).toBeUndefined();
		}
	});
});
