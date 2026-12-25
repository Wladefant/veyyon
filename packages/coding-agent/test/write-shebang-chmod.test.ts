import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import * as lspClient from "@veyyon/coding-agent/lsp/client";
import * as lspConfig from "@veyyon/coding-agent/lsp/config";
import type { FileDiagnosticsResult } from "@veyyon/coding-agent/lsp/diagnostics";
import type { ServerConfig } from "@veyyon/coding-agent/lsp/types";
import { createLspWritethrough } from "@veyyon/coding-agent/lsp/writethrough";
import { WriteTool } from "@veyyon/coding-agent/tools/fs/write";
import { removeWithRetries } from "@veyyon/utils";
import { installFakeLsp } from "./helpers/fake-lsp";
import { toolResultText } from "./helpers/tool-result-text";
import { makeToolSessionAt, makeWorkspaceToolSession } from "./helpers/tool-session";

const SH_SERVER_NAME = "fake-sh";
const SH_SERVER: ServerConfig = {
	command: SH_SERVER_NAME,
	resolvedCommand: process.execPath,
	fileTypes: ["sh"],
	rootMarkers: [],
};

function details(result: { details?: { madeExecutable?: boolean; diagnostics?: FileDiagnosticsResult } }): {
	madeExecutable?: boolean;
	diagnostics?: FileDiagnosticsResult;
} {
	return result.details ?? {};
}

describe("write tool shebang chmod", () => {
	let tmpDir: string;

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "write-shebang-test-"));
	});

	afterEach(async () => {
		await lspClient.shutdownAll();
		vi.restoreAllMocks();
		await removeWithRetries(tmpDir);
	});

	it("marks files starting with #! as executable and flags the result", async () => {
		const filePath = path.join(tmpDir, "run.sh");
		const tool = new WriteTool(makeWorkspaceToolSession(tmpDir));

		const result = await tool.execute("call-1", {
			path: filePath,
			content: "#!/bin/sh\necho hi\n",
		});

		const stat = await fs.stat(filePath);
		// All three execute bits flipped on (chmod a+x semantics).
		expect(stat.mode & 0o111).toBe(0o111);
		// Notice remains model-facing so callers see that chmod changed the file mode.
		expect(details(result).madeExecutable).toBe(true);
		expect(toolResultText(result)).toContain("[Notice: Made executable via chmod +x]");
	});

	it("does not chmod files without a shebang", async () => {
		const filePath = path.join(tmpDir, "data.txt");
		const tool = new WriteTool(makeWorkspaceToolSession(tmpDir));

		const result = await tool.execute("call-2", {
			path: filePath,
			content: "no shebang here\n",
		});

		const stat = await fs.stat(filePath);
		expect(stat.mode & 0o111).toBe(0);
		expect(details(result).madeExecutable).toBeUndefined();
	});

	it("does not re-flag when file is already executable", async () => {
		const filePath = path.join(tmpDir, "preexec.sh");
		await fs.writeFile(filePath, "#!/bin/sh\nold\n");
		await fs.chmod(filePath, 0o755);

		const tool = new WriteTool(makeWorkspaceToolSession(tmpDir));
		const result = await tool.execute("call-3", {
			path: filePath,
			content: "#!/usr/bin/env python3\nprint('hi')\n",
		});

		const stat = await fs.stat(filePath);
		expect(stat.mode & 0o111).toBe(0o111);
		// Mode didn't change, so no flag.
		expect(details(result).madeExecutable).toBeUndefined();
	});

	it("invokes WritethroughOptions.onCommitted after disk commit and before LSP didChangeWatchedFiles/didSave", async () => {
		const filePath = path.join(tmpDir, "hook.sh");
		const content = "#!/bin/sh\necho ordered\n";
		const events: string[] = [];

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
			servers: { [SH_SERVER_NAME]: SH_SERVER },
			idleTimeoutMs: undefined,
			missingServers: [],
		});
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([[SH_SERVER_NAME, SH_SERVER]]);
		installFakeLsp((message, server) => {
			if (message.method === "exit") {
				server.exit(0);
				return;
			}
			if (message.method === "workspace/didChangeWatchedFiles") {
				events.push(`watched:${fsSync.readFileSync(filePath, "utf8")}`);
				return;
			}
			if (message.method === "textDocument/didSave") {
				const params = message.params as { textDocument: { uri: string } };
				events.push(`didSave:${fsSync.readFileSync(filePath, "utf8")}`);
				server.send({
					jsonrpc: "2.0",
					method: "textDocument/publishDiagnostics",
					params: { uri: params.textDocument.uri, diagnostics: [] },
				});
				return;
			}
			if (message.id === undefined || message.method === undefined) return;
			server.send({
				jsonrpc: "2.0",
				id: message.id,
				result: message.method === "initialize" ? { capabilities: {} } : null,
			});
		});

		const writethrough = createLspWritethrough(tmpDir, {
			enableFormat: false,
			enableDiagnostics: true,
			onCommitted: () => {
				events.push(`onCommitted:${fsSync.readFileSync(filePath, "utf8")}`);
			},
		});

		const diagnostics = await writethrough(filePath, content);
		expect(diagnostics?.summary).toBe("OK");
		expect(events).toEqual([`onCommitted:${content}`, `watched:${content}`, `didSave:${content}`]);
	});

	it("sets execute bits before LSP didSave and diagnostics inspect a newly written shebang script", async () => {
		const filePath = path.join(tmpDir, "checked.sh");
		const observedModes: Array<{ event: string; execBits: number }> = [];

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
			servers: { [SH_SERVER_NAME]: SH_SERVER },
			idleTimeoutMs: undefined,
			missingServers: [],
		});
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([[SH_SERVER_NAME, SH_SERVER]]);
		installFakeLsp((message, server) => {
			if (message.method === "exit") {
				server.exit(0);
				return;
			}
			if (message.method === "workspace/didChangeWatchedFiles") {
				observedModes.push({ event: "watched", execBits: fsSync.statSync(filePath).mode & 0o111 });
				return;
			}
			if (message.method === "textDocument/didSave") {
				const params = message.params as { textDocument: { uri: string } };
				observedModes.push({ event: "didSave", execBits: fsSync.statSync(filePath).mode & 0o111 });
				server.send({
					jsonrpc: "2.0",
					method: "textDocument/publishDiagnostics",
					params: { uri: params.textDocument.uri, diagnostics: [] },
				});
				return;
			}
			if (message.id === undefined || message.method === undefined) return;
			server.send({
				jsonrpc: "2.0",
				id: message.id,
				result: message.method === "initialize" ? { capabilities: {} } : null,
			});
		});

		const settings = Settings.isolated();
		settings.set("lsp.enabled", true);
		settings.set("lsp.formatOnWrite", false);
		settings.set("lsp.diagnosticsOnWrite", true);
		const tool = new WriteTool(
			makeToolSessionAt(tmpDir, {
				settings,
				getSessionFile: () => path.join(tmpDir, "session.jsonl"),
				getSessionSpawns: () => "*",
				getArtifactsDir: () => path.join(tmpDir, "artifacts"),
				allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(tmpDir, "artifact-1.log") }),
				enableLsp: true,
			}),
		);

		const result = await tool.execute("call-lsp-shebang", {
			path: filePath,
			content: "#!/bin/sh\necho ready\n",
		});

		expect(observedModes).toEqual([
			{ event: "watched", execBits: 0o111 },
			{ event: "didSave", execBits: 0o111 },
		]);
		expect(details(result).madeExecutable).toBe(true);
		expect(details(result).diagnostics?.summary).toBe("OK");
		expect(toolResultText(result)).toContain("[Notice: Made executable via chmod +x]");
	});
});
