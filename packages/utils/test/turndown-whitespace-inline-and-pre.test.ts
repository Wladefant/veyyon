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
