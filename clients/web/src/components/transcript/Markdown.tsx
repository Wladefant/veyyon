import { escapeHtml } from "@veyyon/tool-render/view-core";
import { unescapeHtml } from "@veyyon/utils/strings";
import { Marked } from "marked";
import type { ReactNode } from "react";
import { memo, useMemo } from "react";

const PLACEHOLDER_BASE = "https://placeholder.invalid/";

export function safeHref(href: string): string | null {
	const trimmed = href.trim();
	try {
		const { protocol } = new URL(trimmed, PLACEHOLDER_BASE);
		return protocol === "http:" || protocol === "https:" || protocol === "mailto:" ? trimmed : null;
	} catch {
		return null;
	}
}

const md = new Marked({
	gfm: true,
	renderer: {
		// Raw HTML tokens (block + inline both arrive here) are escaped, never emitted.
		html({ text }) {
			const cleaned = text.replace(/<\/?(?:advisory|span|text)\b(?:\s[^>]*)?\s*\/?>/gi, "");
			if (cleaned === "") return "";
			return escapeHtml(unescapeHtml(cleaned));
		},
		link({ href, title, tokens }) {
			const inner = this.parser.parseInline(tokens);
			const url = safeHref(href);
			if (url === null) return inner;
			const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
			return `<a href="${escapeHtml(url)}"${titleAttr} target="_blank" rel="noopener">${inner}</a>`;
		},
	},
	breaks: true,
});

export function splitMarkdownStablePrefix(text: string): { stable: string; tail: string } {
	if (/\r(?!\n)/.test(text)) return { stable: "", tail: text };
	// Definitions can change the rendering of earlier paragraphs.
	// Disjoint prefix tokens and escapes keep the scan linear. A new unescaped [ ends a multiline label.
	if (/^(?:[ \t>]|(?:[-+*]|\d+[.)])[ \t])*\[(?:\\[\s\S]|[^[\]\\])+\]:/m.test(text)) return { stable: "", tail: text };

	let boundary = 0;
	let fence = "";
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf("\n", start);
		if (end === -1) break;
		const line = text.slice(start, end).replace(/\r$/, "");
		start = end + 1;
		if (fence) {
			const closer = /^ {0,3}(`+|~+) *$/.exec(line);
			if (closer?.[1].startsWith(fence)) fence = "";
			continue;
		}
		const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (opener && (opener[1][0] === "~" || !opener[2].includes("`"))) {
			fence = opener[1];
			continue;
		}
		if (/^[ \t]*$/.test(line)) {
			boundary = start;
			continue;
		}
		// Containers and raw HTML can span blank lines. Keep ambiguous blocks together.
		const container = /^ {0,3}(?:>|(?:[-+*]|\d+[.)])(?:[ \t]|$))|^(?: {4}| {0,3}\t)/;
		const rawHtml = /^ {0,3}<(?:\/?[a-z][\w-]*(?:[\s/>]|$)|!|\?)/i;
		if (container.test(line) || rawHtml.test(line)) break;
	}
	return { stable: text.slice(0, boundary), tail: text.slice(boundary) };
}

export function parseMarkdown(text: string): string {
	try {
		return md.parse(text, { async: false });
	} catch {
		return escapeHtml(text);
	}
}

export const Markdown = memo(function Markdown({ text }: { text: string }): ReactNode {
	const { stable, tail } = splitMarkdownStablePrefix(text);
	const prefixHtml = useMemo(() => parseMarkdown(stable), [stable]);
	const tailHtml = useMemo(() => parseMarkdown(tail), [tail]);
	return <div className="tr-md" dangerouslySetInnerHTML={{ __html: prefixHtml + tailHtml }} />;
});
