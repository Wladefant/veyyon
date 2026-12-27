#!/usr/bin/env bun
/**
 * Dry-run-by-default CLI runner for Veyyon's daily self-improvement turn and tool telemetry loop.
 * Reads consented local Veyyon JSONL session roots or Schema v1 JSONL exports over a closed UTC
 * 24-hour window `[end - 24h, end)`, computes deterministic cohort-isolated aggregates, and writes
 * a redacted daily digest without modifying existing session files, databases, secrets, or schedules.
 *
 * Usage:
 *   bun scripts/daily-improvement-loop.ts --store <dir> --end <utc-iso> --session-root <dir> --consent <json-file>
 */

import * as fs from "node:fs/promises";
import type { ConsentRecord } from "../packages/coding-agent/src/debug/daily-improvement/consent";
import {
	type DailyImprovementRunResult,
	runDailyImprovementLoop,
} from "../packages/coding-agent/src/debug/daily-improvement/runner";
import type {
	ActorKind,
	DailyImprovementEnvironment,
	FlowName,
} from "../packages/coding-agent/src/debug/daily-improvement/schema";

export interface DailyImprovementCliArgs {
	readonly storeDir: string;
	readonly windowEndIso: string;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly flow: FlowName;
	readonly sessionRoots: readonly string[];
	readonly schemaFiles: readonly string[];
	readonly consentFile?: string;
	readonly principalId?: string;
	readonly hmacSecretEnv: string;
	readonly saltEnv: string;
	readonly applyRetention: boolean;
	readonly rawPersistenceHold: boolean;
	readonly dryRun: boolean;
}

export function parseDailyImprovementCliArgs(argv: readonly string[]): DailyImprovementCliArgs {
	let storeDir = "";
	let windowEndIso = new Date().toISOString();
	let environment: DailyImprovementEnvironment = "local";
	let build = "local";
	let actorKind: ActorKind = "qa";
	let flow: FlowName = "FLOW-QA";
	const sessionRoots: string[] = [];
	const schemaFiles: string[] = [];
	let consentFile: string | undefined;
	let principalId: string | undefined;
	let hmacSecretEnv = "VEYYON_TELEMETRY_HMAC_SECRET";
	let saltEnv = "VEYYON_TELEMETRY_SESSION_SALT";
	let applyRetention = false;
	let rawPersistenceHold = false;
	let dryRun = true;

	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index] ?? "";
		const next = (): string => {
			const value = argv[++index];
			if (value === undefined || value.startsWith("--")) {
				throw new Error(`Missing value for ${flag}`);
			}
			return value;
		};
		switch (flag) {
			case "--store":
				storeDir = next();
				break;
			case "--end":
				windowEndIso = next();
				break;
			case "--env": {
				const raw = next();
				if (raw !== "local" && raw !== "staging" && raw !== "production") {
					throw new Error(`Invalid --env: ${raw}`);
				}
				environment = raw;
				break;
			}
			case "--build":
				build = next();
				break;
			case "--actor-kind": {
				const raw = next();
				if (raw !== "operator" && raw !== "qa" && raw !== "synthetic" && raw !== "real_user" && raw !== "unknown") {
					throw new Error(`Invalid --actor-kind: ${raw}`);
				}
				actorKind = raw;
				break;
			}
			case "--flow": {
				const raw = next();
				if (
					raw !== "FLOW-QA" &&
					raw !== "turn_tool_cycle" &&
					raw !== "session" &&
					raw !== "tool_execution" &&
					raw !== "telemetry" &&
					raw !== "unknown"
				) {
					throw new Error(`Invalid --flow: ${raw}`);
				}
				flow = raw;
				break;
			}
			case "--session-root":
				sessionRoots.push(next());
				break;
			case "--schema-file":
				schemaFiles.push(next());
				break;
			case "--consent":
				consentFile = next();
				break;
			case "--principal-id":
				principalId = next();
				break;
			case "--hmac-secret-env":
				hmacSecretEnv = next();
				break;
			case "--salt-env":
				saltEnv = next();
				break;
			case "--apply-retention":
				applyRetention = true;
				break;
			case "--raw-persistence-hold":
				rawPersistenceHold = true;
				break;
			case "--dry-run":
				dryRun = true;
				break;
			default:
				throw new Error(`Unknown CLI argument: ${flag}`);
		}
	}

	if (!storeDir.trim()) {
		throw new Error("--store <dir> is required");
	}
	return {
		storeDir,
		windowEndIso,
		environment,
		build,
		actorKind,
		flow,
		sessionRoots,
		schemaFiles,
		consentFile,
		principalId,
		hmacSecretEnv,
		saltEnv,
		applyRetention,
		rawPersistenceHold,
		dryRun,
	};
}

export async function runDailyImprovementCli(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DailyImprovementRunResult> {
	const parsed = parseDailyImprovementCliArgs(argv);
	let consentRecord: ConsentRecord | null = null;
	if (parsed.consentFile) {
		const raw = await fs.readFile(parsed.consentFile, "utf8");
		consentRecord = JSON.parse(raw) as ConsentRecord;
	}
	const hmacSecret = env[parsed.hmacSecretEnv];
	const telemetrySessionSalt = env[parsed.saltEnv] ?? "veyyon-dry-run-salt";
	return await runDailyImprovementLoop({
		repository: "Wladefant/veyyon",
		storeDir: parsed.storeDir,
		windowEndIso: parsed.windowEndIso,
		environment: parsed.environment,
		build: parsed.build,
		actorKind: parsed.actorKind,
		principalId: parsed.principalId,
		hmacSecret,
		telemetrySessionSalt,
		flow: parsed.flow,
		consentReader: () => consentRecord,
		gate: { rawPersistenceHold: parsed.rawPersistenceHold },
		env,
		sessionJsonlRoots: parsed.sessionRoots,
		schemaJsonlFiles: parsed.schemaFiles,
		dryRun: parsed.dryRun,
		applyRetention: parsed.applyRetention,
	});
}

if (import.meta.main) {
	runDailyImprovementCli(process.argv.slice(2))
		.then(result => {
			process.stdout.write(
				`${JSON.stringify(
					{
						window: result.window,
						coverage: result.coverage,
						analyzerStatus: result.analyzerStatus,
						digestJsonPath: result.digestJsonPath,
						digestMarkdownPath: result.digestMarkdownPath,
						watermarkAdvanced: result.watermarkAdvanced,
						actions: result.actions,
						restrictedIncidentCount: result.digest.restrictedIncidentCount,
					},
					null,
					2,
				)}\n`,
			);
		})
		.catch(error => {
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`daily-improvement-loop error: ${message}\n`);
			process.exitCode = 1;
		});
}
