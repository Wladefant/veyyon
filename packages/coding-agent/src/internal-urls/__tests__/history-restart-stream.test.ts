import { afterEach, expect, it, spyOn } from "bun:test";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import { BlobStore, blobsDirForSessionDir } from "@veyyon/kernel/session/blob-store";
import { loadSessionHistoryReadOnly } from "@veyyon/kernel/session/session-loader";
import { TempDir } from "@veyyon/utils";
import { AgentRegistry } from "../../registry/agent-registry";
import { formatSessionHistoryMarkdownDetailedAsync, MAX_RECORD_BYTES } from "../../session/session-history-format";
import { HistoryProtocolHandler } from "../history-protocol";
import { parseInternalUrl } from "../parse";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
	scanSessionFilesFromDisk,
} from "../registry-helpers";

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
});

it("streams a stored prefix without opening payloads from later messages", async () => {
	using dir = TempDir.createSync("history-restart-stream-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const first = store.putSync(Buffer.from("first\nsecond\nthird\nfourth\nfifth"));
	const tail = store.putSync(Buffer.from("tail payload that this prefix does not need"));
	const file = dir.join("OldAgent.jsonl");
	await fs.writeFile(
		file,
		[
			{ type: "session", version: 4, id: "stored", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "first",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: { role: "user", content: `blobtext:sha256:${first.hash}`, timestamp: 1 },
			},
			{
				type: "message",
				id: "tail",
				parentId: "first",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: { role: "user", content: `blobtext:sha256:${tail.hash}`, timestamp: 2 },
			},
		]
			.map(value => JSON.stringify(value))
			.join("\n") + "\n",
	);
	registerArtifactsDir(dir.path());
	const get = BlobStore.prototype.get;
	const payloadRead = spyOn(BlobStore.prototype, "get").mockImplementation(function (this: BlobStore, hash, options) {
		if (hash === tail.hash) throw new Error("unrequested tail payload opened");
		return get.call(this, hash, options);
	});
	const readFile = fs.readFile;
	const transcriptRead = spyOn(fs, "readFile").mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
		if (String(args[0]) === file) throw new Error("whole transcript read");
		return readFile(...args);
	}) as typeof fs.readFile);
	try {
		const result = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://OldAgent"), {
			historyMaxLines: 7,
		});
		expect(result.content).toBe("# OldAgent (on disk)\n\n## user\n\nfirst\nsecond\nthird\n");
		expect(result.contentIncomplete).toBe(true);
	} finally {
		payloadRead.mockRestore();
		transcriptRead.mockRestore();
	}
});

it("reuses a disk index after registry reset and invalidates a newly ambiguous identity", async () => {
	using dir = TempDir.createSync("history-restart-index-");
	await fs.mkdir(dir.join("nested"));
	await fs.writeFile(dir.join("nested", "OldAgent.jsonl"), "not needed for lookup");
	registerArtifactsDir(dir.path());
	expect((await scanSessionFilesFromDisk()).files.get("OldAgent")).toBe(dir.join("nested", "OldAgent.jsonl"));
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	registerArtifactsDir(dir.path());
	const readdir = fs.readdir;
	const listing = spyOn(fs, "readdir").mockImplementation(((...args: Parameters<typeof fs.readdir>) => {
		if (String(args[0]) === dir.join("nested")) throw new Error("indexed directory enumerated again");
		return readdir(...args);
	}) as typeof fs.readdir);
	try {
		expect((await scanSessionFilesFromDisk()).files.get("OldAgent")).toBe(dir.join("nested", "OldAgent.jsonl"));
	} finally {
		listing.mockRestore();
	}
	await fs.writeFile(dir.join("oldagent.jsonl"), "another conversation identity");
	const collided = await scanSessionFilesFromDisk();
	expect([...collided.files.keys()]).not.toContain("OldAgent");
	expect([...collided.ambiguous].map(id => id.toLowerCase())).toContain("oldagent");
});

it("persists the disk index when ignored artifact reservations exceed its entry cap", async () => {
	using dir = TempDir.createSync("history-restart-reservations-");
	const sessionFile = dir.join("OldAgent.jsonl");
	await fs.writeFile(sessionFile, "not needed for lookup");
	const readdir = fs.readdir;
	const rootEntries = [
		{
			name: "OldAgent.jsonl",
			isDirectory: () => false,
			isFile: () => true,
			isSymbolicLink: () => false,
		},
		...Array.from({ length: 100_001 }, (_, index) => ({
			name: `.artifact-id-${index + 1}`,
			isDirectory: () => true,
			isFile: () => false,
		})),
	] as unknown as Dirent[];
	const initialListing = spyOn(fs, "readdir").mockImplementation(((...args: Parameters<typeof fs.readdir>) => {
		if (String(args[0]) === dir.path()) return Promise.resolve(rootEntries);
		return readdir(...args);
	}) as typeof fs.readdir);
	try {
		registerArtifactsDir(dir.path());
		expect((await scanSessionFilesFromDisk()).files.get("OldAgent")).toBe(sessionFile);
	} finally {
		initialListing.mockRestore();
	}

	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	registerArtifactsDir(dir.path());
	const cachedListing = spyOn(fs, "readdir").mockImplementation(((...args: Parameters<typeof fs.readdir>) => {
		if (String(args[0]) === dir.path()) throw new Error("indexed root enumerated again");
		return readdir(...args);
	}) as typeof fs.readdir);
	try {
		expect((await scanSessionFilesFromDisk()).files.get("OldAgent")).toBe(sessionFile);
	} finally {
		cachedListing.mockRestore();
	}
});

it("keeps branch selection and restored tool-result lookahead in stored prefixes", async () => {
	using dir = TempDir.createSync("history-restart-branch-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const result = store.putSync(Buffer.from("line A\nline B"));
	const records = [
		{ type: "session", version: 4, id: "stored", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
		{ type: "message", id: "root", parentId: null, message: { role: "user", content: "start", timestamp: 1 } },
		{
			type: "message",
			id: "call",
			parentId: "root",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "example.ts" } }],
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "result",
			parentId: "call",
			message: {
				role: "toolResult",
				toolCallId: "read-call",
				toolName: "read",
				content: [{ type: "text", text: `blobtext:sha256:${result.hash}` }],
				isError: false,
				timestamp: 3,
			},
		},
		{
			type: "message",
			id: "abandoned",
			parentId: "root",
			message: { role: "user", content: "wrong branch", timestamp: 4 },
		},
		{ type: "message", id: "selected", parentId: "result", message: { role: "user", content: "kept", timestamp: 5 } },
	];
	await fs.writeFile(
		dir.join("OldAgent.jsonl"),
		records.map(record => JSON.stringify({ timestamp: "2026-11-15T00:00:00.000Z", ...record })).join("\n") + "\n",
	);
	registerArtifactsDir(dir.path());
	const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://OldAgent"), {
		historyMaxLines: 13,
	});
	expect(view.content).toBe(
		"# OldAgent (on disk)\n\n## user\n\nstart\n\n## assistant\n\n→ read(example.ts) ⇒ ok · 2 lines\n\n## user\n\nkept\n",
	);
});

it("restores the selected compaction summary without reviving discarded messages", async () => {
	using dir = TempDir.createSync("history-restart-compaction-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const summary = store.putSync(Buffer.from("restored summary"));
	const records = [
		{ type: "session", version: 4, id: "stored", cwd: dir.path() },
		{ type: "message", id: "discard", parentId: null, message: { role: "user", content: "discarded", timestamp: 1 } },
		{
			type: "message",
			id: "keep",
			parentId: "discard",
			message: { role: "user", content: "retained", timestamp: 2 },
		},
		{
			type: "compaction",
			id: "compact",
			parentId: "keep",
			firstKeptEntryId: "keep",
			summary: `blobtext:sha256:${summary.hash}`,
			tokensBefore: 100,
		},
		{
			type: "message",
			id: "latest",
			parentId: "compact",
			message: { role: "user", content: "latest", timestamp: 3 },
		},
	];
	await fs.writeFile(
		dir.join("OldAgent.jsonl"),
		records.map(record => JSON.stringify({ timestamp: "2026-11-15T00:00:00.000Z", ...record })).join("\n") + "\n",
	);
	registerArtifactsDir(dir.path());
	const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://OldAgent"), {
		historyMaxLines: 20,
	});
	expect(view.content).toContain("[compaction] restored summary");
	expect(view.content).toContain("retained");
	expect(view.content).toContain("latest");
	expect(view.content).not.toContain("discarded");
});

it("discovers transcripts under a symlinked registered root while skipping untrusted descendant symlinks", async () => {
	using target = TempDir.createSync("history-symlink-target-");
	using linkParent = TempDir.createSync("history-symlink-root-");
	using untrustedTarget = TempDir.createSync("history-symlink-untrusted-");
	const rootLink = `${linkParent.path()}/artifacts-root`;
	await fs.writeFile(
		target.join("OldAgent.jsonl"),
		JSON.stringify({
			type: "session",
			version: 4,
			id: "sym",
			cwd: target.path(),
			timestamp: "2026-11-15T00:00:00.000Z",
		}) +
			"\n" +
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: { role: "user", content: "from symlink root", timestamp: 1 },
			}) +
			"\n",
	);
	await fs.writeFile(
		untrustedTarget.join("UntrustedChild.jsonl"),
		JSON.stringify({
			type: "session",
			version: 4,
			id: "untrusted",
			cwd: untrustedTarget.path(),
			timestamp: "2026-11-15T00:00:00.000Z",
		}) + "\n",
	);
	const linkType = process.platform === "win32" ? "junction" : "dir";
	await fs.symlink(target.path(), rootLink, linkType);
	await fs.symlink(untrustedTarget.path(), target.join("untrusted-sub"), linkType);
	registerArtifactsDir(rootLink);
	const scan = await scanSessionFilesFromDisk();
	expect(scan.files.has("OldAgent")).toBe(true);
	expect(scan.files.has("UntrustedChild")).toBe(false);
	const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://OldAgent"), {
		historyMaxLines: 10,
	});
	expect(view.content).toContain("from symlink root");
});

it("renders a bounded prefix when the first user message or tool result references a >8 MiB text blob", async () => {
	using dir = TempDir.createSync("history-large-blob-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const hugeUser = store.putSync(Buffer.from(`line-1\nline-2\n${"x".repeat(9 * 1024 * 1024)}`));
	const hugeTool = store.putSync(Buffer.from(`tool-summary-line\n${"y".repeat(9 * 1024 * 1024)}`));
	await fs.writeFile(
		dir.join("BigAgent.jsonl"),
		[
			{ type: "session", version: 4, id: "big", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: { role: "user", content: `blobtext:sha256:${hugeUser.hash}`, timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "foo.ts" } }],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: "2026-11-15T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: `blobtext:sha256:${hugeTool.hash}` }],
					isError: false,
					timestamp: 3,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n") + "\n",
	);
	registerArtifactsDir(dir.path());
	const bytesReadByHash = new Map<string, number>();
	const origGet = BlobStore.prototype.get;
	const getSpy = spyOn(BlobStore.prototype, "get").mockImplementation(async function (this: BlobStore, hash, options) {
		const buf = await origGet.call(this, hash, options);
		if (buf) bytesReadByHash.set(hash, (bytesReadByHash.get(hash) ?? 0) + buf.byteLength);
		return buf;
	});
	try {
		const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://BigAgent"), {
			historyMaxLines: 20,
		});
		expect(view.content).toContain("line-1");
		expect(view.content).toContain("line-2");
		expect(view.content).toContain("[truncated:");
		expect(view.content).toContain("?entry=");
		expect(view.content).toContain("→ read(foo.ts) ⇒ ok · 2+ lines (truncated)");
		expect(view.contentIncomplete).toBe(true);
		expect(view.notes?.some(note => note.includes("truncated"))).toBe(true);
		expect(bytesReadByHash.get(hugeUser.hash) ?? 0).toBeGreaterThan(0);
		expect(bytesReadByHash.get(hugeUser.hash) ?? 0).toBeLessThanOrEqual(MAX_RECORD_BYTES);
		expect(bytesReadByHash.get(hugeTool.hash) ?? 0).toBeGreaterThan(0);
		expect(bytesReadByHash.get(hugeTool.hash) ?? 0).toBeLessThanOrEqual(MAX_RECORD_BYTES);
	} finally {
		getSpy.mockRestore();
	}
}, 30_000);

it("preserves complete 5-6 MiB user and tool-result text blobs without silent truncation", async () => {
	using dir = TempDir.createSync("history-mid-blob-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const midUserText = `${"a".repeat(5 * 1024 * 1024 + 512 * 1024)}\nEND_SENTINEL`;
	const midToolText = `${"b".repeat(5 * 1024 * 1024 + 512 * 1024)}\nSECOND_LINE\nTOOL_END_SENTINEL`;
	const midUser = store.putSync(Buffer.from(midUserText));
	const midTool = store.putSync(Buffer.from(midToolText));
	await fs.writeFile(
		dir.join("MidBlobAgent.jsonl"),
		`${[
			{ type: "session", version: 4, id: "mid", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: { role: "user", content: `blobtext:sha256:${midUser.hash}`, timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "mid.ts" } }],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: "2026-11-15T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: `blobtext:sha256:${midTool.hash}` }],
					isError: false,
					timestamp: 3,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);
	registerArtifactsDir(dir.path());
	const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://MidBlobAgent"), {
		historyMaxLines: 20,
	});
	expect(view.content).toContain("END_SENTINEL");
	expect(view.content).toContain("→ read(mid.ts) ⇒ ok · 3 lines");
	expect(view.content).not.toContain("(truncated)");
	expect(view.content).not.toContain("[truncated:");
	expect(view.contentIncomplete).toBe(false);
}, 30_000);

it("skips restoring externalized image blobs in text-only history views while keeping full read-only loads intact", async () => {
	using dir = TempDir.createSync("history-skip-images-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const userImgBytes = Buffer.from("fake-png-user-image-payload");
	const userImgUrlBytes = Buffer.from("data:image/png;base64,ZmFrZQ==");
	const toolImgBytes = Buffer.from("fake-png-tool-image-payload");
	const userImg = store.putSync(userImgBytes);
	const userImgUrl = store.putSync(userImgUrlBytes);
	const toolImg = store.putSync(toolImgBytes);
	const file = dir.join("ImageAgent.jsonl");
	await fs.writeFile(
		file,
		`${[
			{ type: "session", version: 4, id: "img", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "inspect screenshot" },
						{ type: "image", data: userImg.ref, mimeType: "image/png" },
					],
					transportAttachment: { image_url: userImgUrl.ref },
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "screenshot", arguments: { path: "screen.png" } }],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: "2026-11-15T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "screenshot",
					content: [{ type: "image", data: toolImg.ref, mimeType: "image/png" }],
					isError: false,
					timestamp: 3,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);
	registerArtifactsDir(dir.path());
	const imageHashes = new Set([userImg.hash, userImgUrl.hash, toolImg.hash]);
	const origGet = BlobStore.prototype.get;
	const getSpy = spyOn(BlobStore.prototype, "get").mockImplementation(function (this: BlobStore, hash, options) {
		if (imageHashes.has(hash)) throw new Error(`image blob ${hash} must not be opened for history://`);
		return origGet.call(this, hash, options);
	});
	try {
		const bounded = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://ImageAgent"), {
			historyMaxLines: 20,
		});
		expect(bounded.content).toContain("inspect screenshot");
		expect(bounded.content).toContain("[image]");
		expect(bounded.content).toContain("→ screenshot(screen.png) ⇒ ok · 1 line");
		expect(bounded.contentIncomplete).toBe(false);

		const unbounded = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://ImageAgent"));
		expect(unbounded.content).toContain("inspect screenshot");
		expect(unbounded.content).toContain("[image]");
		expect(unbounded.content).toContain("→ screenshot(screen.png) ⇒ ok · 1 line");
	} finally {
		getSpy.mockRestore();
	}

	// Full read-only loads without skipImages keep restoring image payloads for callers that need them.
	const full = await loadSessionHistoryReadOnly(file);
	const firstMsg = full.messages[0] as {
		content: Array<{ type: string; data?: string }>;
		transportAttachment?: { image_url: string };
	};
	expect(firstMsg.content[1]?.data).toBe(userImgBytes.toString("base64"));
	expect(firstMsg.transportAttachment?.image_url).toBe(userImgUrlBytes.toString("utf8"));
	const toolMsg = full.messages[2] as { content: Array<{ type: string; data?: string }> };
	expect(toolMsg.content[0]?.data).toBe(toolImgBytes.toString("base64"));
});

it("enforces a cumulative per-message text-blob budget across multiple and duplicate references", async () => {
	using dir = TempDir.createSync("history-multi-blob-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const chunkBytes = 1024 * 1024;
	const distinctBlobs = Array.from({ length: 10 }, (_, index) =>
		store.putSync(Buffer.from(`chunk-${index}:${"z".repeat(chunkBytes - 10)}`)),
	);
	await fs.writeFile(
		dir.join("MultiBlobAgent.jsonl"),
		`${[
			{ type: "session", version: 4, id: "multi", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "user",
					content: distinctBlobs.map(blob => ({ type: "text", text: `blobtext:sha256:${blob.hash}` })),
					timestamp: 1,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);

	const dupBlob = store.putSync(Buffer.from(`dup-head\n${"d".repeat(5 * 1024 * 1024)}`));
	await fs.writeFile(
		dir.join("DupBlobAgent.jsonl"),
		`${[
			{ type: "session", version: 4, id: "dup", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: `blobtext:sha256:${dupBlob.hash}` },
						{ type: "text", text: `blobtext:sha256:${dupBlob.hash}` },
					],
					timestamp: 1,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);

	registerArtifactsDir(dir.path());
	let totalBytesRead = 0;
	let openedCount = 0;
	const origGet = BlobStore.prototype.get;
	const getSpy = spyOn(BlobStore.prototype, "get").mockImplementation(async function (this: BlobStore, hash, options) {
		openedCount += 1;
		const buf = await origGet.call(this, hash, options);
		if (buf) totalBytesRead += buf.byteLength;
		return buf;
	});
	try {
		const multiView = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://MultiBlobAgent"), {
			historyMaxLines: 25,
		});
		expect(multiView.content).toContain("chunk-0:");
		expect(multiView.content).toContain("[truncated:");
		expect(multiView.contentIncomplete).toBe(true);
		expect(totalBytesRead).toBeLessThanOrEqual(MAX_RECORD_BYTES);
		expect(openedCount).toBeLessThan(distinctBlobs.length);

		totalBytesRead = 0;
		openedCount = 0;
		const dupView = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://DupBlobAgent"), {
			historyMaxLines: 25,
		});
		expect(dupView.content).toContain("dup-head");
		expect(dupView.content).toContain("[truncated:");
		expect(dupView.contentIncomplete).toBe(true);
		expect(openedCount).toBe(1);
		expect(totalBytesRead).toBeLessThanOrEqual(MAX_RECORD_BYTES);
	} finally {
		getSpy.mockRestore();
	}
}, 30_000);

it("renders 6 MiB and 9 MiB quote-heavy write arguments with paired results without throwing or false truncation", async () => {
	using dir = TempDir.createSync("history-quote-write-arg-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const quoteArg6m = store.putSync(Buffer.from('"'.repeat(6 * 1024 * 1024)));
	const quoteArg9m = store.putSync(Buffer.from('"'.repeat(9 * 1024 * 1024)));
	const bashCommand = store.putSync(Buffer.from(`echo hello-preview && ${"x".repeat(600_000)}`));
	const pairedResult = store.putSync(Buffer.from("wrote file ok\nsecond line"));
	await fs.writeFile(
		dir.join("QuoteWriteAgent.jsonl"),
		`${[
			{ type: "session", version: 4, id: "quote-write", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "c1",
							name: "write",
							arguments: { path: "quotes-6m.json", content: `blobtext:sha256:${quoteArg6m.hash}` },
						},
						{
							type: "toolCall",
							id: "c2",
							name: "write",
							arguments: { path: "quotes-9m.json", content: `blobtext:sha256:${quoteArg9m.hash}` },
						},
						{
							type: "toolCall",
							id: "c3",
							name: "bash",
							arguments: { command: `blobtext:sha256:${bashCommand.hash}` },
						},
					],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "write",
					content: [{ type: "text", text: `blobtext:sha256:${pairedResult.hash}` }],
					isError: false,
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t2",
				parentId: "t1",
				timestamp: "2026-11-15T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c2",
					toolName: "write",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 3,
				},
			},
			{
				type: "message",
				id: "t3",
				parentId: "t2",
				timestamp: "2026-11-15T00:00:04.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c3",
					toolName: "bash",
					content: [{ type: "text", text: "done" }],
					isError: false,
					timestamp: 4,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);
	registerArtifactsDir(dir.path());

	for (const context of [{ historyMaxLines: 20 }, undefined]) {
		const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://QuoteWriteAgent"), context);
		expect(view.content).toContain("→ write(quotes-6m.json) ⇒ ok · 2 lines");
		expect(view.content).toContain("→ write(quotes-9m.json) ⇒ ok · 1 line");
		expect(view.content).toContain("→ bash(echo hello-preview");
		expect(view.content).not.toContain("blobtext:sha256:");
		expect(view.content).not.toContain("(truncated)");
		expect(view.content).not.toContain("[truncated:");
		expect(view.contentIncomplete).toBe(false);
	}
}, 30_000);

it("keeps a 6 MiB hidden thinking block from consuming the budget of a following 3 MiB printed answer", async () => {
	using dir = TempDir.createSync("history-hidden-thinking-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const hiddenThinking = store.putSync(Buffer.from(`HIDDEN_THINKING_MARKER_${"t".repeat(6 * 1024 * 1024)}`));
	const printedAnswer = store.putSync(Buffer.from(`${"a".repeat(3 * 1024 * 1024)}\nANSWER_END_SENTINEL`));
	const file = dir.join("HiddenThinkingAgent.jsonl");
	await fs.writeFile(
		file,
		`${[
			{ type: "session", version: 4, id: "thinking", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `blobtext:sha256:${hiddenThinking.hash}` },
						{ type: "text", text: `blobtext:sha256:${printedAnswer.hash}` },
					],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 1,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);
	registerArtifactsDir(dir.path());

	for (const context of [{ historyMaxLines: 20 }, undefined]) {
		const view = await new HistoryProtocolHandler().resolve(
			parseInternalUrl("history://HiddenThinkingAgent"),
			context,
		);
		expect(view.content).toContain("ANSWER_END_SENTINEL");
		expect(view.content).not.toContain("HIDDEN_THINKING_MARKER");
		expect(view.content).not.toContain("[truncated:");
		expect(view.contentIncomplete).toBe(false);
	}

	// When includeThinking is explicitly enabled, thinking is printed and shares the 8 MiB budget.
	const loaded = await loadSessionHistoryReadOnly(file, undefined, { deferPayloads: true, skipImages: true });
	const withThinking = await formatSessionHistoryMarkdownDetailedAsync(loaded.messages, {
		includeThinking: true,
		maxLines: 20,
		prepareMessage: loaded.prepareMessage,
	});
	expect(withThinking.content).toContain("HIDDEN_THINKING_MARKER");
	expect(withThinking.payloadTruncated).toBe(true);
	expect(withThinking.incomplete).toBe(true);
}, 30_000);

it("does not charge unexpanded tool details copies to the tool-result budget while keeping expanded diffs budgeted", async () => {
	using dir = TempDir.createSync("history-tool-details-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const lineBody = `${"x".repeat(99)}\n`;
	const toolLines = 52_428; // ~5 MiB across 52,429 lines
	const toolContent = store.putSync(Buffer.from(lineBody.repeat(toolLines)));
	const distinctDetailsCopy = store.putSync(Buffer.from("d".repeat(5 * 1024 * 1024)));
	const smallDiff = store.putSync(
		Buffer.from("--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\nDIFF_END_SENTINEL"),
	);
	const hugeDiff = store.putSync(Buffer.from(`--- a/huge.ts\n+++ b/huge.ts\n+${"z".repeat(9 * 1024 * 1024)}`));
	const file = dir.join("ToolDetailsAgent.jsonl");
	await fs.writeFile(
		file,
		`${[
			{ type: "session", version: 4, id: "details", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "file.ts" } },
						{ type: "toolCall", id: "c2", name: "edit", arguments: { path: "huge.ts" } },
					],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: "2026-11-15T00:00:02.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					// Place details before content to ensure key order cannot starve printed content.
					details: {
						duplicateCopy: `blobtext:sha256:${toolContent.hash}`,
						rawCopy: `blobtext:sha256:${distinctDetailsCopy.hash}`,
						diff: `blobtext:sha256:${smallDiff.hash}`,
					},
					content: [{ type: "text", text: `blobtext:sha256:${toolContent.hash}` }],
					isError: false,
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t2",
				parentId: "t1",
				timestamp: "2026-11-15T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c2",
					toolName: "edit",
					details: { diff: `blobtext:sha256:${hugeDiff.hash}` },
					content: [{ type: "text", text: "edited" }],
					isError: false,
					timestamp: 3,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);
	registerArtifactsDir(dir.path());

	for (const context of [{ historyMaxLines: 20 }, undefined]) {
		const view = await new HistoryProtocolHandler().resolve(parseInternalUrl("history://ToolDetailsAgent"), context);
		expect(view.content).toContain(`→ read(file.ts) ⇒ ok · ${toolLines + 1} lines`);
		expect(view.content).toContain("→ edit(huge.ts) ⇒ ok · 1 line");
		expect(view.content).not.toContain("(truncated)");
		expect(view.content).not.toContain("DIFF_END_SENTINEL");
		expect(view.contentIncomplete).toBe(false);
		expect(view.notes?.some(note => note.includes("truncated"))).toBe(false);
	}

	// With expandEditDiffs enabled, details.diff participates in the printed budget while other details stay uncharged.
	const loaded = await loadSessionHistoryReadOnly(file, undefined, { deferPayloads: true, skipImages: true });
	const expanded = await formatSessionHistoryMarkdownDetailedAsync(loaded.messages, {
		expandEditDiffs: true,
		maxLines: 30,
		prepareMessage: loaded.prepareMessage,
	});
	expect(expanded.content).toContain(`→ read(file.ts) ⇒ ok · ${toolLines + 1} lines`);
	expect(expanded.content).toContain("DIFF_END_SENTINEL");
	expect(expanded.content).toContain("→ edit(huge.ts) ⇒ ok · 1+ lines (truncated)");
	expect(expanded.payloadTruncated).toBe(true);
	expect(expanded.incomplete).toBe(true);
}, 30_000);

it("does not reuse stale skipImages or partial-budget prepareMessage memos across option changes", async () => {
	using dir = TempDir.createSync("history-prepare-memo-");
	const store = new BlobStore(blobsDirForSessionDir(dir.path()));
	const imgBytes = Buffer.from("png-binary-payload-bytes");
	const imgUrlBytes = Buffer.from("data:image/png;base64,cG5nLWJ5dGVz");
	const fullText = `${"m".repeat(2048)}\nFULL_TEXT_END`;
	const img = store.putSync(imgBytes);
	const imgUrl = store.putSync(imgUrlBytes);
	const textBlob = store.putSync(Buffer.from(fullText));
	const file = dir.join("MemoAgent.jsonl");
	await fs.writeFile(
		file,
		`${[
			{ type: "session", version: 4, id: "memo", cwd: dir.path(), timestamp: "2026-11-15T00:00:00.000Z" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-15T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{ type: "text", text: `blobtext:sha256:${textBlob.hash}` },
						{ type: "image", data: img.ref, mimeType: "image/png" },
					],
					transportAttachment: { image_url: imgUrl.ref },
					timestamp: 1,
				},
			},
		]
			.map(record => JSON.stringify(record))
			.join("\n")}\n`,
	);

	// 1. Direct skipImages: true -> skipImages: false restores images on the second call.
	const direct = await loadSessionHistoryReadOnly(file, undefined, { deferPayloads: true });
	const directMsg = direct.messages[0] as {
		content: Array<{ type: string; text?: string; data?: string }>;
		transportAttachment?: { image_url: string };
	};
	expect(await direct.prepareMessage(direct.messages[0]!, { skipImages: true })).toEqual({ truncated: false });
	expect(directMsg.content[0]?.text).toBe(fullText);
	expect(directMsg.content[1]?.data).toBe(img.ref);
	expect(directMsg.transportAttachment?.image_url).toBe(imgUrl.ref);

	expect(await direct.prepareMessage(direct.messages[0]!, { skipImages: false })).toEqual({ truncated: false });
	expect(directMsg.content[0]?.text).toBe(fullText);
	expect(directMsg.content[1]?.data).toBe(imgBytes.toString("base64"));
	expect(directMsg.transportAttachment?.image_url).toBe(imgUrlBytes.toString("utf8"));

	// 2. Small-budget call does not destroy the original blob ref for a subsequent larger/unbounded call.
	const budgeted = await loadSessionHistoryReadOnly(file, undefined, { deferPayloads: true });
	const budgetedMsg = budgeted.messages[0] as {
		content: Array<{ type: string; text?: string; data?: string }>;
		transportAttachment?: { image_url: string };
	};
	expect(await budgeted.prepareMessage(budgeted.messages[0]!, { maxTotalTextBytes: 64, skipImages: true })).toEqual({
		truncated: true,
	});
	expect(budgetedMsg.content[0]?.text?.length).toBe(64);
	expect(budgetedMsg.content[1]?.data).toBe(img.ref);

	// Enabling images at the same budget keeps truncation accurate and restores images.
	expect(await budgeted.prepareMessage(budgeted.messages[0]!, { maxTotalTextBytes: 64, skipImages: false })).toEqual({
		truncated: true,
	});
	expect(budgetedMsg.content[0]?.text?.length).toBe(64);
	expect(budgetedMsg.content[1]?.data).toBe(imgBytes.toString("base64"));
	expect(budgetedMsg.transportAttachment?.image_url).toBe(imgUrlBytes.toString("utf8"));

	// Widening to unbounded restores the complete text and clears truncation.
	expect(await budgeted.prepareMessage(budgeted.messages[0]!, { skipImages: false })).toEqual({ truncated: false });
	expect(budgetedMsg.content[0]?.text).toBe(fullText);

	// 3. Eager skipImages load still allows a later prepareMessage(..., { skipImages: false }) to restore images.
	const eager = await loadSessionHistoryReadOnly(file, undefined, { deferPayloads: false, skipImages: true });
	const eagerMsg = eager.messages[0] as {
		content: Array<{ type: string; text?: string; data?: string }>;
		transportAttachment?: { image_url: string };
	};
	expect(eagerMsg.content[1]?.data).toBe(img.ref);
	expect(await eager.prepareMessage(eager.messages[0]!, { skipImages: false })).toEqual({ truncated: false });
	expect(eagerMsg.content[1]?.data).toBe(imgBytes.toString("base64"));
	expect(eagerMsg.transportAttachment?.image_url).toBe(imgUrlBytes.toString("utf8"));
}, 30_000);
