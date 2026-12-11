import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, stat } from "node:fs/promises";
import * as path from "node:path";
import type { Process } from "@veyyon/natives";
import { processHandle } from "@veyyon/utils/native-process";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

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
		expect(output).toContain("standalone");
		expect(output).toContain("--binary");
	} finally {
		cleanup();
	}
}, 30_000);

// The fake executable uses a POSIX shebang; the signed Windows executable is exercised separately.
const posixIt = it.skipIf(process.platform === "win32");
const wireFixture = path.resolve(import.meta.dirname, "../fixtures/antigravity-stdio.ts");

interface FixtureOptions {
	account?: string;
	model?: string;
	settings?: object;
	profile?: boolean;
	profileSettings?: object;
	signedIn?: boolean;
}

async function fixture(scenario: string, opts: FixtureOptions = {}) {
	const { home, env, cleanup } = hermeticSpawnEnv({
		GEMINI_API_KEY: "not-a-real-api-key",
		GOOGLE_APPLICATION_CREDENTIALS: "not-a-real-credential-file",
		GEMINI_HOME: "/would-redirect-native-profile",
		SSH_CONNECTION: "not-a-real-ssh-connection",
	});
	const binary = path.join(home, "agy");
	const cwd = path.join(home, scenario);
	const settingsPath = path.join(home, ".gemini", "antigravity-cli", "settings.json");
	const settingsText = opts.settings ? JSON.stringify(opts.settings) : undefined;
	try {
		await mkdir(cwd);
		await Bun.write(binary, `#!/bin/sh\nexec "${process.execPath}" "${wireFixture}" "$@"\n`);
		await chmod(binary, 0o700);
		if (settingsText !== undefined) await Bun.write(settingsPath, settingsText);
		const profileFlags: string[] = [];
		if (opts.profile) {
			const accountsDir = path.join(home, "accounts");
			const selected = path.join(accountsDir, "agy-neon-01", "antigravity-acp");
			for (const name of ["agy-neon-01", "agy-neon-02", "agy-neon-03"]) {
				const settings = name === "agy-neon-01" ? opts.profileSettings : undefined;
				await Bun.write(
					path.join(accountsDir, name, "antigravity-acp", "settings.json"),
					JSON.stringify(settings ?? { auth: { type: "oauth-personal" } }),
				);
			}
			const fingerprint = createHash("sha256").update("agy-neon-01@fixture.invalid").digest("hex");
			if (opts.signedIn !== false) await Bun.write(path.join(selected, "antigravity-oauth-token"), "fixture");
			profileFlags.push("--profile-dir", selected, "--account-sha256", fingerprint);
		}
		const settingsMtime = settingsText === undefined ? undefined : (await stat(settingsPath)).mtimeMs;
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"antigravity",
				opts.account ?? (opts.profile ? "profile" : "standalone"),
				'keep "quotes" and $dollars',
				"--binary",
				binary,
				...(opts.model === undefined ? [] : ["--model", opts.model]),
				...profileFlags,
			],
			{ env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		return { proc, trace: Bun.file(path.join(cwd, "trace.txt")), settingsPath, settingsMtime, settingsText, cleanup };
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
			settingsText === undefined ||
			((await Bun.file(settingsPath).text()) === settingsText &&
				(await stat(settingsPath)).mtimeMs === settingsMtime);
		return { code, stdout, stderr, trace: (await trace.exists()) ? await trace.text() : "", settingsUnchanged };
	} finally {
		if (proc.exitCode === null) proc.kill("SIGKILL");
		cleanup();
	}
}

posixIt(
	"forwards the exact text to one native session, streams its reply, and denies permission requests",
	async () => {
		const result = await turn("normal");
		expect(result.code).toBe(0);
		expect(result.stdout).toBe('keep "quotes" and $dollars denied');
		expect(result.stderr).toContain("standalone Google sign-in");
		expect(result.trace.trim().split("\n")).toEqual([
			"spawn",
			"initialize",
			"session/new",
			"session/prompt",
			"response",
			"session/close",
		]);
	},
	30_000,
);

posixIt(
	"switches the current ACP session model before the prompt without writing global preferences",
	async () => {
		const result = await turn("selected-model", {
			model: "gemini-4-hydrogen",
			settings: { useG1Credits: false, model: "Gemini 4 Neon (High)" },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe('gemini-4-hydrogen: keep "quotes" and $dollars denied');
		expect(result.stderr).toContain("Antigravity session model: gemini-4-hydrogen");
		expect(result.trace).toContain("session/set_config_option\nsession/prompt\n");
		expect(result.settingsUnchanged).toBe(true);
	},
	30_000,
);

posixIt(
	"refuses an unavailable model before selection or prompting",
	async () => {
		const result = await turn("normal", { model: "unavailable-model" });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Available model IDs: gemini-4-neon, gemini-4-hydrogen");
		expect(result.trace.trim().split("\n")).toEqual(["spawn", "initialize", "session/new", "session/close"]);
	},
	30_000,
);

posixIt(
	"does not prompt if the agent returns a different model after selection",
	async () => {
		const result = await turn("model-not-applied", { model: "gemini-4-hydrogen" });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("did not confirm the requested model");
		expect(result.trace.trim().split("\n")).toEqual([
			"spawn",
			"initialize",
			"session/new",
			"session/set_config_option",
			"session/close",
		]);
	},
	30_000,
);

posixIt(
	"prompts only the selected account after the agent confirms its identity and model",
	async () => {
		const result = await turn("normal", { profile: true, model: "gemini-4-hydrogen" });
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
	},
	30_000,
);

for (const [scenario, message, prompted] of [
	["profile-unsigned", "Antigravity sign-in required", false],
	["profile-quota", "session/prompt failed (ACP code 429)", true],
	["model-not-applied", "did not confirm the requested model", false],
	["wrong-identity", "did not confirm the pinned account", false],
	["stale-identity", "did not confirm the pinned account", false],
] as const) {
	posixIt(
		`does not switch accounts when the selected profile reports ${scenario}`,
		async () => {
			const result = await turn(scenario, { profile: true, model: "gemini-4-hydrogen" });
			expect(result.code).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain(message);
			expect(result.stderr).not.toContain("@fixture.invalid");
			expect(result.trace.match(/^spawn$/gm)).toEqual(["spawn"]);
			expect(result.trace.match(/^profile:.*$/gm)).toEqual(["profile:agy-neon-01"]);
			expect(result.trace.match(/^session\/prompt$/gm) ?? []).toHaveLength(prompted ? 1 : 0);
		},
		30_000,
	);
}

posixIt(
	"rejects an unsigned profile before agy could fall back to a shared sign-in with the same identity",
	async () => {
		const result = await turn("normal", { profile: true, model: "gemini-4-neon", signedIn: false });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("sign-in required for the selected profile");
		expect(result.trace).toBe("");
	},
	30_000,
);

posixIt(
	"rejects the unpinned route without launching agy",
	async () => {
		const result = await turn("normal", { account: "standalone" });
		expect(result.code).toBe(2);
		expect(result.trace).toBe("");
	},
	30_000,
);

posixIt(
	"checks billing on the selected profile before launching agy",
	async () => {
		const result = await turn("normal", {
			profile: true,
			model: "gemini-4-hydrogen",
			profileSettings: { auth: { type: "oauth-personal" }, useG1Credits: true },
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Turn Use AI Credits off");
		expect(result.trace).toBe("");
	},
	30_000,
);

posixIt(
	"refuses a named T3 account without launching agy or substituting standalone",
	async () => {
		const result = await turn("normal", { account: "t3:account-a" });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("T3 Code account");
		expect(result.trace).toBe("");
	},
	30_000,
);

posixIt(
	"stops an unsigned native session without starting login or sending the prompt",
	async () => {
		const result = await turn("unsigned");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("agy acp --login");
		expect(result.trace.trim().split("\n")).toEqual(["spawn", "initialize", "session/new"]);
	},
	30_000,
);

posixIt(
	"stops on an unsupported version before opening a session",
	async () => {
		const result = await turn("unsupported");
		expect(result.code).toBe(1);
		expect(result.trace.trim().split("\n")).toEqual(["spawn", "initialize"]);
	},
	30_000,
);

posixIt(
	"reports a failed turn without printing raw agent errors or retrying",
	async () => {
		const result = await turn("error");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("session/prompt failed");
		expect(result.stderr).not.toContain("sensitive error payload");
		expect(result.trace.match(/session\/prompt/g)).toHaveLength(1);
	},
	30_000,
);

posixIt(
	"blocks AI credits and paid provider configuration before launching agy",
	async () => {
		for (const settings of [{ useG1Credits: true }, { modelProvider: "gemini" }]) {
			const result = await turn("normal", { settings });
			expect(result.code).toBe(1);
			expect(result.trace).toBe("");
		}
	},
	30_000,
);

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
			expect(helper?.status()).toBe("running");
			proc.kill("SIGINT");
			expect(await proc.exited).toBe(130);
			expect(await helper?.waitForExit({ timeoutMs: 1_000 })).toBe(true);
			expect((await trace.text()).match(/session\/cancel/g)).toHaveLength(1);
		} finally {
			if (proc.exitCode === null) proc.kill("SIGKILL");
			if (helper?.status() === "running") helper.killTree();
			cleanup();
		}
	},
	30_000,
);
