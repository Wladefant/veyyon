import { describe, expect, it } from "bun:test";
import { createTurndown } from "@veyyon/utils/turndown";

describe("Turndown whitespace", () => {
	const td = createTurndown();

	it("keeps a single separator across blank inline elements", () => {
		expect(td.turndown("<p>Hello<span> </span>world<em>\n\t</em>again, c <span> </span> d</p>")).toBe(
			"Hello world again, c d",
		);
	});

	it("collapses whitespace around word break opportunities and between blocks", () => {
		expect(td.turndown("<p>x <wbr> y</p><div>a</div><span> </span><div>b</div><wbr> e")).toBe("x y\n\na\n\nb\n\ne");
		expect(td.turndown("x<wbr> y")).toBe("x y");
	});

	it("preserves literal spaces around word breaks inside preformatted text", () => {
		expect(td.turndown("<pre>a <wbr> b</pre>")).toBe("a  b");
		expect(td.turndown("<pre>  <wbr>  code</pre>")).toBe("    code");
		expect(td.turndown("<pre><span>a <wbr> b</span></pre>")).toBe("a  b");
	});

	it("collapses separators across word breaks and inline descendants", () => {
		expect(td.turndown("<p>x <wbr><span> y</span></p>")).toBe("x y");
		expect(td.turndown("<p>x <wbr><wbr> y</p>")).toBe("x y");
		expect(td.turndown("<div>a</div><wbr><span> b</span>")).toBe("a\n\nb");
		expect(td.turndown("<p>x<wbr><wbr> y</p>")).toBe("x y");
	});

	it("keeps highlighted code literal, including nested indentation and blank lines", () => {
		const html =
			"<pre><span>def</span><span> </span>f():\n<span><em>    </em></span><b>return</b> x_y<br><br>\nend</pre>";
		expect(td.turndown(html)).toBe("def f():\n    return x_y\n\n\nend");
	});

	it("retains language fences and whitespace in preformatted code", () => {
		const html = '<pre><code class="language-ts"><span>a</span>\n<span>\t  </span>b</code></pre>';
		expect(td.turndown(html)).toBe("```ts\na\n\t  b\n```");
	});
});
