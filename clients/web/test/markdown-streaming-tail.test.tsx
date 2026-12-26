import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, parseMarkdown, splitMarkdownStablePrefix } from "../src/components/transcript/Markdown";

function render(text: string): string {
	return renderToStaticMarkup(<Markdown text={text} />);
}

describe("streaming Markdown", () => {
	it("retains complete blocks through the last top-level blank line", () => {
		const stable = "First\n\n~~~ts\none\n\ntwo\n~~~\n\nSecond\r\n \r\n";
		for (const tail of ["", "Th", "Third\nline"]) {
			expect(splitMarkdownStablePrefix(stable + tail)).toEqual({ stable, tail });
		}
	});

	for (const marker of ["````", "~~~~"]) {
		it("keeps an open " + marker + " fence together", () => {
			const stable = "Intro\n\n";
			const tail = marker + "ts\none\n\n" + marker.slice(1) + "\n\ntwo";
			expect(splitMarkdownStablePrefix(stable + tail)).toEqual({ stable, tail });
		});
	}

	it("keeps references and footnotes in the same parse as their uses", () => {
		const text = "[visit][a]\n\nMore\n\n[a]: https://example.com";
		expect(splitMarkdownStablePrefix(text)).toEqual({ stable: "", tail: text });
		expect(render(text)).toContain('href="https://example.com"');
		const note = "See [^a]\n\n[^a]: note";
		expect(splitMarkdownStablePrefix(note)).toEqual({ stable: "", tail: note });
	});

	it("keeps a fence followed by a tab in the streaming tail", () => {
		const stable = "Intro\n\n";
		const tail = "```\na\n\nb\n```\t\n\nAfter";
		expect(splitMarkdownStablePrefix(stable + tail)).toEqual({ stable, tail });
		expect(render(stable + tail)).toBe('<div class="tr-md">' + parseMarkdown(stable + tail) + "</div>");
	});

	for (const [name, text] of [
		["escaped LF in a label", "See [a\\\nb]\n\n[a\\\nb]: https://example.com"],
		["escaped CRLF in a label", "See [a\\\r\nb]\r\n\r\n[a\\\r\nb]: https://example.com"],
		["bare carriage return", "Intro\r```\n\nAfter"],
		["quoted definition", "See [a]\n\n> [a]: https://example.com"],
		["list definition", "See [a]\n\n- [a]: https://example.com"],
		["nested definition", "See [a]\n\n> 1. + [a]: https://example.com"],
		["escaped bracket", "See [a\\]b]\n\n[a\\]b]: https://example.com"],
		["one space before tab", " \tline 1\n\n \tline 2"],
		["two spaces before tab", "  \tline 1\n\n  \tline 2"],
		["three spaces before tab", "   \tline 1\n\n   \tline 2"],
	] as const) {
		it("matches a single parse for " + name, () => {
			expect(render(text)).toBe('<div class="tr-md">' + parseMarkdown(text) + "</div>");
			expect(splitMarkdownStablePrefix(text)).toEqual({ stable: "", tail: text });
		});
	}

	it("matches a single parse for fence markers inside HTML blocks", () => {
		for (const text of [
			"<div>\n```\nhello\n\nworld\n```\n\nAfter",
			"<advisory>\n```\nhello\n\nworld\n```\n\nAfter",
			"<details>\n```ts\na\n\nb\n```\n\nAfter",
		]) {
			const { stable, tail } = splitMarkdownStablePrefix(text);
			expect(parseMarkdown(stable) + parseMarkdown(tail)).toBe(parseMarkdown(text));
		}
	});

	it("retains a completed autolink paragraph in the stable prefix", () => {
		const text = "<https://example.com>\n\nAfter";
		const { stable, tail } = splitMarkdownStablePrefix(text);
		expect(stable).toBe("<https://example.com>\n\n");
		expect(parseMarkdown(stable) + parseMarkdown(tail)).toBe(parseMarkdown(text));
	});

	it("preserves loose lists and multiline HTML", () => {
		for (const tail of ["- one\n\n- two", "<pre>\nfirst\n\nsecond\n</pre>"]) {
			expect(splitMarkdownStablePrefix("Intro\n\n" + tail)).toEqual({ stable: "Intro\n\n", tail });
		}
	});

	it("matches a full parse during streaming and after replacement", () => {
		const stable = "Hello <span>world</span> <img src=x>\n\n";
		const tail = "Read <advisory><text>this</text></advisory>";
		for (const text of [stable + "Read", stable + tail, "New\n\n**replacement**"]) {
			expect(render(text)).toBe('<div class="tr-md">' + parseMarkdown(text) + "</div>");
		}
		expect(render(stable + tail)).toBe(
			'<div class="tr-md"><p>Hello world &lt;img src=x&gt;</p>\n<p>Read this</p>\n</div>',
		);
		expect(render("New\n\n**replacement**")).not.toContain("Hello");
	});
});
