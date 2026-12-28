import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ReadCommandArgs, runReadCommand } from "@veyyon/coding-agent/cli/read-cli";
import { resetSettingsForTest } from "@veyyon/coding-agent/config/settings";
import { reset as resetDiscoveryCache } from "@veyyon/coding-agent/discovery";
import {
	captureRegistryForTests,
	type RegistrySnapshot,
	restoreRegistryForTests,
} from "@veyyon/coding-agent/discovery/capability";
import { getAgentDir, getProjectDir, removeSyncWithRetries, setProjectDir } from "@veyyon/utils";
import { useIsolatedConfigRoot } from "../helpers/isolated-agent-dir";

const configRootPath = useIsolatedConfigRoot();

let workspaceDir = "";
let previousProjectDir = "";
let registrySnapshot: RegistrySnapshot | undefined;

let stdout = "";
let stderr = "";
let exitCodeFromExit: number | undefined;

const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalExit = process.exit;
const originalExitCode = process.exitCode;

class ExitSignal extends Error {
	constructor(readonly code?: number) {
		super("exit");
		this.name = "ExitSignal";
	}
}

function stripAnsi(text: string): string {
	let result = "";
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
			let j = i + 2;
			while (j < text.length && text[j] !== "m") j++;
			i = j;
			continue;
		}
		result += text[i];
	}
	return result;
}

function captureStreams(): void {
	stdout = "";
	stderr = "";
	exitCodeFromExit = undefined;
	process.exitCode = 0;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += stripAnsi(chunk.toString());
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += stripAnsi(chunk.toString());
		return true;
	}) as typeof process.stderr.write;
	process.exit = ((code?: number) => {
		exitCodeFromExit = code;
		throw new ExitSignal(code);
	}) as typeof process.exit;
}

function restoreStreams(): void {
	process.stdout.write = originalStdoutWrite;
	process.stderr.write = originalStderrWrite;
	process.exit = originalExit;
	process.exitCode = originalExitCode ?? 0;
}

async function run(args: ReadCommandArgs): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	captureStreams();
	try {
		await runReadCommand(args);
		return {
			exitCode: typeof process.exitCode === "number" ? process.exitCode : 0,
			stdout,
			stderr,
		};
	} catch (err) {
		if (err instanceof ExitSignal) {
			return {
				exitCode: exitCodeFromExit ?? 1,
				stdout,
				stderr,
			};
		}
		throw err;
	} finally {
		restoreStreams();
	}
}

async function writeAgentConfig(yaml: string): Promise<void> {
	const configPath = path.join(getAgentDir(), "config.yml");
	await fsp.mkdir(path.dirname(configPath), { recursive: true });
	await fsp.writeFile(configPath, yaml, "utf-8");
}

async function writeNativeSkill(name: string, body: string): Promise<void> {
	const skillDir = path.join(getAgentDir(), "skills", name);
	await fsp.mkdir(skillDir, { recursive: true });
	await fsp.writeFile(
		path.join(skillDir, "SKILL.md"),
		`---\nname: ${name}\ndescription: Test skill ${name}\n---\n\n${body}\n`,
		"utf-8",
	);
}

beforeAll(() => {
	workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-read-cli-test-"));
	previousProjectDir = getProjectDir();
	setProjectDir(workspaceDir);
});

afterAll(() => {
	setProjectDir(previousProjectDir);
	if (workspaceDir && fs.existsSync(workspaceDir)) {
		removeSyncWithRetries(workspaceDir);
	}
});

beforeEach(() => {
	registrySnapshot = captureRegistryForTests();
	resetSettingsForTest();
	resetDiscoveryCache();
});

afterEach(() => {
	resetSettingsForTest();
	resetDiscoveryCache();
	if (registrySnapshot) {
		restoreRegistryForTests(registrySnapshot);
		registrySnapshot = undefined;
	}
});

describe("runReadCommand", () => {
	it("isolates agent directory inside the temp config root", () => {
		expect(configRootPath()).not.toBe("");
		expect(getAgentDir().startsWith(configRootPath())).toBe(true);
		expect(getAgentDir()).not.toContain(path.join(os.homedir(), ".veyyon"));
	});

	it("resolves skill:// from an opted-in provider and hides it when the provider is opted out", async () => {
		await writeNativeSkill("native-probe", "Native skill body sentinel.");

		// Opted in: native provider is enabled.
		await writeAgentConfig("disabledProviders: []\n");
		const allowed = await run({ path: "skill://native-probe" });
		expect(allowed.exitCode).toBe(0);
		expect(allowed.stderr).toBe("");
		expect(allowed.stdout).toContain("Native skill body sentinel.");

		// Opted out: native provider is disabled in settings.
		resetSettingsForTest();
		resetDiscoveryCache();
		await writeAgentConfig("disabledProviders:\n  - native\n");
		const blocked = await run({ path: "skill://native-probe" });
		expect(blocked.exitCode).toBe(1);
		expect(blocked.stderr).toContain("Unknown skill: native-probe");
		expect(blocked.stdout).not.toContain("Native skill body sentinel.");
	});

	it("reads plain file paths cleanly unchanged", async () => {
		await fsp.writeFile(path.join(workspaceDir, "sample.txt"), "alpha\nbeta\n", "utf-8");
		const result = await run({ path: "sample.txt" });
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain("1:alpha");
		expect(result.stdout).toContain("2:beta");
	});
});
