import { expect, it } from "bun:test";
import * as path from "node:path";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

const cliEntry = path.resolve(import.meta.dirname, "../../src/cli.ts");

it("exposes a separate opt-in Antigravity command", async () => {
	const { env, cleanup } = hermeticSpawnEnv();
	try {
		const cli = Bun.spawn([process.execPath, cliEntry, "antigravity", "--help"], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [output, code] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
		expect(code).toBe(0);
		expect(output).toContain("standalone");
		expect(output).toContain("--binary");
	} finally {
		cleanup();
	}
}, 30_000);
