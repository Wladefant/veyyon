import { expect, it, spyOn } from "bun:test";
import { scheduler } from "node:timers/promises";
import { fetchWithRetry } from "@veyyon/utils/fetch-retry";
import { compile } from "@veyyon/utils/prompt";

it("keeps the 256 most recently used templates and recompiles evicted entries", () => {
	const first = compile("first {{name}}");
	const second = compile("second {{name}}");
	for (let i = 2; i < 256; i++) compile(`entry ${i} {{name}}`);
	expect(compile("first {{name}}")).toBe(first);
	compile("overflow {{name}}");
	expect(compile("first {{name}}")).toBe(first);
	const recompiled = compile("second {{name}}");
	expect(recompiled).not.toBe(second);
	expect(recompiled({ name: "again" })).toBe("second again");
});

it("cancels the discarded body before backoff and tolerates a rejected cancellation", async () => {
	const discarded = new Response("busy", { status: 503 });
	const events: string[] = [];
	const wait = spyOn(scheduler, "wait").mockImplementationOnce(async () => {
		events.push("backoff");
	});
	try {
		let attempts = 0;
		const response = await fetchWithRetry("https://example.invalid", {
			fetch: async () => (++attempts === 1 ? discarded : new Response("done")),
			maxAttempts: 2,
			shouldRetryResponse(response) {
				if (!response.body) throw new Error("Expected a response body");
				response.body.cancel = async () => {
					events.push("cancel");
					throw new Error("Cancellation failed");
				};
				return true;
			},
		});
		expect(events).toEqual(["cancel", "backoff"]);
		expect(await response.text()).toBe("done");
	} finally {
		wait.mockRestore();
	}
});

it("leaves a non-retryable response unread and available to the caller", async () => {
	const final = new Response("missing", { status: 404 });
	const response = await fetchWithRetry("https://example.invalid", { fetch: async () => final });
	expect(response).toBe(final);
	expect(response.bodyUsed).toBe(false);
	expect(await response.text()).toBe("missing");
});
