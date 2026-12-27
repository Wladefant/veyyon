import type { CustomQueryHandler } from "puppeteer-core";

/** The puppeteer query handler for Playwright's `:has-text()`: its registered name and selector prefix. */
export const HAS_TEXT_HANDLER = "veyyonHasText";

/** What a has-text selector asks for, as its payload after `veyyonHasText/` carries it. */
export interface HasTextQuery {
	readonly css: string;
	readonly text: string;
}

/** The selector puppeteer resolves through {@link hasTextQueryHandler}. */
export function hasTextSelector(query: HasTextQuery): string {
	return `${HAS_TEXT_HANDLER}/${JSON.stringify(query)}`;
}

/**
 * The elements under the root that match the payload's CSS and whose text holds its text, case and
 * spacing aside, as Playwright's `:has-text()` matches, less any that holds another match: a bare
 * `:has-text("Save")` is the element with the text, not `<body>`. An element's text is Playwright's
 * `elementText`: its text nodes and its children's text, a shadow root's included, and a submit or
 * button input's value; a `<script>`, `<noscript>`, `<style>` or anything in `<head>` has none, so a
 * page whose `<title>` or inline script holds the text still resolves to the element showing it.
 * Puppeteer serializes these functions into the page, so they reach nothing outside themselves.
 */
export const hasTextQueryHandler: CustomQueryHandler = {
	queryAll: (root, payload) => {
		interface TextNode {
			readonly nodeType: number;
			readonly nodeName: string;
			readonly nodeValue: string | null;
			readonly parentNode: TextNode | null;
			readonly childNodes: ArrayLike<TextNode>;
			readonly shadowRoot?: TextNode | null;
			readonly type?: string;
			readonly value?: string;
			readonly ownerDocument: { readonly head: TextNode | null } | null;
			contains?(other: TextNode): boolean;
		}
		const query = JSON.parse(payload) as { css: string; text: string };
		const fold = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
		const wanted = fold(query.text);
		const scope = root as unknown as TextNode & { querySelectorAll(css: string): ArrayLike<TextNode> };
		const candidates = scope.querySelectorAll(query.css);
		const count = candidates.length;
		const first = candidates[0];
		if (count === 0 || !first) return [] as unknown as Iterable<typeof root>;
		const head = first.ownerDocument?.head ?? null;
		const allInHead = head !== null && typeof head.contains === "function" && head.contains(scope);
		if (allInHead && wanted.length > 0) return [] as unknown as Iterable<typeof root>;
		let headNodes: Set<TextNode> | null = null;
		if (!allInHead && head !== null && (typeof scope.contains !== "function" || scope.contains(head))) {
			headNodes = new Set<TextNode>();
			const stack: TextNode[] = [head];
			while (stack.length > 0) {
				const current = stack.pop();
				if (!current) break;
				headNodes.add(current);
				const children = current.childNodes;
				for (let i = 0; i < children.length; i++) {
					const child = children[i];
					if (child && child.nodeType === 1) stack.push(child);
				}
			}
		}
		const texts = new Map<TextNode, string>();
		const textOf = (node: TextNode): string => {
			const known = texts.get(node);
			if (known !== undefined) return known;
			let text = "";
			const skipped =
				allInHead ||
				node.nodeName === "SCRIPT" ||
				node.nodeName === "NOSCRIPT" ||
				node.nodeName === "STYLE" ||
				headNodes?.has(node) === true;
			if (!skipped) {
				if (node.nodeName === "INPUT" && (node.type === "submit" || node.type === "button")) {
					text = node.value ?? "";
				} else {
					const children = node.childNodes;
					for (let i = 0; i < children.length; i++) {
						const child = children[i];
						if (!child) continue;
						// A text node is 3 and a CDATA section 4; a comment or processing instruction holds no text.
						if (child.nodeType === 3 || child.nodeType === 4) text += child.nodeValue ?? "";
						else if (child.nodeType === 1) text += textOf(child);
					}
					if (node.shadowRoot) text += textOf(node.shadowRoot);
				}
			}
			texts.set(node, text);
			return text;
		};
		const hasMatchedDescendant = new Set<TextNode>();
		const matchedReversed: TextNode[] = [];
		let lastRaw: string | undefined;
		let lastMatched = false;
		// Tree-order traversal places descendants after ancestors; walking in reverse marks
		// every ancestor of a match up front so ancestors skip both text folding and pairwise contains().
		for (let i = count - 1; i >= 0; i--) {
			const element = candidates[i];
			if (!element || hasMatchedDescendant.has(element)) continue;
			const raw = textOf(element);
			let matched: boolean;
			if (raw.length === 0) {
				matched = wanted.length === 0;
			} else if (raw === lastRaw) {
				matched = lastMatched;
			} else {
				matched = fold(raw).includes(wanted);
				lastRaw = raw;
				lastMatched = matched;
			}
			if (!matched) continue;
			matchedReversed.push(element);
			let parent = element.parentNode;
			while (parent && !hasMatchedDescendant.has(parent)) {
				hasMatchedDescendant.add(parent);
				parent = parent.parentNode;
			}
		}
		const innermost: TextNode[] = [];
		for (let i = matchedReversed.length - 1; i >= 0; i--) {
			const element = matchedReversed[i];
			if (element && !hasMatchedDescendant.has(element)) innermost.push(element);
		}
		return innermost as unknown as Iterable<typeof root>;
	},
};
