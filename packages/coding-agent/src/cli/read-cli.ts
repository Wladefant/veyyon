/**
 * Read CLI command handler.
 *
 * Handles `veyyon read` — invokes the `read` agent tool against a path/URL and
 * prints the resulting content blocks exactly as the model would receive them
 * (including truncation/limit notices appended by the meta-notice wrapper).
 */
import { getProjectDir } from "@veyyon/utils";
import chalk from "chalk";
import { Settings } from "../config/settings";
import { initializeWithSettings } from "../discovery";
import { loadSkills } from "../extensibility/skills";
import type { ToolSession } from "../tools";
import { TOOL_EXECUTION_ENTRIES } from "../tools/core/execution-registry";
import { wrapToolWithMetaNotice } from "../tools/core/output-meta";
import { renderError } from "../tools/core/tool-errors";
import { ReadTool } from "../tools/fs/read";
import { EXIT_USAGE } from "./exit-codes";

export interface ReadCommandArgs {
	path: string;
}

export async function runReadCommand(cmd: ReadCommandArgs): Promise<void> {
	if (!cmd.path) {
		process.stderr.write(chalk.red("error: path is required\n"));
		process.exit(EXIT_USAGE);
	}

	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	initializeWithSettings(settings);

	const skills = cmd.path.toLowerCase().includes("skill://")
		? (
				await loadSkills({
					...settings.getGroup("skills"),
					cwd,
					disabledExtensions: settings.get("disabledExtensions"),
				})
			).skills
		: undefined;

	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings,
		skills,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};

	const tool = wrapToolWithMetaNotice(new ReadTool(session), session);

	try {
		// `veyyon read` has no session, so the call carries a policy-only frame:
		// the settings holding the standing refusals and nothing else.
		const result = await TOOL_EXECUTION_ENTRIES["cli.read"].invoke(
			tool,
			"veyyon-read",
			{ path: cmd.path },
			undefined,
			undefined,
			{ settings },
		);

		for (const block of result.content) {
			if (block.type === "text") {
				process.stdout.write(block.text);
				if (!block.text.endsWith("\n")) process.stdout.write("\n");
			} else if (block.type === "image") {
				const decodedBytes = Buffer.from(block.data, "base64").byteLength;
				process.stdout.write(
					chalk.dim(`[image content: ${block.mimeType}, ${decodedBytes} bytes base64-decoded]\n`),
				);
			}
		}

		// The tool leaves a binary/failed-conversion refusal as a non-isError
		// result so the agent keeps the `:raw` hint without retrying in a loop.
		// The CLI has no such loop, so report the refusal honestly: the read did
		// not deliver the file's content, so exit non-zero (a missing path already
		// exits 1). The bracketed notice above still explains why and how to retry.
		const details = result.details as { contentUnavailable?: { reason: string } } | undefined;
		if (details?.contentUnavailable) {
			process.exitCode = 1;
		}
	} catch (err) {
		process.stderr.write(`${chalk.red(renderError(err))}\n`);
		process.exit(1);
	}
}
