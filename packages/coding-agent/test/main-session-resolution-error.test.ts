/**
 * Regression for #2084: `createSessionManager` must reject with
 * `SessionResolutionError` (and a usage hint) when `--resume` / `--fork` are
 * given a non-existent session id, so `runRootCommand` can convert it into a
 * clean stderr message + non-zero exit instead of letting it surface as
 * `[Uncaught Exception]`.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Args, parseArgs } from "@veyyon/coding-agent/cli/args";
import type { Settings } from "@veyyon/coding-agent/config/settings";
import * as pluginDiscovery from "@veyyon/coding-agent/discovery/helpers";
import {
	createSessionManager,
	SessionResolutionError,
	startPluginPreload,
	writeStartupNotice,
} from "@veyyon/coding-agent/main";
import * as sessionListingModule from "@veyyon/kernel/session/session-listing";
import { SessionManager } from "@veyyon/kernel/session/session-manager";

function buildResumeArgs(resume: string, sessionDir?: string): Args {
	return {
		resume,
		sessionDir,
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
	};
}

function buildContinueArgs(message: string, sessionDir?: string): Args {
	return {
		continue: true,
		sessionDir,
		messages: [message],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
	};
}

function buildForkArgs(fork: string, noSession = false): Args {
	return {
		fork,
		noSession: noSession || undefined,
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
	};
}

const stubSettings = { get: () => undefined } as unknown as Settings;
const autoResumeSettings = { get: () => true } as unknown as Settings;

const ORIGINAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);
const ORIGINAL_STDERR_WRITE = process.stderr.write.bind(process.stderr);

function captureProcessOutput(): { read: () => { stdout: string; stderr: string }; restore: () => void } {
	let stdout = "";
	let stderr = "";
	process.stdout.write = ((chunk: string | Uint8Array): boolean => {
		stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stderr.write;
	return {
		read: () => ({ stdout, stderr }),
		restore: () => {
			process.stdout.write = ORIGINAL_STDOUT_WRITE;
			process.stderr.write = ORIGINAL_STDERR_WRITE;
		},
	};
}

describe("writeStartupNotice", () => {
	it("writes notices to stdout outside JSON mode", () => {
		const capture = captureProcessOutput();
		try {
			writeStartupNotice({}, "hello\n");
			expect(capture.read()).toEqual({ stdout: "hello\n", stderr: "" });
		} finally {
			capture.restore();
		}
	});

	it("keeps JSON mode stdout clean by writing notices to stderr", () => {
		const capture = captureProcessOutput();
		try {
			writeStartupNotice({ mode: "json" }, "hello\n");
			expect(capture.read()).toEqual({ stdout: "", stderr: "hello\n" });
		} finally {
			capture.restore();
		}
	});
});

describe("createSessionManager — missing session (#2084)", () => {
	it("rejects --resume with SessionResolutionError carrying a usage hint", async () => {
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue(undefined);
		try {
			await expect(
				createSessionManager(
					buildResumeArgs("019ea530-0000-7000-0000-000000000000"),
					"/current/project",
					stubSettings,
				),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: 'Session "019ea530-0000-7000-0000-000000000000" not found.',
				hint: expect.stringContaining("veyyon --resume"),
			});

			// Confirm it's the exported class so `runRootCommand`'s `instanceof` check works.
			const caught = await createSessionManager(
				buildResumeArgs("019ea530-0000-7000-0000-000000000000"),
				"/current/project",
				stubSettings,
			).catch((err: unknown) => err);
			expect(caught).toBeInstanceOf(SessionResolutionError);
		} finally {
			vi.restoreAllMocks();
		}
	});
	it("does not auto-resume an existing session in ACP mode", async () => {
		const parsed: Args = {
			mode: "acp",
			messages: [],
			fileArgs: [],
			unknownFlags: new Map(),
			unrecognizedFlags: [],
		};
		vi.spyOn(SessionManager, "continueRecent").mockImplementation(async () => {
			throw new Error("ACP owns the terminal");
		});
		vi.spyOn(SessionManager, "open").mockImplementation(async () => {
			throw new Error("ACP owns the terminal");
		});
		try {
			await expect(createSessionManager(parsed, "/current/project", autoResumeSettings)).resolves.toBeUndefined();
			expect(parsed.continue).toBeUndefined();
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("rejects --resume with unknown id instead of falling back to latest persisted session", async () => {
		const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "veyyon-resume-unknown-id-"));
		const sessionDir = path.join(cwd, "sessions");
		const missingId = "019ea530-ffff-7000-8000-000000000000";
		try {
			const latest = SessionManager.create(cwd, sessionDir);
			latest.appendMessage({ role: "user", content: "newer persisted session", timestamp: Date.now() });
			await latest.rewriteEntries();
			const latestSessionId = latest.getSessionId();
			expect(latestSessionId).not.toBe(missingId);

			await expect(
				createSessionManager(buildResumeArgs(missingId, sessionDir), cwd, stubSettings),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session "${missingId}" not found.`,
				hint: expect.stringContaining("veyyon --resume"),
			});
		} finally {
			await fsp.rm(cwd, { recursive: true, force: true });
		}
	});

	it("rejects --continue followed by an unknown session id instead of falling back to latest", async () => {
		const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "veyyon-continue-unknown-id-"));
		const sessionDir = path.join(cwd, "sessions");
		const missingId = "019ea530-ffff-7000-8000-000000000000";
		try {
			const latest = SessionManager.create(cwd, sessionDir);
			latest.appendMessage({ role: "user", content: "latest should not be resumed", timestamp: Date.now() });
			await latest.rewriteEntries();
			expect(latest.getSessionId()).not.toBe(missingId);

			await expect(
				createSessionManager(buildContinueArgs(missingId, sessionDir), cwd, stubSettings),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: `Session "${missingId}" not found.`,
				hint: expect.stringContaining("veyyon --resume"),
			});
		} finally {
			await fsp.rm(cwd, { recursive: true, force: true });
		}
	});

	it("rejects --fork with SessionResolutionError carrying a usage hint", async () => {
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue(undefined);
		try {
			await expect(
				createSessionManager(
					buildForkArgs("019ea530-0000-7000-0000-000000000000"),
					"/current/project",
					stubSettings,
				),
			).rejects.toMatchObject({
				name: "SessionResolutionError",
				message: 'Session "019ea530-0000-7000-0000-000000000000" not found.',
				hint: expect.stringContaining("veyyon --resume"),
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("rejects --fork combined with --no-session as a SessionResolutionError (no hint)", async () => {
		await expect(
			createSessionManager(buildForkArgs("019ea530", true), "/current/project", stubSettings),
		).rejects.toMatchObject({
			name: "SessionResolutionError",
			message: "--fork requires session persistence",
			hint: undefined,
		});
	});

	// Without the guard, `--no-session` won over a resume source and opened an empty session, losing
	// the requested history silently. The argv goes through the launch parser, so every spelling is
	// covered as typed; the resume source is rejected before any session lookup.
	it.each([
		{ argv: ["--resume"], message: "--resume requires session persistence" },
		{ argv: ["--resume", "019ea530"], message: "--resume requires session persistence" },
		{ argv: ["--resume", "/sessions/previous.jsonl"], message: "--resume requires session persistence" },
		{ argv: ["--continue"], message: "--continue requires session persistence" },
		{ argv: ["--continue", "hello there"], message: "--continue requires session persistence" },
		{
			argv: ["--continue", "019ea530-ffff-7000-8000-000000000000"],
			message: "--resume requires session persistence",
		},
	])("rejects $argv combined with --no-session in either order", async ({ argv, message }) => {
		for (const combined of [
			["--no-session", ...argv],
			[...argv, "--no-session"],
		]) {
			const caught = await createSessionManager(parseArgs(combined), "/current/project", stubSettings).catch(
				(error: unknown) => error,
			);
			expect(caught).toBeInstanceOf(SessionResolutionError);
			expect(caught).toMatchObject({ message, hint: undefined });
		}
	});

	it("starts an in-memory session for --no-session without a resume source, even with autoResume on", async () => {
		const manager = await createSessionManager(
			parseArgs(["--no-session", "hello there"]),
			"/current/project",
			autoResumeSettings,
		);
		expect(manager).toBeInstanceOf(SessionManager);
		expect(manager?.getSessionFile()).toBeUndefined();
		expect(manager?.getEntries()).toEqual([]);
	});
});

describe("plugin preload early rejection", () => {
	it("handles rejection before startup awaits it and preserves the failure for that await", async () => {
		const failure = new Error("Plugin discovery failed before startup finished");
		const unhandled: unknown[] = [];
		const recordUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", recordUnhandled);
		const preload = vi.spyOn(pluginDiscovery, "preloadPluginRoots").mockRejectedValue(failure);
		const pending = startPluginPreload(buildResumeArgs("unused"));
		try {
			// Startup can await settings and credentials before it observes the preload result.
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(unhandled).toEqual([]);
			await expect(pending).rejects.toBe(failure);
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(unhandled).toEqual([]);
		} finally {
			await pending.catch(() => {});
			preload.mockRestore();
			process.off("unhandledRejection", recordUnhandled);
		}
	});
});
