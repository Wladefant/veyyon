import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeWithRetries } from "@veyyon/utils";
import { Settings } from "../src/config/settings";
import { InternalUrlRouter } from "../src/internal-urls";
import { basicMemoryBackend, readBasicMemory, retainBasicMemory, searchBasicMemory } from "../src/memory/basic-memory";
import { resolveMemoryBackend } from "../src/memory/resolve";
import { createMemoryRuntimeContext } from "../src/memory/runtime";
import { memoriesPrompts } from "../src/prompts/memories/rows";
import { MemoryRecallTool } from "../src/tools/agent/memory-recall";
import { MemoryReflectTool } from "../src/tools/agent/memory-reflect";
import { MemoryRetainTool } from "../src/tools/agent/memory-retain";

const MCP_FIXTURE = join(import.meta.dirname, "fixtures", "basic-memory-mcp.ts");

const command = process.env.BASIC_MEMORY_TEST_COMMAND;
const directories: string[] = [];
const integration = it.skipIf(!command);

async function isolatedSettings() {
	const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-"));
	directories.push(directory);
	const vault = join(directory, "vault");
	await mkdir(vault, { recursive: true });
	await writeFile(
		join(directory, "config.json"),
		JSON.stringify({
			mode: "local",
			projects: { main: { path: vault } },
		}),
		"utf8",
	);
	return {
		directory,
		vault,
		settings: Settings.isolated({
			"memory.backend": "basic-memory",
			"memory.basicMemory.command": command ?? "bm",
			"memory.basicMemory.project": "main",
			"memory.basicMemory.configDir": directory,
			"memory.basicMemory.timeoutMs": 60_000,
		}),
	};
}

function settingsFor(directory: string, overrides: Record<string, unknown> = {}) {
	return Settings.isolated({
		"memory.backend": "basic-memory",
		"memory.basicMemory.command": command ?? "bm",
		"memory.basicMemory.project": "main",
		"memory.basicMemory.configDir": directory,
		"memory.basicMemory.timeoutMs": 60_000,
		...overrides,
	} as never);
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => removeWithRetries(directory)));
});

describe("Basic Memory backend integration", () => {
	integration("stores and reads multiline Unicode content, context, and source metadata without loss", async () => {
		const { settings, directory, vault } = await isolatedSettings();
		const content = "Preference: keep the original wording.\n日本語と café — \u{1F30D}";
		const context = "Context line one.\nContext line two: preserve exactly.";
		const saved = await retainBasicMemory(settings, directory, [{ content, context, source: "test" }]);

		expect(saved).toMatchObject({ backend: "basic-memory", stored: 1 });
		expect(saved.ids).toHaveLength(1);
		const note = await readFile(join(vault, "hindsight-memory", `${saved.ids![0]}.md`), "utf8");
		const encoded = note.match(/hindsight_source_base64:([A-Za-z0-9+/=]+)/)?.[1];
		expect(encoded).toBeDefined();
		expect(JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"))).toMatchObject({
			text: content,
			context,
			source: "test",
		});
		expect(note).toContain(`- ${content.split("\n")[0]}`);
		expect(note).toContain(`  ${content.split("\n")[1]}`);
		await expect(readBasicMemory(settings, directory, saved.ids![0]!)).resolves.toBe(
			`${content}\n\nContext: ${context}`,
		);
		const recalled = await searchBasicMemory(settings, directory, "café 日本語", { limit: 5 });
		expect(recalled.backend).toBe("basic-memory");
		expect(recalled.items.some(item => item.content === `${content}\n\nContext: ${context}`)).toBe(true);
	});

	integration("uses lexical recall and returns an empty result for no match", async () => {
		const { settings, directory } = await isolatedSettings();
		await retainBasicMemory(settings, directory, [
			{ content: "Orchid protocol: rotate the amber key every spring.", context: "Lexical recall fixture" },
		]);
		const result = await searchBasicMemory(settings, directory, "orchid amber", { limit: 5 });
		expect(result.items.some(item => item.content.toLowerCase().includes("orchid"))).toBe(true);
		const empty = await searchBasicMemory(settings, directory, "unrelated xenolith", { limit: 5 });
		expect(empty).toMatchObject({ backend: "basic-memory", count: 0, items: [] });
	});

	integration("reads a missing note as a not-found failure", async () => {
		const { settings, directory } = await isolatedSettings();
		await expect(readBasicMemory(settings, directory, "definitely-not-a-real-note")).rejects.toThrow(
			/not found|no note|does not exist/i,
		);
	});

	integration("runs through the resolved backend runtime and tool runtime", async () => {
		const { settings, directory } = await isolatedSettings();
		expect((await resolveMemoryBackend(settings)).id).toBe("basic-memory");
		const session = { settings, cwd: directory } as never;
		const runtime = createMemoryRuntimeContext({ agentDir: directory, cwd: directory, session });
		const saved = await runtime.save({ content: "Runtime integration orchid fact.", context: "Saved via runtime" });
		expect(saved).toMatchObject({ backend: "basic-memory", stored: 1 });
		const recalled = await runtime.search("orchid");
		expect(recalled.backend).toBe("basic-memory");
		expect(recalled.items.some(item => item.content.includes("Runtime integration orchid fact."))).toBe(true);
		const retain = MemoryRetainTool.createIf(session);
		const recall = MemoryRecallTool.createIf(session);
		expect(retain).not.toBeNull();
		expect(recall).not.toBeNull();
		const retained = await retain!.execute("call-basic-memory-retain", {
			items: [{ content: "Tool runtime orchid assertion.", context: "Basic Memory integration" }],
		});
		expect(retained.content).toHaveLength(1);
		const recalledByTool = await recall!.execute("call-basic-memory-recall", { query: "orchid" });
		const result = recalledByTool.content[0];
		expect(result && "text" in result ? result.text : "").toContain("Tool runtime orchid assertion.");
	});
});
describe("Basic Memory stdio MCP query propagation", () => {
	it("passes the exact query to a stdio MCP server and returns the matching note", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-mcp-"));
		directories.push(directory);
		await writeFile(join(directory, "mcp"), await readFile(MCP_FIXTURE, "utf8"), "utf8");
		const settings = settingsFor(directory, { "memory.basicMemory.command": process.execPath });
		const tool = MemoryRecallTool.createIf({ settings, cwd: directory } as never);
		expect(tool).not.toBeNull();

		const found = await tool!.execute("call-basic-memory-query", { query: "specific orchid lookup" });
		const foundText = found.content[0];
		const text = foundText && "text" in foundText ? foundText.text : "";
		expect(text).toContain("memory://notes/orchid");
		expect(text).toContain("The account stores orchid seeds in the north shed.");

		const missing = await tool!.execute("call-basic-memory-no-match", { query: "no matching note" });
		expect(missing.content[0]).toEqual({ type: "text", text: "No relevant memories found." });
	}, 15_000);

	it("falls back to hit title when search_notes returns an empty external_id", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-fallback-"));
		directories.push(directory);
		await writeFile(join(directory, "mcp"), await readFile(MCP_FIXTURE, "utf8"), "utf8");
		const settings = settingsFor(directory, { "memory.basicMemory.command": process.execPath });

		const result = await searchBasicMemory(settings, directory, "empty external id fallback");
		expect(result.count).toBe(1);
		expect(result.items[0]).toMatchObject({
			id: "fallback-title-note",
			content: "Fallback title note content.",
		});
	}, 15_000);

	it("roundtrips retain, recall, reflect, runtime context, and memory:// reads over stdio MCP", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-roundtrip-"));
		directories.push(directory);
		await writeFile(join(directory, "mcp"), await readFile(MCP_FIXTURE, "utf8"), "utf8");
		const settings = settingsFor(directory, {
			"memory.basicMemory.command": process.execPath,
			"memory.basicMemory.project": "pilot-vault",
		});
		const session = { settings, cwd: directory } as never;

		const retain = MemoryRetainTool.createIf(session);
		const recall = MemoryRecallTool.createIf(session);
		const reflect = MemoryReflectTool.createIf(session);
		expect(retain).not.toBeNull();
		expect(recall).not.toBeNull();
		expect(reflect).not.toBeNull();

		const content = "Keep original cedar phrasing.\n日本語と café — \u{1F30D}";
		const context = "Context line one.\nContext line two.";
		const retained = await retain!.execute("call-retain-roundtrip", {
			items: [{ content, context }],
		});
		expect(retained.content[0]).toEqual({ type: "text", text: "1 memory stored." });
		const details = retained.details as { count: number; ids: string[] };
		expect(details.count).toBe(1);
		expect(details.ids).toHaveLength(1);

		const savedNotePath = join(directory, "fixture-vault", "hindsight-memory", `${details.ids[0]}.md`);
		const rawNote = await readFile(savedNotePath, "utf8");
		const encoded = rawNote.match(/hindsight_source_base64:([A-Za-z0-9+/=]+)/)?.[1];
		expect(encoded).toBeDefined();
		expect(JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"))).toMatchObject({
			bank_id: "pilot-vault",
			text: content,
			context,
			source: "veyyon-retain",
		});

		const recalled = await recall!.execute("call-recall-roundtrip", { query: "cedar 日本語" });
		const recalledText = recalled.content[0] && "text" in recalled.content[0] ? recalled.content[0].text : "";
		expect(recalledText).toContain(`memory://hindsight-memory/${details.ids[0]}`);
		expect(recalledText).toContain(`${content}\n\nContext: ${context}`);

		const reflected = await reflect!.execute("call-reflect-roundtrip", {
			query: "cedar",
			context: "café",
		});
		const reflectedText = reflected.content[0] && "text" in reflected.content[0] ? reflected.content[0].text : "";
		expect(reflectedText).toContain("Basic Memory does not generate an answer");
		expect(reflectedText).toContain(`${content}\n\nContext: ${context}`);

		const reflectedEmpty = await reflect!.execute("call-reflect-empty", { query: "absent xenolith" });
		const reflectedEmptyText =
			reflectedEmpty.content[0] && "text" in reflectedEmpty.content[0] ? reflectedEmpty.content[0].text : "";
		expect(reflectedEmptyText).toContain("No relevant source notes found.");

		const resource = await InternalUrlRouter.instance().resolve(`memory://hindsight-memory/${details.ids[0]}`, {
			cwd: directory,
			settings,
		});
		expect(resource.content).toBe(`${content}\n\nContext: ${context}`);

		const runtime = createMemoryRuntimeContext({ agentDir: directory, cwd: directory, session });
		await expect(runtime.status()).resolves.toMatchObject({
			backend: "basic-memory",
			active: true,
			writable: true,
			searchable: true,
			scope: "pilot-vault",
		});
		const developerInstructions = await basicMemoryBackend.buildDeveloperInstructions(directory, settings);
		expect(developerInstructions).toBe(memoriesPrompts["memories/basic-memory-instructions"].text);
		expect(developerInstructions).toContain("source notes for you to synthesize");
		await expect(basicMemoryBackend.clear(directory, directory)).rejects.toThrow(/not deleted by \/memory clear/i);
		await expect(basicMemoryBackend.enqueue(directory, directory)).rejects.toThrow(/no automatic session retention/i);
	}, 20_000);

	it("reports stored note IDs and recovery advice when retain fails partway through a batch", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-partial-"));
		directories.push(directory);
		await writeFile(join(directory, "mcp"), await readFile(MCP_FIXTURE, "utf8"), "utf8");
		const settings = settingsFor(directory, { "memory.basicMemory.command": process.execPath });

		let error: Error | undefined;
		try {
			await retainBasicMemory(settings, directory, [
				{ content: "First note succeeds cleanly." },
				{ content: "Second note triggers __FAIL_WRITE_NOTE__." },
			]);
		} catch (caught) {
			error = caught as Error;
		}
		expect(error).toBeInstanceOf(Error);
		expect(error!.message).toContain("after 1 of 2 memories");
		expect(error!.message).toMatch(/Stored: hindsight-[0-9a-f-]+\./);
		expect(error!.message).toContain("do not resend completed notes");
	}, 15_000);
});

describe("Basic Memory backend validation", () => {
	it("rejects an empty command, project, and out-of-range timeout before connecting", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-invalid-"));
		directories.push(directory);
		for (const overrides of [
			{ "memory.basicMemory.command": "   " },
			{ "memory.basicMemory.project": "   " },
			{ "memory.basicMemory.timeoutMs": 999 },
			{ "memory.basicMemory.timeoutMs": 300_001 },
		]) {
			await expect(searchBasicMemory(settingsFor(directory, overrides), directory, "query")).rejects.toThrow(
				/command and project|timeoutMs/i,
			);
		}
	});

	it("rejects empty note identifiers and empty retain content before connecting", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-empty-"));
		directories.push(directory);
		const settings = settingsFor(directory, { "memory.basicMemory.command": join(directory, "must-not-run.exe") });
		await expect(readBasicMemory(settings, directory, "   ")).rejects.toThrow(/non-empty note identifier/i);
		await expect(retainBasicMemory(settings, directory, [{ content: "   " }])).rejects.toThrow(/empty content/i);
	});

	it("rejects a missing configured executable", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-missing-"));
		directories.push(directory);
		const settings = settingsFor(directory, { "memory.basicMemory.command": join(directory, "missing-bm.exe") });
		await expect(searchBasicMemory(settings, directory, "missing command")).rejects.toThrow(
			/basic memory|bm|spawn|command/i,
		);
	});

	it("does not start the executable when retain was already aborted", async () => {
		const directory = await mkdtemp(join(tmpdir(), "veyyon-basic-memory-aborted-"));
		directories.push(directory);
		const controller = new AbortController();
		controller.abort(new Error("cancel before retain"));
		const settings = settingsFor(directory, { "memory.basicMemory.command": join(directory, "must-not-run.exe") });
		await expect(
			retainBasicMemory(settings, directory, [{ content: "never stored" }], controller.signal),
		).rejects.toThrow("cancel before retain");
	});
});
