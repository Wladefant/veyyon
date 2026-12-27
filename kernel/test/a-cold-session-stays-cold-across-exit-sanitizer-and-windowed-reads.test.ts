import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage } from "@veyyon/ai";
import { emptyUsage } from "@veyyon/catalog/models";
import { BlobStore } from "@veyyon/kernel/session/blob-store";
import {
	createInterruptedTurnAbortMessage,
	readSessionExit,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@veyyon/kernel/session/exit-diagnostics";
import {
	ColdEntryPayloads,
	coldFieldsOf,
	readColdEntry,
	readColdMessage,
} from "@veyyon/kernel/session/session-cold-payloads";
import type { CustomEntry, SessionEntry, SessionMessageEntry } from "@veyyon/kernel/session/session-entries";
import { restoreColdLine, STREAM_LOAD_THRESHOLD_BYTES } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	FilePinnedSessionReader,
	FileSessionStorage,
	type PinnedReadSync,
	type PinnedSessionReader,
} from "@veyyon/kernel/session/session-storage";
import { TempDir } from "@veyyon/utils";

/**
 * WHY: large compacted sessions rely on keeping compacted entries cold on disk across
 * load, replay, and post-load inspection. Three gaps broke that guarantee or paid
 * avoidable I/O on sequential cold replay:
 *   1. `readSessionExit` and `createInterruptedTurnAbortMessage` read `entry.data` and
 *      assistant `content` directly, warming cold `session_exit` and tail assistant
 *      entries during `switchSession`.
 *   2. `SessionManager.sanitizeLoadedOpenAIResponsesReplayMetadata` read
 *      `entry.message.providerPayload` on every `github-copilot` assistant message during
 *      `setSessionFile`, warming all compacted Copilot turns back from disk.
 *   3. `FilePinnedSessionReader.read` issued one `fs.readSync` syscall per cold entry
 *      with no read-ahead window during sequential branch replay.
 *
 * The class this closes:
 *   - `readSessionExit` and `createInterruptedTurnAbortMessage` inspect cold entries
 *     through non-warming readers / resident tool-call counts and preserve cold layouts.
 *   - `sanitizeLoadedOpenAIResponsesReplayMetadata` leaves cold Copilot assistant entries
 *     cold during load while `restoreColdLine` sanitizes them on read-back, and warm
 *     Copilot entries are still sanitized immediately.
 *   - `FilePinnedSessionReader.read` serves sequential small reads from a bounded 64 KiB
 *     window, handles backward seeks, reads > 64 KiB, file appends past prior EOF, short
 *     reads, and closed-handle errors identically to unbuffered reads.
 *
 * What it does NOT catch: Windows `FileSessionStorage.openPinnedReaderSync` (which intentionally
 * returns `undefined` on win32 to avoid blocking atomic renames); that storage integration test is
 * skipped on Windows via `it.skipIf`, while `FilePinnedSessionReader` itself is exercised directly
 * on every OS through its injectable `readSync` seam.
 */

function makeBufferReader(text: string, identity = "mem:1"): PinnedSessionReader {
	const bytes = Buffer.from(text, "utf-8");
	let closed = false;
	return {
		identity,
		read(offset: number, length: number): string {
			if (closed) throw new Error("Pinned session reader is closed");
			if (offset < 0 || offset + length > bytes.length) {
				throw new Error(`Short read from session object ${identity}: at ${offset} len ${length}`);
			}
			return bytes.toString("utf-8", offset, offset + length);
		},
		scanLines(): number {
			return bytes.length;
		},
		close(): void {
			closed = true;
		},
	};
}

function makeCopilotAssistantMessage(text: string, withReplayPayload: boolean): AssistantMessage {
	const base: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig-secret" },
			{ type: "text", text },
		],
		api: "openai-responses",
		provider: "github-copilot",
		model: "gpt-5",
		usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	if (withReplayPayload) {
		return {
			...base,
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "github-copilot",
				items: [{ type: "message", role: "assistant", content: text }],
			},
		};
	}
	return base;
}

describe("cold session invariants across exit diagnostics, Copilot sanitization, and windowed pinned reads", () => {
	it("readSessionExit and createInterruptedTurnAbortMessage inspect cold entries without warming them", () => {
		const assistantEntry: SessionMessageEntry = {
			type: "message",
			id: "asst-cold",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: `cold-assistant-${"a".repeat(512)}` },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-20250514",
				usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
				stopReason: "toolUse",
				timestamp: 1000,
			},
		};
		const exitEntry: CustomEntry = {
			type: "custom",
			id: "exit-cold",
			parentId: "asst-cold",
			timestamp: "2026-01-01T00:00:02.000Z",
			customType: SESSION_EXIT_CUSTOM_TYPE,
			data: {
				reason: "sigterm",
				kind: "signal",
				recordedAt: "2026-01-01T00:00:02.000Z",
				pendingToolCalls: [{ toolCallId: "call-1", toolName: "bash", intent: "x".repeat(512) }],
			},
		};

		const line1 = `${JSON.stringify(assistantEntry)}\n`;
		const line2 = `${JSON.stringify(exitEntry)}\n`;
		const joined = line1 + line2;
		const line1Bytes = Buffer.byteLength(line1, "utf-8");
		const line2Bytes = Buffer.byteLength(line2, "utf-8");

		const cold = new ColdEntryPayloads();
		const reader = makeBufferReader(joined);
		expect(
			cold.pin(
				reader.identity,
				() => reader,
				line => JSON.parse(line) as SessionEntry,
			),
		).toBe(true);
		expect(cold.cool(assistantEntry, 0, line1Bytes)).toBe(true);
		expect(cold.cool(exitEntry, line1Bytes, line2Bytes)).toBe(true);
		expect(coldFieldsOf(assistantEntry.message)?.includes("content")).toBe(true);
		expect(coldFieldsOf(exitEntry)?.includes("data")).toBe(true);

		const exitData = readSessionExit(exitEntry);
		expect(exitData).toEqual({
			reason: "sigterm",
			kind: "signal",
			recordedAt: "2026-01-01T00:00:02.000Z",
			pendingToolCalls: [{ toolCallId: "call-1", toolName: "bash", intent: "x".repeat(512) }],
		});
		expect(coldFieldsOf(exitEntry)?.includes("data")).toBe(true);
		expect(cold.warmed).toBe(0);

		const abortMessage = createInterruptedTurnAbortMessage([assistantEntry, exitEntry]);
		expect(abortMessage?.role).toBe("assistant");
		expect(abortMessage?.stopReason).toBe("aborted");
		expect(coldFieldsOf(assistantEntry.message)?.includes("content")).toBe(true);
		expect(coldFieldsOf(exitEntry)?.includes("data")).toBe(true);
		expect(cold.warmed).toBe(0);

		reader.close();
	});

	it("keeps cold github-copilot assistant entries cold during setSessionFile while sanitizing on read-back", async () => {
		using tempDir = TempDir.createSync("@veyyon-cold-copilot-");
		const sessionDir = tempDir.join("sessions");
		const cwd = tempDir.join("cwd");
		fs.mkdirSync(sessionDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		const writer = SessionManager.create(cwd, sessionDir);
		writer.appendMessage({ role: "user", content: "early prompt", timestamp: Date.now() });
		const coldAssistantId = writer.appendMessage(
			makeCopilotAssistantMessage(`EARLY-COPILOT-${"c".repeat(512)}`, true),
		);
		// Push the file past STREAM_LOAD_THRESHOLD_BYTES so setSessionFile uses the streaming cold path.
		writer.appendMessage({
			role: "toolResult",
			toolCallId: "tc-pad",
			toolName: "bash",
			content: Array.from({ length: 33 }, (_, i) => ({
				type: "text" as const,
				text: `PAD-${i}:${"p".repeat(256 * 1024)}`,
			})),
			isError: false,
			timestamp: Date.now(),
		});
		const keptUserId = writer.appendMessage({ role: "user", content: "kept prompt", timestamp: Date.now() });
		const warmAssistantId = writer.appendMessage(makeCopilotAssistantMessage("WARM-COPILOT-TURN", true));
		writer.appendCompaction("compaction summary", undefined, keptUserId, 1000);
		await writer.ensureOnDisk();
		await writer.flush();
		const sessionFile = writer.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		expect(fs.statSync(sessionFile).size).toBeGreaterThanOrEqual(STREAM_LOAD_THRESHOLD_BYTES);
		await writer.close();

		// Provide a storage whose pinned reader works cross-platform so cold-cooling behavior is verified on every OS.
		class CrossPlatformPinnedStorage extends FileSessionStorage {
			override openPinnedReaderSync(filePath: string): PinnedSessionReader | undefined {
				const fd = fs.openSync(filePath, "r");
				const stats = fs.fstatSync(fd);
				const identity = `${stats.dev}:${stats.ino}`;
				let open = true;
				return {
					identity,
					read(offset: number, length: number): string {
						if (!open) throw new Error("Pinned session reader is closed");
						const buf = Buffer.allocUnsafe(length);
						let filled = 0;
						while (filled < length) {
							const n = fs.readSync(fd, buf, filled, length - filled, offset + filled);
							if (n === 0) throw new Error(`Short read from ${identity}`);
							filled += n;
						}
						return buf.toString("utf-8");
					},
					scanLines(): number {
						return fs.fstatSync(fd).size;
					},
					close(): void {
						if (!open) return;
						open = false;
						fs.closeSync(fd);
					},
				};
			}
		}

		const storage = new CrossPlatformPinnedStorage();
		const reader = SessionManager.create(cwd, sessionDir, storage);
		try {
			await reader.setSessionFile(sessionFile);
			const entries = reader.getEntries();
			const coldEntry = entries.find(entry => entry.id === coldAssistantId);
			const warmEntry = entries.find(entry => entry.id === warmAssistantId);
			if (coldEntry?.type !== "message" || warmEntry?.type !== "message") {
				throw new Error("Expected cold and warm assistant entries");
			}

			// Warm entry after compaction is sanitized eagerly.
			expect(warmEntry.message.role).toBe("assistant");
			if (warmEntry.message.role === "assistant") {
				expect(warmEntry.message.providerPayload).toBeUndefined();
				expect(
					warmEntry.message.content.every(
						block => block.type !== "thinking" || block.thinkingSignature === undefined,
					),
				).toBe(true);
			}

			// Cold entry before compaction must STAY COLD during setSessionFile.
			expect(coldFieldsOf(coldEntry.message)?.includes("providerPayload")).toBe(true);
			expect(coldFieldsOf(coldEntry.message)?.includes("content")).toBe(true);

			// Reading the cold entry back (without warming) must still yield a sanitized message.
			const restored = readColdMessage(coldEntry.message);
			expect(restored.role).toBe("assistant");
			if (restored.role === "assistant") {
				expect(restored.providerPayload).toBeUndefined();
				expect(
					restored.content.every(block => block.type !== "thinking" || block.thinkingSignature === undefined),
				).toBe(true);
			}
			// Non-warming read kept it cold.
			expect(coldFieldsOf(coldEntry.message)?.includes("providerPayload")).toBe(true);
		} finally {
			await reader.close();
		}
	}, 30_000);

	it("restoreColdLine sanitizes github-copilot openaiResponsesHistory payloads", () => {
		const entry: SessionMessageEntry = {
			type: "message",
			id: "asst-restore-cold",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: makeCopilotAssistantMessage("hello", true),
		};
		using tempDir = TempDir.createSync("@veyyon-restore-cold-line-");
		const blobsDir = tempDir.join("blobs");
		fs.mkdirSync(blobsDir, { recursive: true });
		const restored = restoreColdLine(`${JSON.stringify(entry)}\n`, new BlobStore(blobsDir));
		expect(restored.type).toBe("message");
		if (restored.type === "message" && restored.message.role === "assistant") {
			expect(restored.message.providerPayload).toBeUndefined();
			expect(
				restored.message.content.every(block => block.type !== "thinking" || block.thinkingSignature === undefined),
			).toBe(true);
		}
	});

	it("buffers sequential small reads in FilePinnedSessionReader and handles seeks, large reads, and appends", async () => {
		using tempDir = TempDir.createSync("@veyyon-pinned-window-");
		const filePath = tempDir.join("session.jsonl");
		const lines: Array<{ offset: number; length: number; text: string }> = [];
		let offset = 0;
		const chunks: string[] = [];
		// 120 small lines (~12 KiB total, well inside one 64 KiB read-ahead window) with multi-byte UTF-8.
		for (let i = 0; i < 120; i++) {
			const text = `${JSON.stringify({ id: `small-${i}`, note: `héllo-🚀-${i}-${"a".repeat(40)}` })}\n`;
			const length = Buffer.byteLength(text, "utf-8");
			lines.push({ offset, length, text });
			chunks.push(text);
			offset += length;
		}
		// One large line (> 64 KiB) that must bypass the window without corrupting it.
		const largeText = `${JSON.stringify({ id: "large-line", body: "z".repeat(80 * 1024) })}\n`;
		const largeOffset = offset;
		const largeLength = Buffer.byteLength(largeText, "utf-8");
		chunks.push(largeText);
		offset += largeLength;
		fs.writeFileSync(filePath, chunks.join(""), "utf-8");

		let readCalls = 0;
		const countingReadSync: PinnedReadSync = (fd, buffer, bufOffset, length, position) => {
			readCalls += 1;
			return fs.readSync(fd, buffer, bufOffset, length, position);
		};
		const fd = fs.openSync(filePath, "r");
		const reader = new FilePinnedSessionReader(fd, "test:window", countingReadSync);
		try {
			// Sequential reads of all 120 small lines must coalesce into far fewer readSync calls than 120.
			for (const line of lines) {
				expect(reader.read(line.offset, line.length)).toBe(line.text);
			}
			expect(readCalls).toBeLessThanOrEqual(4);

			// Backward seek inside the cached window costs zero additional readSync calls.
			const callsBeforeHit = readCalls;
			expect(reader.read(lines[10]!.offset, lines[10]!.length)).toBe(lines[10]!.text);
			expect(readCalls).toBe(callsBeforeHit);

			// Large line (> 64 KiB) reads accurately and leaves cached window intact.
			expect(reader.read(largeOffset, largeLength)).toBe(largeText);
			const callsAfterLarge = readCalls;
			expect(reader.read(lines[11]!.offset, lines[11]!.length)).toBe(lines[11]!.text);
			expect(readCalls).toBe(callsAfterLarge);

			// Appending new bytes to the same inode past previous EOF must be visible on read.
			const appendedText = `${JSON.stringify({ id: "appended-line", ok: true })}\n`;
			const appendedOffset = offset;
			const appendedLength = Buffer.byteLength(appendedText, "utf-8");
			fs.appendFileSync(filePath, appendedText, "utf-8");
			expect(reader.read(appendedOffset, appendedLength)).toBe(appendedText);

			// Short read past EOF and negative ranges fail loudly.
			expect(() => reader.read(appendedOffset + appendedLength, 10)).toThrow(/Short read from session object/);
			expect(() => reader.read(-1, 4)).toThrow(RangeError);
			expect(() => reader.read(0, -1)).toThrow(RangeError);
		} finally {
			reader.close();
			if (process.platform === "win32") await delay(25);
		}
		expect(() => reader.read(0, 1)).toThrow(/Pinned session reader is closed/);
	});

	it("clears the read-ahead window before refilling so a mid-fill EIO error never exposes stale or partially overwritten bytes", async () => {
		using tempDir = TempDir.createSync("@veyyon-pinned-eio-");
		const filePath = tempDir.join("session.jsonl");
		const firstLine = `${JSON.stringify({ id: "entry-a", body: "A".repeat(256) })}\n`;
		const firstLen = Buffer.byteLength(firstLine, "utf-8");
		const padBytes = 70 * 1024 - firstLen;
		const padding = `${"P".repeat(padBytes - 1)}\n`;
		const secondOffset = firstLen + Buffer.byteLength(padding, "utf-8");
		const secondLine = `${JSON.stringify({ id: "entry-b", body: "B".repeat(256) })}\n`;
		const secondLen = Buffer.byteLength(secondLine, "utf-8");
		// Extra tail bytes ensure the second refill spans multiple readSync iterations when chunked.
		const tail = "T".repeat(8192);
		fs.writeFileSync(filePath, firstLine + padding + secondLine + tail, "utf-8");

		let injectEio = false;
		let eioIteration = 0;
		const faultReadSync: PinnedReadSync = (fd, buffer, bufOffset, length, position) => {
			if (injectEio) {
				eioIteration += 1;
				if (eioIteration === 1) {
					// Overwrite the leading bytes of the shared window buffer before failing on iteration 2.
					return fs.readSync(fd, buffer, bufOffset, Math.min(length, 4096), position);
				}
				const err = new Error("EIO: i/o error, read") as NodeJS.ErrnoException;
				err.code = "EIO";
				throw err;
			}
			return fs.readSync(fd, buffer, bufOffset, length, position);
		};

		const fd = fs.openSync(filePath, "r");
		const reader = new FilePinnedSessionReader(fd, "test:eio", faultReadSync);
		try {
			// Populate window starting at offset 0.
			expect(reader.read(0, firstLen)).toBe(firstLine);

			// Trigger a miss at 70 KiB that partially overwrites the window buffer and then throws EIO.
			injectEio = true;
			expect(() => reader.read(secondOffset, secondLen)).toThrow(/EIO: i\/o error/);
			injectEio = false;

			// Subsequent read of offset 0 MUST NOT return the partially overwritten bytes from 70 KiB.
			expect(reader.read(0, firstLen)).toBe(firstLine);
			// And retrying the previously failed offset succeeds cleanly once the transient error clears.
			expect(reader.read(secondOffset, secondLen)).toBe(secondLine);
		} finally {
			reader.close();
			if (process.platform === "win32") await delay(25);
		}
	});

	it("invalidates buffered bytes across invalidate(), scanLines(), and ColdEntryPayloads recovery after in-place rewrites", async () => {
		using tempDir = TempDir.createSync("@veyyon-pinned-inplace-");
		const filePath = tempDir.join("session.jsonl");
		const entry1: CustomEntry = {
			type: "custom",
			id: "e1",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			customType: "probe",
			data: { body: "1".repeat(512) },
		};
		const entry2: CustomEntry = {
			type: "custom",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-01-01T00:00:02.000Z",
			customType: "probe",
			data: { body: "2".repeat(512) },
		};
		const line1 = `${JSON.stringify(entry1)}\n`;
		const line2 = `${JSON.stringify(entry2)}\n`;
		const line1Bytes = Buffer.byteLength(line1, "utf-8");
		const line2Bytes = Buffer.byteLength(line2, "utf-8");
		// Start with a placeholder of identical byte length at entry2's slot, then fix it in place.
		const placeholder2 = `${JSON.stringify({ ...entry2, id: "xx" })}\n`;
		expect(Buffer.byteLength(placeholder2, "utf-8")).toBe(line2Bytes);
		fs.writeFileSync(filePath, line1 + placeholder2, "utf-8");

		const fd = fs.openSync(filePath, "r");
		const reader = new FilePinnedSessionReader(fd, "test:inplace");
		try {
			const cold = new ColdEntryPayloads();
			expect(
				cold.pin(
					reader.identity,
					() => reader,
					line => JSON.parse(line) as SessionEntry,
				),
			).toBe(true);
			expect(cold.cool(entry1, 0, line1Bytes)).toBe(true);
			expect(cold.cool(entry2, line1Bytes, line2Bytes)).toBe(true);

			// Read entry1, warming the 64 KiB window over both entry1 and placeholder2.
			expect(readColdEntry(entry1)?.id).toBe("e1");
			// Rewrite the file in place so entry2 now sits cleanly at its recorded offset.
			fs.writeFileSync(filePath, line1 + line2, "utf-8");
			// Reading entry2 hits the stale buffered placeholder first, invalidates the window,
			// retries at the same offset from disk, and recovers without throwing.
			const recoveredSameOffset = readColdEntry(entry2);
			expect(recoveredSameOffset?.type === "custom" && recoveredSameOffset.data).toEqual({ body: "2".repeat(512) });

			// Direct invalidate() reports whether the prior read was served from cache and forces a fresh disk read.
			expect(reader.read(0, line1Bytes)).toBe(line1);
			expect(reader.read(0, line1Bytes)).toBe(line1);
			const prefixLine = `${JSON.stringify({ type: "label", id: "foreign-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", targetId: "e1", label: "x".repeat(300) })}\n`;
			const prefixBytes = Buffer.byteLength(prefixLine, "utf-8");
			fs.writeFileSync(filePath, prefixLine + line1 + line2, "utf-8");
			expect(reader.invalidate()).toBe(true);
			expect(reader.read(0, prefixBytes)).toBe(prefixLine);
			expect(reader.invalidate()).toBe(false);

			// Warm window on old layout, then rewrite again shifting further; scanLines() invalidates automatically.
			expect(reader.read(0, prefixBytes)).toBe(prefixLine);
			const secondPrefix = `${JSON.stringify({ type: "label", id: "foreign-2", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", targetId: "e1", label: "y".repeat(300) })}\n`;
			fs.writeFileSync(filePath, secondPrefix + prefixLine + line1 + line2, "utf-8");
			const scanned: Array<{ head: string; offset: number; length: number }> = [];
			reader.scanLines(0, 64, (head, lineOffset, lineLength) => {
				scanned.push({ head, offset: lineOffset, length: lineLength });
			});
			const entry2Hit = scanned.find(item => item.head.includes('"id":"e2"'));
			expect(entry2Hit).toBeDefined();
			expect(reader.read(entry2Hit!.offset, entry2Hit!.length)).toBe(line2);
		} finally {
			reader.close();
			if (process.platform === "win32") await delay(25);
		}
	});

	it.skipIf(process.platform === "win32")(
		"opens a working windowed FilePinnedSessionReader from FileSessionStorage on POSIX",
		() => {
			using tempDir = TempDir.createSync("@veyyon-posix-pinned-");
			const filePath = tempDir.join("session.jsonl");
			const lineA = `${JSON.stringify({ id: "posix-a", text: "héllo-🚀" })}\n`;
			const lineB = `${JSON.stringify({ id: "posix-b", text: "world" })}\n`;
			const lenA = Buffer.byteLength(lineA, "utf-8");
			const lenB = Buffer.byteLength(lineB, "utf-8");
			fs.writeFileSync(filePath, lineA + lineB, "utf-8");

			const storage = new FileSessionStorage();
			const reader = storage.openPinnedReaderSync(filePath);
			if (!reader) throw new Error("Expected FilePinnedSessionReader on POSIX");
			try {
				expect(reader.read(0, lenA)).toBe(lineA);
				expect(reader.read(lenA, lenB)).toBe(lineB);
				expect(reader.read(0, lenA)).toBe(lineA);

				const appended = `${JSON.stringify({ id: "posix-c", ok: true })}\n`;
				const appendedLen = Buffer.byteLength(appended, "utf-8");
				fs.appendFileSync(filePath, appended, "utf-8");
				expect(reader.read(lenA + lenB, appendedLen)).toBe(appended);

				// In-place rewrite becomes visible after invalidate().
				const rewritten = `${JSON.stringify({ id: "posix-rewritten", text: "updated" })}\n`;
				const rewrittenLen = Buffer.byteLength(rewritten, "utf-8");
				fs.writeFileSync(filePath, rewritten, "utf-8");
				reader.invalidate?.();
				expect(reader.read(0, rewrittenLen)).toBe(rewritten);
			} finally {
				reader.close();
			}
			expect(() => reader.read(0, 1)).toThrow(/Pinned session reader is closed/);
		},
	);
});
