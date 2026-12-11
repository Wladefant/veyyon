import * as path from "node:path";
import { Args, Command, Flags } from "@veyyon/utils/cli";
import { CliUsageError } from "@veyyon/utils/cli-usage-error";
import { runAntigravityCliTurn } from "../cli/antigravity-cli";

export default class Antigravity extends Command {
	static description = "Run a turn with Google's official Antigravity CLI over ACP";

	static args = {
		account: Args.string({ description: "Antigravity account route: standalone or profile", required: true }),
		prompt: Args.string({ description: "Prompt to send to Antigravity", required: true }),
	};

	static flags = {
		binary: Flags.string({ description: "Absolute path to the Google-installed agy executable", required: true }),
		model: Flags.string({ description: "Exact Antigravity ACP model ID for this turn only" }),
		"profile-dir": Flags.string({ description: "Absolute path to an existing native Antigravity app-data directory" }),
		"account-sha256": Flags.string({ description: "SHA-256 of the trimmed, lowercase Google account address" }),
	};

	static examples = ['veyyon antigravity standalone "Review the changes" --binary /absolute/path/to/agy'];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Antigravity);
		if (args.account !== "standalone" && args.account !== "profile") {
			throw new CliUsageError("Select standalone or profile. T3 Code account names are not accepted.");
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
		const directory = flags["profile-dir"];
		const accountSha256 = flags["account-sha256"];
		if (args.account === "profile") {
			if (
				!directory ||
				!path.isAbsolute(directory) ||
				!accountSha256 ||
				!/^[a-f0-9]{64}$/.test(accountSha256) ||
				!model
			) {
				throw new CliUsageError(
					"Select profile with an absolute --profile-dir, a lowercase --account-sha256, and --model.",
				);
			}
		} else if (directory !== undefined || accountSha256 !== undefined) {
			throw new CliUsageError("Select profile to use --profile-dir or --account-sha256.");
		}

		const cancel = new AbortController();
		const interrupt = () => cancel.abort();
		process.once("SIGINT", interrupt);
		try {
			process.exitCode = await runAntigravityCliTurn({
				binary,
				cwd: process.cwd(),
				prompt,
				model,
				profile: directory && accountSha256 ? { directory, accountSha256 } : undefined,
				signal: cancel.signal,
				text: chunk => process.stdout.write(chunk),
				status: message => process.stderr.write(`${message}\n`),
			});
		} finally {
			process.removeListener("SIGINT", interrupt);
		}
	}
}
