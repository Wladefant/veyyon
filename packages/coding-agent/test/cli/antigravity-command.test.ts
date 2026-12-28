import { expect, it } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveAntigravityProfile, runAntigravityCliTurn } from "@veyyon/coding-agent/cli/antigravity-cli";
import { runAntigravityTask } from "@veyyon/coding-agent/task/antigravity-executor";
import { type Process, ProcessStatus } from "@veyyon/natives";
import { TempDir } from "@veyyon/utils";
import { processHandle } from "@veyyon/utils/native-process";
import { useAntigravityFixture } from "../helpers/antigravity-stdio";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";
import { runModuleCensus } from "../helpers/module-census";

const cliEntry = path.resolve(import.meta.dirname, "../../src/cli.ts");

it("exposes a separate opt-in Antigravity command", async () => {
	const { env, cleanup } = hermeticSpawnEnv();
	try {
		const cli = Bun.spawn([process.execPath, cliEntry, "antigravity", "--help"], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [output, code] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
		expect(code).toBe(0);
		expect(output).toContain("--profile-dir");
		expect(output).toContain("--binary");
	} finally {
		cleanup();
	}
}, 30_000);

// Windows does not send SIGINT to a child through proc.kill().
const posixIt = it.skipIf(process.platform === "win32");
const prepareAntigravityFixture = useAntigravityFixture();

interface FixtureOptions {
	account?: string;
	model?: string;
	settings?: object;
	signedIn?: boolean;
	profileName?: "agy-neon-01" | "agy-neon-02";
}

async function nativeFixture(scenario: string, opts: FixtureOptions = {}) {
	const { home, env, cleanup } = hermeticSpawnEnv({
		GEMINI_API_KEY: "not-a-real-api-key",
		GOOGLE_APPLICATION_CREDENTIALS: "not-a-real-credential-file",
		GEMINI_HOME: "/would-redirect-native-profile",
		SSH_CONNECTION: "not-a-real-ssh-connection",
	});
	const cwd = path.join(home, scenario);
	const profileName = opts.profileName ?? "agy-neon-01";
	const selected = path.join(home, "accounts", profileName, "antigravity-acp");
	const settingsPath = path.join(selected, "settings.json");
	const settingsText = JSON.stringify({ auth: { type: "oauth-personal" }, useG1Credits: false, ...opts.settings });
	try {
		await mkdir(cwd);
		const binary = await prepareAntigravityFixture(home);
		await Bun.write(settingsPath, settingsText);
		const fingerprint = createHash("sha256").update("agy-neon-01@fixture.invalid").digest("hex");
		if (opts.signedIn !== false) await Bun.write(path.join(selected, "antigravity-oauth-token"), "fixture");
		const settingsMtime = (await stat(settingsPath)).mtimeMs;
		return {
			binary,
			cwd,
			env,
			profile: { directory: selected, accountSha256: fingerprint },
			trace: Bun.file(path.join(cwd, "trace.txt")),
			settingsPath,
			settingsMtime,
			settingsText,
			cleanup,
		};
	} catch (error) {
		cleanup();
		throw error;
	}
}

async function fixture(scenario: string, opts: FixtureOptions = {}) {
	const prepared = await nativeFixture(scenario, opts);
	const { binary, cwd, env, profile, cleanup } = prepared;
	try {
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"antigravity",
				opts.account ?? "profile",
				'keep "quotes" and $dollars',
				"--binary",
				binary,
				"--model",
				opts.model ?? "gemini-4-neon",
				"--profile-dir",
				profile.directory,
				"--account-sha256",
				profile.accountSha256,
			],
			{ env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		return { ...prepared, proc };
	} catch (error) {
		cleanup();
		throw error;
	}
}

async function turn(scenario: string, opts?: FixtureOptions) {
	const { proc, trace, settingsPath, settingsMtime, settingsText, cleanup } = await fixture(scenario, opts);
	try {
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		const settingsUnchanged =
			(await Bun.file(settingsPath).text()) === settingsText && (await stat(settingsPath)).mtimeMs === settingsMtime;
		return { code, stdout, stderr, trace: (await trace.exists()) ? await trace.text() : "", settingsUnchanged };
	} finally {
		if (proc.exitCode === null) proc.kill("SIGKILL");
		cleanup();
	}
}

it("forwards the exact text to one native session, streams its reply, and denies permission requests", async () => {
	const result = await turn("normal");
	expect(result.code).toBe(0);
	expect(result.stdout).toBe('keep "quotes" and $dollars denied');
	expect(result.stderr).toContain("pinned profile Google sign-in");
	expect(result.trace.trim().split("\n")).toEqual([
		"spawn",
		"profile:agy-neon-01",
		"initialize",
		"session/new",
		"session/prompt",
		"response",
		"session/close",
	]);
}, 30_000);

// Replay an end_turn with no usable reply and the neighboring cases that must not
// become success. The wire peer cannot establish why a live provider sent no text.
for (const [scenario, counts, model] of [
	["empty", [0, 0, 0, 0, 0]],
	["blank", [2, 0, 0, 0, 0]],
	["split-controls", [2, 0, 0, 0, 0]],
	["split-designator", [2, 0, 0, 0, 0]],
	["split-c1-controls", [2, 0, 0, 0, 0]],
	["long-split-control-string", [4, 0, 0, 0, 0]],
	["bell-inside-control-strings", [28, 0, 0, 0, 0]],
	["non-text", [0, 2, 0, 1, 0]],
	["out-of-phase", [0, 0, 1, 0, 0], "gemini-4-hydrogen"],
	["denied-only", [0, 0, 0, 1, 1]],
] as const) {
	it(`fails a native CLI turn without usable text (${scenario})`, async () => {
		const result = await turn(scenario, { model });
		expect(result.code).toBe(1);
		expect(result.stdout.trim()).toBe("");
		expect(result.stderr).toContain("session/prompt");
		expect(result.stderr).toContain("stop=end_turn");
		const [text, nonText, outOfPhase, otherSession, denied] = counts;
		expect(result.stderr).toContain(`text chunks=${text};`);
		expect(result.stderr).toContain(`non-text updates=${nonText};`);
		if (scenario === "out-of-phase") expect(result.stderr).toMatch(/out-of-phase updates=[12];/);
		else expect(result.stderr).toContain(`out-of-phase updates=${outOfPhase};`);
		expect(result.stderr).toContain(`other-session updates=${otherSession};`);
		expect(result.stderr).toContain(`denied permissions=${denied})`);
		expect(result.stderr).not.toContain("private");
		expect(result.stderr).not.toContain("turn completed");
		expect(result.trace.match(/^session\/prompt$/gm)).toHaveLength(1);
	}, 30_000);
}

it("preserves native reply text after a stray escape and a split string terminator", async () => {
	const result = await turn("reply-after-controls");
	expect(result.code).toBe(0);
	expect(result.stdout).toBe("\nActual answer");
}, 30_000);

it("keeps a native refusal failed even when it includes assistant text", async () => {
	const result = await turn("refusal");
	expect(result.code).toBe(1);
	expect(result.stdout).toBe("Cannot perform this task.");
	expect(result.stderr).toContain("refusal");
	expect(result.stderr).not.toContain("private terminal metadata");
}, 30_000);

it("keeps an unknown native stop value private and fails the turn", async () => {
	const result = await turn("unknown-stop");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("session/prompt failed");
	expect(result.stderr).not.toContain("private stop metadata");
}, 30_000);

for (const [scenario, stdout] of [
	["invalid-json"],
	["invalid-utf8"],
	["invalid-update"],
	["unknown-response"],
	["response-both-outcomes", "Partial reply"],
	["response-no-outcome"],
	["response-error-null"],
	["response-error-fractional-code"],
	["response-error-nonstring-message"],
] as const) {
	it(`rejects a malformed native prompt stream without logging its contents (${scenario})`, async () => {
		const result = await turn(scenario);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe(stdout ?? "");
		expect(result.stderr).toContain("session/prompt failed (invalid ACP frame)");
		expect(result.stderr).not.toContain("private");
		expect(result.trace.match(/^session\/prompt$/gm)).toHaveLength(1);
	}, 30_000);
}

for (const [scenario, output, outcome] of [
	["empty", "", "failed"],
	["adjacent-text", "Normal reply \uD83D\uDE80", "completed"],
] as const) {
	it(`reports the native task result when a stop frame follows ${scenario}`, async () => {
		const { binary, cwd, profile, cleanup } = await nativeFixture(scenario);
		try {
			const result = await runAntigravityTask({
				binary,
				profile,
				cwd,
				agent: { name: "test-agent", source: "user", systemPrompt: "Use the fixture." },
				model: "gemini-4-neon",
				assignment: "Return a short reply.",
				artifactsDir: cwd,
				id: "Probe",
				index: 0,
				maxRuntimeMs: 5_000,
			});
			expect(result.terminalOutcome).toBe(outcome);
			expect(result.exitCode).toBe(outcome === "failed" ? 1 : 0);
			expect(result.output).toBe(output);
			if (outcome === "failed") {
				expect(result.error).toContain("stop=end_turn");
				expect(result.error).not.toContain("private terminal metadata");
			} else {
				expect(result.error).toBeUndefined();
			}
		} finally {
			cleanup();
		}
	}, 30_000);
}

it("switches the current ACP session model before the prompt without writing global preferences", async () => {
	const result = await turn("selected-model", {
		model: "gemini-4-hydrogen",
		settings: { useG1Credits: false, model: "Gemini 4 Neon (High)" },
	});
	expect(result.code).toBe(0);
	expect(result.stdout).toBe('gemini-4-hydrogen: keep "quotes" and $dollars denied');
	expect(result.stderr).toContain("Antigravity session model: gemini-4-hydrogen");
	expect(result.trace).toContain("session/set_config_option\nsession/prompt\n");
	expect(result.settingsUnchanged).toBe(true);
}, 30_000);

it("refuses an unavailable model before selection or prompting", async () => {
	const result = await turn("normal", { model: "unavailable-model" });
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("Available model IDs: gemini-4-neon, gemini-4-hydrogen");
	expect(result.trace.trim().split("\n")).toEqual([
		"spawn",
		"profile:agy-neon-01",
		"initialize",
		"session/new",
		"session/close",
	]);
}, 30_000);

it("does not prompt if the agent returns a different model after selection", async () => {
	const result = await turn("model-not-applied", { model: "gemini-4-hydrogen" });
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("did not confirm the requested model");
	expect(result.trace.trim().split("\n")).toEqual([
		"spawn",
		"profile:agy-neon-01",
		"initialize",
		"session/new",
		"session/set_config_option",
		"session/close",
	]);
}, 30_000);

it("prompts only the selected account after the agent confirms its identity and model", async () => {
	const result = await turn("normal", { model: "gemini-4-hydrogen" });
	expect(result.code).toBe(0);
	expect(result.stdout).toBe('keep "quotes" and $dollars denied');
	expect(result.trace.trim().split("\n")).toEqual([
		"spawn",
		"profile:agy-neon-01",
		"initialize",
		"session/new",
		"session/set_config_option",
		"session/prompt",
		"response",
		"session/close",
	]);
	expect(result.stderr).toContain("Antigravity session model: gemini-4-hydrogen");
	expect(result.stderr).not.toContain("@fixture.invalid");
}, 30_000);

for (const [scenario, message, prompted] of [
	["profile-unsigned", "Antigravity sign-in required", false],
	["profile-quota", "session/prompt failed (ACP code 429)", true],
	["model-not-applied", "did not confirm the requested model", false],
	["wrong-identity", "did not confirm the pinned account", false],
	["stale-identity", "did not confirm the pinned account", false],
] as const) {
	it(`does not switch accounts when the selected profile reports ${scenario}`, async () => {
		const result = await turn(scenario, { model: "gemini-4-hydrogen" });
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain(message);
		expect(result.stderr).not.toContain("@fixture.invalid");
		expect(result.trace.match(/^spawn$/gm)).toEqual(["spawn"]);
		expect(result.trace.match(/^profile:.*$/gm)).toEqual(["profile:agy-neon-01"]);
		expect(result.trace.match(/^session\/prompt$/gm) ?? []).toHaveLength(prompted ? 1 : 0);
	}, 30_000);
}

it("rejects an unsigned profile before agy could fall back to a shared sign-in with the same identity", async () => {
	const result = await turn("normal", { signedIn: false });
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("sign-in required for the selected profile");
	expect(result.trace).toBe("");
}, 30_000);

it("rejects the unpinned route without launching agy", async () => {
	const result = await turn("normal", { account: "standalone" });
	expect(result.code).toBe(2);
	expect(result.trace).toBe("");
}, 30_000);

for (const profileName of ["agy-neon-01", "agy-neon-02"] as const) {
	it(`refuses a receipt from the other profile with the same address when selecting ${profileName}`, async () => {
		const result = await turn("wrong-profile-same-address", { profileName });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("did not confirm the pinned account");
		expect(result.trace).toContain(`profile:${profileName}\n`);
		expect(result.trace).not.toContain("session/prompt");
	}, 30_000);
}

it("checks billing on the selected profile before launching agy", async () => {
	const result = await turn("normal", {
		settings: { useG1Credits: true },
	});
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("Turn Use AI Credits off");
	expect(result.trace).toBe("");
}, 30_000);

it("refuses a named T3 account without launching agy or substituting standalone", async () => {
	const result = await turn("normal", { account: "t3:account-a" });
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("T3 Code account");
	expect(result.trace).toBe("");
}, 30_000);

it("stops an unsigned native session without starting login or sending the prompt", async () => {
	const result = await turn("unsigned");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("sign-in required for the selected profile");
	expect(result.trace.trim().split("\n")).toEqual(["spawn", "profile:agy-neon-01", "initialize", "session/new"]);
}, 30_000);

it("stops on an unsupported version before opening a session", async () => {
	const result = await turn("unsupported");
	expect(result.code).toBe(1);
	expect(result.trace.trim().split("\n")).toEqual(["spawn", "profile:agy-neon-01", "initialize"]);
}, 30_000);

it("reports a failed turn without printing raw agent errors or retrying", async () => {
	const result = await turn("error");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("session/prompt failed");
	expect(result.stderr).not.toContain("sensitive error payload");
	expect(result.trace.match(/session\/prompt/g)).toHaveLength(1);
}, 30_000);

it("blocks AI credits and paid provider configuration before launching agy", async () => {
	for (const settings of [
		{ useG1Credits: true },
		{ useG1Credits: undefined },
		{ useG1Credits: "false" },
		{ modelProvider: "gemini" },
	]) {
		const result = await turn("normal", { settings });
		expect(result.code).toBe(1);
		expect(result.trace).toBe("");
	}
}, 30_000);

posixIt(
	"cancels the existing ACP turn on Ctrl+C and returns the interrupted exit status",
	async () => {
		const { proc, trace, cleanup } = await fixture("cancel");
		try {
			const reader = proc.stdout.getReader();
			const { value } = await reader.read();
			expect(new TextDecoder().decode(value)).toContain("ready to cancel");
			proc.kill("SIGINT");
			expect(await proc.exited).toBe(130);
			expect((await trace.text()).match(/session\/cancel/g)).toHaveLength(1);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
			cleanup();
		}
	},
	30_000,
);

posixIt(
	"ends an owned helper when agy does not acknowledge cancellation",
	async () => {
		const { proc, trace, cleanup } = await fixture("cancel-forced");
		let helper: Process | null = null;
		try {
			const { value } = await proc.stdout.getReader().read();
			expect(new TextDecoder().decode(value)).toContain("ready to cancel");
			const pid = Number((await trace.text()).match(/^helper:(\d+)$/m)?.[1]);
			expect(pid).toBeGreaterThan(0);
			helper = processHandle(pid);
			expect(helper?.status()).toBe(ProcessStatus.Running);
			proc.kill("SIGINT");
			expect(await proc.exited).toBe(130);
			expect(await helper?.waitForExit({ timeoutMs: 1_000 })).toBe(true);
			expect((await trace.text()).match(/session\/cancel/g)).toHaveLength(1);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
			if (helper?.status() === ProcessStatus.Running) helper.killTree();
			cleanup();
		}
	},
	30_000,
);

it("rejects a malformed fingerprint before reading the native profile or starting a child", async () => {
	const statuses: string[] = [];
	const code = await runAntigravityCliTurn({
		binary: "unreachable",
		cwd: import.meta.dirname,
		profile: { directory: import.meta.dirname, accountSha256: "invalid" },
		model: "gemini-4-neon",
		prompt: "Do not send",
		signal: new AbortController().signal,
		text: () => {
			throw new Error("Unexpected native reply");
		},
		status: status => statuses.push(status),
	});
	expect(code).toBe(1);
	expect(statuses).toHaveLength(1);
	expect(statuses[0]).toContain("account fingerprint");
});

it("keeps @agentclientprotocol/sdk and zod unevaluated on module import and pre-spawn refusal", async () => {
	const antigravityCli = path.resolve(import.meta.dirname, "../../src/cli/antigravity-cli.ts");
	const antigravityExecutor = path.resolve(import.meta.dirname, "../../src/task/antigravity-executor.ts");
	using scratch = TempDir.createSync("@antigravity-lazy-acp-");
	interface AntigravityCensus {
		readonly atRest: string[];
		readonly afterPreflight: string[];
		readonly afterDirectLoad: string[];
		readonly validBinary: boolean;
		readonly refusalCode: number;
	}
	const census = await runModuleCensus<AntigravityCensus>(
		scratch.path(),
		`import { createRequire } from "node:module";
import { isAntigravityExecutablePath, runAntigravityCliTurn } from ${JSON.stringify(antigravityCli)};
import ${JSON.stringify(antigravityExecutor)};
const ACP_OR_ZOD = /[\\\\/]node_modules[\\\\/](?:@agentclientprotocol[\\\\/]sdk|zod)[\\\\/]/;
const matched = () => Object.keys(require.cache).filter(file => ACP_OR_ZOD.test(file));
const atRest = matched();
const validBinary = isAntigravityExecutablePath(process.platform === "win32" ? "C:\\\\bin\\\\agy.exe" : "/usr/local/bin/agy");
const refusalCode = await runAntigravityCliTurn({
	binary: "unreachable",
	cwd: ${JSON.stringify(scratch.path())},
	profile: { directory: ${JSON.stringify(scratch.path())}, accountSha256: "invalid" },
	model: "gemini-4-neon",
	prompt: "Do not send",
	signal: new AbortController().signal,
	text: () => {},
	status: () => {},
});
const afterPreflight = matched();
createRequire(${JSON.stringify(antigravityCli)})("@agentclientprotocol/sdk");
const afterDirectLoad = matched();
report({ atRest, afterPreflight, afterDirectLoad, validBinary, refusalCode });`,
	);
	expect(census.validBinary).toBe(true);
	expect(census.refusalCode).toBe(1);
	expect(census.atRest).toEqual([]);
	expect(census.afterPreflight).toEqual([]);
	expect(census.afterDirectLoad.some(file => /[\\/]@agentclientprotocol[\\/]sdk[\\/]/.test(file))).toBe(true);
	expect(census.afterDirectLoad.some(file => /[\\/]zod[\\/]/.test(file))).toBe(true);
}, 30_000);

async function readTraceIfPresent(dir: string): Promise<string | null> {
	try {
		return await readFile(path.join(dir, "trace.txt"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await stat(target);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

it("rejects duplicate agent.antigravityProfiles sharing a canonical directory or normalized accountSha256", async () => {
	using scratch = TempDir.createSync("antigravity-profile-dedup-");
	const dirA = scratch.join("profiles", "agy-a", "antigravity-acp");
	const dirB = scratch.join("profiles", "agy-b", "antigravity-acp");
	const linkToA = scratch.join("profiles", "agy-a-link");
	const relativeSegmentsToA = `${dirA}${path.sep}..${path.sep}antigravity-acp`;
	expect(relativeSegmentsToA).toContain(`${path.sep}..${path.sep}`);
	const relativePathToA = path.relative(scratch.path(), dirA);
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	await symlink(dirA, linkToA, process.platform === "win32" ? "junction" : "dir");

	const shaA = createHash("sha256").update("agy-a@fixture.invalid").digest("hex");
	const shaB = createHash("sha256").update("agy-b@fixture.invalid").digest("hex");

	const distinct = await resolveAntigravityProfile(
		{
			"role-a": { directory: dirA, accountSha256: shaA },
			"role-b": { directory: dirB, accountSha256: shaB },
		},
		"role-a",
		scratch.path(),
	);
	expect(distinct).toEqual({ ok: true, profile: { directory: dirA, accountSha256: shaA } });

	for (const [label, aliasDir] of [
		["exact", dirA],
		["symlink", linkToA],
		["relative-segments", relativeSegmentsToA],
		["relative-path", relativePathToA],
	] as const) {
		const duplicateDir = await resolveAntigravityProfile(
			{
				"role-a": { directory: dirA, accountSha256: shaA },
				"role-b": { directory: aliasDir, accountSha256: shaB },
			},
			"role-a",
			scratch.path(),
		);
		expect(duplicateDir.ok, label).toBe(false);
		if (!duplicateDir.ok) {
			expect(duplicateDir.error).toContain("Duplicate Antigravity profile directory");
			expect(duplicateDir.error).toContain('"role-a"');
			expect(duplicateDir.error).toContain('"role-b"');
			expect(duplicateDir.error).not.toContain(shaA);
			expect(duplicateDir.error).not.toContain(shaB);
			expect(duplicateDir.error).not.toContain("@fixture.invalid");
		}
	}

	for (const [label, aliasSha] of [
		["exact", shaA],
		["uppercase-padded", `  ${shaA.toUpperCase()}  `],
	] as const) {
		const duplicateAccount = await resolveAntigravityProfile(
			{
				"role-a": { directory: dirA, accountSha256: shaA },
				"role-b": { directory: dirB, accountSha256: aliasSha },
			},
			"role-a",
			scratch.path(),
		);
		expect(duplicateAccount.ok, label).toBe(false);
		if (!duplicateAccount.ok) {
			expect(duplicateAccount.error).toContain("Duplicate Antigravity accountSha256");
			expect(duplicateAccount.error).toContain('"role-a"');
			expect(duplicateAccount.error).toContain('"role-b"');
			expect(duplicateAccount.error).not.toContain(shaA);
			expect(duplicateAccount.error).not.toContain(shaA.toUpperCase());
			expect(duplicateAccount.error).not.toContain("@fixture.invalid");
		}
	}
});

it("fails closed on malformed, nonexistent, or file-backed sibling agent.antigravityProfiles entries and redacts sensitive role keys", async () => {
	using scratch = TempDir.createSync("antigravity-profile-validation-");
	const dirA = scratch.join("profiles", "agy-a", "antigravity-acp");
	const dirB = scratch.join("profiles", "agy-b", "antigravity-acp");
	const missingDir = scratch.join("profiles", "missing", "antigravity-acp");
	const regularFile = scratch.join("profiles", "not-a-dir");
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	await writeFile(regularFile, "regular-file");

	const shaA = createHash("sha256").update("agy-a@fixture.invalid").digest("hex");
	const shaB = createHash("sha256").update("agy-b@fixture.invalid").digest("hex");

	const malformedSiblings: Array<[string, unknown]> = [
		["null", null],
		["number", 42],
		["blank-string", ""],
		["array", []],
		["empty-object", {}],
		["blank-directory", { directory: "   ", accountSha256: shaB }],
		["numeric-directory", { directory: 123, accountSha256: shaB }],
		["missing-account", { directory: dirB }],
		["blank-account", { directory: dirB, accountSha256: "   " }],
		["numeric-account", { directory: dirB, accountSha256: 999 }],
		["invalid-account", { directory: dirB, accountSha256: "not-a-sha" }],
		["nonexistent-directory", { directory: missingDir, accountSha256: shaB }],
		["regular-file-directory", { directory: regularFile, accountSha256: shaB }],
		["beneath-regular-file", { directory: path.join(regularFile, "antigravity-acp"), accountSha256: shaB }],
		["relative-non-duplicate", { directory: path.relative(scratch.path(), dirB), accountSha256: shaB }],
	];

	for (const [label, sibling] of malformedSiblings) {
		const resolved = await resolveAntigravityProfile(
			{
				"role-a": { directory: dirA, accountSha256: shaA },
				"role-b": sibling,
			},
			"role-a",
			scratch.path(),
		);
		expect(resolved.ok, label).toBe(false);
		if (!resolved.ok) {
			expect(resolved.error, label).not.toContain(shaA);
			expect(resolved.error, label).not.toContain(shaB);
		}
	}

	const emailDuplicateDir = await resolveAntigravityProfile(
		{
			"role-a": { directory: dirA, accountSha256: shaA },
			"alice@example.com": { directory: dirA, accountSha256: shaB },
		},
		"role-a",
		scratch.path(),
	);
	expect(emailDuplicateDir.ok).toBe(false);
	if (!emailDuplicateDir.ok) {
		expect(emailDuplicateDir.error).toContain("Duplicate Antigravity profile directory");
		expect(emailDuplicateDir.error).toContain('"<redacted-role>"');
		expect(emailDuplicateDir.error).not.toContain("alice@example.com");
		expect(emailDuplicateDir.error).not.toContain("@example.com");
	}

	const emailDuplicateAccount = await resolveAntigravityProfile(
		{
			"role-a": { directory: dirA, accountSha256: shaA },
			"bob@example.com": { directory: dirB, accountSha256: shaA },
		},
		"role-a",
		scratch.path(),
	);
	expect(emailDuplicateAccount.ok).toBe(false);
	if (!emailDuplicateAccount.ok) {
		expect(emailDuplicateAccount.error).toContain("Duplicate Antigravity accountSha256");
		expect(emailDuplicateAccount.error).toContain('"<redacted-role>"');
		expect(emailDuplicateAccount.error).not.toContain("bob@example.com");
		expect(emailDuplicateAccount.error).not.toContain("@example.com");
	}

	for (const sensitiveRole of [
		"C:\\Users\\secret\\profile",
		"/home/secret/profile",
		shaB,
		"deadbeef01234567",
		"role-with-a-very-long-opaque-token-identifier",
	]) {
		const pathRoleResult = await resolveAntigravityProfile(
			{
				"role-a": { directory: dirA, accountSha256: shaA },
				[sensitiveRole]: { directory: missingDir, accountSha256: shaB },
			},
			"role-a",
			scratch.path(),
		);
		expect(pathRoleResult.ok).toBe(false);
		if (!pathRoleResult.ok) {
			expect(pathRoleResult.error).toContain('"<redacted-role>"');
			expect(pathRoleResult.error).not.toContain("secret");
			expect(pathRoleResult.error).not.toContain(sensitiveRole);
		}
	}

	const shaRoleDuplicateDir = await resolveAntigravityProfile(
		{
			"role-a": { directory: dirA, accountSha256: shaA },
			[shaB]: { directory: dirA, accountSha256: shaB },
		},
		"role-a",
		scratch.path(),
	);
	expect(shaRoleDuplicateDir.ok).toBe(false);
	if (!shaRoleDuplicateDir.ok) {
		expect(shaRoleDuplicateDir.error).toContain("Duplicate Antigravity profile directory");
		expect(shaRoleDuplicateDir.error).toContain('"<redacted-role>"');
		expect(shaRoleDuplicateDir.error).not.toContain(shaB);
	}
});

it("fails closed when a concurrent turn targets the same Antigravity profile and unlocks on exit", async () => {
	const prepared = await nativeFixture("cancel");
	const { binary, cwd: cancelCwd, profile, cleanup } = prepared;
	const normalCwd = path.join(path.dirname(cancelCwd), "normal");
	const secondProfileDir = path.join(path.dirname(path.dirname(profile.directory)), "agy-neon-02", "antigravity-acp");
	try {
		await mkdir(normalCwd, { recursive: true });
		await mkdir(secondProfileDir, { recursive: true });
		await writeFile(
			path.join(secondProfileDir, "settings.json"),
			JSON.stringify({ auth: { type: "oauth-personal" }, useG1Credits: false }),
		);
		await writeFile(path.join(secondProfileDir, "antigravity-oauth-token"), "fixture");

		const ready = Promise.withResolvers<void>();
		const firstAbort = new AbortController();
		const firstStatuses: string[] = [];
		const firstTurn = runAntigravityCliTurn({
			binary,
			cwd: cancelCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Hold the profile lock",
			signal: firstAbort.signal,
			text: chunk => {
				if (chunk.includes("ready to cancel")) ready.resolve();
			},
			status: message => firstStatuses.push(message),
		});

		await ready.promise;

		// Same profile while Turn 1 is active: fail closed without spawning agy.
		const blockedStatuses: string[] = [];
		const blockedText: string[] = [];
		const blockedCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Must not overlap",
			signal: new AbortController().signal,
			text: chunk => blockedText.push(chunk),
			status: message => blockedStatuses.push(message),
		});
		expect(blockedCode).toBe(1);
		expect(blockedText).toEqual([]);
		expect(blockedStatuses.join("\n")).toContain("already in use by another active turn");
		expect(await readTraceIfPresent(normalCwd)).toBeNull();

		// A distinct profile directory is not blocked by Turn 1's lock.
		const otherCwd = path.join(path.dirname(cancelCwd), "other-profile");
		await mkdir(otherCwd, { recursive: true });
		const otherText: string[] = [];
		const otherCode = await runAntigravityCliTurn({
			binary,
			cwd: otherCwd,
			profile: { directory: secondProfileDir, accountSha256: profile.accountSha256 },
			model: "gemini-4-neon",
			prompt: "Distinct profile succeeds",
			signal: new AbortController().signal,
			text: chunk => otherText.push(chunk),
			status: () => {},
		});
		expect(otherCode).toBe(0);
		expect(otherText.join("")).toBe("Distinct profile succeeds denied");

		// Abort Turn 1 so it exits cleanly and releases the profile lock.
		firstAbort.abort();
		expect(await firstTurn).toBe(130);

		// Once Turn 1 releases the lock, a subsequent turn on the same profile succeeds.
		const afterText: string[] = [];
		const afterCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "After lock release",
			signal: new AbortController().signal,
			text: chunk => afterText.push(chunk),
			status: () => {},
		});
		expect(afterCode).toBe(0);
		expect(afterText.join("")).toBe("After lock release denied");
		expect(await readTraceIfPresent(normalCwd)).toContain("session/prompt");

		// A failing turn also releases the profile lock cleanly.
		const errorCwd = path.join(path.dirname(cancelCwd), "error");
		await mkdir(errorCwd, { recursive: true });
		const errorCode = await runAntigravityCliTurn({
			binary,
			cwd: errorCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Fail turn",
			signal: new AbortController().signal,
			text: () => {},
			status: () => {},
		});
		expect(errorCode).toBe(1);

		const recoveredText: string[] = [];
		const recoveredCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "After error release",
			signal: new AbortController().signal,
			text: chunk => recoveredText.push(chunk),
			status: () => {},
		});
		expect(recoveredCode).toBe(0);
		expect(recoveredText.join("")).toBe("After error release denied");
	} finally {
		cleanup();
	}
}, 30_000);

it("quarantines the profile lock when subprocess termination is unconfirmed and releases it once the child exits", async () => {
	const prepared = await nativeFixture("cancel-stuck");
	const { binary, cwd: stuckCwd, profile, cleanup } = prepared;
	const normalCwd = path.join(path.dirname(stuckCwd), "normal");
	const lockDir = path.join(profile.directory, ".veyyon-antigravity-turn.lock");
	let stuckChild: ChildProcess | undefined;
	try {
		await mkdir(normalCwd, { recursive: true });
		const ready = Promise.withResolvers<void>();
		const firstAbort = new AbortController();
		const firstStatuses: string[] = [];
		const firstTurn = runAntigravityCliTurn({
			binary,
			cwd: stuckCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Hold lock past unconfirmed kill",
			signal: firstAbort.signal,
			text: chunk => {
				if (chunk.includes("ready to cancel")) ready.resolve();
			},
			status: message => firstStatuses.push(message),
			hooks: {
				exitConfirmTimeoutMs: 100,
				terminateChild: child => {
					stuckChild = child;
				},
			},
		});

		await ready.promise;
		firstAbort.abort();
		expect(await firstTurn).toBe(130);
		expect(firstStatuses.join("\n")).toContain("Could not confirm the Antigravity subprocess exited.");
		expect(stuckChild).toBeDefined();
		expect(stuckChild!.exitCode).toBeNull();
		expect(stuckChild!.signalCode).toBeNull();
		expect(await pathExists(lockDir)).toBe(true);

		// A second turn must stay blocked while the quarantined subprocess is still alive.
		const blockedStatuses: string[] = [];
		const blockedText: string[] = [];
		const blockedCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Must stay blocked during quarantine",
			signal: new AbortController().signal,
			text: chunk => blockedText.push(chunk),
			status: message => blockedStatuses.push(message),
		});
		expect(blockedCode).toBe(1);
		expect(blockedText).toEqual([]);
		expect(blockedStatuses.join("\n")).toContain("already in use by another active turn");
		expect(await readTraceIfPresent(normalCwd)).toBeNull();

		// Once the quarantined subprocess actually exits, the lock releases cleanly.
		const exited = Promise.withResolvers<void>();
		stuckChild!.once("exit", () => exited.resolve());
		stuckChild!.kill("SIGKILL");
		await exited.promise;

		const releaseDeadline = Date.now() + 5_000;
		while ((await pathExists(lockDir)) && Date.now() < releaseDeadline) {
			await sleep(25);
		}
		expect(await pathExists(lockDir)).toBe(false);

		const afterText: string[] = [];
		const afterCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "After quarantine exit",
			signal: new AbortController().signal,
			text: chunk => afterText.push(chunk),
			status: () => {},
		});
		expect(afterCode).toBe(0);
		expect(afterText.join("")).toBe("After quarantine exit denied");
		expect(await readTraceIfPresent(normalCwd)).toContain("session/prompt");
	} finally {
		if (stuckChild && stuckChild.exitCode === null && stuckChild.signalCode === null) {
			stuckChild.kill("SIGKILL");
		}
		cleanup();
	}
}, 30_000);

it("keeps the profile lock quarantined when killTree fails even after the root child exits", async () => {
	const prepared = await nativeFixture("cancel-stuck");
	const { binary, cwd: stuckCwd, profile, cleanup } = prepared;
	const normalCwd = path.join(path.dirname(stuckCwd), "normal");
	const lockDir = path.join(profile.directory, ".veyyon-antigravity-turn.lock");
	try {
		await mkdir(normalCwd, { recursive: true });
		const ready = Promise.withResolvers<void>();
		const firstAbort = new AbortController();
		const firstStatuses: string[] = [];
		const firstTurn = runAntigravityCliTurn({
			binary,
			cwd: stuckCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Trigger killTree failure with root exit",
			signal: firstAbort.signal,
			text: chunk => {
				if (chunk.includes("ready to cancel")) ready.resolve();
			},
			status: message => firstStatuses.push(message),
			hooks: {
				exitConfirmTimeoutMs: 1_000,
				killTree: () => {
					throw new Error("simulated killTree failure");
				},
			},
		});

		await ready.promise;
		firstAbort.abort();
		expect(await firstTurn).toBe(130);
		expect(firstStatuses.join("\n")).toContain("Could not confirm Antigravity helper cleanup.");
		expect(firstStatuses.join("\n")).not.toContain("Could not confirm the Antigravity subprocess exited.");
		expect(await pathExists(lockDir)).toBe(true);

		// Even though the root child exited, helper termination was unconfirmed so the lock stays quarantined.
		const blockedStatuses: string[] = [];
		const blockedText: string[] = [];
		const blockedCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "Must stay blocked after failed killTree",
			signal: new AbortController().signal,
			text: chunk => blockedText.push(chunk),
			status: message => blockedStatuses.push(message),
		});
		expect(blockedCode).toBe(1);
		expect(blockedText).toEqual([]);
		expect(blockedStatuses.join("\n")).toContain("already in use by another active turn");
		expect(await pathExists(lockDir)).toBe(true);
		expect(await readTraceIfPresent(normalCwd)).toBeNull();
	} finally {
		cleanup();
	}
}, 30_000);

it("releases the profile lock cleanly after an explicit timeout cleanup", async () => {
	// Use `cancel` so the fixture acknowledges session/cancel and exits cleanly without
	// spawning an unconfirmed helper tree (which stays quarantined if native killTree is unavailable).
	const prepared = await nativeFixture("cancel");
	const { binary, cwd: timeoutCwd, profile, cleanup } = prepared;
	const normalCwd = path.join(path.dirname(timeoutCwd), "normal");
	try {
		await mkdir(normalCwd, { recursive: true });
		const timedOut = await runAntigravityTask({
			binary,
			profile,
			cwd: timeoutCwd,
			agent: { name: "test-agent", source: "user", systemPrompt: "Use the fixture." },
			model: "gemini-4-neon",
			assignment: "Wait until timeout",
			artifactsDir: timeoutCwd,
			id: "TimeoutLockRelease",
			index: 0,
			maxRuntimeMs: 1_200,
		});
		expect(timedOut.aborted).toBe(true);
		expect(timedOut.exitCode).toBe(130);
		expect(timedOut.terminalOutcome).toBe("cancelled");
		expect(timedOut.abortReason).toBe("Antigravity task timed out.");

		const afterText: string[] = [];
		const afterCode = await runAntigravityCliTurn({
			binary,
			cwd: normalCwd,
			profile,
			model: "gemini-4-neon",
			prompt: "After timeout release",
			signal: new AbortController().signal,
			text: chunk => afterText.push(chunk),
			status: () => {},
		});
		expect(afterCode).toBe(0);
		expect(afterText.join("")).toBe("After timeout release denied");
		expect(await readTraceIfPresent(normalCwd)).toContain("session/prompt");
	} finally {
		cleanup();
	}
}, 30_000);
