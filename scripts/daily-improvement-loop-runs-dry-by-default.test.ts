/**
 * WHY THIS SUITE EXISTS.
 *
 * Defends the offline dry-run-by-default CLI contract of `scripts/daily-improvement-loop.ts`:
 * required arguments fail loud, default execution never modifies external trackers or live
 * sessions, and a consented local session fixture produces a persisted redacted daily digest.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseDailyImprovementCliArgs, runDailyImprovementCli } from "./daily-improvement-loop";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("daily-improvement-loop CLI", () => {
	it("requires --store and defaults to dry-run local QA mode", () => {
		expect(() => parseDailyImprovementCliArgs([])).toThrow("--store <dir> is required");
		const parsed = parseDailyImprovementCliArgs(["--store", "/tmp/store", "--end", "2026-12-27T00:00:00.000Z"]);
		expect(parsed.dryRun).toBe(true);
		expect(parsed.environment).toBe("local");
		expect(parsed.actorKind).toBe("qa");
		expect(parsed.flow).toBe("FLOW-QA");
	});

	it("runs end to end in dry-run mode over a consented local session fixture and persists the daily digest", async () => {
		const root = await makeTempDir("di-cli");
		const sessionsDir = path.join(root, "sessions");
		const storeDir = path.join(root, "store");
		const consentFile = path.join(root, "consent.json");
		await fs.mkdir(sessionsDir, { recursive: true });

		const ts = "2026-12-26T15:00:00.000Z";
		await fs.writeFile(
			path.join(sessionsDir, "session-1.jsonl"),
			[
				JSON.stringify({ type: "session", version: 4, id: "cli-s1", timestamp: ts, cwd: "/repo" }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: ts,
					message: {
						role: "toolResult",
						toolCallId: "c1",
						toolName: "read",
						isError: true,
						content: [{ type: "text", text: "CANARY_OUTPUT_cli_secret" }],
						details: {},
						timestamp: Date.parse(ts),
					},
				}),
				JSON.stringify({
					type: "session_lifecycle",
					id: "l1",
					parentId: "m1",
					timestamp: ts,
					state: "ended",
					reason: "closed",
				}),
			].join("\n"),
			"utf8",
		);
		await fs.writeFile(
			consentFile,
			JSON.stringify({
				status: "opted_in",
				purpose: "daily_improvement",
				version: "v1",
				source: "qa_cli_consent_v1",
				cohort: "qa",
				environment: "local",
			}),
			"utf8",
		);

		const result = await runDailyImprovementCli(
			[
				"--store",
				storeDir,
				"--end",
				"2026-12-27T00:00:00.000Z",
				"--session-root",
				sessionsDir,
				"--consent",
				consentFile,
				"--principal-id",
				"qa-cli-principal",
			],
			{
				VEYYON_TELEMETRY_HMAC_SECRET: "cli-test-hmac-secret-12345678",
				VEYYON_TELEMETRY_SESSION_SALT: "cli-test-salt-1234",
				OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "none",
			},
		);

		expect(result.digest.dryRun).toBe(true);
		expect(result.watermarkAdvanced).toBe(false);
		expect(result.digestMarkdownPath.endsWith(".dry-run.md")).toBe(true);
		expect(result.coverage.status).toBe("complete");
		expect(result.actions.length).toBe(1);
		expect(result.actions[0]?.status).toBe("planned_dry_run");
		const digestMarkdown = await fs.readFile(result.digestMarkdownPath, "utf8");
		expect(digestMarkdown).toContain("# Daily Improvement Digest (2026-12-27)");
		expect(digestMarkdown).not.toContain("CANARY_OUTPUT_cli_secret");
		expect(digestMarkdown).not.toContain("qa-cli-principal");
	});
});
