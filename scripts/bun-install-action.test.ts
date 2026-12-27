import { afterEach, describe, expect, it } from "bun:test";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

interface CompositeActionStep {
	id?: string;
	if?: string;
	name?: string;
	uses?: string;
	with?: Record<string, string>;
	env?: Record<string, string>;
	run?: string;
}

interface CompositeAction {
	runs: { steps: CompositeActionStep[] };
}

interface WorkflowDocument {
	jobs?: Record<string, { steps?: CompositeActionStep[] }>;
	runs?: { steps?: CompositeActionStep[] };
}

interface InstallStepResult {
	exitCode: number;
	pathOutput: string;
	attempts: number;
	stderr: string;
	toolCacheBinExists: boolean;
	toolCacheBunxExists: boolean;
	toolCacheBunxTarget: string;
	toolCacheBunxExeExists: boolean;
}

interface DetectStepResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	setup: boolean;
	bunSource: string;
	useActionsCache: boolean;
	restoreCache: boolean;
	localCacheWarm: boolean;
	localCachePersistent: boolean;
	cacheMode: string;
	cachePruned: boolean;
	lockHash: string;
	installDir: string;
	cacheHomeOutput: string;
	cacheDirOutput: string;
	cacheDirEnv: string;
	pathOutput: string;
}

interface DetectStepOptions {
	packageManager?: string;
	githubWorkspace?: string;
	runnerOs?: "Linux" | "Windows";
	runnerEnvironment?: string;
	runnerName?: string;
	home?: string;
	runnerToolCache?: string;
	cacheMode?: string;
	maxKib?: string;
	lockfileContent?: string | null;
	warmTtlSeconds?: number;
	localTtlSeconds?: number;
	nowEpochSeconds?: number;
	failingDu?: boolean;
}

interface DependenciesStepResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	attempts: number;
	argsPerAttempt: string[];
	remainingRetryDirs: string[];
	installMs: string;
	warmLocks: string[];
}

interface DependenciesStepOptions {
	lockHash?: string;
	initialWarmLocks?: string[];
	populateCache?: boolean;
	restoreCache?: boolean;
	nowEpochSeconds?: number;
	readOnlyWarmDir?: boolean;
	unreadableWarmFile?: boolean;
	cacheMode?: string;
	cacheHit?: string;
	cacheDir?: string;
	localCachePersistent?: boolean;
	runnerToolCache?: string;
	runnerName?: string;
	githubWorkspace?: string;
}

interface CodegenStepResult {
	exitCode: number;
	stdout: string;
}

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * The version the step installs comes from `packageManager`, so the expectation
 * does too. A literal here would be one more copy of the pin to bump, which is
 * the drift `scripts/the-bun-pin-has-one-owner.test.ts` exists to stop.
 */
function pinnedBunVersion(): string {
	const manifest = JSON.parse(fs.readFileSync("package.json", "utf8")) as { packageManager?: string };
	const match = /^bun@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager ?? "");
	if (!match) throw new Error(`package.json packageManager is not a bun pin: ${manifest.packageManager}`);
	return match[1];
}

async function runDetectStepRaw(installedVersion: string, options: DetectStepOptions = {}): Promise<DetectStepResult> {
	const packageManager = options.packageManager ?? `bun@${pinnedBunVersion()}`;
	const action = Bun.YAML.parse(fs.readFileSync(".github/actions/bun-install/action.yml", "utf8")) as CompositeAction;
	const step = action.runs.steps.find(candidate => candidate.name === "Detect bun");
	if (!step?.run) throw new Error("bun-install action has no bun detection step");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-detect-action-"));
	tempRoots.push(root);
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager }));
	if (typeof options.lockfileContent === "string") {
		fs.writeFileSync(path.join(root, "bun.lock"), options.lockfileContent);
	}
	const outputPath = path.join(root, "github-output");
	const envPath = path.join(root, "github-env");
	const pathPath = path.join(root, "github-path");
	const runnerTemp = path.join(root, "runner-temp");
	fs.mkdirSync(runnerTemp, { recursive: true });
	const bunPath = path.join(root, "bun");
	fs.writeFileSync(bunPath, '#!/bin/sh\nprintf "%s\\n" "$FAKE_BUN_VERSION"\n');
	fs.chmodSync(bunPath, 0o755);
	if (options.failingDu) {
		const duPath = path.join(root, "du");
		fs.writeFileSync(duPath, "#!/bin/sh\nexit 1\n");
		fs.chmodSync(duPath, 0o755);
	}
	if (options.runnerOs === "Windows") {
		const cygpathPath = path.join(root, "cygpath");
		fs.writeFileSync(
			cygpathPath,
			`#!/bin/sh
if [ "$1" = "-u" ]; then
  printf "%s\\n" "$FAKE_CYGPATH_U"
elif [ "$1" = "-w" ]; then
  printf "%s\\n" "$2" | sed "s|^\${FAKE_CYGPATH_PREFIX}|D:|;s|/|\\\\\\\\|g"
else
  exit 9
fi
`,
		);
		fs.chmodSync(cygpathPath, 0o755);
	}
	const envVars: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${root}:${process.env.PATH ?? ""}`,
		RUNNER_TEMP: runnerTemp,
		RUNNER_ENVIRONMENT: options.runnerEnvironment ?? "",
		RUNNER_NAME: options.runnerName ?? "",
		RUNNER_TOOL_CACHE: options.runnerToolCache ?? "",
		CACHE_MODE: options.cacheMode ?? "",
		BUN_LOCAL_CACHE_MAX_KIB: options.maxKib ?? "",
		GITHUB_OUTPUT: outputPath,
		GITHUB_ENV: envPath,
		GITHUB_PATH: pathPath,
		FAKE_BUN_VERSION: installedVersion,
	};
	if (options.home !== undefined) envVars.HOME = options.home;
	if (options.githubWorkspace !== undefined) {
		envVars.GITHUB_WORKSPACE = options.githubWorkspace;
		if (options.runnerOs === "Windows") {
			const fakeWinRoot = path.join(root, "win-d");
			const fakeWinWorkspace = path.join(fakeWinRoot, "a", "veyyon", "veyyon");
			fs.mkdirSync(fakeWinWorkspace, { recursive: true });
			envVars.FAKE_CYGPATH_U = fakeWinWorkspace;
			envVars.FAKE_CYGPATH_PREFIX = fs.realpathSync(fakeWinRoot);
		}
	} else {
		delete envVars.GITHUB_WORKSPACE;
	}
	if (options.runnerOs !== undefined) envVars.RUNNER_OS = options.runnerOs;
	else delete envVars.RUNNER_OS;
	if (options.warmTtlSeconds !== undefined) envVars.VEYYON_BUN_WARM_TTL_S = String(options.warmTtlSeconds);
	else delete envVars.VEYYON_BUN_WARM_TTL_S;
	if (options.localTtlSeconds !== undefined) envVars.VEYYON_BUN_LOCAL_TTL_S = String(options.localTtlSeconds);
	else delete envVars.VEYYON_BUN_LOCAL_TTL_S;
	if (options.nowEpochSeconds !== undefined) envVars.VEYYON_BUN_NOW_EPOCH_S = String(options.nowEpochSeconds);
	else delete envVars.VEYYON_BUN_NOW_EPOCH_S;

	const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
		cwd: root,
		env: envVars,
		encoding: "utf8",
		timeout: 15_000,
	});
	const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
	const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
	const pathOutput = fs.existsSync(pathPath) ? fs.readFileSync(pathPath, "utf8") : "";
	const installMatch = /^BUN_INSTALL=(.+)$/m.exec(env);
	const cacheEnvMatch = /^BUN_INSTALL_CACHE_DIR=(.+)$/m.exec(env);
	const cacheHomeMatch = /^cache_home=(.+)$/m.exec(output);
	const cacheOutputMatch = /^cache_dir=(.+)$/m.exec(output);
	const cacheModeMatch = /^cache_mode=(.+)$/m.exec(output);
	const bunSourceMatch = /^bun_source=(.+)$/m.exec(output);
	const lockHashMatch = /^lock_hash=(.*)$/m.exec(output);
	return {
		exitCode: proc.status ?? 1,
		stdout: proc.stdout,
		stderr: proc.stderr,
		setup: /^setup_bun=true$/m.test(output),
		bunSource: bunSourceMatch?.[1] ?? "",
		useActionsCache: /^use_actions_cache=true$/m.test(output),
		restoreCache: /^restore_cache=true$/m.test(output),
		localCacheWarm: /^local_cache_warm=true$/m.test(output),
		localCachePersistent: /^local_cache_persistent=true$/m.test(output),
		cacheMode: cacheModeMatch?.[1] ?? "",
		cachePruned: /^cache_pruned=true$/m.test(output),
		lockHash: lockHashMatch?.[1] ?? "",
		installDir: installMatch?.[1] ?? "",
		cacheHomeOutput: cacheHomeMatch?.[1] ?? "",
		cacheDirOutput: cacheOutputMatch?.[1] ?? "",
		cacheDirEnv: cacheEnvMatch?.[1] ?? "",
		pathOutput: pathOutput.trim(),
	};
}

async function runDetectStep(
	installedVersion: string,
	packageManagerOrOptions: string | DetectStepOptions = `bun@${pinnedBunVersion()}`,
): Promise<DetectStepResult> {
	const options: DetectStepOptions =
		typeof packageManagerOrOptions === "string"
			? { packageManager: packageManagerOrOptions }
			: packageManagerOrOptions;
	const result = await runDetectStepRaw(installedVersion, options);
	if (result.exitCode !== 0) throw new Error(`bun detection failed: ${result.stderr}`);
	return result;
}

async function runInstallStep(
	runnerOs: "Linux" | "Windows",
	failuresBeforeSuccess = 0,
	options: { runnerToolCache?: string; materializeBinary?: boolean; materializeWindowsExe?: boolean } = {},
): Promise<InstallStepResult> {
	const action = Bun.YAML.parse(await Bun.file(".github/actions/bun-install/action.yml").text()) as CompositeAction;
	const step = action.runs.steps.find(candidate => candidate.name === "Install bun when absent or mismatched");
	if (!step?.run) throw new Error("bun-install action has no executable install step");

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-install-action-"));
	tempRoots.push(root);
	const outputPath = path.join(root, "github-path");
	const countPath = path.join(root, "curl-count");
	const bunInstallDir =
		options.materializeBinary || options.materializeWindowsExe ? path.join(root, "job-bun") : "/home/test-agent/.bun";
	const curlPath = path.join(root, "curl");
	const pin = pinnedBunVersion();
	const successScript = options.materializeWindowsExe
		? `#!/bin/sh\nmkdir -p "$BUN_INSTALL/bin"\ncat > "$BUN_INSTALL/bin/bun.exe" <<'BIN'\n#!/bin/sh\nprintf '${pin}\\n'\nBIN\nchmod 0755 "$BUN_INSTALL/bin/bun.exe"\ncp -p "$BUN_INSTALL/bin/bun.exe" "$BUN_INSTALL/bin/bun"\nexit 0\n`
		: options.materializeBinary
			? `#!/bin/sh\nmkdir -p "$BUN_INSTALL/bin"\ncat > "$BUN_INSTALL/bin/bun" <<'BIN'\n#!/bin/sh\nprintf '${pin}\\n'\nBIN\nchmod 0755 "$BUN_INSTALL/bin/bun"\nln -s "$BUN_INSTALL/bin/bun" "$BUN_INSTALL/bin/bunx"\nexit 0\n`
			: "#!/bin/sh\nexit 0\n";
	await Bun.write(
		curlPath,
		`#!/bin/sh
count=0
if [ -f "$FAKE_CURL_COUNT" ]; then
  count="$(cat "$FAKE_CURL_COUNT")"
fi
count=$((count + 1))
printf '%s\\n' "$count" > "$FAKE_CURL_COUNT"
if [ "$count" -le "$FAKE_CURL_FAILURES" ]; then
  printf '#!/bin/sh\\nexit 1\\n'
else
  cat <<'EOF'
${successScript}EOF
fi
`,
	);
	fs.chmodSync(curlPath, 0o755);

	const sleepPath = path.join(root, "sleep");
	await Bun.write(sleepPath, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(sleepPath, 0o755);

	const cygpathPath = path.join(root, "cygpath");
	await Bun.write(
		cygpathPath,
		'#!/bin/sh\nif [ "$*" = "-w /home/test-agent/.bun/bin" ]; then\n  printf \'C:\\\\Users\\\\runner\\\\.bun\\\\bin\\n\'\n  exit 0\nfi\n[ "$1" = "-w" ] || exit 9\nprintf \'%s\\n\' "$2"\n',
	);
	fs.chmodSync(cygpathPath, 0o755);

	const proc = Bun.spawn(["bash", "-c", step.run], {
		env: {
			...process.env,
			PATH: `${root}:${process.env.PATH ?? ""}`,
			HOME: "/home/test-agent",
			BUN_INSTALL: bunInstallDir,
			RUNNER_TEMP: path.join(root, "runner-temp"),
			RUNNER_TOOL_CACHE: options.runnerToolCache ?? "",
			RUNNER_OS: runnerOs,
			GITHUB_PATH: outputPath,
			GITHUB_OUTPUT: "",
			FAKE_CURL_COUNT: countPath,
			FAKE_CURL_FAILURES: String(failuresBeforeSuccess),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	const [pathOutput, attemptsText] = await Promise.all([
		Bun.file(outputPath)
			.text()
			.catch(() => ""),
		Bun.file(countPath).text(),
	]);
	const toolCacheBinDir = options.runnerToolCache
		? path.join(options.runnerToolCache, "veyyon-bun", `bun-bun-v${pin}`, "bin")
		: "";
	const toolCacheBin = toolCacheBinDir ? path.join(toolCacheBinDir, "bun") : "";
	const toolCacheBunExe = toolCacheBinDir ? path.join(toolCacheBinDir, "bun.exe") : "";
	const toolCacheBunx = toolCacheBinDir ? path.join(toolCacheBinDir, "bunx") : "";
	const toolCacheBunxExe = toolCacheBinDir ? path.join(toolCacheBinDir, "bunx.exe") : "";
	const toolCacheBunxExists = toolCacheBunx !== "" && fs.existsSync(toolCacheBunx);
	const toolCacheBunxExeExists = toolCacheBunxExe !== "" && fs.existsSync(toolCacheBunxExe);
	let toolCacheBunxTarget = "";
	if (toolCacheBunxExists && fs.lstatSync(toolCacheBunx).isSymbolicLink()) {
		toolCacheBunxTarget = fs.readlinkSync(toolCacheBunx);
	}
	return {
		exitCode,
		pathOutput: pathOutput.trim(),
		attempts: Number(attemptsText.trim()),
		stderr,
		toolCacheBinExists:
			(toolCacheBin !== "" && fs.existsSync(toolCacheBin)) ||
			(toolCacheBunExe !== "" && fs.existsSync(toolCacheBunExe)),
		toolCacheBunxExists,
		toolCacheBunxTarget,
		toolCacheBunxExeExists,
	};
}

interface DiagnosticStepResult {
	exitCode: number;
	stdout: string;
}

async function runDiagnosticStep(
	config: string | null,
	options?: { expectedCache?: string; cacheHit?: string; cacheMode?: string },
): Promise<DiagnosticStepResult> {
	const action = Bun.YAML.parse(fs.readFileSync(".github/actions/bun-install/action.yml", "utf8")) as CompositeAction;
	const step = action.runs.steps.find(candidate => candidate.name === "Bun cache diagnostic");
	if (!step?.run) throw new Error("bun-install action has no executable cache diagnostic step");

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-diagnostic-action-"));
	tempRoots.push(root);
	const home = path.join(root, "home");
	fs.mkdirSync(home);
	if (config !== null) fs.writeFileSync(path.join(root, "bunfig.toml"), config);
	const fakeBunPath = path.join(root, "bun");
	fs.writeFileSync(
		fakeBunPath,
		`#!/bin/sh
if [ "$1" = "pm" ] && [ "$2" = "cache" ]; then
  printf '/cache/from-bun\\n'
else
  exec "$REAL_BUN" "$@"
fi
`,
	);
	fs.chmodSync(fakeBunPath, 0o755);

	const envVars: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${root}:${process.env.PATH ?? ""}`,
		HOME: home,
		REAL_BUN: process.execPath,
		CACHE_HIT: options?.cacheHit ?? "false",
		CACHE_MODE: options?.cacheMode ?? "actions",
		USE_ACTIONS_CACHE: options?.cacheMode === "local" || options?.cacheMode === "none" ? "false" : "true",
		RESTORE_CACHE: options?.cacheMode === "local" || options?.cacheMode === "none" ? "false" : "true",
		LOCAL_CACHE_WARM: "false",
		CACHE_PRUNED: "false",
		GITHUB_OUTPUT: "",
		RUNNER_NAME: "diagnostic-test",
	};
	if (options?.expectedCache !== undefined) envVars.EXPECTED_CACHE = options.expectedCache;
	else delete envVars.EXPECTED_CACHE;

	const proc = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
		cwd: root,
		env: envVars,
		encoding: "utf8",
		timeout: 15_000,
	});
	expect(proc.stderr).toBe("");
	return { exitCode: proc.status ?? 1, stdout: proc.stdout };
}

function runDependenciesStep(
	exitCodes: readonly number[],
	options: DependenciesStepOptions = {},
): DependenciesStepResult {
	const action = Bun.YAML.parse(fs.readFileSync(".github/actions/bun-install/action.yml", "utf8")) as CompositeAction;
	const step = action.runs.steps.find(candidate => candidate.name === "Install dependencies");
	if (!step?.run) throw new Error("bun-install action has no Install dependencies step");

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-deps-action-"));
	tempRoots.push(root);
	const runnerTemp = path.join(root, "runner-temp");
	const cacheHome = path.join(root, "cache-home");
	const cacheDir = options.cacheDir ?? path.join(cacheHome, ".bun", "install", "cache");
	const warmFile = path.join(cacheHome, ".bun", "install", ".veyyon-warm-locks");
	const outputPath = path.join(root, "github-output");
	fs.mkdirSync(runnerTemp, { recursive: true });
	fs.mkdirSync(cacheDir, { recursive: true });
	if (options.populateCache ?? Boolean(options.lockHash)) {
		fs.writeFileSync(path.join(cacheDir, "pkg-entry"), "cached");
	}
	if (options.initialWarmLocks) {
		fs.mkdirSync(path.dirname(warmFile), { recursive: true });
		fs.writeFileSync(warmFile, `${options.initialWarmLocks.join("\n")}\n`);
	}
	const logPath = path.join(root, "bun-args.log");
	const countPath = path.join(root, "bun-count");
	const fakeBun = path.join(root, "bun");
	fs.writeFileSync(
		fakeBun,
		`#!/bin/sh
count=0
if [ -f "$FAKE_BUN_COUNT" ]; then
  count="$(cat "$FAKE_BUN_COUNT")"
fi
count=$((count + 1))
printf '%s\\n' "$count" > "$FAKE_BUN_COUNT"
printf '%s\\n' "$*" >> "$FAKE_BUN_LOG"
code="$(printf '%s\\n' "$FAKE_BUN_EXITS" | sed -n "\${count}p")"
exit "\${code:-0}"
`,
	);
	fs.chmodSync(fakeBun, 0o755);

	const envVars: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${root}:${process.env.PATH ?? ""}`,
		RUNNER_TEMP: runnerTemp,
		CACHE_HOME: cacheHome,
		BUN_INSTALL_CACHE_DIR: cacheDir,
		CACHE_MODE: options.cacheMode ?? "actions",
		CACHE_HIT: options.cacheHit ?? "false",
		LOCAL_CACHE_PERSISTENT: options.localCachePersistent ? "true" : "false",
		RUNNER_TOOL_CACHE: options.runnerToolCache ?? "",
		RUNNER_NAME: options.runnerName ?? "",
		GITHUB_OUTPUT: outputPath,
		FAKE_BUN_COUNT: countPath,
		FAKE_BUN_LOG: logPath,
		FAKE_BUN_EXITS: exitCodes.join("\n"),
	};
	if (options.githubWorkspace !== undefined) envVars.GITHUB_WORKSPACE = options.githubWorkspace;
	else delete envVars.GITHUB_WORKSPACE;
	if (options.lockHash !== undefined) envVars.LOCK_HASH = options.lockHash;
	else delete envVars.LOCK_HASH;
	if (options.restoreCache !== undefined) envVars.RESTORE_CACHE = options.restoreCache ? "true" : "false";
	else delete envVars.RESTORE_CACHE;
	if (options.nowEpochSeconds !== undefined) envVars.VEYYON_BUN_NOW_EPOCH_S = String(options.nowEpochSeconds);
	else delete envVars.VEYYON_BUN_NOW_EPOCH_S;
	delete envVars.RUNNER_OS;

	const warmDir = path.dirname(warmFile);
	if (options.unreadableWarmFile && fs.existsSync(warmFile)) {
		fs.chmodSync(warmFile, 0o000);
	}
	if (options.readOnlyWarmDir || options.unreadableWarmFile) {
		fs.mkdirSync(warmDir, { recursive: true });
		fs.chmodSync(warmDir, 0o555);
	}
	let proc: SpawnSyncReturns<string>;
	try {
		proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
			cwd: root,
			env: envVars,
			encoding: "utf8",
			timeout: 15_000,
		});
	} finally {
		if (options.readOnlyWarmDir || options.unreadableWarmFile) {
			fs.chmodSync(warmDir, 0o755);
		}
		if (options.unreadableWarmFile && fs.existsSync(warmFile)) {
			fs.chmodSync(warmFile, 0o644);
		}
	}
	const attempts = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8").trim()) : 0;
	const argsPerAttempt = fs.existsSync(logPath)
		? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
		: [];
	const remainingRetryDirs = fs.readdirSync(runnerTemp).filter(name => name.startsWith("bun-cache-retry."));
	const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
	const warmText = fs.existsSync(warmFile) ? fs.readFileSync(warmFile, "utf8") : "";
	const installMsMatch = /^install_ms=(\d+)$/m.exec(output);
	return {
		exitCode: proc.status ?? 1,
		stdout: proc.stdout,
		stderr: proc.stderr,
		attempts,
		argsPerAttempt,
		remainingRetryDirs,
		installMs: installMsMatch?.[1] ?? "",
		warmLocks: warmText
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean),
	};
}

function runCodegenStep(exitCode: number): CodegenStepResult {
	const action = Bun.YAML.parse(fs.readFileSync(".github/actions/bun-install/action.yml", "utf8")) as CompositeAction;
	const step = action.runs.steps.find(candidate => candidate.name === "Generate source codegen");
	if (!step?.run) throw new Error("bun-install action has no Generate source codegen step");

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-codegen-action-"));
	tempRoots.push(root);
	const outputPath = path.join(root, "github-output");
	const fakeBun = path.join(root, "bun");
	fs.writeFileSync(fakeBun, `#!/bin/sh\nexit ${exitCode}\n`);
	fs.chmodSync(fakeBun, 0o755);

	const proc = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
		cwd: root,
		env: {
			...process.env,
			PATH: `${root}:${process.env.PATH ?? ""}`,
			GITHUB_OUTPUT: outputPath,
		},
		encoding: "utf8",
		timeout: 15_000,
	});
	return { exitCode: proc.status ?? 1, stdout: proc.stdout };
}

describe("bun-install composite action PATH serialization", () => {
	it("reports only typed cache scalars from valid TOML and hides indented scope records", async () => {
		const sentinel = "diagnostic-sentinel-token";
		const result = await runDiagnosticStep(`install.verified = true
[install.cache]
"dir" = """
/cache/selected"""
"disable" = false
"disableManifest" = true

  [install.scopes]
  dir = { url = "https://registry.example/", token = "${sentinel}" }
`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('{"dir":"/cache/selected","disable":false,"disableManifest":true}');
		expect(result.stdout).not.toContain(sentinel);
		expect(result.stdout).not.toContain("token");
	});

	it("reports invalid and missing TOML without exposing parser details", async () => {
		const invalidSentinel = "invalid-config-sentinel";
		const invalid = await runDiagnosticStep(`not valid = = "${invalidSentinel}"`);
		expect(invalid.exitCode).toBe(0);
		expect(invalid.stdout).toContain("bunfig.toml: unreadable or invalid");
		expect(invalid.stdout).not.toContain(invalidSentinel);
		expect(invalid.stdout).not.toContain("TOML Parse error");

		const missing = await runDiagnosticStep(null);
		expect(missing.exitCode).toBe(0);
		expect(missing.stdout).toContain("bunfig.toml: missing");
	});

	it("installs when the runner bun does not match the root packageManager pin", async () => {
		const result = await runDetectStep("1.4.0");
		const expectedDirName = `bun-bun-v${pinnedBunVersion()}`;
		expect(result.setup).toBe(true);
		expect(path.basename(result.installDir)).toBe(expectedDirName);
		expect(result.pathOutput).toBe(`${result.installDir}/bin`);
		expect(result.installDir).not.toBe(path.join(os.homedir(), ".bun"));
	});

	it("keeps a matching runner bun and isolates distinct pinned installs", async () => {
		const pin = pinnedBunVersion();
		const matching = await runDetectStep(pin);
		const first = await runDetectStep("1.4.0");
		const second = await runDetectStep("1.4.0");
		expect(matching.setup).toBe(false);
		expect(matching.installDir).toBe("");
		expect(first.setup).toBe(true);
		expect(second.setup).toBe(true);
		expect(first.installDir).not.toBe(second.installDir);
		expect(first.installDir).toContain(`bun-bun-v${pin}`);
		expect(second.installDir).toContain(`bun-bun-v${pin}`);
	});

	it("uses distinct job-local binaries for different branch pins", async () => {
		const base = await runDetectStep("1.3.0", "bun@1.4.0");
		const head = await runDetectStep("1.3.0");
		expect(base.setup).toBe(true);
		expect(head.setup).toBe(true);
		expect(base.installDir).not.toBe(head.installDir);
		expect(path.basename(base.installDir)).toBe("bun-bun-v1.4.0");
		expect(path.basename(head.installDir)).toBe(`bun-bun-v${pinnedBunVersion()}`);
	});

	/** A native Windows Bun child must receive a Win32 path, not Git Bash's MSYS spelling. */
	it("writes a native Windows Bun directory to GITHUB_PATH", async () => {
		const result = await runInstallStep("Windows");
		expect(result.exitCode).toBe(0);
		expect(result.attempts).toBe(1);
		expect(result.pathOutput).toBe("C:\\Users\\runner\\.bun\\bin");
	});

	/** Unix runners keep the direct HOME-relative Bun directory and never need path translation. */
	it("keeps the POSIX Bun directory on Linux", async () => {
		const result = await runInstallStep("Linux");
		expect(result.exitCode).toBe(0);
		expect(result.attempts).toBe(1);
		expect(result.pathOutput).toBe("/home/test-agent/.bun/bin");
	});

	/** A transient GitHub asset failure must not discard an otherwise healthy Windows CI job. */
	it("retries the complete Bun installer after transient download failures", async () => {
		const result = await runInstallStep("Windows", 2);
		expect(result.exitCode).toBe(0);
		expect(result.attempts).toBe(3);
		expect(result.pathOutput).toBe("C:\\Users\\runner\\.bun\\bin");
		expect(result.stderr).toContain("install failed on attempt 2; retrying");
	});

	/** A persistent outage stays bounded and leaves no unusable directory on the job PATH. */
	it("fails after three attempts when every Bun download fails", async () => {
		const result = await runInstallStep("Windows", 3);
		expect(result.exitCode).toBe(1);
		expect(result.attempts).toBe(3);
		expect(result.pathOutput).toBe("");
		expect(result.stderr).toContain(`failed to install bun-v${pinnedBunVersion()} after 3 attempts`);
	});

	/**
	 * Co-located self-hosted runners (e.g. veyyon-ci-de1 and veyyon-ci-de1-2) share one HOME.
	 * Isolating the store at `../.bun/install/cache` relative to GITHUB_WORKSPACE keeps concurrent
	 * cache extraction and bun install from racing on the same directory, and keeps
	 * BUN_INSTALL_CACHE_DIR pinned even when a mismatched runner bun redirects BUN_INSTALL into
	 * RUNNER_TEMP.
	 */
	it("isolates cache directories per runner workspace even under shared HOME and mismatched bun", async () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bun-runners-"));
		tempRoots.push(scratch);
		const sharedHome = path.join(scratch, "home");
		const runnerOneWorkspace = path.join(scratch, "actions-runner", "_work", "veyyon", "veyyon");
		const runnerTwoWorkspace = path.join(scratch, "actions-runner-2", "_work", "veyyon", "veyyon");
		fs.mkdirSync(sharedHome, { recursive: true });
		fs.mkdirSync(runnerOneWorkspace, { recursive: true });
		fs.mkdirSync(runnerTwoWorkspace, { recursive: true });

		const runnerOne = await runDetectStep("1.4.0", {
			home: sharedHome,
			githubWorkspace: runnerOneWorkspace,
			runnerOs: "Linux",
		});
		const runnerTwo = await runDetectStep(pinnedBunVersion(), {
			home: sharedHome,
			githubWorkspace: runnerTwoWorkspace,
			runnerOs: "Linux",
		});

		const expectedHomeOne = fs.realpathSync(path.dirname(runnerOneWorkspace));
		const expectedHomeTwo = fs.realpathSync(path.dirname(runnerTwoWorkspace));
		const expectedOne = path.join(expectedHomeOne, ".bun", "install", "cache");
		const expectedTwo = path.join(expectedHomeTwo, ".bun", "install", "cache");

		expect(runnerOne.setup).toBe(true);
		expect(runnerOne.cacheHomeOutput).toBe(expectedHomeOne);
		expect(runnerOne.cacheDirOutput).toBe(expectedOne);
		expect(runnerOne.cacheDirEnv).toBe(expectedOne);
		expect(runnerOne.installDir).not.toBe("");
		expect(runnerOne.cacheDirEnv.startsWith(runnerOne.installDir)).toBe(false);

		expect(runnerTwo.setup).toBe(false);
		expect(runnerTwo.cacheHomeOutput).toBe(expectedHomeTwo);
		expect(runnerTwo.cacheDirOutput).toBe(expectedTwo);
		expect(runnerTwo.cacheDirEnv).toBe(expectedTwo);
		expect(runnerOne.cacheDirEnv).not.toBe(runnerTwo.cacheDirEnv);
	});

	it("normalizes the workspace-sibling cache path for Windows", async () => {
		const windows = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: "D:\\a\\veyyon\\veyyon",
			runnerOs: "Windows",
		});
		expect(windows.cacheHomeOutput).toBe("D:\\a\\veyyon");
		expect(windows.cacheDirOutput).toBe("D:\\a\\veyyon\\.bun\\install\\cache");
		expect(windows.cacheDirEnv).toBe("D:\\a\\veyyon\\.bun\\install\\cache");
	});

	it("wires actions/cache with a constant tilde path scoped to cache_home so every runner shares one cache version", () => {
		const action = Bun.YAML.parse(
			fs.readFileSync(".github/actions/bun-install/action.yml", "utf8"),
		) as CompositeAction;
		const cacheStep = action.runs.steps.find(step => step.id === "cache");
		const diagStep = action.runs.steps.find(step => step.name === "Bun cache diagnostic");
		expect(cacheStep?.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
		expect(cacheStep?.with?.path).toBe("~/.bun/install/cache");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression contract
		expect(cacheStep?.env?.HOME).toBe("${{ steps.env.outputs.cache_home }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression contract
		expect(cacheStep?.env?.USERPROFILE).toBe("${{ steps.env.outputs.cache_home }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression contract
		expect(cacheStep?.with?.key).toBe("bun-ws-${{ runner.os }}-${{ hashFiles('bun.lock') }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression contract
		expect(cacheStep?.with?.["restore-keys"]?.trim()).toBe("bun-ws-${{ runner.os }}-");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression contract
		expect(diagStep?.env?.EXPECTED_CACHE).toBe("${{ steps.env.outputs.cache_dir }}");
	});

	it("reports whether the expected cache store is populated on disk", async () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bun-cache-populated-"));
		tempRoots.push(scratch);
		const emptyDir = path.join(scratch, "empty");
		const populatedDir = path.join(scratch, "populated");
		fs.mkdirSync(emptyDir);
		fs.mkdirSync(populatedDir);
		fs.writeFileSync(path.join(populatedDir, "entry"), "ok");

		const emptyResult = await runDiagnosticStep(null, { expectedCache: emptyDir, cacheHit: "false" });
		expect(emptyResult.exitCode).toBe(0);
		expect(emptyResult.stdout).toContain(`expected_cache=${emptyDir}`);
		expect(emptyResult.stdout).toContain("cache_populated=false");

		const populatedResult = await runDiagnosticStep(null, { expectedCache: populatedDir, cacheHit: "false" });
		expect(populatedResult.exitCode).toBe(0);
		expect(populatedResult.stdout).toContain(`expected_cache=${populatedDir}`);
		expect(populatedResult.stdout).toContain("cache_populated=true");
	});

	it("retries once on non-timeout install failure, cleans retry storage, and reports timing", () => {
		const clean = runDependenciesStep([0]);
		expect(clean.exitCode).toBe(0);
		expect(clean.attempts).toBe(1);
		expect(clean.stdout).toContain("::notice title=Bun install timing::status=0 ");
		expect(clean.stdout).toContain("retried=false");

		const recovered = runDependenciesStep([1, 0]);
		expect(recovered.exitCode).toBe(0);
		expect(recovered.attempts).toBe(2);
		expect(recovered.argsPerAttempt[0]).toBe("install --frozen-lockfile");
		expect(recovered.argsPerAttempt[1]).toMatch(/^install --frozen-lockfile --cache-dir=.+bun-cache-retry\./);
		expect(recovered.remainingRetryDirs).toEqual([]);
		expect(recovered.stdout).toContain("::warning title=bun install retry::");
		expect(recovered.stdout).toContain("::notice title=Bun install timing::status=0 ");
		expect(recovered.stdout).toContain("retried=true");

		const failedTwice = runDependenciesStep([1, 23]);
		expect(failedTwice.exitCode).toBe(23);
		expect(failedTwice.attempts).toBe(2);
		expect(failedTwice.remainingRetryDirs).toEqual([]);
		expect(failedTwice.stdout).toContain("::notice title=Bun install timing::status=23 ");
		expect(failedTwice.stdout).toContain("retried=true");
	});

	it("does not launch a cold retry after a timeout or signal termination", () => {
		for (const code of [124, 137, 143]) {
			const result = runDependenciesStep([code]);
			expect(result.exitCode).toBe(code);
			expect(result.attempts).toBe(1);
			expect(result.remainingRetryDirs).toEqual([]);
			expect(result.stdout).not.toContain("::warning title=bun install retry::");
			expect(result.stdout).toContain(`::notice title=Bun install timing::status=timeout/terminated (${code}) `);
			expect(result.stdout).toContain("retried=false");
		}
	});

	it("records separate codegen timing and preserves non-zero failure status", () => {
		const ok = runCodegenStep(0);
		expect(ok.exitCode).toBe(0);
		expect(ok.stdout).toContain("::notice title=Source codegen timing::status=0 ");

		const failed = runCodegenStep(17);
		expect(failed.exitCode).toBe(17);
		expect(failed.stdout).toContain("::notice title=Source codegen timing::status=17 ");
	});

	it("reuses a verified pinned Bun binary from RUNNER_TOOL_CACHE without reinstalling", async () => {
		const pin = pinnedBunVersion();
		const toolCache = fs.mkdtempSync(path.join(os.tmpdir(), "bun-tool-cache-"));
		tempRoots.push(toolCache);
		const binDir = path.join(toolCache, "veyyon-bun", `bun-bun-v${pin}`, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const cachedBun = path.join(binDir, "bun");
		fs.writeFileSync(cachedBun, `#!/bin/sh\nprintf '${pin}\\n'\n`);
		fs.chmodSync(cachedBun, 0o755);

		const hit = await runDetectStep("1.4.4", { runnerToolCache: toolCache });
		expect(hit.setup).toBe(false);
		expect(hit.bunSource).toBe("tool-cache");
		expect(hit.installDir).toBe("");
		expect(hit.pathOutput).toBe(binDir);
		expect(fs.existsSync(path.join(binDir, "bunx"))).toBe(true);
		expect(fs.readlinkSync(path.join(binDir, "bunx"))).toBe("bun");

		// When bun.exe is present beside bun (simulating MSYS2/Git Bash), bun.exe must take
		// precedence so the Windows bunx.exe repair branch is selected rather than a Unix symlink.
		const winToolCache = fs.mkdtempSync(path.join(os.tmpdir(), "bun-tool-cache-win-"));
		tempRoots.push(winToolCache);
		const winBinDir = path.join(winToolCache, "veyyon-bun", `bun-bun-v${pin}`, "bin");
		fs.mkdirSync(winBinDir, { recursive: true });
		const cachedBunExe = path.join(winBinDir, "bun.exe");
		const cachedBunShadow = path.join(winBinDir, "bun");
		fs.writeFileSync(cachedBunExe, `#!/bin/sh\nprintf '${pin}\\n'\n`);
		fs.writeFileSync(cachedBunShadow, `#!/bin/sh\nprintf '${pin}\\n'\n`);
		fs.chmodSync(cachedBunExe, 0o755);
		fs.chmodSync(cachedBunShadow, 0o755);

		const winHit = await runDetectStep("1.4.4", { runnerToolCache: winToolCache });
		expect(winHit.setup).toBe(false);
		expect(winHit.bunSource).toBe("tool-cache");
		expect(fs.existsSync(path.join(winBinDir, "bunx.exe"))).toBe(true);
		expect(fs.existsSync(path.join(winBinDir, "bunx"))).toBe(false);

		fs.writeFileSync(cachedBun, "#!/bin/sh\nprintf '1.4.0\\n'\n");
		const mismatch = await runDetectStep("1.4.4", { runnerToolCache: toolCache });
		expect(mismatch.setup).toBe(true);
		expect(mismatch.bunSource).toBe("install");
	});

	it("publishes a freshly installed pinned Bun binary and bunx into RUNNER_TOOL_CACHE", async () => {
		const toolCache = fs.mkdtempSync(path.join(os.tmpdir(), "bun-tool-cache-publish-"));
		tempRoots.push(toolCache);
		const result = await runInstallStep("Linux", 0, { runnerToolCache: toolCache, materializeBinary: true });
		expect(result.exitCode).toBe(0);
		expect(result.toolCacheBinExists).toBe(true);
		expect(result.toolCacheBunxExists).toBe(true);
		// Relative symlink keeps tool-cache bunx valid after RUNNER_TEMP is wiped.
		expect(result.toolCacheBunxTarget).toBe("bun");

		// When bun.exe exists alongside bun, publish prefers bun.exe -> bunx.exe.
		const winToolCache = fs.mkdtempSync(path.join(os.tmpdir(), "bun-tool-cache-publish-win-"));
		tempRoots.push(winToolCache);
		const winResult = await runInstallStep("Linux", 0, {
			runnerToolCache: winToolCache,
			materializeWindowsExe: true,
		});
		expect(winResult.exitCode).toBe(0);
		expect(winResult.toolCacheBinExists).toBe(true);
		expect(winResult.toolCacheBunxExeExists).toBe(true);
	});

	it("skips actions/cache restore only when the runner's isolated Bun store is warm for the current bun.lock", async () => {
		const lockfile = "lockfile-v1\n";
		const lockHash = crypto.createHash("sha256").update(lockfile).digest("hex");
		const restoredAt = 1_700_000_000;
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bun-warm-runners-"));
		tempRoots.push(scratch);
		const sharedHome = path.join(scratch, "home");
		const runnerOneWorkspace = path.join(scratch, "actions-runner", "_work", "veyyon", "veyyon");
		const runnerTwoWorkspace = path.join(scratch, "actions-runner-2", "_work", "veyyon", "veyyon");
		fs.mkdirSync(sharedHome, { recursive: true });
		fs.mkdirSync(runnerOneWorkspace, { recursive: true });
		fs.mkdirSync(runnerTwoWorkspace, { recursive: true });

		const runnerOneCacheHome = path.dirname(runnerOneWorkspace);
		const runnerOneCacheDir = path.join(runnerOneCacheHome, ".bun", "install", "cache");
		const runnerOneWarmFile = path.join(runnerOneCacheHome, ".bun", "install", ".veyyon-warm-locks");
		fs.mkdirSync(runnerOneCacheDir, { recursive: true });
		fs.writeFileSync(path.join(runnerOneCacheDir, "entry"), "ok");
		fs.writeFileSync(runnerOneWarmFile, `${lockHash} ${restoredAt}\n`);

		const warm = await runDetectStep(pinnedBunVersion(), {
			home: sharedHome,
			githubWorkspace: runnerOneWorkspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 60,
		});
		expect(warm.restoreCache).toBe(false);
		expect(warm.localCacheWarm).toBe(true);
		expect(warm.lockHash).toBe(lockHash);

		// A co-located sibling runner sharing HOME must stay isolated and still restore.
		const sibling = await runDetectStep(pinnedBunVersion(), {
			home: sharedHome,
			githubWorkspace: runnerTwoWorkspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 60,
		});
		expect(sibling.restoreCache).toBe(true);
		expect(sibling.localCacheWarm).toBe(false);

		const changedLock = await runDetectStep(pinnedBunVersion(), {
			home: sharedHome,
			githubWorkspace: runnerOneWorkspace,
			runnerOs: "Linux",
			lockfileContent: "lockfile-v2\n",
			nowEpochSeconds: restoredAt + 60,
		});
		expect(changedLock.restoreCache).toBe(true);
		expect(changedLock.localCacheWarm).toBe(false);

		fs.rmSync(path.join(runnerOneCacheDir, "entry"));
		const emptyCache = await runDetectStep(pinnedBunVersion(), {
			home: sharedHome,
			githubWorkspace: runnerOneWorkspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 60,
		});
		expect(emptyCache.restoreCache).toBe(true);
		expect(emptyCache.localCacheWarm).toBe(false);
	});

	it("expires warm-lock stamps after 24h from the last real actions/cache restore without bumping on warm skips", async () => {
		const lockfile = "lockfile-ttl\n";
		const lockHash = crypto.createHash("sha256").update(lockfile).digest("hex");
		const restoredAt = 1_700_000_000;
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bun-warm-ttl-"));
		tempRoots.push(scratch);
		const workspace = path.join(scratch, "actions-runner", "_work", "veyyon", "veyyon");
		fs.mkdirSync(workspace, { recursive: true });
		const cacheHome = path.dirname(workspace);
		const cacheDir = path.join(cacheHome, ".bun", "install", "cache");
		const warmFile = path.join(cacheHome, ".bun", "install", ".veyyon-warm-locks");
		fs.mkdirSync(cacheDir, { recursive: true });
		fs.writeFileSync(path.join(cacheDir, "entry"), "ok");
		fs.writeFileSync(warmFile, `${lockHash} ${restoredAt}\n`);

		// Still fresh at 23h59m59s (< 86400s).
		const fresh = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: workspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 86_399,
		});
		expect(fresh.restoreCache).toBe(false);
		expect(fresh.localCacheWarm).toBe(true);

		// A warm-skip install run must NOT bump the original restore timestamp.
		const warmSkipDeps = runDependenciesStep([0], {
			lockHash,
			initialWarmLocks: [`${lockHash} ${restoredAt}`],
			restoreCache: false,
			nowEpochSeconds: restoredAt + 86_399,
		});
		expect(warmSkipDeps.exitCode).toBe(0);
		expect(warmSkipDeps.warmLocks).toEqual([`${lockHash} ${restoredAt}`]);

		// At exactly 24h (>= 86400s), the stamp expires so actions/cache refreshes the store.
		const expired = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: workspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 86_400,
		});
		expect(expired.restoreCache).toBe(true);
		expect(expired.localCacheWarm).toBe(false);

		// Custom TTL override is honored for deterministic testing.
		const customFresh = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: workspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			warmTtlSeconds: 120,
			nowEpochSeconds: restoredAt + 119,
		});
		expect(customFresh.restoreCache).toBe(false);
		const customExpired = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: workspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			warmTtlSeconds: 120,
			nowEpochSeconds: restoredAt + 120,
		});
		expect(customExpired.restoreCache).toBe(true);

		// Legacy bare-hash stamps without a restore timestamp also force a refresh.
		fs.writeFileSync(warmFile, `${lockHash}\n`);
		const legacy = await runDetectStep(pinnedBunVersion(), {
			githubWorkspace: workspace,
			runnerOs: "Linux",
			lockfileContent: lockfile,
			nowEpochSeconds: restoredAt + 10,
		});
		expect(legacy.restoreCache).toBe(true);
		expect(legacy.localCacheWarm).toBe(false);
	});

	it("records a timestamped warm lock stamp newest-first on real restore success, evicts on retry, and stays best-effort under set -e", () => {
		const lockHash = "a".repeat(64);
		const otherHash = "b".repeat(64);
		const oldTs = 1_700_000_000;
		const freshTs = 1_700_100_000;

		const direct = runDependenciesStep([0], {
			lockHash,
			initialWarmLocks: [`${otherHash} ${oldTs}`],
			restoreCache: true,
			nowEpochSeconds: freshTs,
		});
		expect(direct.exitCode).toBe(0);
		expect(direct.installMs).toMatch(/^\d+$/);
		expect(direct.warmLocks).toEqual([`${lockHash} ${freshTs}`, `${otherHash} ${oldTs}`]);

		// Writing newest-first keeps alternating branches at the head and evicts only the oldest 17th entry.
		const existingSixteen = Array.from({ length: 16 }, (_, idx) => {
			const h = idx.toString(16).padStart(64, "0");
			return `${h} ${oldTs - idx}`;
		});
		const ring = runDependenciesStep([0], {
			lockHash,
			initialWarmLocks: existingSixteen,
			restoreCache: true,
			nowEpochSeconds: freshTs,
		});
		expect(ring.exitCode).toBe(0);
		expect(ring.warmLocks.length).toBe(16);
		expect(ring.warmLocks[0]).toBe(`${lockHash} ${freshTs}`);
		expect(ring.warmLocks[1]).toBe(existingSixteen[0]);
		expect(ring.warmLocks).not.toContain(existingSixteen[15]);

		const retried = runDependenciesStep([1, 0], {
			lockHash,
			initialWarmLocks: [`${lockHash} ${freshTs}`, `${otherHash} ${oldTs}`],
			restoreCache: true,
			nowEpochSeconds: freshTs,
		});
		expect(retried.exitCode).toBe(0);
		expect(retried.attempts).toBe(2);
		expect(retried.installMs).toMatch(/^\d+$/);
		expect(retried.warmLocks).toEqual([`${otherHash} ${oldTs}`]);
		expect(retried.stdout).toContain("retried=true");

		const timedOut = runDependenciesStep([143], {
			lockHash,
			initialWarmLocks: [`${lockHash} ${freshTs}`, `${otherHash} ${oldTs}`],
			restoreCache: false,
		});
		expect(timedOut.exitCode).toBe(143);
		expect(timedOut.attempts).toBe(1);
		expect(timedOut.installMs).toMatch(/^\d+$/);
		expect(timedOut.warmLocks).toEqual([`${lockHash} ${freshTs}`, `${otherHash} ${oldTs}`]);
		expect(timedOut.stdout).toContain("retried=false");

		// Best-effort stamp bookkeeping must never fail a successful install or abort before retry.
		const unwritableRecord = runDependenciesStep([0], {
			lockHash,
			restoreCache: true,
			nowEpochSeconds: freshTs,
			readOnlyWarmDir: true,
		});
		expect(unwritableRecord.exitCode).toBe(0);
		expect(unwritableRecord.attempts).toBe(1);

		const unreadableEvict = runDependenciesStep([1, 0], {
			lockHash,
			initialWarmLocks: [`${lockHash} ${freshTs}`],
			restoreCache: false,
			unreadableWarmFile: true,
		});
		expect(unreadableEvict.exitCode).toBe(0);
		expect(unreadableEvict.attempts).toBe(2);
		expect(unreadableEvict.stdout).toContain("retried=true");
	});

	it("does not invoke oven-sh/setup-bun in any workflow job that already calls bun-install", () => {
		const workflowsDir = path.join(import.meta.dir, "..", ".github", "workflows");
		const duplicates: string[] = [];
		for (const file of fs.readdirSync(workflowsDir).sort()) {
			if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
			const doc = Bun.YAML.parse(fs.readFileSync(path.join(workflowsDir, file), "utf8")) as {
				jobs?: Record<string, { steps?: CompositeActionStep[] }>;
			};
			for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
				const steps = job.steps ?? [];
				const usesSetupBun = steps.some(step => step.uses?.startsWith("oven-sh/setup-bun@"));
				const usesBunInstall = steps.some(step => step.uses === "./.github/actions/bun-install");
				if (usesSetupBun && usesBunInstall) duplicates.push(`${file}::${jobId}`);
			}
		}
		expect(duplicates).toEqual([]);
	});
});

const posixIt = it.skipIf(process.platform === "win32");

describe("bun-install OPT79 cache strategy and workflow contracts", () => {
	posixIt("skips remote actions/cache on self-hosted runners and isolates per-runner local stores", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-local-"));
		tempRoots.push(root);
		const sharedHome = path.join(root, "shared-home");
		const toolCache = path.join(root, "tool-cache");
		fs.mkdirSync(sharedHome, { recursive: true });
		fs.mkdirSync(toolCache, { recursive: true });
		const canonicalToolCache = fs.realpathSync(toolCache);
		const pin = pinnedBunVersion();

		const runnerOne = await runDetectStepRaw(pin, {
			cacheMode: "auto",
			runnerEnvironment: "self-hosted",
			runnerName: "veyyon-ci-de1",
			runnerToolCache: toolCache,
			home: sharedHome,
		});
		const runnerTwo = await runDetectStepRaw(pin, {
			cacheMode: "auto",
			runnerEnvironment: "self-hosted",
			runnerName: "veyyon-ci-de1-2",
			runnerToolCache: toolCache,
			home: sharedHome,
		});

		expect(runnerOne.exitCode).toBe(0);
		expect(runnerOne.useActionsCache).toBe(false);
		expect(runnerOne.restoreCache).toBe(false);
		expect(runnerOne.localCachePersistent).toBe(true);
		expect(runnerOne.cacheMode).toBe("local");
		expect(runnerOne.cachePruned).toBe(false);
		expect(runnerOne.cacheDirEnv).toBe(path.join(canonicalToolCache, "veyyon-bun-cache", "veyyon-ci-de1"));
		expect(runnerOne.cacheDirOutput).toBe(runnerOne.cacheDirEnv);
		expect(fs.existsSync(runnerOne.cacheDirEnv)).toBe(true);

		expect(runnerTwo.exitCode).toBe(0);
		expect(runnerTwo.useActionsCache).toBe(false);
		expect(runnerTwo.restoreCache).toBe(false);
		expect(runnerTwo.localCachePersistent).toBe(true);
		expect(runnerTwo.cacheMode).toBe("local");
		expect(runnerTwo.cacheDirEnv).toBe(path.join(canonicalToolCache, "veyyon-bun-cache", "veyyon-ci-de1-2"));
		expect(runnerTwo.cacheDirEnv).not.toBe(runnerOne.cacheDirEnv);
	});

	posixIt(
		"keeps workspace-isolated actions/cache enabled for ephemeral GitHub-hosted runners and explicit actions override",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-actions-"));
			tempRoots.push(root);
			const home = path.join(root, "home");
			const workspace = path.join(root, "work", "veyyon", "veyyon");
			fs.mkdirSync(home, { recursive: true });
			fs.mkdirSync(workspace, { recursive: true });
			const expectedHome = fs.realpathSync(path.dirname(workspace));
			const expectedDir = path.join(expectedHome, ".bun", "install", "cache");
			const pin = pinnedBunVersion();

			const hosted = await runDetectStepRaw(pin, {
				cacheMode: "auto",
				runnerEnvironment: "github-hosted",
				runnerName: "GitHub Actions 42",
				githubWorkspace: workspace,
				home,
			});
			expect(hosted.exitCode).toBe(0);
			expect(hosted.useActionsCache).toBe(true);
			expect(hosted.restoreCache).toBe(true);
			expect(hosted.cacheMode).toBe("actions");
			expect(hosted.cacheHomeOutput).toBe(expectedHome);
			expect(hosted.cacheDirOutput).toBe(expectedDir);
			expect(hosted.cacheDirEnv).toBe(expectedDir);

			const forced = await runDetectStepRaw(pin, {
				cacheMode: "actions",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-iad2",
				githubWorkspace: workspace,
				home,
			});
			expect(forced.exitCode).toBe(0);
			expect(forced.useActionsCache).toBe(true);
			expect(forced.restoreCache).toBe(true);
			expect(forced.cacheMode).toBe("actions");
			expect(forced.cacheHomeOutput).toBe(expectedHome);
			expect(forced.cacheDirOutput).toBe(expectedDir);
			expect(forced.cacheDirEnv).toBe(expectedDir);
		},
	);

	posixIt(
		"supports clean cache-off runs via cache=none and falls back cleanly when RUNNER_TOOL_CACHE is unset",
		async () => {
			const pin = pinnedBunVersion();
			const noneRun = await runDetectStepRaw(pin, {
				cacheMode: "none",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-iad2",
			});
			expect(noneRun.exitCode).toBe(0);
			expect(noneRun.useActionsCache).toBe(false);
			expect(noneRun.restoreCache).toBe(false);
			expect(noneRun.localCachePersistent).toBe(false);
			expect(noneRun.cacheMode).toBe("none");
			expect(path.basename(noneRun.cacheDirEnv)).toMatch(/^bun-cache-none\./);
			expect(fs.existsSync(noneRun.cacheDirEnv)).toBe(true);

			const noToolCache = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-iad2",
				runnerToolCache: "",
			});
			expect(noToolCache.exitCode).toBe(0);
			expect(noToolCache.useActionsCache).toBe(false);
			expect(noToolCache.restoreCache).toBe(false);
			expect(noToolCache.localCachePersistent).toBe(false);
			expect(noToolCache.cacheMode).toBe("local");
			expect(path.basename(noToolCache.cacheDirEnv)).toMatch(/^bun-cache-local\./);
			expect(fs.existsSync(noToolCache.cacheDirEnv)).toBe(true);
		},
	);

	posixIt(
		"prunes only an over-ceiling per-runner local store with base-10 arithmetic while preserving sibling runners",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-prune-"));
			tempRoots.push(root);
			const toolCache = path.join(root, "tool-cache");
			const ownDir = path.join(toolCache, "veyyon-bun-cache", "veyyon-ci-de1");
			const siblingDir = path.join(toolCache, "veyyon-bun-cache", "veyyon-ci-de1-2");
			fs.mkdirSync(ownDir, { recursive: true });
			fs.mkdirSync(siblingDir, { recursive: true });
			const ownSentinel = path.join(ownDir, "stale.bin");
			const siblingSentinel = path.join(siblingDir, "keep.bin");
			fs.writeFileSync(ownSentinel, Buffer.alloc(16 * 1024, 0x41));
			fs.writeFileSync(siblingSentinel, "sibling-keep");
			const pin = pinnedBunVersion();

			// Leading-zero value "0999" must parse in base 10, never fail as invalid octal.
			const kept = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				maxKib: "0999",
			});
			expect(kept.exitCode).toBe(0);
			expect(kept.cachePruned).toBe(false);
			expect(fs.existsSync(ownSentinel)).toBe(true);
			expect(fs.existsSync(siblingSentinel)).toBe(true);

			// Leading-zero value "09" (9 KiB < 16 KiB) must parse as base 10 and trigger pruning.
			const pruned = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				maxKib: "09",
			});
			expect(pruned.exitCode).toBe(0);
			expect(pruned.cachePruned).toBe(true);
			expect(fs.existsSync(ownDir)).toBe(true);
			expect(fs.existsSync(ownSentinel)).toBe(false);
			expect(fs.existsSync(siblingSentinel)).toBe(true);
		},
	);

	posixIt(
		"recycles the persistent local store on 24h TTL expiry, future timestamps, or overflow stamps while preserving sibling runners",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-local-ttl-"));
			tempRoots.push(root);
			const toolCache = path.join(root, "tool-cache");
			const cacheParent = path.join(toolCache, "veyyon-bun-cache");
			const ownDir = path.join(cacheParent, "veyyon-ci-de1");
			const siblingDir = path.join(cacheParent, "veyyon-ci-de1-2");
			fs.mkdirSync(ownDir, { recursive: true });
			fs.mkdirSync(siblingDir, { recursive: true });
			const createdAt = 1_700_000_000;
			const stampFile = path.join(cacheParent, ".veyyon-ci-de1.created");
			fs.writeFileSync(stampFile, `${createdAt}\n`);
			const ownSentinel = path.join(ownDir, "old-pkg.tgz");
			const siblingSentinel = path.join(siblingDir, "keep.tgz");
			fs.writeFileSync(ownSentinel, "cached");
			fs.writeFileSync(siblingSentinel, "sibling-keep");
			const pin = pinnedBunVersion();

			const stillFresh = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				nowEpochSeconds: createdAt + 86_399,
			});
			expect(stillFresh.exitCode).toBe(0);
			expect(stillFresh.cachePruned).toBe(false);
			expect(fs.existsSync(ownSentinel)).toBe(true);

			const expired = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "self-hosted",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				nowEpochSeconds: createdAt + 86_400,
			});
			expect(expired.exitCode).toBe(0);
			expect(expired.cachePruned).toBe(true);
			expect(fs.existsSync(ownDir)).toBe(true);
			expect(fs.existsSync(ownSentinel)).toBe(false);
			expect(fs.existsSync(siblingSentinel)).toBe(true);
			expect(fs.readFileSync(stampFile, "utf8").trim()).toBe(String(createdAt + 86_400));

			// A future creation stamp (e.g. clock jump or tampered timestamp) must force a reset instead of disabling TTL.
			for (const badStamp of [String(createdAt + 60), "4102444800", "99999999999999999999"]) {
				fs.writeFileSync(ownSentinel, "stale-under-future-stamp");
				fs.writeFileSync(stampFile, `${badStamp}\n`);
				const reset = await runDetectStepRaw(pin, {
					cacheMode: "local",
					runnerEnvironment: "self-hosted",
					runnerName: "veyyon-ci-de1",
					runnerToolCache: toolCache,
					nowEpochSeconds: createdAt,
				});
				expect(reset.exitCode).toBe(0);
				expect(reset.cachePruned).toBe(true);
				expect(fs.existsSync(ownDir)).toBe(true);
				expect(fs.existsSync(ownSentinel)).toBe(false);
				expect(fs.existsSync(siblingSentinel)).toBe(true);
				expect(fs.readFileSync(stampFile, "utf8").trim()).toBe(String(createdAt));
			}
		},
	);

	posixIt(
		"normalizes runner names with spaces in local mode while rejecting traversal, separators, and control chars",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-spaces-"));
			tempRoots.push(root);
			const toolCache = path.join(root, "tool-cache");
			fs.mkdirSync(toolCache, { recursive: true });
			const canonicalToolCache = fs.realpathSync(toolCache);
			const pin = pinnedBunVersion();

			const spaced = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerEnvironment: "github-hosted",
				runnerName: "GitHub Actions 42",
				runnerToolCache: toolCache,
			});
			expect(spaced.exitCode).toBe(0);
			expect(spaced.localCachePersistent).toBe(true);
			expect(spaced.cacheDirEnv).toBe(path.join(canonicalToolCache, "veyyon-bun-cache", "GitHub_Actions_42"));
			expect(fs.existsSync(spaced.cacheDirEnv)).toBe(true);

			for (const badName of [
				"../escape",
				"foo/bar",
				"foo\\bar",
				"foo..bar",
				"foo\nbar",
				"foo\tbar",
				"trailing ",
				" leading",
			]) {
				const rejected = await runDetectStepRaw(pin, {
					cacheMode: "local",
					runnerName: badName,
					runnerToolCache: toolCache,
				});
				expect(rejected.exitCode).not.toBe(0);
				expect(rejected.stderr).toContain("not a safe basename");
			}
		},
	);

	posixIt("recovers gracefully when du fails on the local store instead of bricking the runner", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-du-fail-"));
		tempRoots.push(root);
		const toolCache = path.join(root, "tool-cache");
		const ownDir = path.join(toolCache, "veyyon-bun-cache", "veyyon-ci-de1");
		fs.mkdirSync(ownDir, { recursive: true });
		const staleFile = path.join(ownDir, "broken.bin");
		fs.writeFileSync(staleFile, "broken");
		const pin = pinnedBunVersion();

		const recovered = await runDetectStepRaw(pin, {
			cacheMode: "local",
			runnerEnvironment: "self-hosted",
			runnerName: "veyyon-ci-de1",
			runnerToolCache: toolCache,
			failingDu: true,
		});
		expect(recovered.exitCode).toBe(0);
		expect(recovered.cachePruned).toBe(true);
		expect(recovered.stderr).toContain("bun local cache size check failed");
		expect(fs.existsSync(ownDir)).toBe(true);
		expect(fs.existsSync(staleFile)).toBe(false);
	});

	posixIt(
		"rejects invalid cache mode, symlinked cache paths, symlinked stamps, and workspace containment",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-guards-"));
			tempRoots.push(root);
			const toolCache = path.join(root, "tool-cache");
			const outside = path.join(root, "outside");
			fs.mkdirSync(toolCache, { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			const outsideSentinel = path.join(outside, "untouched");
			fs.writeFileSync(outsideSentinel, "do-not-delete");
			const pin = pinnedBunVersion();

			const invalidMode = await runDetectStepRaw(pin, { cacheMode: "bogus" });
			expect(invalidMode.exitCode).not.toBe(0);
			expect(invalidMode.stderr).toContain("unsupported cache='bogus'");

			const parentLink = path.join(toolCache, "veyyon-bun-cache");
			fs.symlinkSync(outside, parentLink, "dir");
			const symlinkParent = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				maxKib: "0",
			});
			expect(symlinkParent.exitCode).not.toBe(0);
			expect(symlinkParent.stderr).toContain("must not be a symlink");
			expect(fs.existsSync(outsideSentinel)).toBe(true);

			fs.rmSync(parentLink);
			fs.mkdirSync(parentLink);
			fs.symlinkSync(outside, path.join(parentLink, "veyyon-ci-de1"), "dir");
			const symlinkLeaf = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
				maxKib: "0",
			});
			expect(symlinkLeaf.exitCode).not.toBe(0);
			expect(symlinkLeaf.stderr).toContain("must not be a symlink");
			expect(fs.existsSync(outsideSentinel)).toBe(true);

			fs.rmSync(path.join(parentLink, "veyyon-ci-de1"));
			fs.symlinkSync(outsideSentinel, path.join(parentLink, ".veyyon-ci-de1.created"));
			const symlinkStamp = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: toolCache,
			});
			expect(symlinkStamp.exitCode).not.toBe(0);
			expect(symlinkStamp.stderr).toContain("must not be a symlink");
			expect(fs.existsSync(outsideSentinel)).toBe(true);

			const insideWorkspace = await runDetectStepRaw(pin, {
				cacheMode: "local",
				runnerName: "veyyon-ci-de1",
				runnerToolCache: root,
				githubWorkspace: root,
			});
			expect(insideWorkspace.exitCode).not.toBe(0);
			expect(insideWorkspace.stderr).toContain("outside GITHUB_WORKSPACE");
		},
	);

	posixIt(
		"keeps Bun's default fast backend in local mode, discards damaged persistent local store on retry success, and emits metrics",
		() => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-opt79-deps-local-"));
			tempRoots.push(root);
			const toolCache = path.join(root, "tool-cache");
			const cacheParent = path.join(toolCache, "veyyon-bun-cache");
			const localStore = path.join(cacheParent, "veyyon-ci-de1");
			const siblingStore = path.join(cacheParent, "veyyon-ci-de1-2");
			const stampFile = path.join(cacheParent, ".veyyon-ci-de1.created");
			fs.mkdirSync(localStore, { recursive: true });
			fs.mkdirSync(siblingStore, { recursive: true });
			const siblingSentinel = path.join(siblingStore, "keep.tgz");
			fs.writeFileSync(siblingSentinel, "sibling-keep");

			// Cold local install uses default Bun backend (no --backend=copyfile slowdown).
			const cold = runDependenciesStep([0], {
				populateCache: false,
				cacheMode: "local",
				cacheDir: localStore,
				localCachePersistent: true,
				runnerToolCache: toolCache,
				runnerName: "veyyon-ci-de1",
			});
			expect(cold.exitCode).toBe(0);
			expect(cold.attempts).toBe(1);
			expect(cold.argsPerAttempt).toEqual(["install --frozen-lockfile"]);
			expect(cold.remainingRetryDirs).toEqual([]);
			expect(cold.stdout).toMatch(
				/BUN_INSTALL_METRICS status=0 elapsed_s=\d+ elapsed_ms=\d+ cache_mode=local cache_hit=false cache_state=cold retried=false cache_reset=false/,
			);

			// Warm local install uses default Bun backend and leaves store intact.
			const damagedFile = path.join(localStore, "corrupt-tarball.tgz");
			fs.writeFileSync(damagedFile, "corrupt-bytes");
			fs.writeFileSync(stampFile, "1700000000\n");
			const warm = runDependenciesStep([0], {
				populateCache: false,
				cacheMode: "local",
				cacheDir: localStore,
				localCachePersistent: true,
				runnerToolCache: toolCache,
				runnerName: "veyyon-ci-de1",
			});
			expect(warm.exitCode).toBe(0);
			expect(warm.argsPerAttempt).toEqual(["install --frozen-lockfile"]);
			expect(warm.stdout).toMatch(
				/BUN_INSTALL_METRICS status=0 .* cache_mode=local .* cache_state=warm retried=false cache_reset=false/,
			);
			expect(fs.existsSync(damagedFile)).toBe(true);

			// Clean-cache retry failure must NOT wipe the persistent store (could be registry outage or bad lockfile).
			const failedRetry = runDependenciesStep([1, 23], {
				populateCache: false,
				cacheMode: "local",
				cacheDir: localStore,
				localCachePersistent: true,
				runnerToolCache: toolCache,
				runnerName: "veyyon-ci-de1",
			});
			expect(failedRetry.exitCode).toBe(23);
			expect(failedRetry.attempts).toBe(2);
			expect(failedRetry.stdout).toMatch(/BUN_INSTALL_METRICS status=23 .* retried=true cache_reset=false/);
			expect(fs.existsSync(damagedFile)).toBe(true);

			// Clean-cache retry success proves local store corruption and MUST safely discard the damaged store.
			const recovered = runDependenciesStep([1, 0], {
				populateCache: false,
				cacheMode: "local",
				cacheDir: localStore,
				localCachePersistent: true,
				runnerToolCache: toolCache,
				runnerName: "veyyon-ci-de1",
			});
			expect(recovered.exitCode).toBe(0);
			expect(recovered.attempts).toBe(2);
			expect(recovered.remainingRetryDirs).toEqual([]);
			expect(recovered.argsPerAttempt[0]).toBe("install --frozen-lockfile");
			expect(recovered.argsPerAttempt[1]).toMatch(/^install --frozen-lockfile --cache-dir=.+bun-cache-retry\./);
			expect(recovered.stdout).toContain("::notice title=bun local store reset::");
			expect(recovered.stdout).toMatch(
				/BUN_INSTALL_METRICS status=0 .* cache_state=warm retried=true cache_reset=true/,
			);
			expect(fs.existsSync(localStore)).toBe(true);
			expect(fs.existsSync(damagedFile)).toBe(false);
			expect(fs.existsSync(stampFile)).toBe(false);
			expect(fs.existsSync(siblingSentinel)).toBe(true);

			// Timeout in local mode must skip retry and never discard the persistent store.
			const timeoutKeep = path.join(localStore, "healthy.tgz");
			fs.writeFileSync(timeoutKeep, "healthy");
			const timedOut = runDependenciesStep([124], {
				populateCache: false,
				cacheMode: "local",
				cacheDir: localStore,
				localCachePersistent: true,
				runnerToolCache: toolCache,
				runnerName: "veyyon-ci-de1",
			});
			expect(timedOut.exitCode).toBe(124);
			expect(timedOut.attempts).toBe(1);
			expect(timedOut.stdout).toMatch(/BUN_INSTALL_METRICS status=124 .* retried=false cache_reset=false/);
			expect(fs.existsSync(timeoutKeep)).toBe(true);
		},
	);

	it("gates actions/cache behind use_actions_cache and restore_cache and never caches node_modules in any workflow or action", () => {
		const action = Bun.YAML.parse(
			fs.readFileSync(".github/actions/bun-install/action.yml", "utf8"),
		) as CompositeAction;
		const cacheStep = action.runs.steps.find(step => step.id === "cache");
		expect(cacheStep?.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
		expect(cacheStep?.if).toBe(
			"steps.env.outputs.use_actions_cache == 'true' && steps.env.outputs.restore_cache == 'true'",
		);

		const githubFiles: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")) githubFiles.push(full);
			}
		};
		walk(path.join(".github", "workflows"));
		walk(path.join(".github", "actions"));
		expect(githubFiles.length).toBeGreaterThan(10);

		const offenders: string[] = [];
		for (const file of githubFiles.sort()) {
			const doc = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as WorkflowDocument;
			const allSteps: CompositeActionStep[] = [
				...(doc.runs?.steps ?? []),
				...Object.values(doc.jobs ?? {}).flatMap(job => job.steps ?? []),
			];
			for (const step of allSteps) {
				if (!/^actions\/cache(?:\/(?:restore|save))?@/.test(step.uses ?? "")) continue;
				const cachePath = String(step.with?.path ?? "");
				if (/\bnode_modules\b/.test(cachePath)) {
					offenders.push(`${file} (${step.name ?? step.id ?? "unnamed"}): ${cachePath}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	posixIt("hydrates baseline git blobs only on partial promisor checkouts before codegen", () => {
		const action = parseYaml(fs.readFileSync(".github/actions/bun-install/action.yml", "utf8")) as CompositeAction;
		const depsIndex = action.runs.steps.findIndex(step => step.id === "deps");
		const hydrateIndex = action.runs.steps.findIndex(
			step => step.name === "Hydrate baseline git blobs for partial clones",
		);
		const codegenIndex = action.runs.steps.findIndex(step => step.id === "codegen");
		expect(depsIndex).toBeGreaterThan(-1);
		expect(hydrateIndex).toBeGreaterThan(depsIndex);
		expect(codegenIndex).toBeGreaterThan(hydrateIndex);
		const hydrateStep = action.runs.steps[hydrateIndex];
		if (!hydrateStep?.run) throw new Error("bun-install action has no baseline hydration script");
		const hydrateRun = hydrateStep.run;

		const runHydrate = (promisor: boolean): { exitCode: number; bunCalls: string[] } => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "bun-hydrate-"));
			tempRoots.push(root);
			const binDir = path.join(root, "bin");
			const repoDir = path.join(root, "repo");
			fs.mkdirSync(binDir, { recursive: true });
			fs.mkdirSync(path.join(repoDir, "scripts"), { recursive: true });
			fs.writeFileSync(path.join(repoDir, "scripts", "git-baseline.ts"), "// stub\n");
			const callsFile = path.join(root, "bun-calls.txt");
			const fakeBun = path.join(binDir, "bun");
			fs.writeFileSync(fakeBun, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${callsFile}"\n`);
			fs.chmodSync(fakeBun, 0o755);

			spawnSync("git", ["init", "-q"], { cwd: repoDir, encoding: "utf8" });
			if (promisor) {
				spawnSync("git", ["config", "remote.origin.promisor", "true"], { cwd: repoDir, encoding: "utf8" });
			}
			const proc = spawnSync("bash", ["-eo", "pipefail", "-c", hydrateRun], {
				cwd: repoDir,
				env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
				encoding: "utf8",
				timeout: 15_000,
			});
			const bunCalls = fs.existsSync(callsFile)
				? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean)
				: [];
			return { exitCode: proc.status ?? 1, bunCalls };
		};

		const fullRepo = runHydrate(false);
		expect(fullRepo.exitCode).toBe(0);
		expect(fullRepo.bunCalls).toEqual([]);

		const partialRepo = runHydrate(true);
		expect(partialRepo.exitCode).toBe(0);
		expect(partialRepo.bunCalls).toEqual(["scripts/git-baseline.ts --fetch"]);
	});
});
