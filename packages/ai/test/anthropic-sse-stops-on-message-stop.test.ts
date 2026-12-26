import { describe, expect, it, spyOn } from "bun:test";
import { iterateAnthropicEvents } from "@veyyon/ai/providers/anthropic";
import * as logger from "@veyyon/utils/logger";

const events = [
	{ type: "message_start", message: { id: "m1", role: "assistant", content: [] } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
];
const frames = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
const headers = { "Content-Type": "text/event-stream" };

async function collect(response: Response): Promise<unknown[]> {
	const received: unknown[] = [];
	for await (const event of iterateAnthropicEvents(response)) received.push(event);
	return received;
}

describe("Anthropic SSE message_stop", () => {
	it("yields the complete message and cancels a body that stays open", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(frames.join("")));
			},
			cancel() {
				cancelled = true;
			},
		});
		expect(await collect(new Response(body, { headers }))).toEqual(events);
		expect(cancelled).toBe(true);
	}, 1000);

	it("ignores trailing events and garbage in the same chunk", async () => {
		const tail = 'event: ping\ndata: {"type":"ping"}\n\nevent: error\ndata: garbage\n\n';
		expect(await collect(new Response(frames.join("") + tail, { headers }))).toEqual(events);
	});

	it("reports a truncated message when the body ends before message_stop", async () => {
		const warnings: string[] = [];
		const warn = spyOn(logger, "warn").mockImplementation(message => {
			warnings.push(message);
		});
		try {
			const response = new Response(frames.slice(0, -1).join(""), { headers });
			expect(await collect(response)).toEqual(events.slice(0, -1));
			expect(warnings).toContain("anthropic: ignoring malformed stream envelope: stream ended before message_stop");
		} finally {
			warn.mockRestore();
		}
	});
});
