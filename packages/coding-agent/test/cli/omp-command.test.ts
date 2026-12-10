import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");

async function runCli(...args: string[]) {
	const { env, cleanup } = hermeticSpawnEnv();
	try {
		const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, code };
	} finally {
		cleanup();
	}
}

test("omp help identifies the separate Google AI Ultra allowance and native terminal", async () => {
	const result = await runCli("omp", "--help");
	expect(result.code).toBe(0);
	expect(result.stdout).toContain("Google AI Ultra");
	expect(result.stdout).toContain("gemini-4-hydrogen");
	expect(result.stdout).toContain("--login");
}, 30_000);

test("omp will not start a headless chat from redirected input", async () => {
	const result = await runCli("omp", "--model", "gemini-4-hydrogen");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("requires an interactive terminal");
}, 30_000);

test("omp refuses an API-key model selector", async () => {
	const result = await runCli("omp", "--model", "google/gemini-4-hydrogen");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("google/gemini-4-hydrogen");
}, 30_000);

test("omp login refuses to take a chat model", async () => {
	const result = await runCli("omp", "--login", "--model", "gemini-4-neon");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("cannot combine --login with --model");
}, 30_000);

test("omp rejects a profile label that resembles a path", async () => {
	const result = await runCli("omp", "--login", "--omp-profile", "../other");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("--omp-profile needs");
}, 30_000);

test("omp rejects a prompt argument instead of starting a turn", async () => {
	const result = await runCli("omp", "send this as a prompt");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("Unexpected argument");
}, 30_000);

test.skipIf(process.platform === "win32")(
	"omp pins the profile root and never borrows a different profile's model",
	async () => {
		const { env, home, cleanup } = hermeticSpawnEnv();
		const bin = path.join(home, ".local", "bin");
		const workspace = path.join(home, "coding-project");
		const receipt = path.join(home, "omp-invocations");
		try {
			await Promise.all([mkdir(bin, { recursive: true }), mkdir(workspace)]);
			// Exercise the real CLI and inherited terminal. The stand-in records only
			// the process boundary; it doesn't sign in or make model requests.
			await writeFile(
				path.join(bin, "omp"),
				`#!/bin/sh
for xdg in "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"; do
  [ -n "$xdg" ] && [ -d "$xdg" ] && [ ! -e "$xdg/omp" ] || exit 92
done
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$2" "$PI_CONFIG_DIR" "$3" "$4" "$PWD" >> "$HOME/omp-invocations"
if [ "$3" = models ]; then
  if [ "$2" = veyyon-ultra-personal ]; then
    printf '%s\\n' '{"models":[{"selector":"google-ai-ultra/gemini-4-neon"}]}'
  else
    printf '%s\\n' '{"models":[]}'
  fi
else
  [ -t 0 ] && [ -t 1 ] || exit 91
  if [ "$3" = --model ]; then
    [ "$5" = --config ] && cp "$6" "$HOME/omp-chat-policy" || exit 93
  fi
fi
`,
				{ mode: 0o700 },
			);
			const scenarios = [
				[["--omp-profile", "personal", "--login"], 0],
				[["--omp-profile", "personal", "--model", "gemini-4-neon"], 0],
				[["--omp-profile", "other", "--model", "gemini-4-neon"], 1],
			] as const;
			for (const [args, exitCode] of scenarios) {
				const proc = Bun.spawn([process.execPath, cliEntry, "omp", ...args], {
					env: { ...env, PI_CONFIG_DIR: ".other-omp" },
					cwd: workspace,
					terminal: { data() {} },
					timeout: 10_000,
				});
				try {
					expect(await proc.exited).toBe(exitCode);
				} finally {
					proc.terminal.close();
				}
			}
			const invocations = (await readFile(receipt, "utf8"))
				.trimEnd()
				.split("\n")
				.map(line => line.split("\t"));
			expect(invocations).toHaveLength(4);
			const [login, catalog, chat, otherCatalog] = invocations;
			expect(login.slice(0, 4)).toEqual(["veyyon-ultra-personal", ".omp", "login", "google-ai-ultra"]);
			expect(login[4]).not.toBe(workspace);
			expect(catalog).toEqual(["veyyon-ultra-personal", ".omp", "models", "google-ai-ultra", workspace]);
			expect(chat).toEqual(["veyyon-ultra-personal", ".omp", "--model", "google-ai-ultra/gemini-4-neon", workspace]);
			expect(otherCatalog).toEqual(["veyyon-ultra-other", ".omp", "models", "google-ai-ultra", workspace]);
			expect(JSON.parse(await readFile(path.join(home, "omp-chat-policy"), "utf8"))).toMatchObject({
				autoResume: false,
				retry: { modelFallback: false, usageAwareFallback: false, waitForUsageReset: false },
			});
		} finally {
			cleanup();
		}
	},
	30_000,
);
