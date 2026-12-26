import { describe, expect, it } from "bun:test";
import { createTurndown } from "@veyyon/utils/turndown";

describe("Turndown intraword underscores", () => {
	it("keeps underscore runs between letters and digits literal", () => {
		const text = "foo_bar a_b_c MAX_RETRY_COUNT v1_2_3 foo__bar ünï_cödé_2";
		expect(createTurndown().turndown(`<p>${text}</p>`)).toBe(text);
	});

	it("escapes emphasis delimiters and runs next to punctuation", () => {
		const html = "<p>_italic_ __bold__ _foo foo_ (_word_) foo__!</p>";
		expect(createTurndown().turndown(html)).toBe(String.raw`\_italic\_ \_\_bold\_\_ \_foo foo\_ (\_word\_) foo\_\_!`);
	});

	it("preserves other Markdown escapes and literal backslashes", () => {
		const html = String.raw`<p>*foo_bar* [a_b] a\_b</p>`;
		expect(createTurndown().turndown(html)).toBe(String.raw`\*foo_bar\* \[a_b\] a\\\_b`);
	});

	it("leaves inline and fenced code untouched alongside prose", () => {
		const html = "<p>Use foo_bar with <code>_a_b_</code>.</p><pre><code>__foo_bar__</code></pre>";
		expect(createTurndown().turndown(html)).toBe("Use foo_bar with `_a_b_`.\n\n```\n__foo_bar__\n```");
	});

	it("distinguishes identifiers from emphasis in table cells", () => {
		const html = "<table><tr><th>key_id</th></tr><tr><td>foo_bar _word_</td></tr></table>";
		expect(createTurndown().turndown(html)).toBe("| key_id |\n| --- |\n| foo_bar \\_word\\_ |");
	});
});
