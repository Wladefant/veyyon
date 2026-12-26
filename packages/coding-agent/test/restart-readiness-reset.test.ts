import { expect, it } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { enterIsolatedConfigRoot } from "../../utils/test/helpers/isolated-config-root";
import { DaemonBroker } from "../src/launch/broker";
import { createDaemonBrokerClient } from "../src/launch/client";
import { daemonBrokerTokenPath, managedDaemonDir, managedDaemonMetaPath } from "../src/launch/paths";
import type { DaemonSnapshot } from "../src/launch/protocol";
import { waitForBrokerEndpoint, waitUntil } from "./helpers/daemon-broker";

function expectBackoff(daemon: DaemonSnapshot): void {
	expect(daemon.state).toBe("restarting");
	expect(daemon.nextRestartAt).toBeNumber();
	expect(daemon.readyAt).toBeUndefined();
	expect(daemon.readyMatch).toBeUndefined();
	expect(daemon.readyPending).toBeUndefined();
}

for (const restart of ["always", "on-failure"] as const) {
	it(`drops readiness from live and persisted snapshots during ${restart} backoff`, async () => {
		const config = enterIsolatedConfigRoot("restart-readiness");
		const runtime = join(config.root, "runtime");
		const name = "ready-then-exit";
		try {
			await mkdir(runtime, { mode: 0o700 });
			const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
			await writeFile(daemonBrokerTokenPath(runtime), token, { mode: 0o600 });
			const broker = new DaemonBroker(config.root, runtime, token, 10_000, undefined, {
				restartBaseDelayMs: 30_000,
			});
			const run = broker.run();
			try {
				await Promise.race([waitForBrokerEndpoint(runtime), run]);
				const client = await createDaemonBrokerClient(config.root, { runtimeDir: runtime });
				try {
					const code = restart === "always" ? 0 : 1;
					const script = `const fs = require("node:fs");
						setInterval(() => { if (fs.existsSync("exit-now")) process.exit(${code}); }, 25);
						process.stdout.write("listening\\n");`;
					const started = await client.request({
						op: "start",
						spec: {
							name,
							application: process.execPath,
							args: ["-e", script],
							env: {},
							cwd: config.root,
							pty: false,
							restart,
							persist: false,
							detached: false,
							ready: { log: "listening", timeoutMs: 5_000 },
						},
					});
					if (started.op !== "start") throw new Error("expected start result");
					expect(started.daemon.state).toBe("ready");
					expect(started.daemon.readyAt).toBeNumber();
					expect(started.daemon.readyMatch).toBe("listening");
					await writeFile(join(config.root, "exit-now"), "");
					const describe = async () => {
						const result = await client.request({ op: "describe", name });
						if (result.op !== "describe") throw new Error("expected describe result");
						return result.daemon;
					};
					expect(await waitUntil(async () => (await describe()).state === "restarting", 5_000)).toBeTrue();
					expectBackoff(await describe());
					const meta = managedDaemonMetaPath(managedDaemonDir(runtime, name));
					const readSaved = async () => {
						const saved = JSON.parse(await readFile(meta, "utf8")) as { daemon: DaemonSnapshot };
						return saved.daemon;
					};
					expect(await waitUntil(async () => (await readSaved()).state === "restarting", 5_000)).toBeTrue();
					expectBackoff(await readSaved());
				} finally {
					client.close();
				}
			} finally {
				await broker.shutdown();
				await run;
			}
		} finally {
			config.restore();
		}
	}, 20_000);
}
