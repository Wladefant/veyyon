/**
 * Start the GUI engine host server speaking the desktop JSON wire protocol.
 */
import { Args, Command, Flags } from "@veyyon/utils/cli";
import { startGuiHostServer } from "../gui-host";
import { publishGuiHostEndpoint, withdrawGuiHostEndpoint } from "../gui-host/endpoint-file";

export default class Gui extends Command {
	static description = "Start the GUI engine host server for desktop clients";

	static args = {
		endpoint: Args.string({
			description: "Endpoint address to bind (unix:<path> or tcp:<host>:<port>)",
			required: false,
		}),
	};

	static flags = {
		endpoint: Flags.string({
			char: "e",
			description: "Endpoint address to bind (unix:<path> or tcp:<host>:<port>)",
		}),
	};

	static examples = [
		"# Start GUI host with default endpoint (unix socket on Unix, authenticated loopback TCP on Windows)\n  veyyon gui",
		"# Start on a custom unix socket path\n  veyyon gui unix:/tmp/veyyon-gui.sock",
		"# Start on a TCP host:port\n  veyyon gui tcp:127.0.0.1:7654",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Gui);
		const endpoint = args.endpoint ?? flags.endpoint;

		const server = await startGuiHostServer({
			endpoint: endpoint ?? undefined,
			cwd: process.cwd(),
		});

		// A client that was not handed the endpoint reads it (and any TCP auth
		// token) from here; see gui-host/endpoint-file.ts for why stdout alone
		// was not enough.
		const published = await publishGuiHostEndpoint(server.endpoint, undefined, server.authToken);

		process.stdout.write(`GUI engine host listening at ${server.endpoint}\n`);
		process.stdout.write(`Endpoint published at ${published}\n`);
		process.stdout.write(`export VEYYON_GUI_ENDPOINT="${server.endpoint}"\n`);

		const shutdown = (): void => {
			withdrawGuiHostEndpoint(server.endpoint, undefined, server.authToken);
			void server.close().then(() => {
				process.exit(0);
			});
		};

		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	}
}
