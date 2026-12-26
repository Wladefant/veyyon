import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { InternalUrlRouter } from "@veyyon/coding-agent/internal-urls";
import { WriteTool } from "@veyyon/coding-agent/tools/fs/write";
import { zip } from "@veyyon/coding-agent/utils/zip";
import { removeWithRetries } from "@veyyon/utils";
import { toolResultText } from "../helpers/tool-result-text";
import { makeToolSession } from "../helpers/tool-session";

describe("WriteTool UTF-8 byte counts", () => {
	const content = "é界🙂";
	let cwd: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "write-utf8-"));
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	async function checkWrite(target: string) {
		const settings = Settings.isolated({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false });
		const tool = new WriteTool(makeToolSession({ cwd, settings, enableLsp: false }));
		const updates: string[] = [];
		const result = await tool.execute("write", { path: target, content }, undefined, update => {
			updates.push(toolResultText(update));
		});
		expect(updates).toContainEqual(expect.stringContaining("Writing 9 bytes to "));
		expect(toolResultText(result)).toContain("Successfully wrote 9 bytes to ");
	}

	it("reports the local file size during and after writing", async () => {
		await checkWrite("note.txt");
		expect((await fs.stat(path.join(cwd, "note.txt"))).size).toBe(9);
	});

	it("reports the uncompressed size of the archive member", async () => {
		await fs.writeFile(path.join(cwd, "data.zip"), zip({ "note.txt": new Uint8Array([65]) }));
		await checkWrite("data.zip:note.txt");
	});

	it("reports the size of the text sent to an internal URL handler", async () => {
		const router = InternalUrlRouter.instance();
		let stored = "";
		router.register({
			scheme: "bytecount",
			immutable: false,
			async resolve() {
				throw new Error("Write only");
			},
			async write(_url, text) {
				stored = text;
			},
		});
		try {
			await checkWrite("bytecount://notes/note.txt");
			expect(stored).toBe(content);
		} finally {
			router.unregister("bytecount");
		}
	});
});
