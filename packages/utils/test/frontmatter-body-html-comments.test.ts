import { describe, expect, it } from "bun:test";
import { parseFrontmatter } from "@veyyon/utils";

describe("parseFrontmatter HTML comments", () => {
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
