import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as net from "node:net";
import { createInterface } from "node:readline";
import { enterIsolatedConfigRoot } from "../../../utils/test/helpers/isolated-config-root";
import { DaemonBroker } from "../../src/launch/broker";
import { daemonBrokerEndpoint } from "../../src/launch/paths";

import { waitForBrokerEndpoint } from "../helpers/daemon-broker";

test("daemon broker correlates validation errors and subsequent successful replies", async () => {
	const isolation = enterIsolatedConfigRoot("broker-id");
	const dir = isolation.root;
	const token = randomUUID();
	const broker = new DaemonBroker(dir, dir, token, 10000);
	const running = broker.run();
	try {
		await Promise.race([waitForBrokerEndpoint(dir), running]);
		const socket = net.createConnection(daemonBrokerEndpoint(dir));
		const lines = createInterface({ input: socket });
		try {
			async function request(line: string): Promise<unknown> {
				const reply = once(lines, "line", { signal: AbortSignal.timeout(1000) });
				socket.write(`${line}\n`);
				const [response]: unknown[] = await reply;
				if (typeof response !== "string") throw new Error("Missing broker reply");
				return JSON.parse(response);
			}
			expect(await request(JSON.stringify({ id: "req-42", token, operation: { op: "nonexistent" } }))).toEqual({
				id: "req-42",
				ok: false,
				error: "Unknown daemon operation: nonexistent",
			});
			expect(await request(JSON.stringify({ id: "req-invalid", token, operation: {} }))).toEqual({
				id: "req-invalid",
				ok: false,
				error: expect.any(String),
			});
			expect(await request("{")).toEqual({ id: "unknown", ok: false, error: expect.any(String) });
			for (const id of [42, "", "   "]) {
				expect(await request(JSON.stringify({ id, token, operation: { op: "ping" } }))).toEqual({
					id: "unknown",
					ok: false,
					error: expect.any(String),
				});
			}
			expect(await request(JSON.stringify({ id: "req-43", token, operation: { op: "ping" } }))).toEqual({
				id: "req-43",
				ok: true,
				result: { op: "ping", projectDir: dir, pid: process.pid },
			});
		} finally {
			lines.close();
			socket.destroy();
		}
	} finally {
		await broker.shutdown();
		await running;
		isolation.restore();
	}
});
