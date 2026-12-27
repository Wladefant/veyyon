// Regression tests for #369: Phase 2 memory consolidation must be isolated
// per project working directory. Before the fix, a single global job key
// caused all projects' stage1 outputs to be merged into whichever project
// triggered consolidation first.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectThreads, syncPhase2Artifacts } from "@veyyon/coding-agent/memory/local";
import { getMemoryRoot } from "@veyyon/coding-agent/memory/paths";
import {
	claimStage1Jobs,
	closeMemoryDb,
	enqueueGlobalWatermark,
	listStage1OutputsForGlobal,
	markStage1SucceededWithOutput,
	openMemoryDb,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@veyyon/coding-agent/memory/storage";
import { normalizeWindowsDriveLetter, stripWindowsExtendedLengthPathPrefix } from "@veyyon/utils/path";
import { restorePlatform, setPlatform } from "../../../utils/test/helpers/platform-override";

const CWD_A = "/projects/alpha";
const CWD_B = "/projects/beta";

describe("memory project isolation", () => {
	it("listStage1OutputsForGlobal filters by cwd", () => {
		const db = openMemoryDb(":memory:");
		try {
			upsertThreads(db, [
				{ id: "thread-a", updatedAt: 1000, rolloutPath: "/a.jsonl", cwd: CWD_A, sourceKind: "cli" },
				{ id: "thread-b", updatedAt: 1001, rolloutPath: "/b.jsonl", cwd: CWD_B, sourceKind: "cli" },
			]);

			// Insert stage1 outputs directly (bypassing job machinery)
			db.run("INSERT INTO stage1_outputs VALUES ('thread-a', 1000, 'alpha raw memory', 'alpha summary', null, 999)");
			db.run("INSERT INTO stage1_outputs VALUES ('thread-b', 1001, 'beta raw memory', 'beta summary', null, 999)");

			const aOutputs = listStage1OutputsForGlobal(db, 100, CWD_A);
			const bOutputs = listStage1OutputsForGlobal(db, 100, CWD_B);

			// Each project sees only its own outputs
			expect(aOutputs).toHaveLength(1);
			expect(aOutputs[0].rawMemory).toBe("alpha raw memory");
			expect(aOutputs[0].cwd).toBe(CWD_A);

			expect(bOutputs).toHaveLength(1);
			expect(bOutputs[0].rawMemory).toBe("beta raw memory");
			expect(bOutputs[0].cwd).toBe(CWD_B);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("enqueueGlobalWatermark creates separate job rows per project", () => {
		const db = openMemoryDb(":memory:");
		try {
			enqueueGlobalWatermark(db, 1000, CWD_A, { forceDirtyWhenNotAdvanced: true });
			enqueueGlobalWatermark(db, 1001, CWD_B, { forceDirtyWhenNotAdvanced: true });

			const jobs = db
				.query("SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global' ORDER BY job_key")
				.all() as { job_key: string }[];

			expect(jobs).toHaveLength(2);
			expect(jobs[0].job_key).toBe(`global:${CWD_A}`);
			expect(jobs[1].job_key).toBe(`global:${CWD_B}`);
		} finally {
			closeMemoryDb(db);
		}
	});

	it("tryClaimGlobalPhase2Job claims only the requested project's job", () => {
		const db = openMemoryDb(":memory:");
		try {
			enqueueGlobalWatermark(db, 1000, CWD_A, { forceDirtyWhenNotAdvanced: true });
			enqueueGlobalWatermark(db, 1001, CWD_B, { forceDirtyWhenNotAdvanced: true });

			// Claim project A
			const resultA = tryClaimGlobalPhase2Job(db, {
				workerId: "test-worker",
				leaseSeconds: 60,
				nowSec: 2000,
				cwd: CWD_A,
			});

			expect(resultA.kind).toBe("claimed");

			// Project B's job is still claimable — not affected by A's claim
			const resultB = tryClaimGlobalPhase2Job(db, {
				workerId: "test-worker",
				leaseSeconds: 60,
				nowSec: 2000,
				cwd: CWD_B,
			});

			expect(resultB.kind).toBe("claimed");

			// Attempting to re-claim A while it's running returns skipped_running
			const resultAAgain = tryClaimGlobalPhase2Job(db, {
				workerId: "test-worker-2",
				leaseSeconds: 60,
				nowSec: 2000,
				cwd: CWD_A,
			});

			expect(resultAAgain.kind).toBe("skipped_running");
		} finally {
			closeMemoryDb(db);
		}
	});
});

describe("Windows drive-letter case preservation in local memory", () => {
	beforeEach(() => {
		setPlatform("win32");
	});

	afterEach(() => {
		restorePlatform();
	});

	it("preserves legacy lowercase-drive threads, job keys, and rollout summaries when consolidating under uppercase C:\\", async () => {
		const db = openMemoryDb(":memory:");
		const memoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memory-win-case-"));
		try {
			// Seed pre-existing database rows written before drive-letter normalization.
			db.run(
				"INSERT INTO threads VALUES ('legacy-alpha', 1500, 'c:\\sessions\\legacy.jsonl', 'c:\\projects\\alpha', 'cli')",
			);
			db.run(
				"INSERT INTO threads VALUES ('canonical-alpha', 1600, 'C:\\sessions\\canonical.jsonl', 'C:\\projects\\alpha', 'cli')",
			);
			db.run(
				"INSERT INTO threads VALUES ('other-beta', 1700, 'C:\\sessions\\beta.jsonl', 'C:\\projects\\beta', 'cli')",
			);
			db.run("INSERT INTO stage1_outputs VALUES ('legacy-alpha', 1500, 'legacy raw', 'legacy summary', null, 1501)");
			db.run(
				"INSERT INTO stage1_outputs VALUES ('canonical-alpha', 1600, 'canonical raw', 'canonical summary', null, 1601)",
			);
			db.run("INSERT INTO stage1_outputs VALUES ('other-beta', 1700, 'beta raw', 'beta summary', null, 1701)");
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:c:\\projects\\alpha', 'pending', 3, 2000, 1000)",
			);

			const claimed = tryClaimGlobalPhase2Job(db, {
				workerId: "worker-win",
				leaseSeconds: 60,
				nowSec: 3000,
				cwd: "C:\\projects\\alpha",
			});
			expect(claimed.kind).toBe("claimed");
			if (claimed.kind === "claimed") {
				expect(claimed.claim.inputWatermark).toBe(2000);
			}

			const jobKeys = (
				db
					.query("SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global' ORDER BY job_key")
					.all() as Array<{
					job_key: string;
				}>
			).map(row => row.job_key);
			expect(jobKeys).toEqual(["global:C:\\projects\\alpha"]);

			const outputs = listStage1OutputsForGlobal(db, 100, "C:\\projects\\alpha");
			expect(outputs.map(row => row.threadId)).toEqual(["canonical-alpha", "legacy-alpha"]);
			expect(outputs.every(row => row.cwd === "C:\\projects\\alpha")).toBe(true);

			const summariesDir = path.join(memoryRoot, "rollout_summaries");
			await fs.mkdir(summariesDir, { recursive: true });
			await fs.writeFile(path.join(summariesDir, "legacy-alpha.md"), "previous legacy summary\n", "utf8");
			await fs.writeFile(path.join(summariesDir, "stale-pruned.md"), "obsolete\n", "utf8");

			await syncPhase2Artifacts(memoryRoot, outputs);

			const remainingFiles = (await fs.readdir(summariesDir)).sort();
			expect(remainingFiles).toEqual(["canonical-alpha.md", "legacy-alpha.md"]);
			const legacySummary = await fs.readFile(path.join(summariesDir, "legacy-alpha.md"), "utf8");
			expect(legacySummary).toContain("legacy summary");
			const rawMemories = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
			expect(rawMemories).toContain("legacy raw");
			expect(rawMemories).toContain("canonical raw");
			expect(rawMemories).not.toContain("beta raw");
		} finally {
			closeMemoryDb(db);
			await fs.rm(memoryRoot, { recursive: true, force: true });
		}
	});

	it("normalizes lowercase-drive and extended-length cwds in collectThreads, stage1 persistence, and memory roots", async () => {
		const db = openMemoryDb(":memory:");
		const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-win-collect-"));
		try {
			await fs.writeFile(
				path.join(sessionDir, "2026-01-01T00-00-00-000Z_lower-header.jsonl"),
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: "lower-header",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: "c:\\projects\\alpha",
				})}\n`,
				"utf8",
			);
			await fs.writeFile(
				path.join(sessionDir, "2026-01-01T00-00-01-000Z_verbatim-header.jsonl"),
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: "verbatim-header",
					timestamp: "2026-01-01T00:00:01.000Z",
					cwd: "\\\\?\\c:\\projects\\alpha",
				})}\n`,
				"utf8",
			);

			const collected = await collectThreads({ sessionManager: { getSessionDir: () => sessionDir } });
			expect(collected.map(thread => thread.id).sort()).toEqual(["lower-header", "verbatim-header"]);
			expect(collected.every(thread => thread.cwd === "C:\\projects\\alpha")).toBe(true);

			// Seed a legacy global job row before stage-1 completion so the nested SAVEPOINT
			// inside markStage1SucceededWithOutput merges it cleanly without failing.
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:c:\\projects\\alpha', 'done', 3, 1200, 1200)",
			);
			upsertThreads(db, [
				{
					id: "lower-header",
					updatedAt: 1000,
					rolloutPath: path.join(sessionDir, "2026-01-01T00-00-00-000Z_lower-header.jsonl"),
					cwd: "c:\\projects\\alpha",
					sourceKind: "cli",
				},
			]);
			const storedCwd = db.query("SELECT cwd FROM threads WHERE id = 'lower-header'").get() as {
				cwd: string;
			} | null;
			expect(storedCwd?.cwd).toBe("C:\\projects\\alpha");

			const claims = claimStage1Jobs(db, {
				nowSec: 5000,
				threadScanLimit: 10,
				maxRolloutsPerStartup: 5,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 0,
				leaseSeconds: 60,
				runningConcurrencyCap: 4,
				workerId: "worker-stage1",
			});
			expect(claims).toHaveLength(1);
			expect(claims[0].cwd).toBe("C:\\projects\\alpha");

			const saved = markStage1SucceededWithOutput(db, {
				threadId: claims[0].threadId,
				ownershipToken: claims[0].ownershipToken,
				sourceUpdatedAt: claims[0].sourceUpdatedAt,
				rawMemory: "normalized raw",
				rolloutSummary: "normalized summary",
				rolloutSlug: null,
				nowSec: 5001,
				cwd: "c:\\projects\\alpha",
			});
			expect(saved).toBe(true);

			const globalKeys = (
				db.query("SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global'").all() as Array<{
					job_key: string;
				}>
			).map(row => row.job_key);
			expect(globalKeys).toEqual(["global:C:\\projects\\alpha"]);

			expect(getMemoryRoot("/agent", "c:\\projects\\alpha")).toBe(getMemoryRoot("/agent", "C:\\projects\\alpha"));
			expect(getMemoryRoot("/agent", "\\\\?\\c:\\projects\\alpha")).toBe(
				getMemoryRoot("/agent", "C:\\projects\\alpha"),
			);
		} finally {
			closeMemoryDb(db);
			await fs.rm(sessionDir, { recursive: true, force: true });
		}
	});

	it("preserves dirty state when merging a dirty legacy lowercase-drive job row into a clean canonical row", () => {
		const db = openMemoryDb(":memory:");
		try {
			// Legacy row is dirty (100 > 0) while canonical row is clean (200 === 200).
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:c:\\projects\\alpha', 'pending', 3, 100, 0)",
			);
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:C:\\projects\\alpha', 'done', 3, 200, 200)",
			);

			const claimed = tryClaimGlobalPhase2Job(db, {
				workerId: "worker-merge-dirty",
				leaseSeconds: 60,
				nowSec: 3000,
				cwd: "C:\\projects\\alpha",
			});
			expect(claimed.kind).toBe("claimed");
			if (claimed.kind === "claimed") {
				expect(claimed.claim.inputWatermark).toBe(200);
			}

			const alphaKeys = (
				db
					.query(
						"SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global' AND job_key LIKE '%alpha%' ORDER BY job_key",
					)
					.all() as Array<{ job_key: string }>
			).map(row => row.job_key);
			expect(alphaKeys).toEqual(["global:C:\\projects\\alpha"]);

			// Merging two clean rows must stay clean (skipped_not_dirty).
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:c:\\projects\\clean', 'done', 3, 100, 100)",
			);
			db.run(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES ('memory_consolidate_global', 'global:C:\\projects\\clean', 'done', 3, 200, 200)",
			);

			const cleanClaim = tryClaimGlobalPhase2Job(db, {
				workerId: "worker-merge-clean",
				leaseSeconds: 60,
				nowSec: 3000,
				cwd: "C:\\projects\\clean",
			});
			expect(cleanClaim.kind).toBe("skipped_not_dirty");
		} finally {
			closeMemoryDb(db);
		}
	});

	it("keeps getMemoryRoot in exact parity with @veyyon/utils/path Windows prefix and drive normalization", () => {
		const cases = [
			"c:\\projects\\alpha",
			"C:\\projects\\alpha",
			"c:/projects/alpha",
			"c:",
			"\\\\?\\c:\\projects\\alpha",
			"\\\\?\\c:/projects/alpha",
			"\\\\??\\c:\\projects\\alpha",
			"\\\\??\\c:/projects/alpha",
			"//?/c:/projects/alpha",
			"\\\\?\\UNC\\server\\share\\alpha",
			"\\\\?\\unc\\server\\share\\alpha",
			"\\\\??\\UNC\\server\\share\\alpha",
			"\\\\??\\Unc\\server\\share\\alpha",
			"//?/UNC/server/share/alpha",
			"//?/unc/server/share/alpha",
			"a:1-2",
			"c:relative",
			"/projects/alpha",
		];

		for (const input of cases) {
			const canonical = normalizeWindowsDriveLetter(stripWindowsExtendedLengthPathPrefix(input, "win32"), "win32");
			expect(getMemoryRoot("/agent", input)).toBe(getMemoryRoot("/agent", canonical));
		}

		expect(path.basename(getMemoryRoot("/agent", "c:\\projects\\alpha"))).toBe("--C--projects-alpha--");
		expect(path.basename(getMemoryRoot("/agent", "c:"))).toBe("--C---");
		expect(getMemoryRoot("/agent", "c:")).toBe(getMemoryRoot("/agent", "C:"));
		expect(getMemoryRoot("/agent", "\\\\??\\c:\\projects\\alpha")).toBe(
			getMemoryRoot("/agent", "C:\\projects\\alpha"),
		);
		expect(getMemoryRoot("/agent", "\\\\?\\c:/projects/alpha")).toBe(getMemoryRoot("/agent", "C:/projects/alpha"));
		expect(getMemoryRoot("/agent", "//?/c:/projects/alpha")).toBe(getMemoryRoot("/agent", "C:/projects/alpha"));
		expect(getMemoryRoot("/agent", "\\\\?\\UNC\\server\\share\\alpha")).toBe(
			getMemoryRoot("/agent", "\\\\server\\share\\alpha"),
		);
		expect(getMemoryRoot("/agent", "\\\\?\\unc\\server\\share\\alpha")).toBe(
			getMemoryRoot("/agent", "\\\\server\\share\\alpha"),
		);
		expect(getMemoryRoot("/agent", "\\\\??\\UNC\\server\\share\\alpha")).toBe(
			getMemoryRoot("/agent", "\\\\server\\share\\alpha"),
		);
		expect(getMemoryRoot("/agent", "//?/UNC/server/share/alpha")).toBe(
			getMemoryRoot("/agent", "//server/share/alpha"),
		);
		expect(getMemoryRoot("/agent", "//?/unc/server/share/alpha")).toBe(
			getMemoryRoot("/agent", "//server/share/alpha"),
		);
		expect(path.basename(getMemoryRoot("/agent", "\\\\?\\UNC\\server\\share\\alpha"))).toBe(
			"---server-share-alpha--",
		);
		expect(getMemoryRoot("/agent", "a:1-2")).not.toBe(getMemoryRoot("/agent", "A:1-2"));
		expect(getMemoryRoot("/agent", "c:relative")).not.toBe(getMemoryRoot("/agent", "C:relative"));

		for (const posixPlatform of ["linux", "darwin"] as const) {
			setPlatform(posixPlatform);
			expect(getMemoryRoot("/agent", "c:\\projects\\alpha")).not.toBe(
				getMemoryRoot("/agent", "C:\\projects\\alpha"),
			);
			expect(getMemoryRoot("/agent", "c:")).not.toBe(getMemoryRoot("/agent", "C:"));
			expect(getMemoryRoot("/agent", "\\\\?\\c:\\projects\\alpha")).not.toBe(
				getMemoryRoot("/agent", "C:\\projects\\alpha"),
			);
			expect(getMemoryRoot("/agent", "//?/c:/projects/alpha")).not.toBe(
				getMemoryRoot("/agent", "C:/projects/alpha"),
			);
			expect(getMemoryRoot("/agent", "\\\\?\\UNC\\server\\share\\alpha")).not.toBe(
				getMemoryRoot("/agent", "\\\\server\\share\\alpha"),
			);
			expect(path.basename(getMemoryRoot("/agent", "/projects/alpha"))).toBe("--projects-alpha--");
			expect(path.basename(getMemoryRoot("/agent", "projects/alpha"))).toBe("--projects-alpha--");
		}
	});
});
