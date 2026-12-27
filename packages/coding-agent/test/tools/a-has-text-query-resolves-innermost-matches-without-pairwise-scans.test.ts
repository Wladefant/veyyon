/**
 * WHY: `hasTextQueryHandler.queryAll` filtered innermost matches with a pairwise
 * `matches.some(other => other !== element && element.contains(other))` scan
 * (O(M^2 * D)), walked `<head>` containment for every node, and concatenated
 * and regex-folded ancestor subtrees top-down even when a descendant already
 * matched and discarded those ancestors. On large or deeply nested DOM trees
 * this caused quadratic CPU time and large temporary string allocations.
 *
 * THE CLASS THIS CLOSES: quadratic pairwise containment and redundant ancestor
 * text traversal in `:has-text()` resolution, plus accidental closure capture
 * that would fail when Puppeteer serializes `queryAll` into a page.
 *
 * WHAT IT DOES NOT CATCH: real Chromium CSS selector parsing, layout/visibility
 * checks, and pointer actionability, which
 * `a-has-text-selector-finds-the-element-holding-the-text.test.ts` covers.
 */

import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { HAS_TEXT_HANDLER, hasTextQueryHandler, hasTextSelector } from "../../src/tools/web/browser/has-text";

interface QueryNode {
	readonly nodeType: number;
	readonly nodeName: string;
	readonly nodeValue: string | null;
	parentNode: QueryNode | null;
	readonly childNodes: ArrayLike<QueryNode>;
	readonly shadowRoot?: QueryNode | null;
	readonly type?: string;
	readonly value?: string;
	readonly ownerDocument: { readonly head: QueryNode | null } | null;
	contains(other: QueryNode): boolean;
	querySelectorAll?(css: string): ArrayLike<QueryNode>;
}

type QueryScope = QueryNode & { querySelectorAll(css: string): ArrayLike<QueryNode> };
type QueryAllFn = (root: unknown, payload: string) => Iterable<unknown>;

function deserializedQueryAll(): QueryAllFn {
	const fn = hasTextQueryHandler.queryAll;
	if (!fn) throw new Error("hasTextQueryHandler.queryAll is not defined");
	// Puppeteer injects the stringified function into the page with no module closure.
	return new Function(`return (${fn.toString()});`)() as QueryAllFn;
}

/** Naive specification oracle mirroring Playwright's `:has-text()` semantics. */
function referenceHasText(root: QueryScope, payload: string): QueryNode[] {
	const query = JSON.parse(payload) as { css: string; text: string };
	const fold = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
	const wanted = fold(query.text);
	const texts = new Map<QueryNode, string>();
	const textOf = (node: QueryNode): string => {
		const known = texts.get(node);
		if (known !== undefined) return known;
		let text = "";
		const skipped =
			node.nodeName === "SCRIPT" ||
			node.nodeName === "NOSCRIPT" ||
			node.nodeName === "STYLE" ||
			node.ownerDocument?.head?.contains(node) === true;
		if (!skipped) {
			if (node.nodeName === "INPUT" && (node.type === "submit" || node.type === "button")) {
				text = node.value ?? "";
			} else {
				for (const child of Array.from(node.childNodes)) {
					if (child.nodeType === 3 || child.nodeType === 4) text += child.nodeValue ?? "";
					else if (child.nodeType === 1) text += textOf(child);
				}
				if (node.shadowRoot) text += textOf(node.shadowRoot);
			}
		}
		texts.set(node, text);
		return text;
	};
	const matches = Array.from(root.querySelectorAll(query.css)).filter(el => fold(textOf(el)).includes(wanted));
	return matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
}

interface TreeCounters {
	containsCalls: number;
	childNodesReads: number;
}

interface SynthNode extends QueryScope {
	readonly tag: string;
	readonly children: SynthNode[];
	shadowRoot: SynthNode | null;
	add(child: SynthNode): SynthNode;
}

function makeFactory(doc: { head: QueryNode | null }, counters: TreeCounters) {
	const create = (
		nodeType: number,
		nodeName: string,
		extra?: { nodeValue?: string | null; type?: string; value?: string; noDoc?: boolean },
	): SynthNode => {
		const children: SynthNode[] = [];
		const node: SynthNode = {
			nodeType,
			nodeName,
			nodeValue: extra?.nodeValue ?? null,
			parentNode: null,
			tag: nodeName.toLowerCase(),
			type: extra?.type,
			value: extra?.value,
			ownerDocument: extra?.noDoc ? null : doc,
			children,
			shadowRoot: null,
			get childNodes() {
				counters.childNodesReads += 1;
				return children;
			},
			add(child: SynthNode) {
				child.parentNode = node;
				children.push(child);
				return child;
			},
			contains(other: QueryNode) {
				counters.containsCalls += 1;
				let cur: QueryNode | null = other;
				while (cur) {
					if (cur === node) return true;
					cur = cur.parentNode;
				}
				return false;
			},
			querySelectorAll(css: string) {
				const selectors = css.split(",").map(s => s.trim().toLowerCase());
				const out: QueryNode[] = [];
				const walk = (cur: SynthNode): void => {
					for (const child of cur.children) {
						if (child.nodeType === 1) {
							if (selectors.some(sel => sel === "*" || sel === child.tag)) out.push(child);
							walk(child);
						}
					}
				};
				walk(node);
				return out;
			},
		};
		return node;
	};
	const el = (tag: string, extra?: { type?: string; value?: string }) => create(1, tag, extra);
	const txt = (value: string, nodeType = 3) => create(nodeType, "#text", { nodeValue: value });
	const docNode = () => create(9, "#document", { noDoc: true });
	const shadow = () => create(11, "#document-fragment");
	return { el, txt, docNode, shadow };
}

function nextRand(state: { seed: number }): number {
	state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
	return state.seed / 0x100000000;
}

describe("hasTextQueryHandler innermost resolution", () => {
	it("serializes cleanly with no closure dependencies and builds the registered selector prefix", () => {
		const selector = hasTextSelector({ css: "button", text: "Save" });
		expect(selector.startsWith(`${HAS_TEXT_HANDLER}/`)).toBe(true);
		const queryAll = deserializedQueryAll();
		const { document } = parseHTML("<!doctype html><html><body><div><button>Save</button></div></body></html>");
		const result = Array.from(queryAll(document, JSON.stringify({ css: "*", text: "save" }))) as Array<{
			nodeName: string;
		}>;
		expect(result.map(el => el.nodeName)).toEqual(["BUTTON"]);
	});

	it("matches the naive pairwise oracle across DOM features, scopes, shadow roots, and seeded trees", () => {
		const queryAll = deserializedQueryAll();
		const { document } = parseHTML(`<!doctype html>
			<html>
				<head>
					<title>Save Target</title>
					<style>.x::after { content: "Target"; }</style>
					<script>const x = "Target";</script>
				</head>
				<body>
					<script>window.t = "Target";</script>
					<noscript>Target</noscript>
					<style>.y { content: "Target"; }</style>
					<div id="split"><span>Tar</span><!-- comment --><span>get</span></div>
					<div id="nested"><section><button id="inner">  TAR\n\tGET  </button></section></div>
					<form>
						<input id="sub" type="submit" value="Target Submit">
						<input id="btn" type="button" value="Target Button">
						<input id="txt" type="text" value="Target TextIgnored">
					</form>
				</body>
			</html>`);

		const scopes: Array<[string, QueryScope]> = [
			["document", document as unknown as QueryScope],
			["body", document.body as unknown as QueryScope],
			["head", document.head as unknown as QueryScope],
			["nested section", document.querySelector("#nested") as unknown as QueryScope],
		];
		const queries = [
			{ css: "*", text: "target" },
			{ css: "div, button", text: "target" },
			{ css: "input", text: "target" },
			{ css: "*", text: "" },
			{ css: "*", text: "missing" },
		];
		for (const [name, scope] of scopes) {
			for (const query of queries) {
				const payload = JSON.stringify(query);
				expect(Array.from(queryAll(scope, payload)), `${name} ${payload}`).toEqual(
					referenceHasText(scope, payload),
				);
			}
		}

		// Differential sweep across 60 seeded synthetic trees including shadow roots, skipped tags, and input types.
		const rng = { seed: 0x1441c0de };
		const tags = ["DIV", "SECTION", "SPAN", "BUTTON", "SCRIPT", "STYLE", "NOSCRIPT", "INPUT"];
		const snippets = ["", "Save", "Sa", "ve", "  save\tnow ", "Other", "Item"];
		for (let t = 0; t < 60; t++) {
			const counters: TreeCounters = { containsCalls: 0, childNodesReads: 0 };
			const docRef: { head: QueryNode | null } = { head: null };
			const f = makeFactory(docRef, counters);
			const doc = f.docNode();
			const html = doc.add(f.el("HTML"));
			const head = html.add(f.el("HEAD"));
			docRef.head = head;
			head.add(f.el("TITLE")).add(f.txt("Save now"));
			const body = html.add(f.el("BODY"));
			const pool: SynthNode[] = [body];
			const nodeCount = 12 + Math.floor(nextRand(rng) * 28);
			for (let i = 0; i < nodeCount; i++) {
				const parent = pool[Math.floor(nextRand(rng) * pool.length)];
				const tag = tags[Math.floor(nextRand(rng) * tags.length)];
				const snippet = snippets[Math.floor(nextRand(rng) * snippets.length)];
				if (!parent || !tag || snippet === undefined) continue;
				const inputType =
					tag === "INPUT" ? (nextRand(rng) < 0.4 ? "submit" : nextRand(rng) < 0.7 ? "button" : "text") : undefined;
				const el = parent.add(f.el(tag, tag === "INPUT" ? { type: inputType, value: snippet } : undefined));
				if (tag !== "INPUT" && nextRand(rng) < 0.7) {
					el.add(f.txt(snippet, nextRand(rng) < 0.15 ? 8 : 3));
				}
				if (tag === "DIV" && nextRand(rng) < 0.15) {
					const sr = f.shadow();
					sr.add(f.el("B")).add(f.txt("Save"));
					sr.add(f.el("SCRIPT")).add(f.txt("Other"));
					el.shadowRoot = sr;
				}
				pool.push(el);
			}
			for (const query of [
				{ css: "*", text: "save" },
				{ css: "div, button", text: "save" },
				{ css: "*", text: "save now" },
				{ css: "*", text: "" },
			]) {
				const payload = JSON.stringify(query);
				for (const root of [doc, body, head]) {
					expect(Array.from(queryAll(root, payload))).toEqual(referenceHasText(root, payload));
				}
			}
		}
	});

	it("still excludes ancestors even when a custom querySelectorAll returns candidates out of tree order", () => {
		const queryAll = deserializedQueryAll();
		const counters: TreeCounters = { containsCalls: 0, childNodesReads: 0 };
		const f = makeFactory({ head: null }, counters);
		const parent = f.el("DIV");
		const child = parent.add(f.el("SPAN"));
		child.add(f.txt("Save"));
		const customScope = { querySelectorAll: () => [child, parent] };
		expect(Array.from(queryAll(customScope, JSON.stringify({ css: "*", text: "save" })))).toEqual([child]);
	});

	it("eliminates pairwise contains() scans on wide match sets and skips ancestor text traversal on deep matches", () => {
		const queryAll = deserializedQueryAll();

		// 1. Wide list: 300 rows where both row <div> and child <span> match -> 600+ matched elements.
		const wideCounters: TreeCounters = { containsCalls: 0, childNodesReads: 0 };
		const wideDocRef: { head: QueryNode | null } = { head: null };
		const wf = makeFactory(wideDocRef, wideCounters);
		const wideDoc = wf.docNode();
		const wideHtml = wideDoc.add(wf.el("HTML"));
		wideDocRef.head = wideHtml.add(wf.el("HEAD"));
		const wideList = wideHtml.add(wf.el("BODY")).add(wf.el("SECTION"));
		const expectedSpans: QueryNode[] = [];
		for (let i = 0; i < 300; i++) {
			const span = wideList.add(wf.el("DIV")).add(wf.el("SPAN"));
			span.add(wf.txt(`Status item ${i}`));
			expectedSpans.push(span);
		}
		wideCounters.containsCalls = 0;
		expect(Array.from(queryAll(wideDoc, JSON.stringify({ css: "*", text: "status item" })))).toEqual(expectedSpans);
		// Pairwise containment runs ~272,000+ contains() calls; ancestor marking uses at most O(1) head/scope checks.
		expect(wideCounters.containsCalls).toBeLessThanOrEqual(4);

		// 2. Deep wrapper chain: 250 ancestor <div>s around one <button>Save</button>.
		const deepCounters: TreeCounters = { containsCalls: 0, childNodesReads: 0 };
		const deepDocRef: { head: QueryNode | null } = { head: null };
		const df = makeFactory(deepDocRef, deepCounters);
		const deepDoc = df.docNode();
		const deepHtml = deepDoc.add(df.el("HTML"));
		deepDocRef.head = deepHtml.add(df.el("HEAD"));
		let cursor = deepHtml.add(df.el("BODY"));
		for (let i = 0; i < 250; i++) {
			const wrap = cursor.add(df.el("DIV"));
			wrap.add(df.txt(`prefix ${i} `));
			cursor = wrap;
		}
		const saveBtn = cursor.add(df.el("BUTTON"));
		saveBtn.add(df.txt("Save"));
		deepCounters.containsCalls = 0;
		deepCounters.childNodesReads = 0;
		expect(Array.from(queryAll(deepDoc, JSON.stringify({ css: "*", text: "save" })))).toEqual([saveBtn]);
		expect(deepCounters.containsCalls).toBeLessThanOrEqual(4);
		// Reverse tree-order traversal marks all 250 wrappers before testing them, skipping their textOf().
		expect(deepCounters.childNodesReads).toBeLessThanOrEqual(10);
	});
});
