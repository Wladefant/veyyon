import * as path from "node:path";
import { Args, Command, Flags } from "@veyyon/utils/cli";
import { CliUsageError } from "@veyyon/utils/cli-usage-error";
import { runAntigravityCliTurn } from "../cli/antigravity-cli";

export default class Antigravity extends Command {
	static description = "Run a turn with Google's official Antigravity CLI over ACP";

	static args = {
		account: Args.string({ description: "Antigravity account route: standalone", required: true }),
		prompt: Args.string({ description: "Prompt to send to Antigravity", required: true }),
	};

	static flags = {
		binary: Flags.string({ description: "Absolute path to the Google-installed agy executable", required: true }),
		model: Flags.string({ description: "Exact Antigravity ACP model ID for this turn only" }),
	};

	static examples = ['veyyon antigravity standalone "Review the changes" --binary /absolute/path/to/agy'];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Antigravity);
		if (args.account !== "standalone") {
			throw new CliUsageError(
				"Select standalone. The Antigravity CLI does not support selecting a T3 Code account here.",
			);
		}
		const binary = flags.binary ?? "";
		const prompt = args.prompt ?? "";
		const name = path.basename(binary);
		if (
			!path.isAbsolute(binary) ||
			(process.platform === "win32" ? name.toLowerCase() !== "agy.exe" : name !== "agy")
		) {
			throw new CliUsageError(
				"--binary must be an absolute path to the official agy executable (agy.exe on Windows).",
			);
		}
		if (!prompt.trim()) throw new CliUsageError("Enter a nonempty prompt for Antigravity.");
		const model = flags.model?.trim();
		if (model === "") throw new CliUsageError("--model must name an Antigravity ACP model.");

		const cancel = new AbortController();
		const interrupt = () => cancel.abort();
		process.once("SIGINT", interrupt);
		try {
			process.exitCode = await runAntigravityCliTurn({
				binary,
				cwd: process.cwd(),
				prompt,
				model,
				signal: cancel.signal,
				text: chunk => process.stdout.write(chunk),
				status: message => process.stderr.write(`${message}\n`),
			});
		} finally {
			process.removeListener("SIGINT", interrupt);
		}
	}
}
