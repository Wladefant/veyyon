import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CliUsageError, Command, Flags } from "@veyyon/utils/cli";
import { isRecord } from "@veyyon/utils/type-guards";
import { EXIT_FAILURE } from "../cli/exit-codes";

const PROVIDER = "google-ai-ultra";
const PROFILE = "veyyon-ultra";
const MODEL_IDS = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"] as const;
const DEFAULT_MODEL = MODEL_IDS[0];
const INSTALL_DOCS = "https://omp.sh/docs/install";

// Pass terminal and OS context, not Veyyon profile overrides, provider keys, or proxy settings.
const OS_ENV_KEYS = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"TEMP",
	"TMP",
	"TMPDIR",
	"TERM",
	"COLORTERM",
	"TERM_PROGRAM",
	"LANG",
	"LC_ALL",
	"LANGUAGE",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
] as const;

function findOmp(): string | null {
	const local = process.env.LOCALAPPDATA;
	const standalone =
		process.platform === "win32"
			? local && isAbsolute(local)
				? join(local, "omp", "omp.exe")
				: undefined
			: join(homedir(), ".local", "bin", "omp");
	if (standalone && existsSync(standalone)) return standalone;
	return Bun.which(process.platform === "win32" ? "omp.exe" : "omp");
}

export default class Omp extends Command {
	static description = "Open stock omp for the Google AI Ultra pilot in this terminal";

	static flags = {
		login: Flags.boolean({ description: "Open omp's Google AI Ultra sign-in for its separate profile" }),
		model: Flags.string({
			description: `Google AI Ultra pilot model (default: ${DEFAULT_MODEL}): ${MODEL_IDS.join(", ")}`,
			options: MODEL_IDS,
		}),
		"omp-profile": Flags.string({
			description: "Label for a separate stock omp profile. Use the same label for login and chat.",
		}),
	};

	static examples = [
		"# Connect your eligible Google AI Ultra plan in stock omp\n  veyyon omp --login",
		"# Open a new native omp chat using the separate pilot allowance\n  veyyon omp --model gemini-4-hydrogen",
		"# Use a separate omp profile for one eligible account\n  veyyon omp --omp-profile personal --login",
	];

	async run(): Promise<void> {
		const { flags } = await this.parse(Omp);
		if (flags.login && flags.model !== undefined) throw new CliUsageError("cannot combine --login with --model");
		const label = flags["omp-profile"];
		if (label !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(label)) {
			throw new CliUsageError(
				"--omp-profile needs 1–40 lowercase letters, digits, or hyphens, starting with a letter or digit.",
			);
		}
		const profile = label === undefined ? PROFILE : `${PROFILE}-${label}`;
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			throw new CliUsageError("veyyon omp requires an interactive terminal; do not pipe input or output.");
		}
		const executable = findOmp();
		if (!executable) throw new Error(`Stock omp not found. Install the vendor's omp binary: ${INSTALL_DOCS}`);
		const scratch = await mkdtemp(join(tmpdir(), "veyyon-omp-"));
		// Native dotenv loads missing or empty variables. Pin the standard root,
		// including on hosts where a migrated XDG profile could redirect its data.
		const env: Record<string, string> = {
			PI_CONFIG_DIR: ".omp",
			XDG_DATA_HOME: scratch,
			XDG_STATE_HOME: scratch,
			XDG_CACHE_HOME: scratch,
		};
		for (const key of OS_ENV_KEYS) {
			const value = process.env[key];
			if (value !== undefined) env[key] = value;
		}
		const command = [executable, "--profile", profile];
		try {
			if (flags.login) {
				process.stderr.write(
					`Opening stock omp sign-in for ${profile}. Choose one eligible Google AI Ultra account. Confirm omp in Google's consent screen. Do not select an upgrade or an API key.\n`,
				);
				await this.#open([...command, "login", PROVIDER], scratch, env);
				return;
			}
			const model = `${PROVIDER}/${flags.model ?? DEFAULT_MODEL}`;
			const config = join(scratch, "config.yml");
			await writeFile(
				config,
				JSON.stringify({
					autoResume: false,
					enabledModels: [`${PROVIDER}/*`],
					retry: { modelFallback: false, usageAwareFallback: false, waitForUsageReset: false },
					startup: { checkUpdate: false },
					update: { auto: false },
				}),
			);
			const settings = ["--config", config, "--no-extensions"];
			const catalog = Bun.spawnSync([...command, "models", PROVIDER, "--json", ...settings], {
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				windowsHide: true,
			});
			if (!catalog.success)
				throw new Error("Stock omp could not list Google AI Ultra models. Check the stock omp installation.");
			let result: unknown;
			try {
				result = JSON.parse(catalog.stdout.toString());
			} catch {
				throw new Error("Stock omp returned an unreadable model list. Check the stock omp installation.");
			}
			if (!isRecord(result) || !Array.isArray(result.models)) throw new Error("Stock omp returned no model list.");
			if (!result.models.some((row: unknown) => isRecord(row) && row.selector === model)) {
				throw new Error(
					`${model} is not available in stock omp profile ${profile}. Run veyyon omp --login${label === undefined ? "" : ` --omp-profile ${label}`} and try again. No other model was started.`,
				);
			}
			process.stderr.write(
				`Opening stock omp profile ${profile}: ${model} (Google AI Ultra pilot allowance). Start your turn in omp.\n`,
			);
			await this.#open(
				[
					...command,
					"--model",
					model,
					...settings,
					"--offline",
					"--no-title",
					"--no-prewalk",
					"--approval-mode",
					"always-ask-cached",
				],
				process.cwd(),
				{ ...env, OMP_SKIP_SETUP: "1" },
			);
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}

	async #open(command: string[], cwd: string, env: Record<string, string>): Promise<void> {
		const child = Bun.spawn(command, {
			cwd,
			env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			windowsHide: true,
		});
		process.exitCode = (await child.exited) ?? EXIT_FAILURE;
	}
}
