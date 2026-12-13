// Exercise the actual dispatch scripts against divergent Git history and PE headers, not a Windows runtime.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const addon = "veyyon_natives.win32-x64-baseline.node";
const native = `natives/bridge/bindings/native/${addon}`;
const binary = "packages/coding-agent/binaries/veyyon-windows-x64.exe";
const workflow = join(import.meta.dirname, "../.github/workflows/windows-qualification.yml");

function pe(dll: boolean) {
	const data = Buffer.alloc(512);
	data.write("MZ");
	data.writeUInt32LE(128, 60);
	data.write("PE\0\0", 128);
	data.writeUInt16LE(0x8664, 132);
	data.writeUInt16LE(dll ? 0x2002 : 2, 150);
	data.writeUInt16LE(0x20b, 152);
	return data;
}

describe.skipIf(process.platform !== "linux")("Windows qualification on the OVH controller", () => {
	let cwd: string;
	let source: string;
	let controller: string;
	let outside: string;
	let interior: string;
	let topic: string;
	let later: string;
	function git(...args: string[]) {
		return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	}
	function run(id: string, overrides: Record<string, string> = {}) {
		const config = Bun.YAML.parse(readFileSync(workflow, "utf8")) as {
			jobs: { qualify: { steps: { id?: string; run?: string }[] } };
		};
		const script = config.jobs.qualify.steps.find(step => step.id === id)?.run;
		if (!script) throw new Error(`Missing qualification step: ${id}`);
		return spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
			cwd,
			env: {
				...process.env,
				RUNNER_TEMP: cwd,
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: controller,
				GITHUB_WORKFLOW_SHA: controller,
				GITHUB_RUN_ID: "123",
				GITHUB_RUN_ATTEMPT: "2",
				EXPECTED_SHA: source,
				...overrides,
			},
		}).status;
	}
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "windows-qualification-"));
		git("init", "-q", "-b", "main");
		git("config", "user.name", "fixture");
		git("config", "user.email", "fixture@example.invalid");
		git("commit", "-qm", "source", "--allow-empty");
		source = git("rev-parse", "HEAD");
		git("checkout", "-qb", "topic");
		git("commit", "-qm", "interior", "--allow-empty");
		interior = git("rev-parse", "HEAD");
		git("commit", "-qm", "topic", "--allow-empty");
		topic = git("rev-parse", "HEAD");
		git("checkout", "-q", "main");
		git("merge", "--no-ff", "-qm", "merge topic", "topic");
		mkdirSync(join(cwd, ".github/actions/build-native"), { recursive: true });
		writeFileSync(join(cwd, ".github/actions/build-native/action.yml"), "controller");
		git("add", ".github");
		git("commit", "-qm", "controller");
		controller = git("rev-parse", "HEAD");
		git("commit", "-qm", "after dispatch", "--allow-empty");
		later = git("rev-parse", "HEAD");
		git("update-ref", "refs/remotes/origin/main", later);
		outside = git("commit-tree", "HEAD^{tree}", "-m", "unrelated");
		git("checkout", "-q", "--detach", controller);
	});
	afterEach(() => rmSync(cwd, { force: true, recursive: true }));

	test("merged topic commits and main revisions after dispatch are not eligible snapshots", () => {
		for (const sha of [interior, topic, later]) {
			expect(run("admit", { EXPECTED_SHA: sha })).toBe(1);
		}
		for (const sha of [interior, topic]) {
			expect(run("admit", { GITHUB_WORKFLOW_SHA: sha, GITHUB_SHA: sha })).toBe(1);
			expect(git("rev-parse", "HEAD")).toBe(controller);
		}
		expect(run("admit", { EXPECTED_SHA: controller })).toBe(0);
	});

	test("only a main controller can select a full merged source SHA", () => {
		for (const sha of [outside, source.slice(0, 10), "main", "0".repeat(40)]) {
			expect(run("admit", { EXPECTED_SHA: sha })).toBe(1);
		}
		expect(run("admit", { GITHUB_REF: "refs/heads/Main" })).toBe(1);
		expect(run("admit", { GITHUB_WORKFLOW_SHA: source })).toBe(1);
		expect(run("admit", { GITHUB_WORKFLOW_SHA: outside, GITHUB_SHA: outside })).toBe(1);
		expect(git("rev-parse", "HEAD")).toBe(controller);
		expect(run("admit")).toBe(0);
		expect(git("rev-parse", "HEAD")).toBe(source);
		expect(readFileSync(join(cwd, ".controller/action.yml"), "utf8")).toBe("controller");
	});

	test("only the exact source and both Windows x64 outputs qualify", () => {
		mkdirSync(join(cwd, "packages/coding-agent/binaries"), { recursive: true });
		mkdirSync(join(cwd, "natives/bridge/bindings/native"), { recursive: true });
		writeFileSync(join(cwd, native), pe(true));
		writeFileSync(join(cwd, binary), pe(false));
		expect(run("stage")).not.toBe(0);
		git("checkout", "-q", "--detach", source);
		for (const [file, dll] of [[native, true], [binary, false]] as const) {
			rmSync(join(cwd, file));
			expect(run("stage")).not.toBe(0);
			writeFileSync(join(cwd, file), pe(!dll));
			expect(run("stage")).not.toBe(0);
			writeFileSync(join(cwd, file), pe(dll));
		}
		expect(run("stage")).toBe(0);
		const dir = join(cwd, "qualification");
		expect(readdirSync(dir).sort()).toEqual(["SHA256SUMS", "identity.txt", "veyyon.exe", addon]);
		expect(readFileSync(join(dir, "identity.txt"), "utf8")).toBe(
			`source=${source}\ncontroller=${controller}\nrun_id=123\nattempt=2\n`,
		);
		const hash = (dll: boolean) => createHash("sha256").update(pe(dll)).digest("hex");
		expect(readFileSync(join(dir, "SHA256SUMS"), "utf8")).toBe(`${hash(false)}  veyyon.exe\n${hash(true)}  ${addon}\n`);
		execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir });
	});
});
