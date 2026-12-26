import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_MAX_BYTES } from "@veyyon/coding-agent/session/streaming-output";
import { generateFileMentionMessages } from "@veyyon/coding-agent/utils/file-mentions";
import { InMemorySnapshotStore } from "@veyyon/hashline";

async function mention(text: string): Promise<string[]> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mention-anchors-"));
	try {
		await fs.writeFile(path.join(cwd, "sample.txt"), text);
		const [message] = await generateFileMentionMessages(
			["sample.txt"],
			cwd,
			{},
			{
				useHashLines: true,
				snapshotStore: new InMemorySnapshotStore(),
			},
		);
		if (message?.role !== "fileMention") throw new Error("Missing file mention");
		const file = message.files[0];
		if (!file) throw new Error("Missing file");
		expect(file.lineCount).toBe(text.split("\n").length);
		return file.content.split("\n").slice(1);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

test("numbers complete file rows including blank lines", async () => {
	expect(await mention("alpha\n\nbeta")).toEqual(["1:alpha", "2:", "3:beta"]);
});

test("leaves the separator and continuation notice unnumbered", async () => {
	expect(await mention(`alpha\nbeta\n${"x".repeat(DEFAULT_MAX_BYTES)}`)).toEqual([
		"1:alpha",
		"2:beta",
		"",
		"[Showing lines 1-2 of 3. Use :3 to continue]",
	]);
});

test("leaves a partial first row and its notice unnumbered", async () => {
	const rows = await mention("x".repeat(DEFAULT_MAX_BYTES + 1));
	expect(rows).toEqual(["x".repeat(DEFAULT_MAX_BYTES), "", expect.stringMatching(/^\[Line 1 is /)]);
});
