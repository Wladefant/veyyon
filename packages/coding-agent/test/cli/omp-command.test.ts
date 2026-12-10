import { expect, test } from "bun:test";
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
