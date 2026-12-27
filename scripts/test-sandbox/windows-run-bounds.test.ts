import { describe, expect, it } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const limits = {
	UV_THREADPOOL_SIZE: "2",
	GOMAXPROCS: "2",
	GOMEMLIMIT: "1500MiB",
	NODE_OPTIONS: "--max-old-space-size=1536",
};

describe.skipIf(process.platform !== "win32")("Windows sandbox resource bounds", () => {
	// A guest cannot launch another AppContainer. Exercise its environment directly
	// when the registered suite runs inside the normal Windows sandbox.
	if (process.env.VEYYON_TEST_SANDBOX) {
		it("applies all four guest limits", () => {
			for (const [name, value] of Object.entries(limits)) expect(process.env[name]).toBe(value);
		});
		return;
	}

	it("recovers a killed slot and isolates the guest from hostile host options", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-bounds-"));
		// Hold only the mutex so killing the owner cannot orphan a profile or sentinel.
		const holder = spawn(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				String.raw`
			$m = [Threading.Mutex]::new($false, "Local\VeyyonTestSandboxRunSlot_0")
			if (!$m.WaitOne(10000)) { exit 1 }
			[Console]::WriteLine("ready")
			Start-Sleep -Seconds 60
		`,
			],
			{ windowsHide: true },
		);
		try {
			const [ready] = await once(holder.stdout, "data", { signal: AbortSignal.timeout(15000) });
			expect(String(ready).trim()).toBe("ready");
			await fs.mkdir(path.join(root, "scripts"));
			await fs.writeFile(
				path.join(root, "scripts", "probe.js"),
				`
				for (const [key,value] of Object.entries(${JSON.stringify(limits)})) {
					if (process.env[key] !== value) throw new Error(key);
				}
				console.log("guest limits verified");
			`,
			);
			// Windows PowerShell must discover its own security module even under pwsh.
			const hostEnv = { ...process.env };
			for (const key of Object.keys(hostEnv)) {
				if (key.toLowerCase() === "psmodulepath") delete hostEnv[key];
			}
			const done = Promise.withResolvers<string>();
			const runner = execFile(
				"powershell.exe",
				[
					"-NoProfile",
					"-ExecutionPolicy",
					"Bypass",
					"-File",
					path.join(import.meta.dirname, "run.ps1"),
					"-RepoRoot",
					root,
					"--",
					"bun",
					"scripts/probe.js",
				],
				{
					env: {
						...hostEnv,
						VEYYON_TEST_SANDBOX_MAX_CONCURRENT: "1",
						VEYYON_TEST_SANDBOX_LOCK_TIMEOUT_SEC: "15",
						NODE_OPTIONS: "--require=nonexistent-host-module",
						UV_THREADPOOL_SIZE: "8",
						GOMAXPROCS: "8",
						GOMEMLIMIT: "8GiB",
					},
					windowsHide: true,
					timeout: 120000,
				},
				(error, stdout, stderr) => {
					if (error) done.reject(error);
					else done.resolve(stdout + stderr);
				},
			);
			let log = "";
			runner.stderr?.on("data", chunk => {
				log += chunk;
				if (log.includes("waiting for sandbox run slot...") && !holder.killed) holder.kill("SIGKILL");
			});
			expect(await done.promise).toContain("guest limits verified");
			expect(holder.killed).toBe(true);
		} finally {
			if (!holder.killed) holder.kill("SIGKILL");
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 140000);
});
