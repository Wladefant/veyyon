import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const RUN_PS1_PATH = path.resolve(import.meta.dir, "run.ps1");

describe("Windows test-sandbox runner resource bounds", () => {
	const source = readFileSync(RUN_PS1_PATH, "utf8");

	it("replaces unbounded /MT:32 robocopy calls with bounded /MT:$robocopyMt", () => {
		expect(source).not.toContain("/MT:32");
		const mtCalls = source.match(/\/MT:\$robocopyMt\b/g) ?? [];
		expect(mtCalls.length).toBe(2);
		expect(source).toContain("$robocopyMt = 2");
		expect(source).toContain("$env:VEYYON_TEST_SANDBOX_ROBOCOPY_MT");
		expect(source).toContain("[Math]::Max(1, [Math]::Min(4, $parsedMt))");
	});

	it("lowers runner process priority to BelowNormal", () => {
		expect(source).toContain(
			"[System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal",
		);
	});

	it("serializes staging via Local\\VeyyonTestSandboxStageMutex with AbandonedMutexException handling", () => {
		expect(source).toContain("Local\\VeyyonTestSandboxStageMutex");
		expect(source).toContain("[System.Threading.AbandonedMutexException]");
		expect(source).toContain("$stageMutex.ReleaseMutex()");
	});

	it("caps concurrent sandbox executions via Local\\VeyyonTestSandboxRunSem", () => {
		expect(source).toContain("Local\\VeyyonTestSandboxRunSem");
		expect(source).toContain("$maxConcurrent = 2");
		expect(source).toContain("$env:VEYYON_TEST_SANDBOX_MAX_CONCURRENT");
		expect(source).toContain("[Math]::Max(1, [Math]::Min(4, $parsedMax))");
		expect(source).toContain("$runSem.Release()");
	});

	it("sets bounded guest environment defaults in both run.ps1 and guest-entry.js", () => {
		expect(source).toContain('$cleanEnv["UV_THREADPOOL_SIZE"]');
		expect(source).toContain('$cleanEnv["GOMAXPROCS"]');
		expect(source).toContain('$cleanEnv["GOMEMLIMIT"]');
		expect(source).toContain('$cleanEnv["NODE_OPTIONS"]');
		expect(source).toContain("1500MiB");
		expect(source).toContain("--max-old-space-size=1536");
		expect(source).toContain("if (!childEnv.UV_THREADPOOL_SIZE) childEnv.UV_THREADPOOL_SIZE = '2';");
		expect(source).toContain("if (!childEnv.GOMAXPROCS) childEnv.GOMAXPROCS = '2';");
		expect(source).toContain("if (!childEnv.GOMEMLIMIT) childEnv.GOMEMLIMIT = '1500MiB';");
		expect(source).toContain("if (!childEnv.NODE_OPTIONS) childEnv.NODE_OPTIONS = '--max-old-space-size=1536';");
	});

	it("preserves all AppContainer security invariants", () => {
		expect(source).toContain("Assert-NoJunctionOrReparse");
		expect(source).toContain("Assert-NoSourceReparsePoints");
		expect(source).toContain('$forbiddenSids = @("S-1-1-0", "S-1-5-32-545", "S-1-5-11")');
		expect(source).toContain("SetAccessRuleProtection($true, $false)");
		expect(source).toContain("[AppContainerLauncher]::CreateProfile");
		expect(source).toContain("[AppContainerLauncher]::DeleteProfile");
	});
});
