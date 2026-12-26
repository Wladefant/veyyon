import { describe, expect, it, spyOn } from "bun:test";
import { loadPage } from "../../src/scrapers/types";

describe("loadPage preserves the HTTP verdict without a body", () => {
	for (const [status, ok] of [
		[204, true],
		[200, true],
		[404, false],
		[500, false],
	] as const) {
		it(`returns ok=${ok} for HTTP ${status}`, async () => {
			const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
			try {
				const page = await loadPage("https://stub.invalid/");
				expect(page).toMatchObject({ ok, status, content: "" });
			} finally {
				fetchSpy.mockRestore();
			}
		});
	}
});
