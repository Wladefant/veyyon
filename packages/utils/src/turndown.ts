import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { escapeMarkdownTableCell } from "./markdown-table";

const INTRAWORD_ESCAPED_UNDERSCORES = /(?<=[\p{L}\p{N}])(?:\\_)+(?=[\p{L}\p{N}])/gu;

const inlineContainer =
	/^(A|ABBR|B|BDI|BDO|CITE|CODE|DEL|EM|I|INS|KBD|MARK|Q|S|SAMP|SMALL|SPAN|STRONG|SUB|SUP|TIME|U|VAR)$/;

type TurndownListParent = {
	nodeName: string;
	getAttribute(name: string): string | null;
	children: ArrayLike<unknown>;
};

/**
 * Build a Turndown instance configured for GFM with the fixes veyyon relies on:
 * `~~strikethrough~~`, literal intraword underscores, unescaped heading periods,
 * and single-space list markers.
 *
 * Shared by the web scrapers (HTML → markdown) and the markit document engine
 * (`src/markit`). The rule set must stay identical across both call sites.
 */
export function createTurndown(): TurndownService {
	const turndown = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
	});
	turndown.use(gfm);
	// CommonMark never treats underscores as emphasis delimiters between two letters or digits.
	const defaultEscape = turndown.escape.bind(turndown);
	turndown.escape = text =>
		defaultEscape(text).replace(INTRAWORD_ESCAPED_UNDERSCORES, run => run.replaceAll("\\_", "_"));
	// Turndown preserves blank inline text as flanking whitespace, but treats
	// <wbr> as visible and restarts whitespace collapsing on the other side.
	turndown.addRule("wordBreakOpportunity", {
		filter: "wbr",
		replacement(_content, node) {
			for (let parent = node.parentNode; parent; parent = parent.parentNode) {
				if (parent.nodeName === "PRE") return "";
			}
			if (node.nextSibling?.nodeName === "WBR") return "";
			let previous = node.previousSibling;
			while (
				previous &&
				(previous.nodeName === "WBR" || (previous.textContent === "" && inlineContainer.test(previous.nodeName)))
			) {
				previous = previous.previousSibling;
			}
			if (previous && !("isBlock" in previous && previous.isBlock) && !/[ \t]$/.test(previous.textContent ?? "")) {
				return "";
			}
			let next = node.nextSibling;
			while (next) {
				if (next.nodeType === 3) {
					next.nodeValue = next.nodeValue?.replace(/^[ \t]+/, "") ?? "";
					break;
				}
				if (next.nodeName === "WBR") {
					next = next.nextSibling;
				} else if (inlineContainer.test(next.nodeName)) {
					next = next.firstChild ?? next.nextSibling;
				} else {
					break;
				}
			}
			return "";
		},
	});
	// Read highlighted text before Markdown escaping and newline joining.
	// Leave <pre><code> to the built-in language-aware fence rule.
	turndown.addRule("preformattedText", {
		filter: node => node.nodeName === "PRE" && node.firstChild?.nodeName !== "CODE",
		replacement(_content, node) {
			const breaks = node.querySelectorAll("br");
			// Domino returns a live collection, so replace from the end.
			for (let index = breaks.length - 1; index >= 0; index--) {
				const br = breaks[index];
				br.parentNode?.replaceChild(node.ownerDocument.createTextNode("\n"), br);
			}
			return `\n\n${node.textContent}\n\n`;
		},
	});
	// turndown-plugin-gfm's tableCell rule emits `content` verbatim: it does not
	// escape a literal `|` (which would open a phantom column and shift every
	// later cell) and does not collapse a `<br>`-derived newline (which breaks the
	// row entirely). turndown core's own escaper omits `|` too, so nothing catches
	// it upstream. Override the rule to route the cell body through the canonical
	// escapeMarkdownTableCell before re-applying the plugin's own prefix/suffix
	// (leading `| ` on the first cell, ` ` otherwise, trailing ` |`). The `---`
	// alignment separators are generated inside the plugin's tableRow rule, not
	// through this rule, so they stay untouched.
	turndown.addRule("tableCell", {
		filter: ["th", "td"],
		replacement(content, node) {
			const index = Array.prototype.indexOf.call(node.parentNode?.childNodes ?? [], node);
			const prefix = index === 0 ? "| " : " ";
			return `${prefix}${escapeMarkdownTableCell(content)} |`;
		},
	});
	// GFM spec uses ~~ (double tilde), not ~ (single)
	turndown.addRule("strikethrough", {
		filter: ["del", "s", "strike"],
		replacement(content) {
			return `~~${content}~~`;
		},
	});
	// Unescape the backslash turndown inserts before periods in headings ("1." -> "1\.")
	turndown.addRule("heading", {
		filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
		replacement(content, node) {
			const level = Number(node.nodeName.charAt(1));
			const prefix = "#".repeat(level);
			const cleaned = content.replace(/\\([.])/g, "$1").trim();
			return `\n\n${prefix} ${cleaned}\n\n`;
		},
	});
	// Single space after the marker (turndown hardcodes three)
	turndown.addRule("listItem", {
		filter: "li",
		replacement(content, node, options) {
			const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n  ");
			const parent = node.parentNode as unknown as TurndownListParent | null;
			let prefix = `${options.bulletListMarker} `;
			if (parent?.nodeName === "OL") {
				const start = parent.getAttribute("start");
				const index = Array.prototype.indexOf.call(parent.children, node);
				prefix = `${(start ? Number(start) : 1) + index}. `;
			}
			return prefix + body + (node.nextSibling ? "\n" : "");
		},
	});
	return turndown;
}

/**
 * Normalize HTML tables so turndown-plugin-gfm can render them:
 * - strip `<p>` tags inside `<td>`/`<th>` cells (joining paragraphs with a space)
 * - wrap the first row in `<thead>` when missing
 */
export function normalizeTablesHtml(html: string): string {
	let result = html.replace(
		/<(td|th)([^>]*)>([\s\S]*?)<\/(td|th)>/gi,
		(_match, tag: string, attrs: string, inner: string, closeTag: string) => {
			const stripped = inner
				.replace(/^\s*<p>/i, "")
				.replace(/<\/p>\s*$/i, "")
				.replace(/<\/p>\s*<p>/gi, " ");
			return `<${tag}${attrs}>${stripped}</${closeTag}>`;
		},
	);
	result = result.replace(
		/<table([^>]*)>\s*(?:<tbody>\s*)?(<tr[\s\S]*?<\/tr>)([\s\S]*?)<\/(?:tbody>\s*<\/)?table>/gi,
		(_match, attrs: string, firstRow: string, rest: string) => {
			const theadRow = firstRow.replace(/<td/gi, "<th").replace(/<\/td>/gi, "</th>");
			return `<table${attrs}><thead>${theadRow}</thead><tbody>${rest}</tbody></table>`;
		},
	);
	return result;
}
