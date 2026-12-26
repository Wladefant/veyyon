import { describe, expect, it } from "bun:test";
import { parseFrontmatter } from "@veyyon/utils";

describe("parseFrontmatter HTML comments", () => {
	for (const [label, newline] of [
		["LF", "\n"],
		["CRLF", "\r\n"],
	] as const) {
		it(`ignores fences inside multiline metadata comments with ${label}`, () => {
			const content = ["---", "<!--", "---", "-->", "name: test", "---", "body"].join(newline);
			expect(parseFrontmatter(content, { level: "fatal" })).toEqual({
				frontmatter: { name: "test" },
				body: "body",
			});
		});
	}

	it("uses the first fence after an unterminated comment opener", () => {
		expect(parseFrontmatter("---\nname: test # <!--\n---\nbody")).toEqual({
			frontmatter: { name: "test" },
			body: "body",
		});
	});

	it("preserves a leading comment and complete block when normalization is disabled", () => {
		const content = "<!-- note -->\n---\nname: test\n---\nbody";
		expect(parseFrontmatter(content, { normalize: false })).toEqual({ frontmatter: {}, body: content });
	});

	it("keeps inline comments after the metadata fence", () => {
		const body = "Hello <!-- keep --> world";
		expect(parseFrontmatter(`---\nname: test\n---\n${body}`).body).toBe(body);
	});

	it("ignores comments in YAML before parsing", () => {
		const result = parseFrontmatter("---\n<!-- note -->\nname: test\n---\nbody", { level: "fatal" });
		expect(result.frontmatter.name).toBe("test");
	});

	it("normalizes line endings without removing comments from plain Markdown", () => {
		expect(parseFrontmatter("<!-- title -->\r\nHello <!-- keep -->\r\n").body).toBe(
			"<!-- title -->\nHello <!-- keep -->\n",
		);
	});

	it("skips leading comments only when both fences are present", () => {
		const prefix = "<!-- license -->\n<!-- note -->\n---\nname: test";
		expect(parseFrontmatter(prefix).body).toBe(prefix);
		expect(parseFrontmatter(`${prefix}\n---\n<!-- keep -->`)).toEqual({
			frontmatter: { name: "test" },
			body: "<!-- keep -->",
		});
	});

	it("preserves multiline comments and honors raw line endings", () => {
		const content = "---\nname: test\n---\n<!-- first\r\nsecond -->";
		expect(parseFrontmatter(content).body).toBe("<!-- first\nsecond -->");
		expect(parseFrontmatter(content, { normalize: false }).body).toBe("<!-- first\r\nsecond -->");
	});
});
