import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@veyyon/ai";
import { ToolAbortError } from "@veyyon/coding-agent/tools/core/tool-errors";
import { runSearchQuery } from "@veyyon/coding-agent/tools/web/search";
import * as provider from "@veyyon/coding-agent/tools/web/search/provider";
import type { SearchProvider } from "@veyyon/coding-agent/tools/web/search/providers/base";
import type { SearchProviderId } from "@veyyon/coding-agent/tools/web/search/types";
import { useIsolatedAgentDir } from "../../../helpers/isolated-agent-dir";

useIsolatedAgentDir();

function candidate(id: SearchProviderId, search: SearchProvider["search"]): SearchProvider {
	return { id, label: id, isAvailable: () => true, isExplicitlyAvailable: () => true, search };
}

const winner = candidate("brave", async () => ({
	provider: "brave",
	sources: [{ title: "Widget notes", url: "https://example.com/widget" }],
}));
const timeout = candidate("exa", async () => {
	throw new Error("request timed out");
});
const results = "[1] Widget notes\n    https://example.com/widget";

function search(chain: SearchProvider[], signal?: AbortSignal, attempts: SearchProviderId[] = []) {
	vi.spyOn(provider, "selectSearchProviders").mockReturnValue({
		candidates: chain.map(({ id }) => ({ id, explicit: false })),
	});
	vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
		attempts.push(id);
		const match = chain.find(item => item.id === id);
		if (!match) throw new Error(`Unexpected provider: ${id}`);
		return match;
	});
	return runSearchQuery({ query: "widget" }, { authStorage: {} as AuthStorage, signal });
}

describe("web search fallback", () => {
	afterEach(() => vi.restoreAllMocks());

	it("leaves first-choice results byte-identical", async () => {
		const result = await search([winner, timeout]);
		expect(result.content).toEqual([{ type: "text", text: results }]);
	});

	it("keeps the winning results and names the earlier failure", async () => {
		const result = await search([timeout, winner]);
		expect(result.details.response.provider).toBe("brave");
		expect(result.details.error).toBeUndefined();
		expect(result.content[0]?.text).toContain(results);
		expect(result.content[0]?.text).toContain("exa: request timed out");
	});

	it("lists every failure in attempt order", async () => {
		const busy = candidate("jina", async () => {
			throw new Error("rate limited");
		});
		const result = await search([timeout, busy, winner]);
		expect(result.content[0]?.text).toContain(results);
		expect(result.content[0]?.text).toContain("exa: request timed out; jina: rate limited");
	});

	it("propagates cancellation immediately even after a failure", async () => {
		const controller = new AbortController();
		const cancel = candidate("jina", async () => {
			controller.abort();
			throw controller.signal.reason;
		});
		const attempts: SearchProviderId[] = [];
		await expect(search([timeout, cancel, winner], controller.signal, attempts)).rejects.toBeInstanceOf(
			ToolAbortError,
		);
		expect(attempts).toEqual(["exa", "jina"]);
	});
});
