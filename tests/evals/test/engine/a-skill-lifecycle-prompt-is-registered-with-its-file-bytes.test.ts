/**
 * The skill-tuning lifecycle's prompts are owned by one registry, and that registry is complete.
 *
 * WHY THIS SUITE EXISTS. `tests/evals` is a private measurement harness, so
 * `prompt-registry-coverage.test.ts` enforces that no module outside its registries imports a `.md`
 * as text while each `@veyyon/evals` registry proves its own set-equality, byte fidelity, purpose
 * quality, and variable contract here.
 *
 * WHAT IT DOES NOT CATCH. Whether the revision model follows the instructions inside the rendered
 * prompt; that is covered by `skill-outcome-lifecycle-isolation.test.ts` and live eval runs.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { prompt } from "@veyyon/utils";
import { evalsPackageDir } from "../../engine/package-paths";
import { SKILL_LIFECYCLE_PROMPTS, skillLifecyclePrompts } from "../../engine/skills/prompts/registry";

const PROMPTS_DIR = path.join(evalsPackageDir(), "engine", "skills", "prompts");

/** Every `.md` under the skill lifecycle prompts directory, as the id it is registered under. */
async function idsOnDisk(dir = PROMPTS_DIR, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(dir, { withFileTypes: true });
	const found: string[] = [];
	for (const entry of entries) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			found.push(...(await idsOnDisk(path.join(dir, entry.name), relative)));
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			found.push(relative.slice(0, -".md".length));
		}
	}
	return found.sort();
}

describe("the skill lifecycle prompt registry", () => {
	it("registers exactly the files on disk, no more and no fewer", async () => {
		const registered: string[] = [...skillLifecyclePrompts.ids];

		expect(registered.sort()).toEqual(await idsOnDisk());
	});

	it("finds prompts at all, so the comparison is not two empty sets", async () => {
		const onDisk = await idsOnDisk();

		expect(onDisk.length).toBeGreaterThanOrEqual(1);
		expect(skillLifecyclePrompts.ids.length).toBe(onDisk.length);
	});

	it("holds each file's own bytes in its row", async () => {
		for (const id of skillLifecyclePrompts.ids) {
			const onDisk = await fs.readFile(path.join(PROMPTS_DIR, `${id}.md`), "utf8");

			expect(SKILL_LIFECYCLE_PROMPTS[id].text, `${id} does not hold its own file's bytes`).toBe(onDisk);
		}
	});

	it("gives every prompt a purpose that says something", () => {
		for (const id of skillLifecyclePrompts.ids) {
			const purpose = SKILL_LIFECYCLE_PROMPTS[id].purpose;

			expect(purpose.length, `${id} has no usable purpose`).toBeGreaterThan(15);
			expect(purpose, `${id}'s purpose just repeats its id`).not.toBe(id);
		}
	});

	it("declares the required revision template variables", () => {
		for (const id of skillLifecyclePrompts.ids) {
			const analysis = prompt.analyzePromptTemplate(SKILL_LIFECYCLE_PROMPTS[id].text);

			expect(Array.isArray(analysis.required), `${id} has no readable variable contract`).toBe(true);
			expect(Array.isArray(analysis.optional), `${id} has no readable variable contract`).toBe(true);
		}

		const analysis = prompt.analyzePromptTemplate(SKILL_LIFECYCLE_PROMPTS["revision-prompt"].text);
		const named = [...analysis.required, ...analysis.optional].map(variable => variable.name).sort();
		expect(named).toEqual(["content", "feedback", "skillName"]);
	});

	it("looks up a registered row and refuses an unknown id with a near miss", () => {
		expect(skillLifecyclePrompts.require("revision-prompt")).toBe(SKILL_LIFECYCLE_PROMPTS["revision-prompt"]);
		expect(() => skillLifecyclePrompts.require("revision-promp")).toThrow(
			/unknown prompt "revision-promp" in tests\/evals\/engine\/skills\/prompts/,
		);
		expect(() => skillLifecyclePrompts.require("revision-promp")).toThrow(/Did you mean "revision-prompt"/);
	});
});
