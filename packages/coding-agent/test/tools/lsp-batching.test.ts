import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as lspClient from "@veyyon/coding-agent/lsp/client";
import * as lspConfig from "@veyyon/coding-agent/lsp/config";
import * as lspServers from "@veyyon/coding-agent/lsp/servers";
import type { ServerConfig } from "@veyyon/coding-agent/lsp/types";
import { fileToUri } from "@veyyon/coding-agent/lsp/utils";
import { createLspWritethrough, flushLspWritethroughBatch } from "@veyyon/coding-agent/lsp/writethrough";
import * as utils from "@veyyon/utils";
import { TempDir } from "@veyyon/utils";
import * as windowsFileReplace from "@veyyon/utils/windows-file-replace";
import { installFakeLsp } from "../helpers/fake-lsp";

const TS_SERVER_NAME = "fake-ts";
const TS_SERVER: ServerConfig = {
	command: TS_SERVER_NAME,
	resolvedCommand: process.execPath,
	fileTypes: ["ts"],
	rootMarkers: [],
};

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

function observeAtomicWrites(options?: { failPath?: string; error?: Error }): { writtenPaths: string[] } {
	const writtenPaths: string[] = [];
	if (process.platform === "win32") {
		const original = windowsFileReplace.atomicWriteWindowsFilePreservingDacl;
		vi.spyOn(windowsFileReplace, "atomicWriteWindowsFilePreservingDacl").mockImplementation(
			async (filePath, data, writeOptions) => {
				if (options?.failPath && filePath === options.failPath) {
					throw options.error ?? new Error("ENOSPC");
				}
				writtenPaths.push(filePath);
				return original(filePath, data, writeOptions);
			},
		);
	} else {
		const original = utils.atomicWriteFilePreservingMode;
		vi.spyOn(utils, "atomicWriteFilePreservingMode").mockImplementation(async (filePath, data, writeOptions) => {
			if (options?.failPath && filePath === options.failPath) {
				throw options.error ?? new Error("ENOSPC");
			}
			writtenPaths.push(filePath);
			return original(filePath, data, writeOptions);
		});
	}
	return { writtenPaths };
}

function installRecordingFakeLsp(options?: { formatEdit?: (uri: string) => { newText: string } | null }): {
	openedUris: string[];
	savedUris: string[];
	watchedUris: string[];
} {
	const openedUris: string[] = [];
	const savedUris: string[] = [];
	const watchedUris: string[] = [];

	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
		servers: { [TS_SERVER_NAME]: TS_SERVER },
		idleTimeoutMs: undefined,
		missingServers: [],
	});
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([[TS_SERVER_NAME, TS_SERVER]]);

	installFakeLsp((message, server) => {
		if (message.method === "exit") {
			server.exit(0);
			return;
		}
		if (message.method === "textDocument/didOpen") {
			const params = message.params as { textDocument: { uri: string } };
			openedUris.push(params.textDocument.uri);
			return;
		}
		if (message.method === "workspace/didChangeWatchedFiles") {
			const params = message.params as { changes: Array<{ uri: string }> };
			for (const change of params.changes) {
				watchedUris.push(change.uri);
			}
			return;
		}
		if (message.method === "textDocument/didSave") {
			const params = message.params as { textDocument: { uri: string } };
			savedUris.push(params.textDocument.uri);
			server.send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri: params.textDocument.uri, diagnostics: [] },
			});
			return;
		}
		if (message.id === undefined || message.method === undefined) return;
		if (message.method === "initialize") {
			server.send({
				jsonrpc: "2.0",
				id: message.id,
				result: {
					capabilities: options?.formatEdit ? { documentFormattingProvider: true } : {},
				},
			});
			return;
		}
		if (message.method === "textDocument/formatting" && options?.formatEdit) {
			const params = message.params as { textDocument: { uri: string } };
			const edit = options.formatEdit(params.textDocument.uri);
			server.send({
				jsonrpc: "2.0",
				id: message.id,
				result: edit
					? [
							{
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 100 } },
								newText: edit.newText,
							},
						]
					: [],
			});
			return;
		}
		server.send({
			jsonrpc: "2.0",
			id: message.id,
			result: null,
		});
	});

	return { openedUris, savedUris, watchedUris };
}

describe("createLspWritethrough batching", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@veyyon-lsp-batch-");
	});

	afterEach(async () => {
		await lspClient.shutdownAll();
		lspServers.forgetConfig(tempDir.path());
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("defers LSP work until the batch flush", async () => {
		const loadConfigSpy = vi
			.spyOn(lspConfig, "loadConfig")
			.mockReturnValue({ servers: {}, idleTimeoutMs: undefined, missingServers: [] });
		const getServersSpy = vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });

		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		const batchId = `batch-${Date.now()}`;

		const firstResult = await writethrough(fileA, "const a = 1;\n", undefined, {
			id: batchId,
			flush: false,
		});

		expect(firstResult).toBeUndefined();
		expect(getServersSpy).toHaveBeenCalledTimes(0);
		expect(loadConfigSpy).toHaveBeenCalledTimes(0);
		expect(await Bun.file(fileA).text()).toBe("const a = 1;\n");

		const secondResult = await writethrough(fileB, "const b = 2;\n", undefined, {
			id: batchId,
			flush: true,
		});

		expect(secondResult).toBeUndefined();
		expect(getServersSpy).toHaveBeenCalledTimes(2);
		expect(loadConfigSpy).toHaveBeenCalledTimes(1);
		expect(await Bun.file(fileA).text()).toBe("const a = 1;\n");
		expect(await Bun.file(fileB).text()).toBe("const b = 2;\n");
	});

	it("runs LSP immediately when no batch is provided", async () => {
		const loadConfigSpy = vi
			.spyOn(lspConfig, "loadConfig")
			.mockReturnValue({ servers: {}, idleTimeoutMs: undefined, missingServers: [] });
		const getServersSpy = vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });

		const filePath = path.join(tempDir.path(), "single.ts");
		const result = await writethrough(filePath, "const single = true;\n");

		expect(result).toBeUndefined();
		expect(getServersSpy).toHaveBeenCalledTimes(1);
		expect(loadConfigSpy).toHaveBeenCalledTimes(1);
		expect(await Bun.file(filePath).text()).toBe("const single = true;\n");
	});

	it("flushes earlier entries to LSP when the final batch write fails without re-writing them", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		const { openedUris, savedUris, watchedUris } = installRecordingFakeLsp();
		const { writtenPaths } = observeAtomicWrites({ failPath: fileB, error: new Error("ENOSPC") });
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `final-write-failure-${Date.now()}`;

		await writethrough(fileA, "const applied = true;\n", undefined, {
			id: batchId,
			flush: false,
		});

		expect(writtenPaths).toEqual([fileA]);
		expect(savedUris).toEqual([]);

		await expect(
			writethrough(fileB, "const failed = true;\n", undefined, {
				id: batchId,
				flush: true,
			}),
		).rejects.toThrow("ENOSPC");

		expect(openedUris).toEqual([fileToUri(fileA)]);
		expect(watchedUris).toEqual([fileToUri(fileA)]);
		expect(savedUris).toEqual([fileToUri(fileA)]);
		expect(writtenPaths).toEqual([fileA]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const applied = true;\n");
		expect(await fileExists(fileB)).toBe(false);

		expect(await flushLspWritethroughBatch(batchId, tempDir.path())).toBeUndefined();
		expect(savedUris).toEqual([fileToUri(fileA)]);
	});

	it("preserves the original write error when flushing pending batch entries fails", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
			servers: {},
			idleTimeoutMs: undefined,
			missingServers: [],
		});
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation(() => {
			throw new Error("LSP flush explosion");
		});
		const { writtenPaths } = observeAtomicWrites({ failPath: fileB, error: new Error("ENOSPC") });
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `flush-error-does-not-mask-${Date.now()}`;

		await writethrough(fileA, "const applied = true;\n", undefined, {
			id: batchId,
			flush: false,
		});

		const caught = await writethrough(fileB, "const failed = true;\n", undefined, {
			id: batchId,
			flush: true,
		}).catch((error: unknown) => error);

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toContain("ENOSPC");
		expect((caught as Error).message).not.toContain("LSP flush explosion");
		expect(writtenPaths).toEqual([fileA]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const applied = true;\n");
		expect(await fileExists(fileB)).toBe(false);
	});

	it("preserves the original write error when formatting a deferred flush error throws", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
			servers: {},
			idleTimeoutMs: undefined,
			missingServers: [],
		});
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation(() => {
			throw {
				get [Symbol.toStringTag]() {
					throw new Error("tag failure");
				},
			};
		});
		const { writtenPaths } = observeAtomicWrites({ failPath: fileB, error: new Error("ENOSPC") });
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `flush-error-unformattable-${Date.now()}`;

		await writethrough(fileA, "const applied = true;\n", undefined, {
			id: batchId,
			flush: false,
		});

		const caught = await writethrough(fileB, "const failed = true;\n", undefined, {
			id: batchId,
			flush: true,
		}).catch((error: unknown) => error);

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toContain("ENOSPC");
		expect((caught as Error).message).not.toContain("tag failure");
		expect(writtenPaths).toEqual([fileA]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const applied = true;\n");
		expect(await fileExists(fileB)).toBe(false);
	});

	it("does not double-write already-written batch entries on a normal batch flush", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		const { savedUris } = installRecordingFakeLsp();
		const { writtenPaths } = observeAtomicWrites();
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `no-double-write-${Date.now()}`;

		await writethrough(fileA, "const a = 1;\n", undefined, {
			id: batchId,
			flush: false,
		});
		expect(writtenPaths).toEqual([fileA]);
		expect(savedUris).toEqual([]);

		await writethrough(fileB, "const b = 2;\n", undefined, {
			id: batchId,
			flush: true,
		});

		expect(writtenPaths).toEqual([fileA, fileB]);
		expect(savedUris).toEqual([fileToUri(fileA), fileToUri(fileB)]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const a = 1;\n");
		expect(await fs.readFile(fileB, "utf8")).toBe("const b = 2;\n");
	});

	it("writes formatted output back to disk during batch flush when LSP formatting changes content", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		const { savedUris } = installRecordingFakeLsp({
			formatEdit: uri => (uri === fileToUri(fileA) ? { newText: "const a = 1; // formatted" } : null),
		});
		const { writtenPaths } = observeAtomicWrites();
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `format-during-flush-${Date.now()}`;

		await writethrough(fileA, "const a=1\n", undefined, {
			id: batchId,
			flush: false,
		});
		await writethrough(fileB, "const b = 2;\n", undefined, {
			id: batchId,
			flush: true,
		});

		expect(writtenPaths).toEqual([fileA, fileB, fileA]);
		expect(savedUris).toEqual([fileToUri(fileA), fileToUri(fileB)]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const a = 1; // formatted\n");
		expect(await fs.readFile(fileB, "utf8")).toBe("const b = 2;\n");
	});

	it("does not retain a failed non-flush batch write in pending entries", async () => {
		const fileA = path.join(tempDir.path(), "a.ts");
		const fileB = path.join(tempDir.path(), "b.ts");
		const fileC = path.join(tempDir.path(), "c.ts");
		const { savedUris } = installRecordingFakeLsp();
		const { writtenPaths } = observeAtomicWrites({ failPath: fileB, error: new Error("ENOSPC") });
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: true });
		const batchId = `non-flush-failure-${Date.now()}`;

		await writethrough(fileA, "const a = 1;\n", undefined, {
			id: batchId,
			flush: false,
		});
		await expect(
			writethrough(fileB, "const b = 2;\n", undefined, {
				id: batchId,
				flush: false,
			}),
		).rejects.toThrow("ENOSPC");
		await writethrough(fileC, "const c = 3;\n", undefined, {
			id: batchId,
			flush: true,
		});

		expect(writtenPaths).toEqual([fileA, fileC]);
		expect(savedUris).toEqual([fileToUri(fileA), fileToUri(fileC)]);
		expect(await fs.readFile(fileA, "utf8")).toBe("const a = 1;\n");
		expect(await fileExists(fileB)).toBe(false);
		expect(await fs.readFile(fileC, "utf8")).toBe("const c = 3;\n");
	});
});
