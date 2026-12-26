/**
 * WHY: In #1035 the first visible HEAD belonged to a detached worktree deep in a listing.
 * Appending the raw-output link to a replacement discarded the configured head window.
 * Exercise the same sink transitions without assuming which directory Git ran in.
 */
import { describe, expect, it } from "bun:test";
import { OutputSink } from "@veyyon/coding-agent/session/streaming-output";

describe("appending to replaced shell output", () => {
	it("keeps the active branch ahead of a long worktree list and the raw link at the end", async () => {
		const status = `## topic\ntopic\n${"a".repeat(40)}\n`;
		const worktree = `worktree /repo/other\nHEAD ${"b".repeat(40)}\ndetached\n\n`;
		const footer = "[raw output: artifact://7]\n";
		const listing = worktree.repeat(10);
		const sink = new OutputSink({
			headBytes: Buffer.byteLength(status),
			spillThreshold: Buffer.byteLength(worktree + footer),
		});
		sink.push("raw stream\n".repeat(100));
		sink.replace(status + listing);
		sink.push(footer);

		const result = await sink.dump();
		expect(result.output.startsWith(status)).toBe(true);
		expect(result.output.endsWith(worktree + footer)).toBe(true);
		expect(result.elidedBytes).toBe(Buffer.byteLength(worktree) * 9);
		expect(result.elidedLines).toBe(36);
		expect(result.totalBytes).toBe(Buffer.byteLength(status + listing + footer));
		expect(result.outputBytes).toBe(Buffer.byteLength(result.output));
	});

	it("uses spare head space when the replacement and footer fit together", async () => {
		const sink = new OutputSink({ headBytes: 16, spillThreshold: 16 });
		const footer = "[raw output: artifact://7]\n";
		sink.replace("OK\n");
		sink.push(footer);

		const result = await sink.dump();
		expect(result.output).toBe(`OK\n${footer}`);
		expect(result.truncated).toBe(false);
	});

	it("keeps a multibyte character before later chunks when it straddles the head limit", async () => {
		const sink = new OutputSink({ headBytes: 4, spillThreshold: 5 });
		sink.replace("abc界");
		sink.push("!");
		sink.push("\n");

		const result = await sink.dump();
		expect(result.output).toBe("abc界!\n");
		expect(result.truncated).toBe(false);
	});
});
