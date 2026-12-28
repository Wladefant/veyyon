/**
 * WHY: `createTools(session, [])` used to read an empty whitelist as no whitelist and build every
 * default tool, so `--no-tools`, an SDK `toolNames: []` and an agent declaring `tools: []` all got a
 * registry holding `bash`, `edit` and the rest.
 *
 * The class this closes: an explicit list of ANY length is a whitelist, and only an omitted one selects
 * the defaults. The sweep reads `BUILTIN_TOOLS` at run time, so a new built-in is covered on arrival.
 *
 * What it does not catch: which registered tools a booted session activates or can discover. The
 * `empty-tool-names-discovery-all` cell of `tool-loading-differential.test.ts` owns that.
 */
import { describe, expect, it } from "bun:test";
import { type SettingPath, Settings } from "@veyyon/coding-agent/config/settings";
import { BUILTIN_TOOLS, createTools, type ToolSession } from "@veyyon/coding-agent/tools";

function createTestSession(
	settings: Partial<Record<SettingPath, unknown>> = {},
	overrides: Partial<ToolSession> = {},
): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settings),
		...overrides,
	};
}

async function toolNamesFor(session: ToolSession, toolNames?: string[]): Promise<string[]> {
	return (await createTools(session, toolNames)).map(tool => tool.name);
}

describe("an empty tool list", () => {
	it("builds no built-in tool, only the always-present resolve handler", async () => {
		const names = await toolNamesFor(createTestSession({ "goal.enabled": false }), []);

		expect(names).toEqual(["resolve"]);
		expect(names.filter(name => name in BUILTIN_TOOLS)).toEqual([]);
	});

	it("records only the whitelisted tools as active on the session", async () => {
		const session = createTestSession();
		await createTools(session, []);

		expect(Object.keys(BUILTIN_TOOLS).filter(name => session.isToolActive?.(name))).toEqual([]);
		expect(session.isToolActive?.("goal")).toBe(true);
	});

	it("is widened by the same enabled features as a non-empty list", async () => {
		const settings = { "goal.enabled": true, "autolearn.enabled": true, "memory.backend": "local" } as const;
		const implied = ["goal", "manage_skill", "learn", "resolve"];

		expect(await toolNamesFor(createTestSession(settings), [])).toEqual(implied);
		expect(await toolNamesFor(createTestSession(settings), ["read"])).toEqual(["read", ...implied]);
	});

	it("still carries yield when the session must terminate through it", async () => {
		const session = createTestSession({ "goal.enabled": false }, { requireYieldTool: true });

		expect(await toolNamesFor(session, [])).toEqual(["yield", "resolve"]);
	});
});

describe("other tool lists", () => {
	it("selects the default tools when the list is omitted or undefined", async () => {
		const omitted = await toolNamesFor(createTestSession());

		expect(await toolNamesFor(createTestSession(), undefined)).toEqual(omitted);
		for (const name of ["read", "bash", "edit", "write", "search", "task"]) expect(omitted).toContain(name);
	});

	it("builds exactly the named tools for a non-empty list", async () => {
		expect(await toolNamesFor(createTestSession({ "goal.enabled": false }), ["write", "read"])).toEqual([
			"write",
			"read",
			"resolve",
		]);
	});

	it("does not fall back to the defaults when no listed name is known", async () => {
		expect(await toolNamesFor(createTestSession({ "goal.enabled": false }), ["no_such_tool"])).toEqual(["resolve"]);
	});
});
