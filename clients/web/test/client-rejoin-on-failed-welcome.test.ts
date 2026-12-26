import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { COLLAB_PROTO, encodeBase64Url, type GuestFrame, type HostFrame } from "@veyyon/wire";
import { GuestClient } from "../src/lib/client";
import { CollabSocket } from "../src/lib/socket";

const welcome: Extract<HostFrame, { t: "welcome" }> = {
	t: "welcome",
	proto: COLLAB_PROTO,
	header: { type: "session", id: "original", timestamp: "2026-06-12T00:00:00Z", cwd: "/work" },
	state: { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] },
	agents: [],
	entryCount: 0,
};

const malformed = Object.defineProperty({ ...welcome, readOnly: true }, "entryCount", {
	get() {
		throw new Error("invalid entry count");
	},
});

describe("guest rejoin after a rejected welcome", () => {
	let client: GuestClient;
	let sent: GuestFrame[];

	beforeEach(() => {
		vi.useFakeTimers();
		sent = [];
		vi.spyOn(CollabSocket.prototype, "send").mockImplementation(frame => {
			sent.push(frame);
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		client = new GuestClient(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester");
	});

	afterEach(() => {
		client.close();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("ends on the first welcome if no replica exists", () => {
		client.applyFrameForTest(malformed);
		expect(client.getSnapshot()).toMatchObject({
			phase: "ended",
			endedReason: "failed to apply session snapshot: invalid entry count",
		});
		expect(sent).toHaveLength(0);
	});

	it("keeps the previous replica and immediately requests a fresh snapshot", () => {
		client.applyFrameForTest(welcome);
		const before = client.getSnapshot();
		client.applyFrameForTest(malformed);
		client.applyFrameForTest({ t: "snapshot-chunk", entries: [], final: true });
		const after = client.getSnapshot();
		expect(after.phase).toBe("reconnecting");
		expect(after.entries).toBe(before.entries);
		expect(after.header).toBe(before.header);
		expect(after.readOnly).toBe(false);
		expect(after.notices.at(-1)).toMatchObject({ level: "error", message: "failed to apply welcome frame" });
		expect(sent).toEqual([{ t: "hello", proto: COLLAB_PROTO, name: "tester", writeToken: undefined }]);
	});

	it("coalesces repeated failures and caps the exponential delay", () => {
		client.applyFrameForTest(welcome);
		client.applyFrameForTest(malformed);
		for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
			const count = sent.length;
			client.applyFrameForTest(malformed);
			client.applyFrameForTest(malformed);
			vi.advanceTimersByTime(delay * 0.75 - 1);
			expect(sent).toHaveLength(count);
			vi.advanceTimersByTime(delay * 0.25 + 1);
			expect(sent).toHaveLength(count + 1);
			expect(sent.at(-1)?.t).toBe("hello");
		}
	});

	for (const action of ["close", "bye", "welcome"] as const) {
		it(`cancels a scheduled rejoin on ${action}`, () => {
			client.applyFrameForTest(welcome);
			client.applyFrameForTest(malformed);
			client.applyFrameForTest(malformed);
			if (action === "close") client.close();
			else if (action === "bye") client.applyFrameForTest({ t: "bye", reason: "done" });
			else client.applyFrameForTest(welcome);
			vi.advanceTimersByTime(60000);
			expect(sent).toHaveLength(1);
			if (action === "bye") expect(client.getSnapshot().phase).toBe("ended");
			if (action === "welcome") {
				expect(client.getSnapshot().phase).toBe("live");
				client.applyFrameForTest(malformed);
				expect(sent).toHaveLength(2);
			}
		});
	}
});
