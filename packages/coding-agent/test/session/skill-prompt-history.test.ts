import { describe, expect, it } from "bun:test";
import { formatSessionHistoryMarkdown } from "@veyyon/coding-agent/session/session-history-format";

function summary(details: Record<string, unknown>, content: string, customType = "skill-prompt"): string {
	return formatSessionHistoryMarkdown(
		[{ role: "custom", customType, content, display: true, attribution: "user", details, timestamp: 1 }],
		{ watchedRoles: true },
	).trim();
}

describe("advisor skill prompt history", () => {
	it("keeps the user's instructions beyond the generic preview budget", () => {
		const args = `${"Check each example. ".repeat(8)}\nExplain the last counterexample.`;
		const content = `${"Skill instructions. ".repeat(40)}\nUser: ${args}`;
		expect(summary({ name: "review", args }, content)).toBe(
			`[skill:review] User: ${"Check each example. ".repeat(8)}Explain the last counterexample.`,
		);
	});

	it("prefers an explicit prompt and tolerates missing skill names", () => {
		expect(summary({ prompt: "  Summarize this  ", args: "other" }, "Skill body")).toBe(
			"[skill-prompt] Summarize this",
		);
	});

	it("falls back to the content preview for absent or blank arguments", () => {
		for (const details of [{ name: "review" }, { name: "review", args: "" }, { name: "review", args: "  " }]) {
			expect(summary(details, "Review\nthe patch")).toBe("[skill:review] Review the patch");
		}
	});

	it("leaves other custom message previews alone", () => {
		expect(summary({ name: "review", args: "ignored" }, "Build\ncomplete", "notice")).toBe("[notice] Build complete");
	});
});
