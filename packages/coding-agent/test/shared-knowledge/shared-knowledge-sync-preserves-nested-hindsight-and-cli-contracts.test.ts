/**
 * WHY THIS SUITE EXISTS.
 *
 * `shared-knowledge` had in-repo contract gaps against issue #601:
 *   1. `applyHindsightReference` always wrote flat dotted keys (`hindsight.bankId`) without
 *      updating existing canonical nested or empty/comment-only `hindsight:` / `memory:` YAML
 *      blocks (which `SettingsStore.#expandDottedSettingKeys` blocks or overrides), did not
 *      fail closed on non-mapping `hindsight:` / `memory:` values, and `extractHindsightReference`
 *      disagreed with `SettingsStore` precedence (`hindsight.<key>` > flat > `memory.hindsight.<key>`)
 *      and explicit nested `null` shadowing.
 *   2. Local credentials (`hindsight.apiToken`) or a bare `memory.backend: hindsight` caused a
 *      false initial apply conflict, while a non-Hindsight `memory.backend` (`mnemopi`) with stale
 *      `hindsight.*` keys still exported Hindsight, and an empty/comments-only `config.yml` crashed export.
 *   3. `commands/knowledge.ts` declared `dryRun` instead of `--dry-run`, breaking the documented
 *      PC2 dry-run command, and `apply --json` / `diff --json` exited 0 on conflicts.
 *   4. `syncer.ts` dropped legacy baseline entries (without `itemDetails`) before comparison,
 *      `allowlist.ts` matched `Object.prototype` names (`constructor`, `toString`) via `in`, and
 *      `safe-fs.ts` needed to allow restricted outer parent ACLs above existing canonical roots
 *      while failing closed when an unreadable intermediate ancestor precedes a missing root.
 *
 * NOT CAUGHT: live remote Hindsight server reachability, operator trust-root publication, or
 * multi-machine hardware tests; this suite defends the offline in-repo catalog, SettingsStore,
 * bank-scoping, and registered CLI contracts deterministically.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@veyyon/utils";
import { Settings } from "../../src/config/settings";
import { computeBankScope } from "../../src/memory/hindsight/bank";
import { loadHindsightConfig } from "../../src/memory/hindsight/config";
import {
	applyHindsightReference,
	applyKnowledgeCatalog,
	computeSha256,
	exportKnowledgeCatalog,
	extractHindsightReference,
	readCatalog,
	validateSecurityAllowlist,
} from "../../src/shared-knowledge";
import { assertSafePath } from "../../src/shared-knowledge/safe-fs";
import type { ExportOptions, HindsightReferenceConfig } from "../../src/shared-knowledge/types";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

const CLI_ENTRY = path.resolve(import.meta.dirname, "..", "..", "src", "cli.ts");
const LOCAL_PC1_TOKEN = ["pc1", "local", "cred", "value"].join("-");
const LOCAL_PC2_TOKEN = ["pc2", "local", "cred", "value"].join("-");
const FAKE_SQLITE_BYTES = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.from([1, 2, 3, 4])]);

interface CliRunResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function runCliInHome(
	home: string,
	env: Record<string, string | undefined>,
	args: string[],
): Promise<CliRunResult> {
	const deferred = Promise.withResolvers<CliRunResult>();
	const spawnEnv: Record<string, string | undefined> = {
		...env,
		...(process.platform === "win32" ? { USERPROFILE: home } : {}),
	};
	const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
		env: spawnEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stdoutChunks: Buffer[] = [];
	const stderrChunks: Buffer[] = [];
	child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
	child.on("error", error => deferred.reject(error));
	child.on("close", code => {
		deferred.resolve({
			code: code ?? 1,
			stdout: Buffer.concat(stdoutChunks).toString("utf8"),
			stderr: Buffer.concat(stderrChunks).toString("utf8"),
		});
	});
	return deferred.promise;
}

describe("shared knowledge two-PC offline catalog and Hindsight authority convergence", () => {
	let tempRoot: string;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-601-sync-"));
	});

	afterEach(async () => {
		await removeWithRetries(tempRoot);
	});

	async function exportReviewed(planDir: string, options: ExportOptions) {
		const planPath = path.join(planDir, "review-plan.json");
		await exportKnowledgeCatalog({ ...options, planPath });
		return exportKnowledgeCatalog({ ...options, reviewedPlanPath: planPath });
	}

	it("converges both PCs on the shared Hindsight bank with PC1 offline, updates nested config.yml, and leaves Mnemopi untouched", async () => {
		const pc1Root = path.join(tempRoot, "pc1");
		const pc1Agent = path.join(pc1Root, "agent");
		const pc1Global = path.join(pc1Root, "global");
		const pc1Workflows = path.join(pc1Root, "workflows");
		const pc2Root = path.join(tempRoot, "pc2");
		const pc2Agent = path.join(pc2Root, "agent");
		const pc2Global = path.join(pc2Root, "global");
		const pc2Workflows = path.join(pc2Root, "workflows");
		const catalogDir = path.join(tempRoot, "catalog");
		const projectAlpha = path.join(tempRoot, "workspaces", "alpha");
		const projectBeta = path.join(tempRoot, "workspaces", "beta");

		for (const dir of [
			path.join(pc1Agent, "skills", "docs-first"),
			path.join(pc1Agent, "managed-skills", "auto-lint"),
			path.join(pc1Agent, "memories"),
			path.join(pc1Agent, "rules"),
			pc1Global,
			pc1Workflows,
			pc2Agent,
			pc2Global,
			pc2Workflows,
			projectAlpha,
			projectBeta,
		]) {
			await fs.mkdir(dir, { recursive: true });
		}

		// Seed PC1 with all 6 categories, canonical nested config.yml (including local apiToken), and local SQLite DBs.
		await fs.writeFile(path.join(pc1Agent, "skills", "docs-first", "SKILL.md"), "# Docs first\n");
		await fs.writeFile(path.join(pc1Agent, "managed-skills", "auto-lint", "SKILL.md"), "# Auto lint\n");
		await fs.writeFile(path.join(pc1Agent, "memories", "learned.md"), "- Verify before claim.\n");
		await fs.writeFile(path.join(pc1Agent, "rules", "style.md"), "# Style rules\n");
		await fs.writeFile(path.join(pc1Global, "AGENTS.md"), "# Global rules\n");
		await fs.writeFile(path.join(pc1Workflows, "check.py"), "print('ok')\n");
		await fs.writeFile(
			path.join(pc1Agent, "config.yml"),
			[
				"memory:",
				"  backend: hindsight",
				"hindsight:",
				"  apiUrl: https://hindsight.example.test",
				"  bankId: owner-shared-bank",
				"  bankIdPrefix: team",
				"  scoping: per-project-tagged",
				`  apiToken: ${LOCAL_PC1_TOKEN}`,
				"",
			].join("\n"),
		);
		await fs.writeFile(path.join(pc1Agent, "agent.db"), FAKE_SQLITE_BYTES);
		await fs.writeFile(path.join(pc1Agent, "memories", "mnemopi.db"), FAKE_SQLITE_BYTES);

		const exported = await exportReviewed(tempRoot, {
			agentDir: pc1Agent,
			globalDir: pc1Global,
			workflowsDir: pc1Workflows,
			outDir: catalogDir,
		});
		expect(exported.exportedCount).toBe(7);

		const verified = await readCatalog(catalogDir);
		const manifestText = JSON.stringify(verified.manifest);
		expect(manifestText).not.toContain(LOCAL_PC1_TOKEN);
		expect(manifestText).not.toContain("mnemopi.db");
		expect(manifestText).not.toContain("agent.db");

		// Load PC1's resolved Hindsight config through real SettingsStore before taking PC1 offline.
		const pc1Settings = await Settings.loadReadOnly({ agentDir: pc1Agent, cwd: projectAlpha });
		const pc1Hindsight = loadHindsightConfig(pc1Settings, {});
		const pc1ScopeAlpha = computeBankScope(pc1Hindsight, projectAlpha);

		// Simulate PC1 completely offline / unreachable before PC2 applies its local catalog.
		await fs.rm(pc1Root, { recursive: true, force: true });

		// PC2 already holds a canonical nested config.yml with its own local apiToken and local DBs.
		const pc2ConfigPath = path.join(pc2Agent, "config.yml");
		const pc2AgentDb = path.join(pc2Agent, "agent.db");
		const pc2MnemopiDb = path.join(pc2Agent, "mnemopi.db");
		await fs.writeFile(
			pc2ConfigPath,
			[
				"# PC2 machine header",
				"hindsight:",
				`  apiToken: ${LOCAL_PC2_TOKEN}`,
				"checkpoints:",
				"  enabled: true",
				"",
			].join("\n"),
		);
		await fs.writeFile(pc2AgentDb, FAKE_SQLITE_BYTES);
		await fs.writeFile(pc2MnemopiDb, FAKE_SQLITE_BYTES);

		const firstApply = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: pc2Agent,
			targetGlobalDir: pc2Global,
			targetWorkflowsDir: pc2Workflows,
		});
		expect(firstApply.success).toBe(true);
		expect(firstApply.appliedCount).toBe(7);

		// Real SettingsStore on PC2 must match PC1's bank/URL/scoping while keeping PC2's local token and header.
		const pc2SettingsV1 = await Settings.loadReadOnly({ agentDir: pc2Agent, cwd: projectAlpha });
		const pc2HindsightV1 = loadHindsightConfig(pc2SettingsV1, {});
		expect(pc2SettingsV1.get("memory.backend")).toBe("hindsight");
		expect(pc2HindsightV1.hindsightApiUrl).toBe(pc1Hindsight.hindsightApiUrl);
		expect(pc2HindsightV1.bankId).toBe(pc1Hindsight.bankId);
		expect(pc2HindsightV1.bankIdPrefix).toBe("team");
		expect(pc2HindsightV1.scoping).toBe("per-project-tagged");
		expect(pc2HindsightV1.hindsightApiToken).toBe(LOCAL_PC2_TOKEN);
		expect(computeBankScope(pc2HindsightV1, projectAlpha)).toEqual(pc1ScopeAlpha);
		expect(computeBankScope(pc2HindsightV1, projectAlpha).retainTags).toEqual(["project:alpha"]);
		expect(computeBankScope(pc2HindsightV1, projectBeta).retainTags).toEqual(["project:beta"]);
		expect(await fs.readFile(pc2ConfigPath, "utf8")).toContain("# PC2 machine header");
		expect(await fs.readFile(pc2ConfigPath, "utf8")).not.toContain("hindsight.bankId:");
		expect(await fs.readFile(pc2AgentDb)).toEqual(FAKE_SQLITE_BYTES);
		expect(await fs.readFile(pc2MnemopiDb)).toEqual(FAKE_SQLITE_BYTES);

		// Publish catalog v2 that rotates bankId, switches scoping to per-project, and drops bankIdPrefix.
		const catalogV2 = path.join(tempRoot, "catalog-v2");
		await exportReviewed(path.join(tempRoot, "plan-v2"), {
			outDir: catalogV2,
			categories: ["config"],
			hindsightConfig: {
				apiUrl: "https://hindsight-v2.example.test",
				bankId: "rotated-shared-bank",
				scoping: "per-project",
			},
		});

		const secondApply = await applyKnowledgeCatalog({
			catalogDir: catalogV2,
			targetAgentDir: pc2Agent,
			targetGlobalDir: pc2Global,
			targetWorkflowsDir: pc2Workflows,
			categories: ["config"],
		});
		expect(secondApply.success).toBe(true);

		// SettingsStore MUST observe the updated nested values, cleared prefix, and hard per-project isolation.
		const pc2SettingsV2 = await Settings.loadReadOnly({ agentDir: pc2Agent, cwd: projectAlpha });
		const pc2HindsightV2 = loadHindsightConfig(pc2SettingsV2, {});
		expect(pc2HindsightV2.hindsightApiUrl).toBe("https://hindsight-v2.example.test");
		expect(pc2HindsightV2.bankId).toBe("rotated-shared-bank");
		expect(pc2HindsightV2.bankIdPrefix).toBe("");
		expect(pc2HindsightV2.scoping).toBe("per-project");
		expect(pc2HindsightV2.hindsightApiToken).toBe(LOCAL_PC2_TOKEN);
		expect(computeBankScope(pc2HindsightV2, projectAlpha).bankId).toBe("rotated-shared-bank-alpha");
		expect(computeBankScope(pc2HindsightV2, projectBeta).bankId).toBe("rotated-shared-bank-beta");

		// Local edit to nested hindsight.bankId must be detected as a conflict when upstream also changes.
		const editedConfig = (await fs.readFile(pc2ConfigPath, "utf8")).replace(
			"rotated-shared-bank",
			"pc2-local-override",
		);
		await fs.writeFile(pc2ConfigPath, editedConfig);
		const catalogV3 = path.join(tempRoot, "catalog-v3");
		await exportReviewed(path.join(tempRoot, "plan-v3"), {
			outDir: catalogV3,
			categories: ["config"],
			hindsightConfig: {
				apiUrl: "https://hindsight-v2.example.test",
				bankId: "upstream-v3-bank",
				scoping: "per-project",
			},
		});
		await expect(
			applyKnowledgeCatalog({
				catalogDir: catalogV3,
				targetAgentDir: pc2Agent,
				targetGlobalDir: pc2Global,
				targetWorkflowsDir: pc2Workflows,
				categories: ["config"],
			}),
		).rejects.toThrow("Local Hindsight configuration conflict");
		expect(await fs.readFile(pc2ConfigPath, "utf8")).toBe(editedConfig);
	}, 90_000);

	it("skips Hindsight export on non-Hindsight or comment-only config.yml and refuses overwriting a Mnemopi target", async () => {
		const sourceAgent = path.join(tempRoot, "src-agent");
		const targetAgent = path.join(tempRoot, "dst-agent");
		const catalogDir = path.join(tempRoot, "catalog");
		await fs.mkdir(sourceAgent, { recursive: true });
		await fs.mkdir(targetAgent, { recursive: true });

		// Empty / comments-only config.yml must not crash export.
		await fs.writeFile(path.join(sourceAgent, "config.yml"), "# comment only\n");
		const emptyExport = await exportReviewed(path.join(tempRoot, "p1"), {
			agentDir: sourceAgent,
			outDir: catalogDir,
			categories: ["config"],
		});
		expect(emptyExport.exportedCount).toBe(0);
		expect(emptyExport.manifest.hindsightReference).toBeUndefined();

		// Explicit mnemopi backend with stale hindsight keys must not export Hindsight.
		await fs.writeFile(
			path.join(sourceAgent, "config.yml"),
			"memory:\n  backend: mnemopi\nhindsight:\n  apiUrl: https://stale.example.test\n  bankId: stale-bank\n",
		);
		const mnemopiExport = await exportReviewed(path.join(tempRoot, "p2"), {
			agentDir: sourceAgent,
			outDir: catalogDir,
			categories: ["config"],
		});
		expect(mnemopiExport.exportedCount).toBe(0);
		expect(mnemopiExport.manifest.hindsightReference).toBeUndefined();

		// Applying a Hindsight catalog onto a target configured for Mnemopi refuses without modifying config.yml.
		const hindsightCatalog = path.join(tempRoot, "hindsight-catalog");
		await exportReviewed(path.join(tempRoot, "p3"), {
			outDir: hindsightCatalog,
			categories: ["config"],
			hindsightConfig: { apiUrl: "https://hindsight.example.test", bankId: "shared-bank" },
		});
		const targetConfig = "memory:\n  backend: mnemopi\n";
		await fs.writeFile(path.join(targetAgent, "config.yml"), targetConfig);
		await expect(
			applyKnowledgeCatalog({ catalogDir: hindsightCatalog, targetAgentDir: targetAgent, categories: ["config"] }),
		).rejects.toThrow("Local memory backend conflict");
		expect(await fs.readFile(path.join(targetAgent, "config.yml"), "utf8")).toBe(targetConfig);

		// A target with memory.backend: hindsight + local apiToken (no reference fields) applies cleanly on first sync.
		const cleanTarget = path.join(tempRoot, "clean-hindsight-target");
		await fs.mkdir(cleanTarget, { recursive: true });
		await fs.writeFile(
			path.join(cleanTarget, "config.yml"),
			`memory:\n  backend: hindsight\nhindsight:\n  apiToken: ${LOCAL_PC2_TOKEN}\n`,
		);
		const applied = await applyKnowledgeCatalog({
			catalogDir: hindsightCatalog,
			targetAgentDir: cleanTarget,
			categories: ["config"],
		});
		expect(applied.success).toBe(true);
		const loaded = loadHindsightConfig(await Settings.loadReadOnly({ agentDir: cleanTarget }), {});
		expect(loaded.bankId).toBe("shared-bank");
		expect(loaded.hindsightApiToken).toBe(LOCAL_PC2_TOKEN);
	}, 90_000);

	it("honors legacy baselines without itemDetails for clean updates and admits Object.prototype asset names", async () => {
		expect(await validateSecurityAllowlist("skills/constructor/SKILL.md")).toEqual({ valid: true });
		expect(await validateSecurityAllowlist("rules/toString.md")).toEqual({ valid: true });

		const sourceAgent = path.join(tempRoot, "legacy-src");
		const targetAgent = path.join(tempRoot, "legacy-dst");
		const catalogDir = path.join(tempRoot, "legacy-catalog");
		await fs.mkdir(path.join(sourceAgent, "skills", "constructor"), { recursive: true });
		await fs.mkdir(path.join(targetAgent, "skills", "constructor"), { recursive: true });
		await fs.mkdir(path.join(targetAgent, "rules"), { recursive: true });

		const v1 = "# Constructor skill v1\n";
		const v2 = "# Constructor skill v2\n";
		await fs.writeFile(path.join(targetAgent, "skills", "constructor", "SKILL.md"), v1);
		await fs.writeFile(path.join(targetAgent, "rules", "toString.md"), "# Keep legacy unowned file\n");
		await fs.writeFile(
			path.join(targetAgent, ".knowledge-baseline.json"),
			JSON.stringify({
				schemaVersion: 1,
				appliedAt: "2026-01-01T00:00:00.000Z",
				baselineId: "legacy-0001",
				items: {
					"skills/constructor/SKILL.md": computeSha256(v1),
					"rules/toString.md": computeSha256("# Keep legacy unowned file\n"),
				},
			}),
		);

		await fs.writeFile(path.join(sourceAgent, "skills", "constructor", "SKILL.md"), v2);
		await exportReviewed(path.join(tempRoot, "legacy-plan"), {
			agentDir: sourceAgent,
			outDir: catalogDir,
			categories: ["skills"],
		});

		const result = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: targetAgent,
			targetGlobalDir: path.join(tempRoot, "legacy-global"),
			targetWorkflowsDir: path.join(tempRoot, "legacy-workflows"),
		});
		expect(result.success).toBe(true);
		expect(result.comparison.updates).toHaveLength(1);
		expect(result.comparison.deletes).toHaveLength(0);
		expect(await fs.readFile(path.join(targetAgent, "skills", "constructor", "SKILL.md"), "utf8")).toBe(v2);
		expect(await fs.readFile(path.join(targetAgent, "rules", "toString.md"), "utf8")).toBe(
			"# Keep legacy unowned file\n",
		);

		// A subsequent apply must validate the upgraded baseline cleanly (no stale legacy hash overwrite).
		const repeat = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: targetAgent,
			targetGlobalDir: path.join(tempRoot, "legacy-global"),
			targetWorkflowsDir: path.join(tempRoot, "legacy-workflows"),
		});
		expect(repeat.success).toBe(true);
		expect(repeat.appliedCount).toBe(0);
		expect(repeat.comparison.unchanged).toHaveLength(1);
	}, 90_000);

	it("accepts --dry-run and --dryRun without writing files and verifies catalogs via the registered CLI", async () => {
		const pc2 = hermeticSpawnEnv();
		try {
			const sourceAgent = path.join(tempRoot, "cli-src-a");
			const catalogDir = path.join(tempRoot, "cli-catalog-a");
			await fs.mkdir(path.join(sourceAgent, "skills", "cli-sync"), { recursive: true });
			await fs.writeFile(path.join(sourceAgent, "skills", "cli-sync", "SKILL.md"), "v1 from pc1\n");
			await exportReviewed(path.join(tempRoot, "cli-plan-a"), {
				agentDir: sourceAgent,
				outDir: catalogDir,
				categories: ["skills"],
			});

			const verifyRun = await runCliInHome(pc2.home, pc2.env, ["knowledge", "verify", catalogDir, "--json"]);
			expect(verifyRun.code).toBe(0);
			expect(JSON.parse(verifyRun.stdout)).toMatchObject({ valid: true, itemCount: 1 });

			const pc2Agent = path.join(pc2.home, ".veyyon", "profiles", "default", "agent");
			const pc2SkillPath = path.join(pc2Agent, "skills", "cli-sync", "SKILL.md");

			const dryRun = await runCliInHome(pc2.home, pc2.env, [
				"knowledge",
				"apply",
				"--from",
				catalogDir,
				"--dry-run",
				"--json",
			]);
			expect(dryRun.code).toBe(0);
			expect(JSON.parse(dryRun.stdout)).toMatchObject({ success: true, appliedCount: 1, writtenFiles: [] });
			await expect(fs.access(pc2SkillPath)).rejects.toThrow();

			const dryRunAlias = await runCliInHome(pc2.home, pc2.env, [
				"knowledge",
				"apply",
				"--from",
				catalogDir,
				"--dryRun",
			]);
			expect(dryRunAlias.code).toBe(0);
			await expect(fs.access(pc2SkillPath)).rejects.toThrow();

			const applyRun = await runCliInHome(pc2.home, pc2.env, ["knowledge", "apply", "--from", catalogDir]);
			expect(applyRun.code).toBe(0);
			expect(await fs.readFile(pc2SkillPath, "utf8")).toBe("v1 from pc1\n");
		} finally {
			pc2.cleanup();
		}
	}, 90_000);

	it("returns nonzero exit status for --json conflicts in diff and apply through the registered CLI", async () => {
		const pc2 = hermeticSpawnEnv();
		try {
			const sourceAgent = path.join(tempRoot, "cli-src-b");
			const catalogDir = path.join(tempRoot, "cli-catalog-b");
			const pc2Root = path.join(pc2.home, ".veyyon");
			const pc2Agent = path.join(pc2Root, "profiles", "default", "agent");
			await fs.mkdir(path.join(sourceAgent, "skills", "cli-sync"), { recursive: true });
			await fs.writeFile(path.join(sourceAgent, "skills", "cli-sync", "SKILL.md"), "v1 baseline\n");
			await exportReviewed(path.join(tempRoot, "cli-plan-b1"), {
				agentDir: sourceAgent,
				outDir: catalogDir,
				categories: ["skills"],
			});
			const initial = await applyKnowledgeCatalog({
				catalogDir,
				targetAgentDir: pc2Agent,
				targetGlobalDir: pc2Root,
				targetWorkflowsDir: path.join(pc2Root, "workflows"),
			});
			expect(initial.success).toBe(true);

			// Mutate both upstream catalog and PC2 local target to produce a divergent conflict.
			const pc2SkillPath = path.join(pc2Agent, "skills", "cli-sync", "SKILL.md");
			await fs.writeFile(path.join(sourceAgent, "skills", "cli-sync", "SKILL.md"), "v2 upstream\n");
			await exportReviewed(path.join(tempRoot, "cli-plan-b2"), {
				agentDir: sourceAgent,
				outDir: catalogDir,
				categories: ["skills"],
			});
			await fs.writeFile(pc2SkillPath, "v2 local pc2\n");

			const diffConflict = await runCliInHome(pc2.home, pc2.env, [
				"knowledge",
				"diff",
				"--from",
				catalogDir,
				"--json",
			]);
			expect(diffConflict.code).toBe(1);
			expect(JSON.parse(diffConflict.stdout)).toMatchObject({ canApply: false, hasConflicts: true });

			const dryConflict = await runCliInHome(pc2.home, pc2.env, [
				"knowledge",
				"apply",
				"--from",
				catalogDir,
				"--dry-run",
				"--json",
			]);
			expect(dryConflict.code).toBe(1);
			expect(JSON.parse(dryConflict.stdout)).toMatchObject({
				success: false,
				conflictCount: 1,
				conflictFiles: [],
			});

			const applyConflict = await runCliInHome(pc2.home, pc2.env, [
				"knowledge",
				"apply",
				"--from",
				catalogDir,
				"--json",
			]);
			expect(applyConflict.code).toBe(1);
			const conflictReport = JSON.parse(applyConflict.stdout) as {
				success: boolean;
				conflictCount: number;
				conflictFiles: string[];
			};
			expect(conflictReport.success).toBe(false);
			expect(conflictReport.conflictCount).toBe(1);
			expect(conflictReport.conflictFiles).toHaveLength(1);
			expect(await fs.readFile(pc2SkillPath, "utf8")).toBe("v2 local pc2\n");
			expect(await fs.readFile(conflictReport.conflictFiles[0]!, "utf8")).toBe("v2 upstream\n");
		} finally {
			pc2.cleanup();
		}
	}, 90_000);

	it("matches SettingsStore precedence (nested > flat > legacy) and lets explicit nested null shadow flat keys", async () => {
		const sourceAgent = path.join(tempRoot, "prec-src");
		const catalogDir = path.join(tempRoot, "prec-catalog");
		await fs.mkdir(sourceAgent, { recursive: true });

		// Combined legacy memory.hindsight + live flat hindsight.*: SettingsStore reads live flat keys, not memory.hindsight.
		await fs.writeFile(
			path.join(sourceAgent, "config.yml"),
			[
				"memory:",
				"  backend: hindsight",
				"  hindsight:",
				"    apiUrl: https://legacy.example.test",
				"    bankId: legacy-bank",
				"hindsight.apiUrl: https://flat.example.test",
				"hindsight.bankId: live-flat-bank",
				"",
			].join("\n"),
		);
		const liveSettings = loadHindsightConfig(await Settings.loadReadOnly({ agentDir: sourceAgent }), {});
		expect(liveSettings.hindsightApiUrl).toBe("https://flat.example.test");
		expect(liveSettings.bankId).toBe("live-flat-bank");

		const exported = await exportReviewed(path.join(tempRoot, "prec-plan"), {
			agentDir: sourceAgent,
			outDir: catalogDir,
			categories: ["config"],
		});
		expect(exported.manifest.hindsightReference?.apiUrl).toBe("https://flat.example.test");
		expect(exported.manifest.hindsightReference?.bankId).toBe("live-flat-bank");

		// Canonical nested hindsight.<key> still beats both flat and legacy.
		expect(
			extractHindsightReference({
				memory: { backend: "hindsight", hindsight: { bankId: "legacy-bank" } },
				"hindsight.bankId": "flat-bank",
				hindsight: { bankId: "top-bank" },
			})?.bankId,
		).toBe("top-bank");

		// Apply conflict detection must compare against live flat key, not dead memory.hindsight:
		// incoming matching legacy-bank must be rejected rather than clobbering live-flat-bank.
		const targetAgent = path.join(tempRoot, "prec-dst");
		await fs.mkdir(targetAgent, { recursive: true });
		const targetConfigPath = path.join(targetAgent, "config.yml");
		const targetRaw = [
			"memory:",
			"  backend: hindsight",
			"  hindsight:",
			"    bankId: legacy-bank",
			"hindsight.bankId: live-flat-bank",
			"",
		].join("\n");
		await fs.writeFile(targetConfigPath, targetRaw);

		const legacyCatalog = path.join(tempRoot, "prec-legacy-catalog");
		await exportReviewed(path.join(tempRoot, "prec-legacy-plan"), {
			outDir: legacyCatalog,
			categories: ["config"],
			hindsightConfig: { bankId: "legacy-bank" },
		});
		await expect(
			applyKnowledgeCatalog({ catalogDir: legacyCatalog, targetAgentDir: targetAgent, categories: ["config"] }),
		).rejects.toThrow("Local Hindsight configuration conflict");
		expect(await fs.readFile(targetConfigPath, "utf8")).toBe(targetRaw);

		// Applying a catalog that matches the live flat key migrates cleanly to canonical nested hindsight: and removes stale keys.
		const matchingCatalog = path.join(tempRoot, "prec-match-catalog");
		await exportReviewed(path.join(tempRoot, "prec-match-plan"), {
			outDir: matchingCatalog,
			categories: ["config"],
			hindsightConfig: { bankId: "live-flat-bank" },
		});
		const migrated = await applyKnowledgeCatalog({
			catalogDir: matchingCatalog,
			targetAgentDir: targetAgent,
			categories: ["config"],
		});
		expect(migrated.success).toBe(true);
		const migratedRaw = await fs.readFile(targetConfigPath, "utf8");
		expect(migratedRaw).not.toContain("hindsight.bankId:");
		expect(loadHindsightConfig(await Settings.loadReadOnly({ agentDir: targetAgent }), {}).bankId).toBe(
			"live-flat-bank",
		);

		// Explicit nested null (hindsight:\n  bankId:) shadows dropped flat hindsight.bankId on export and extraction.
		const nullShadowAgent = path.join(tempRoot, "null-shadow-src");
		const nullShadowCatalog = path.join(tempRoot, "null-shadow-catalog");
		await fs.mkdir(nullShadowAgent, { recursive: true });
		await fs.writeFile(
			path.join(nullShadowAgent, "config.yml"),
			[
				"memory:",
				"  backend: hindsight",
				"hindsight:",
				"  apiUrl: https://top.example.test",
				"  bankId:",
				"hindsight.bankId: dropped-flat-bank",
				"",
			].join("\n"),
		);
		expect(loadHindsightConfig(await Settings.loadReadOnly({ agentDir: nullShadowAgent }), {}).bankId).not.toBe(
			"dropped-flat-bank",
		);
		const nullShadowExport = await exportReviewed(path.join(tempRoot, "null-shadow-plan"), {
			agentDir: nullShadowAgent,
			outDir: nullShadowCatalog,
			categories: ["config"],
		});
		expect(nullShadowExport.manifest.hindsightReference?.apiUrl).toBe("https://top.example.test");
		expect(nullShadowExport.manifest.hindsightReference?.bankId).toBeUndefined();
		expect(
			extractHindsightReference({
				memory: { backend: null },
				"memory.backend": "hindsight",
			}),
		).toBeUndefined();
	}, 90_000);

	it("populates empty and comment-only memory/hindsight YAML blocks in place and refuses non-mapping blocks", async () => {
		const catalogDir = path.join(tempRoot, "null-parent-catalog");
		await exportReviewed(path.join(tempRoot, "null-parent-plan"), {
			outDir: catalogDir,
			categories: ["config"],
			hindsightConfig: {
				apiUrl: "https://hindsight.example.test",
				bankId: "shared-bank",
			},
		});

		// Case 1: bare empty `memory:` and `hindsight:` blocks (parse as null).
		const emptyBlocksAgent = path.join(tempRoot, "empty-blocks-dst");
		await fs.mkdir(emptyBlocksAgent, { recursive: true });
		await fs.writeFile(path.join(emptyBlocksAgent, "config.yml"), "memory:\nhindsight:\n");
		const emptyResult = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: emptyBlocksAgent,
			categories: ["config"],
		});
		expect(emptyResult.success).toBe(true);
		const emptyAfter = await fs.readFile(path.join(emptyBlocksAgent, "config.yml"), "utf8");
		expect(emptyAfter).not.toContain("hindsight.bankId:");
		expect(emptyAfter).not.toContain("memory.backend:");
		const emptySettings = await Settings.loadReadOnly({ agentDir: emptyBlocksAgent });
		expect(emptySettings.get("memory.backend")).toBe("hindsight");
		const emptyHindsight = loadHindsightConfig(emptySettings, {});
		expect(emptyHindsight.hindsightApiUrl).toBe("https://hindsight.example.test");
		expect(emptyHindsight.bankId).toBe("shared-bank");

		// Case 2: comment-only `memory:` and `hindsight:` blocks preserve comments and load through SettingsStore.
		const commentBlocksAgent = path.join(tempRoot, "comment-blocks-dst");
		await fs.mkdir(commentBlocksAgent, { recursive: true });
		await fs.writeFile(
			path.join(commentBlocksAgent, "config.yml"),
			[
				"# machine header",
				"memory:",
				"  # backend selected by catalog",
				"hindsight:",
				"  # apiToken: set via environment",
				"checkpoints:",
				"  enabled: true",
				"",
			].join("\n"),
		);
		const commentResult = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: commentBlocksAgent,
			categories: ["config"],
		});
		expect(commentResult.success).toBe(true);
		const commentAfter = await fs.readFile(path.join(commentBlocksAgent, "config.yml"), "utf8");
		expect(commentAfter).toContain("# machine header");
		expect(commentAfter).toContain("# backend selected by catalog");
		expect(commentAfter).toContain("# apiToken: set via environment");
		expect(commentAfter).not.toContain("hindsight.bankId:");
		const commentSettings = await Settings.loadReadOnly({ agentDir: commentBlocksAgent });
		expect(commentSettings.get("memory.backend")).toBe("hindsight");
		expect(loadHindsightConfig(commentSettings, {}).bankId).toBe("shared-bank");

		// Case 3: comment-only `hindsight:` alone (no `memory:` block yet).
		const hindsightOnlyAgent = path.join(tempRoot, "hindsight-only-dst");
		await fs.mkdir(hindsightOnlyAgent, { recursive: true });
		await fs.writeFile(path.join(hindsightOnlyAgent, "config.yml"), "hindsight:\n  # apiToken: keep note\n");
		const hindsightOnlyResult = await applyKnowledgeCatalog({
			catalogDir,
			targetAgentDir: hindsightOnlyAgent,
			categories: ["config"],
		});
		expect(hindsightOnlyResult.success).toBe(true);
		expect(await fs.readFile(path.join(hindsightOnlyAgent, "config.yml"), "utf8")).toContain("# apiToken: keep note");
		const hindsightOnlySettings = await Settings.loadReadOnly({ agentDir: hindsightOnlyAgent });
		expect(hindsightOnlySettings.get("memory.backend")).toBe("hindsight");
		expect(loadHindsightConfig(hindsightOnlySettings, {}).bankId).toBe("shared-bank");

		// Case 4: non-null scalar or sequence `hindsight:` / `memory:` / `memory.hindsight:` fails closed without writing.
		const brokenConfigs = [
			'hindsight: "bad"\n',
			"hindsight:\n  - not-a-mapping\n",
			'memory: "bad"\n',
			"memory:\n  - not-a-mapping\n",
			'memory:\n  backend: hindsight\n  hindsight: "bad"\n',
		];
		for (const [index, broken] of brokenConfigs.entries()) {
			const brokenAgent = path.join(tempRoot, `broken-dst-${index}`);
			await fs.mkdir(brokenAgent, { recursive: true });
			const brokenPath = path.join(brokenAgent, "config.yml");
			await fs.writeFile(brokenPath, broken);
			await expect(
				applyKnowledgeCatalog({ catalogDir, targetAgentDir: brokenAgent, categories: ["config"] }),
			).rejects.toThrow(/Invalid .* configuration block: expected a mapping/);
			expect(await fs.readFile(brokenPath, "utf8")).toBe(broken);
		}
		const validRef: HindsightReferenceConfig = {
			backend: "hindsight",
			_referenceNotice:
				"Shared Hindsight configuration reference only. Contains no credentials. No database migration is performed.",
			apiUrl: "https://hindsight.example.test",
			bankId: "shared-bank",
		};
		expect(() => applyHindsightReference(validRef, { hindsight: "bad" })).toThrow(
			"Invalid hindsight configuration block: expected a mapping",
		);
		expect(() => applyHindsightReference(validRef, { memory: ["bad"] })).toThrow(
			"Invalid memory configuration block: expected a mapping",
		);
	}, 90_000);

	it("fails closed when an intermediate ancestor is unreadable before a missing managed root", async () => {
		const parentDir = path.join(tempRoot, "p");
		const outsideDir = path.join(tempRoot, "elsewhere");
		const junctionPath = path.join(parentDir, "j");
		const missingRoot = path.join(junctionPath, "newroot");
		await fs.mkdir(parentDir, { recursive: true });
		await fs.mkdir(outsideDir, { recursive: true });
		await fs.symlink(outsideDir, junctionPath, "junction");

		const makePermissionError = (code: "EPERM" | "EACCES"): NodeJS.ErrnoException => {
			const error = new Error(`${code}: operation not permitted`) as NodeJS.ErrnoException;
			error.code = code;
			return error;
		};

		const makeBlockingLstat = (blockedPath: string, code: "EPERM" | "EACCES"): typeof fs.lstat => {
			const normalizedBlocked = path.resolve(blockedPath).toLowerCase();
			return ((targetPath, options) => {
				if (path.resolve(String(targetPath)).toLowerCase() === normalizedBlocked) {
					return Promise.reject(makePermissionError(code));
				}
				return fs.lstat(targetPath, options);
			}) as typeof fs.lstat;
		};

		// Unreadable intermediate junction before a missing root must fail closed even though `p` above it was verified.
		await expect(
			assertSafePath(missingRoot, missingRoot, { lstat: makeBlockingLstat(junctionPath, "EPERM") }),
		).rejects.toThrow("Unable to verify canonical managed root path");
		await expect(
			assertSafePath(missingRoot, missingRoot, { lstat: makeBlockingLstat(junctionPath, "EACCES") }),
		).rejects.toThrow("Unable to verify canonical managed root path");
		await expect(fs.access(path.join(outsideDir, "newroot"))).rejects.toThrow();

		// If a child exists beneath the unreadable junction, canonical realpath verification still catches the alias.
		const existingOutside = path.join(outsideDir, "existing");
		await fs.mkdir(existingOutside, { recursive: true });
		const existingThroughJunction = path.join(junctionPath, "existing");
		await expect(
			assertSafePath(existingThroughJunction, existingThroughJunction, {
				lstat: makeBlockingLstat(junctionPath, "EPERM"),
			}),
		).rejects.toThrow("Reparse or aliased destination refused");

		// A legitimate restricted outer parent above an existing canonical managed root still succeeds.
		const restrictedParent = path.join(tempRoot, "restricted");
		const canonicalRoot = path.join(restrictedParent, "managed");
		await fs.mkdir(canonicalRoot, { recursive: true });
		await expect(
			assertSafePath(canonicalRoot, path.join(canonicalRoot, "skills", "new.md"), {
				lstat: makeBlockingLstat(restrictedParent, "EACCES"),
			}),
		).resolves.toBeUndefined();

		// An unreadable managed root itself (not a strict ancestor) must reject immediately with the permission error.
		await expect(
			assertSafePath(canonicalRoot, canonicalRoot, { lstat: makeBlockingLstat(canonicalRoot, "EACCES") }),
		).rejects.toThrow("EACCES");
	}, 90_000);
});
