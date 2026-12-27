#!/usr/bin/env bun
/**
 * CLI measurement entry point for provider-bound tool context accounting (Refs #696).
 *
 * Captures actual serialized provider-bound request payloads across real tool sets,
 * task flat/batch modes, enabled-roster changes, edit modes, and MCP states without
 * sending network requests.
 */

import * as fs from "node:fs/promises";
import type { SettingPath } from "@veyyon/coding-agent/config/settings";
import { EDIT_MODES, type EditMode } from "@veyyon/coding-agent/utils/edit-mode";
import { errorMessage } from "@veyyon/utils";
import {
	buildDefaultToolContextMatrix,
	captureProviderBoundToolContext,
	captureToolContextMatrix,
	DEFAULT_CAPTURE_ENCODING,
	DEFAULT_CAPTURE_MODEL,
	NAMED_TOKENIZER_ENCODINGS,
	type NamedTokenizerEncoding,
	type ProviderBoundCaptureOptions,
	type ProviderBoundContextCapture,
	renderProviderBoundContextReport,
} from "../engine/context/provider-bound-tool-context";
import { type FlagGrammar, FlagValueError, flagChoice, flagText, parseFlags } from "../engine/plan/flag-grammar";

const TASK_MODES = ["batch", "flat"] as const;
const ROSTER_MODES = ["default", "expanded", "disabled"] as const;

export const PROVIDER_BOUND_TOOL_CONTEXT_FLAGS = {
	valued: {
		model: true,
		encoding: true,
		commit: true,
		"edit-mode": true,
		"task-mode": true,
		roster: true,
		out: true,
	},
	valueless: {
		matrix: true,
		json: true,
		"include-payload": true,
		help: true,
	},
} as const satisfies FlagGrammar;

const PROVIDER_BOUND_TOOL_CONTEXT_USAGE = `usage: bun measurements/provider-bound-tool-context.ts [options]

  Captures exact provider-bound payloads (system text, tool descriptions, schemas,
  model lists, and returned data) with characters, UTF-8 bytes, and named tokenizer
  tokens per tool at the provider boundary.

Options:
  --model <provider/id>        bundled model id (default: ${DEFAULT_CAPTURE_MODEL})
  --encoding <name>            tokenizer encoding: ${NAMED_TOKENIZER_ENCODINGS.join(" | ")} (default: ${DEFAULT_CAPTURE_ENCODING})
  --commit <sha>               40-hex commit SHA override (default: git HEAD)
  --matrix                     capture full variant matrix (task flat/batch, roster, edit modes, MCP)
  --edit-mode <mode>           edit mode: ${EDIT_MODES.join(" | ")} (single-capture mode)
  --task-mode <mode>           task mode: ${TASK_MODES.join(" | ")} (single-capture mode)
  --roster <preset>            roster preset: ${ROSTER_MODES.join(" | ")} (single-capture mode)
  --include-payload            embed full raw wire payload JSON in JSON output
  --json                       emit machine-readable JSON
  --out <file>                 write output to file instead of stdout
  --help                       show this help
`;

export interface ProviderBoundToolContextCliOptions {
	readonly model: string;
	readonly encoding: NamedTokenizerEncoding;
	readonly commit: string | undefined;
	readonly matrix: boolean;
	readonly editMode: EditMode;
	readonly taskMode: (typeof TASK_MODES)[number];
	readonly roster: (typeof ROSTER_MODES)[number];
	readonly includePayload: boolean;
	readonly json: boolean;
	readonly out: string | undefined;
	readonly help: boolean;
}

function optionalNonEmptyText(flags: Record<string, string>, key: string): string | undefined {
	if (flags[key] === undefined) return undefined;
	const value = flagText(flags, key);
	if (value === undefined || value.trim().length === 0) {
		throw new FlagValueError(`--${key} expects a non-empty value`);
	}
	return value;
}

function optionalStrictChoice<T extends string>(
	flags: Record<string, string>,
	key: string,
	choices: readonly T[],
): T | undefined {
	if (flags[key] === undefined) return undefined;
	const value = flagText(flags, key);
	if (value === undefined || value.trim().length === 0) {
		throw new FlagValueError(`--${key} expects one of ${choices.join(", ")}`);
	}
	return flagChoice(flags, key, choices);
}

export function parseProviderBoundToolContextArgs(argv: readonly string[]): ProviderBoundToolContextCliOptions {
	const flags = parseFlags([...argv], PROVIDER_BOUND_TOOL_CONTEXT_FLAGS);
	if (flags.help !== undefined) {
		return {
			model: DEFAULT_CAPTURE_MODEL,
			encoding: DEFAULT_CAPTURE_ENCODING,
			commit: undefined,
			matrix: false,
			editMode: "hashline",
			taskMode: "batch",
			roster: "default",
			includePayload: false,
			json: false,
			out: undefined,
			help: true,
		};
	}

	const model = optionalNonEmptyText(flags, "model") ?? DEFAULT_CAPTURE_MODEL;
	const encoding = optionalStrictChoice(flags, "encoding", NAMED_TOKENIZER_ENCODINGS) ?? DEFAULT_CAPTURE_ENCODING;
	const commit = optionalNonEmptyText(flags, "commit");
	const editMode = optionalStrictChoice(flags, "edit-mode", EDIT_MODES) ?? "hashline";
	const taskMode = optionalStrictChoice(flags, "task-mode", TASK_MODES) ?? "batch";
	const roster = optionalStrictChoice(flags, "roster", ROSTER_MODES) ?? "default";
	const out = optionalNonEmptyText(flags, "out");
	const matrix = flags.matrix !== undefined;
	const includePayload = flags["include-payload"] !== undefined;
	const json = flags.json !== undefined;

	if (matrix && (flags["edit-mode"] !== undefined || flags["task-mode"] !== undefined || flags.roster !== undefined)) {
		throw new FlagValueError(
			"--matrix cannot be combined with single-capture flags (--edit-mode, --task-mode, --roster).",
		);
	}
	if (includePayload && !json) {
		throw new FlagValueError("--include-payload requires --json.");
	}

	return {
		model,
		encoding,
		commit,
		matrix,
		editMode,
		taskMode,
		roster,
		includePayload,
		json,
		out,
		help: false,
	};
}

function buildSingleCaptureOptions(parsed: ProviderBoundToolContextCliOptions): ProviderBoundCaptureOptions {
	const settingsOverrides: Partial<Record<SettingPath, unknown>> = {
		"edit.mode": parsed.editMode,
		"agent.batch": parsed.taskMode === "batch",
	};
	if (parsed.roster === "expanded") {
		settingsOverrides["agent.agents"] = {
			deep: { enabled: true },
			scout: { enabled: true },
			reviewer: { enabled: true },
			librarian: { enabled: true },
		};
	} else if (parsed.roster === "disabled") {
		settingsOverrides["agent.agents"] = {
			deep: { enabled: false },
		};
	}
	return {
		variantId: `single-${parsed.taskMode}-${parsed.roster}-${parsed.editMode}`,
		model: parsed.model,
		encoding: parsed.encoding,
		...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
		settingsOverrides,
		includeRawPayload: parsed.includePayload,
	};
}

export async function runProviderBoundToolContextCli(argv: readonly string[]): Promise<number> {
	let parsed: ProviderBoundToolContextCliOptions;
	try {
		parsed = parseProviderBoundToolContextArgs(argv);
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n${PROVIDER_BOUND_TOOL_CONTEXT_USAGE}`);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(PROVIDER_BOUND_TOOL_CONTEXT_USAGE);
		return 0;
	}

	let captures: ProviderBoundContextCapture[];
	try {
		if (parsed.matrix) {
			const variants = buildDefaultToolContextMatrix({
				model: parsed.model,
				encoding: parsed.encoding,
				...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
				includeRawPayload: parsed.includePayload,
			});
			captures = await captureToolContextMatrix(variants);
		} else {
			captures = [await captureProviderBoundToolContext(buildSingleCaptureOptions(parsed))];
		}
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n`);
		return 1;
	}

	const output = parsed.json
		? `${JSON.stringify({ schemaVersion: 1, captures }, null, 2)}\n`
		: renderProviderBoundContextReport(captures);

	if (parsed.out) {
		await fs.writeFile(parsed.out, output, "utf8");
	} else {
		process.stdout.write(output);
	}
	return 0;
}

if (import.meta.main) {
	const exitCode = await runProviderBoundToolContextCli(process.argv.slice(2));
	if (exitCode !== 0) process.exit(exitCode);
}
