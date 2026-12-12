import * as path from "node:path";
import { Args, Command, Flags } from "@veyyon/utils/cli";
import { CliUsageError } from "@veyyon/utils/cli-usage-error";
import { runAntigravityCliTurn } from "../cli/antigravity-cli";

export default class Antigravity extends Command {
	static description = "Run a turn with Google's official Antigravity CLI over ACP";

	static args = {
		account: Args.string({ description: "Antigravity account route: profile", required: true }),
		prompt: Args.string({ description: "Prompt to send to Antigravity", required: true }),
	};

	static flags = {
		binary: Flags.string({ description: "Absolute path to the Google-installed agy executable", required: true }),
		model: Flags.string({ description: "Exact Antigravity ACP model ID for this turn only", required: true }),
		"profile-dir": Flags.string({
			description: "Absolute path to an existing native Antigravity app-data directory",
			required: true,
		}),
		"account-sha256": Flags.string({
			description: "SHA-256 of the trimmed, lowercase Google account address",
			required: true,
		}),
	};

	static examples = [
		'veyyon antigravity profile "Review the changes" --binary /absolute/path/to/agy --profile-dir /absolute/path/to/profile --account-sha256 <fingerprint> --model gemini-pro-orchestrator-neon',
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Antigravity);
		if (args.account !== "profile") {
			throw new CliUsageError("Select profile. An unpinned sign-in or a T3 Code account name is not accepted.");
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
		const directory = flags["profile-dir"];
		const accountSha256 = flags["account-sha256"];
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

		const cancel = new AbortController();
		const interrupt = () => cancel.abort();
		process.once("SIGINT", interrupt);
		try {
			process.exitCode = await runAntigravityCliTurn({
				binary,
				cwd: process.cwd(),
				prompt,
				model,
				profile: { directory, accountSha256 },
				signal: cancel.signal,
				text: chunk => process.stdout.write(chunk),
				status: message => process.stderr.write(`${message}\n`),
			});
		} finally {
			process.removeListener("SIGINT", interrupt);
		}
	}
}
