import { describe, expect, it } from "bun:test";

import { QueryCache } from "@veyyon/mnemopi/core/query-cache";

describe("tier 4 distinct word overlap", () => {
	const results = [{ content: "cached", score: 0.8 }];

	it("rejects a short query contained in a much longer key", () => {
		const cache = new QueryCache();
		cache.put("investigate auth bug after rotating production database credentials during deployment", results);

		expect(cache.get("auth bug")).toBeNull();
		expect(cache.tier4Hits).toBe(0);
	});

	it("matches four shared words out of five on both sides", () => {
		const cache = new QueryCache();
		cache.put("rotate production database credentials today", results);

		expect(cache.get("rotate production database credentials tomorrow")).toEqual(results);
		expect(cache.tier4Hits).toBe(1);
	});

	it("counts a repeated cached word only once", () => {
		const cache = new QueryCache();
		cache.put("auth auth auth", results);

		expect(cache.get("auth bug")).toBeNull();
		expect(cache.tier4Hits).toBe(0);
	});
});
