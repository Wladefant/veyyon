/**
 * WHY. A discovered MCP config is expanded once at load time, and an unset `${VAR}` with no default
 * is reported to that expansion's sink and left as the literal text `${VAR}` (`expandEnvVarsDeep` in
 * `discovery/env-expansion.ts`). Credential
 * fields fail closed at connect, but the structural fields did not: `command`, `args`, `cwd` and
 * `url` carried the literal into `Bun.spawn` and into a URL, so an unset variable became a command
 * argument, a working directory that does not exist, or a hostname nobody meant. The failure that
 * followed named the variable's text, never the field, and the operator was told a program was
 * missing rather than that a variable was unset.
 *
 * THE CLASS THIS CLOSES. Not "the reported field is checked". Every string-bearing field of the
 * server schema is enumerated from `config/mcp-schema.json` at run time and must be classified,
 * pinned by exact equality, so a field added to the schema turns this red until someone decides
 * which side it is on. The rejection is driven through the real `connectToServer`, and the proof
 * that nothing ran is a marker file a spawned child would have created.
 *
 * WHAT IT DOES NOT CATCH. `env`, `headers`, `auth` and `oauth` are deliberately not scanned, since
 * their strings are resolved credential material and a real secret may contain `${`. The first two
 * are re-resolved through the config-value grammar at connect and covered by
 * `a-credential-that-cannot-be-presented-is-not-sent-anonymously.test.ts`; an unresolved placeholder
 * in `auth`/`oauth` still reaches the authorization server and is rejected there. Inside `events`
 * (`PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS`), `MCPManager.#startConfiguredEvents` scans every
 * string value and object key per subscription (exempting only the canonical
 * `events.subscriptions[N].webhook.secretRef`, which `discovery/builtin.ts` explicitly preserves
 * and `MCPManager.#subscribeWebhook` resolves fail-closed at subscribe time), leaving the server,
 * its tools, disabled `events`, and healthy sibling subscriptions unaffected. Nor does this bound
 * `$VAR` without braces outside `secretRef`: discovery expansion never produced it, so it is config
 * text, not residue.
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { collectUnresolved, expandEnvVarsDeep } from "@veyyon/coding-agent/discovery/env-expansion";
import { connectToServer } from "@veyyon/coding-agent/mcp/client";
import { loadAllMCPConfigs } from "@veyyon/coding-agent/mcp/config";
import { MCPManager } from "@veyyon/coding-agent/mcp/manager";
import type { MCPServerConfig, MCPStdioServerConfig } from "@veyyon/coding-agent/mcp/types";
import {
	findUnresolvedEventSubscriptionPlaceholder,
	findUnresolvedPlaceholder,
	MCPUnresolvedPlaceholderError,
	PLACEHOLDER_CHECKED_FIELDS,
	PLACEHOLDER_DELEGATED_FIELDS,
	PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS,
	PLACEHOLDER_TRANSPORT_SELECTOR_FIELDS,
} from "@veyyon/coding-agent/mcp/unresolved-placeholder";
import { TempDir } from "@veyyon/utils";

/** A variable this suite requires to be unset, so the expansion leaves its placeholder behind. */
const ABSENT = "VEYYON_TEST_MCP_ABSENT_VARIABLE";
const ref = (name: string): string => `\${${name}}`;

interface RecordedRpc {
	method: string;
	params: Record<string, unknown>;
}

interface FakeEventServer {
	url: string;
	requests: RecordedRpc[];
	close(): Promise<void>;
}

async function allocateLoopbackPort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = net.createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string") {
			server.close(() => reject(new Error("Expected numeric loopback port")));
			return;
		}
		const port = address.port;
		server.close(err => (err ? reject(err) : resolve(port)));
	});
	return promise;
}

async function startFakeEventServer(advertisedEvents: string[] = ["orders/changed"]): Promise<FakeEventServer> {
	const requests: RecordedRpc[] = [];
	const server = http.createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", chunk => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		});
		req.on("end", () => {
			const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				id?: string | number;
				method?: string;
				params?: Record<string, unknown>;
			};
			const method = rpc.method ?? "";
			const params = rpc.params ?? {};
			requests.push({ method, params });
			if (rpc.id === undefined) {
				res.writeHead(202).end();
				return;
			}
			let result: Record<string, unknown> = {};
			switch (method) {
				case "initialize":
					result = {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {}, events: { listChanged: true } },
						serverInfo: { name: "placeholder-probe", version: "1.0.0" },
					};
					break;
				case "tools/list":
					result = {
						tools: [
							{
								name: "ping_tool",
								description: "Probe tool verifying the MCP server stays usable",
								inputSchema: { type: "object" },
							},
						],
					};
					break;
				case "events/list":
					result = {
						events: advertisedEvents.map(name => ({
							name,
							description: "probe event",
							inputSchema: { type: "object" },
							delivery: ["poll", "push", "webhook"],
						})),
					};
					break;
				case "events/stream":
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(": ready\n\n");
					res.end();
					return;
				case "events/subscribe":
					result = { id: "sub-1", cursor: "c-1", refreshBefore: null };
					break;
				case "events/poll":
					result = { events: [], cursor: "c-1", hasMore: false, nextPollMs: 60_000 };
					break;
				case "events/unsubscribe":
					result = { ok: true };
					break;
			}
			res.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }),
			);
		});
	});
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => resolve());
	await promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected numeric server port");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		requests,
		close: () => {
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close(() => closed.resolve());
			return closed.promise;
		},
	};
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	let value = read();
	while (value === undefined && Date.now() < deadline) {
		await delay(10);
		value = read();
	}
	return value;
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/**
 * A stdio config whose command really is spawnable and whose child announces itself on disk.
 *
 * The marker is what separates "the guard refused" from "the spawn failed anyway": a config that
 * reaches `Bun.spawn` creates the file even when the server is useless afterwards.
 */
function markerConfig(marker: string, overrides: Partial<MCPStdioServerConfig>): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`],
		timeout: 2000,
		...overrides,
	};
}

async function marked(marker: string): Promise<boolean> {
	try {
		await fs.stat(marker);
		return true;
	} catch {
		return false;
	}
}

/** Connect and return the rejection, failing loudly when a connection was established instead. */
async function refusal(config: MCPServerConfig): Promise<unknown> {
	try {
		const connection = await connectToServer("placeholder-server", config);
		await connection.transport.close();
		throw new Error("connectToServer resolved; it was expected to refuse the config");
	} catch (error) {
		return error;
	}
}

/** Expansion exactly as a discovery provider performs it: reports to a sink, value travels on. */
function expandUnderTest<T>(config: T): T {
	return expandEnvVarsDeep(config, collectUnresolved());
}

describe("an unresolved placeholder never reaches a spawn", () => {
	it("refuses a command that is still a placeholder, naming the field and the variable", async () => {
		delete process.env[ABSENT];
		const error = await refusal(expandUnderTest({ type: "stdio", command: `\${${ABSENT}}` } as MCPServerConfig));
		expect(error).toBeInstanceOf(MCPUnresolvedPlaceholderError);
		const message = (error as Error).message;
		expect(message).toContain("command");
		expect(message).toContain(ABSENT);
		// The fix line has to name both ways out, or the operator is left guessing which.
		expect(message).toContain(`export ${ABSENT}`);
		expect(message).toContain(`\${${ABSENT}:-value}`);
	});

	it("refuses an argument that is still a placeholder, and spawns nothing", async () => {
		delete process.env[ABSENT];
		using dir = TempDir.createSync("veyyon-mcp-placeholder-");
		const marker = path.join(path.resolve(dir.path()), "spawned-from-args");
		const config = markerConfig(marker, {});
		config.args = [...(config.args ?? []), `--flag=\${${ABSENT}}`];
		const error = await refusal(expandUnderTest(config as MCPServerConfig));
		expect(error).toBeInstanceOf(MCPUnresolvedPlaceholderError);
		expect((error as MCPUnresolvedPlaceholderError).field).toBe("args[2]");
		expect((error as MCPUnresolvedPlaceholderError).variable).toBe(ABSENT);
		expect(await marked(marker)).toBe(false);
	});

	it("refuses a working directory that is still a placeholder, and spawns nothing", async () => {
		delete process.env[ABSENT];
		using dir = TempDir.createSync("veyyon-mcp-placeholder-");
		const marker = path.join(path.resolve(dir.path()), "spawned-from-cwd");
		const config = markerConfig(marker, { cwd: `/tmp/\${${ABSENT}}` });
		const error = await refusal(expandUnderTest(config as MCPServerConfig));
		expect(error).toBeInstanceOf(MCPUnresolvedPlaceholderError);
		expect((error as MCPUnresolvedPlaceholderError).field).toBe("cwd");
		expect(await marked(marker)).toBe(false);
	});

	it("refuses a URL that is still a placeholder, and opens no socket", async () => {
		delete process.env[ABSENT];
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits += 1;
				return new Response("{}", { headers: { "content-type": "application/json" } });
			},
		});
		try {
			const error = await refusal(
				expandUnderTest({
					type: "http",
					url: `http://127.0.0.1:${server.port}/mcp/\${${ABSENT}}`,
					timeout: 2000,
				} as MCPServerConfig),
			);
			expect(error).toBeInstanceOf(MCPUnresolvedPlaceholderError);
			expect((error as MCPUnresolvedPlaceholderError).field).toBe("url");
			expect(hits).toBe(0);
		} finally {
			await server.stop(true);
		}
	});

	it("refuses a passthrough name that is still a placeholder", () => {
		delete process.env[ABSENT];
		const found = findUnresolvedPlaceholder(
			expandUnderTest({
				type: "stdio",
				command: "server",
				envPassthrough: ["HOME", `\${${ABSENT}}`],
			} as MCPServerConfig),
		);
		expect(found).toEqual({ field: "envPassthrough[1]", variable: ABSENT });
	});

	it("lets a resolved variable and a default through", () => {
		process.env[ABSENT] = "/opt/servers/real";
		try {
			expect(
				findUnresolvedPlaceholder(
					expandUnderTest({ type: "stdio", command: `\${${ABSENT}}/bin/server` } as MCPServerConfig),
				),
			).toBeUndefined();
		} finally {
			delete process.env[ABSENT];
		}
		expect(
			findUnresolvedPlaceholder(
				expandUnderTest({
					type: "stdio",
					command: "server",
					args: [`--root=\${${ABSENT}:-/var/empty}`],
				} as MCPServerConfig),
			),
		).toBeUndefined();
	});

	it("leaves credential fields to the grammar that resolves them", () => {
		delete process.env[ABSENT];
		// A resolved secret may itself contain `${`, so scanning these would reject working servers.
		expect(
			findUnresolvedPlaceholder(
				expandUnderTest({
					type: "stdio",
					command: "server",
					env: { TOKEN: `\${${ABSENT}}` },
				} as MCPServerConfig),
			),
		).toBeUndefined();
		expect(
			findUnresolvedPlaceholder(
				expandUnderTest({
					type: "http",
					url: "https://example.invalid/mcp",
					headers: { Authorization: `Bearer \${${ABSENT}}` },
				} as MCPServerConfig),
			),
		).toBeUndefined();
	});

	/**
	 * The sweep. Every string-bearing property of the server schema is classified, and the four sets
	 * are pinned by equality rather than counted, so a new schema field cannot join one silently.
	 */
	it("classifies every string-bearing field the schema defines", async () => {
		const schemaPath = path.join(import.meta.dirname, "..", "..", "src", "config", "mcp-schema.json");
		const schema = JSON.parse(await fs.readFile(schemaPath, "utf8")) as Record<string, unknown>;
		const defs = schema.$defs as Record<string, Record<string, unknown>>;

		/** True when this schema node can hold a string anywhere beneath it. */
		const holdsString = (node: unknown): boolean => {
			if (!node || typeof node !== "object") return false;
			const spec = node as Record<string, unknown>;
			if (typeof spec.$ref === "string") return holdsString(defs[spec.$ref.replace("#/$defs/", "")]);
			if (spec.type === "string") return true;
			for (const key of ["items", "additionalProperties"]) {
				if (holdsString(spec[key])) return true;
			}
			for (const branch of ["allOf", "anyOf", "oneOf"]) {
				const list = spec[branch];
				if (Array.isArray(list) && list.some(holdsString)) return true;
			}
			const properties = spec.properties;
			if (properties && typeof properties === "object") {
				if (Object.values(properties).some(holdsString)) return true;
			}
			return false;
		};

		const collect = (node: unknown, into: Set<string>): void => {
			if (!node || typeof node !== "object") return;
			const spec = node as Record<string, unknown>;
			if (typeof spec.$ref === "string") {
				collect(defs[spec.$ref.replace("#/$defs/", "")], into);
				return;
			}
			for (const branch of ["allOf", "anyOf", "oneOf"]) {
				const list = spec[branch];
				if (Array.isArray(list)) for (const item of list) collect(item, into);
			}
			const properties = spec.properties as Record<string, unknown> | undefined;
			if (!properties) return;
			for (const [name, child] of Object.entries(properties)) {
				if (holdsString(child)) into.add(name);
			}
		};

		const fields = new Set<string>();
		collect(defs.serverConfig, fields);
		// The schema has to be reachable at all, or the sweep would pass on an empty set.
		expect(fields.size).toBeGreaterThan(5);

		const classified: string[] = [
			...PLACEHOLDER_CHECKED_FIELDS,
			...PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS,
			...PLACEHOLDER_DELEGATED_FIELDS,
			...PLACEHOLDER_TRANSPORT_SELECTOR_FIELDS,
		];
		expect([...fields].filter(field => !classified.includes(field)).sort()).toEqual([]);
		expect([...PLACEHOLDER_CHECKED_FIELDS].sort()).toEqual(["args", "command", "cwd", "envPassthrough", "url"]);
		expect([...PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS]).toEqual(["events"]);
		expect([...PLACEHOLDER_DELEGATED_FIELDS].sort()).toEqual(["auth", "env", "headers", "oauth"]);
		expect([...PLACEHOLDER_TRANSPORT_SELECTOR_FIELDS]).toEqual(["type"]);
		// Pin top-level eventsConfig properties so any new non-subscription string field fails red until wired.
		const eventsProps = defs.eventsConfig?.properties as Record<string, unknown> | undefined;
		expect(Object.keys(eventsProps ?? {}).sort()).toEqual(["enabled", "subscriptions"]);
	});

	it("rejects unresolved placeholders per subscription in MCPManager while keeping the server, its tools, and valid sibling subscriptions working", async () => {
		const validSecretEnv = "VEYYON_TEST_MCP_EVENTS_VALID_SECRET";
		const validSecret = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
		const listenPort = await allocateLoopbackPort();
		const healthySibling = {
			name: "orders/changed",
			mode: "poll" as const,
			arguments: { tenant: "healthy" },
		};
		const cases: Array<{
			label: string;
			expectedField: string;
			expectDiscoveryWarning: boolean;
			subscription: Record<string, unknown>;
		}> = [
			{
				label: "webhook callbackUrl host",
				expectedField: "events.subscriptions[0].webhook.callbackUrl",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: "webhook",
					webhook: {
						callbackUrl: `https://${ref(ABSENT)}/hook`,
						listenPort,
						secretRef: `$${validSecretEnv}`,
					},
				},
			},
			{
				label: "webhook callbackUrl path",
				expectedField: "events.subscriptions[0].webhook.callbackUrl",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: "webhook",
					webhook: {
						callbackUrl: `https://relay.example.test/in/${ref(ABSENT)}`,
						listenPort,
						secretRef: `$${validSecretEnv}`,
					},
				},
			},
			{
				label: "webhook top-level arguments",
				expectedField: "events.subscriptions[0].arguments.account",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: "webhook",
					arguments: { account: ref(ABSENT) },
					webhook: {
						callbackUrl: "https://relay.example.test/hook",
						listenPort,
						secretRef: `$${validSecretEnv}`,
					},
				},
			},
			{
				label: "poll nested arguments",
				expectedField: "events.subscriptions[0].arguments.filter.tags[1]",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: "poll",
					arguments: { filter: { tags: ["prod", ref(ABSENT)] } },
				},
			},
			{
				label: "push arguments unresolved object key",
				expectedField: `events.subscriptions[0].arguments.${ref(ABSENT)}`,
				expectDiscoveryWarning: false,
				subscription: {
					name: "orders/changed",
					mode: "push",
					arguments: { [ref(ABSENT)]: "prod" },
				},
			},
			{
				label: "arguments object mirroring secretRef path",
				expectedField: "events.subscriptions[0].arguments.events.subscriptions[0].webhook.secretRef",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: "poll",
					arguments: { events: { subscriptions: [{ webhook: { secretRef: ref(ABSENT) } }] } },
				},
			},
			{
				label: "subscription name",
				expectedField: "events.subscriptions[0].name",
				expectDiscoveryWarning: true,
				subscription: {
					name: ref(ABSENT),
					mode: "poll",
				},
			},
			{
				label: "subscription mode",
				expectedField: "events.subscriptions[0].mode",
				expectDiscoveryWarning: true,
				subscription: {
					name: "orders/changed",
					mode: ref(ABSENT),
				},
			},
		];

		await withEnv({ [ABSENT]: undefined, [validSecretEnv]: validSecret }, async () => {
			for (const testCase of cases) {
				const server = await startFakeEventServer();
				using dir = TempDir.createSync("veyyon-mcp-events-placeholder-");
				const manager = new MCPManager(dir.path());
				try {
					await fs.writeFile(
						dir.join("mcp.json"),
						JSON.stringify({
							mcpServers: {
								alerts: {
									type: "http",
									url: server.url,
									events: { enabled: true, subscriptions: [testCase.subscription, healthySibling] },
								},
							},
						}),
					);
					const loaded = await loadAllMCPConfigs(dir.path(), { agentDir: dir.path(), filterExa: false });
					const serverConfig = loaded.configs.alerts;
					if (!serverConfig) throw new Error("Expected loaded alerts server config");
					// Connect-time placeholder scan must not reject events and disconnect the server.
					expect(findUnresolvedPlaceholder(serverConfig), testCase.label).toBeUndefined();
					const badSub = serverConfig.events?.subscriptions?.[0];
					if (!badSub) throw new Error("Expected loaded broken subscription");
					expect(findUnresolvedEventSubscriptionPlaceholder(badSub, 0), testCase.label).toEqual({
						field: testCase.expectedField,
						variable: ABSENT,
					});
					if (testCase.expectDiscoveryWarning) {
						expect(
							loaded.warnings.some(w => w.includes(ABSENT)),
							testCase.label,
						).toBe(true);
					}
					manager.setOnEventCursor(async () => {});
					manager.setOnEvent(async () => "queued" as const);
					const connected = await manager.connectServers(loaded.configs, loaded.sources, undefined, 10_000);
					expect(connected.errors.size, testCase.label).toBe(0);
					expect(manager.getConnectedServers(), testCase.label).toContain("alerts");
					expect(
						manager.getTools().map(t => t.name),
						testCase.label,
					).toContain("mcp__alerts_ping_tool");

					const polled = await waitFor(() => server.requests.find(r => r.method === "events/poll"));
					expect(polled?.params, testCase.label).toMatchObject({
						name: "orders/changed",
						arguments: { tenant: "healthy" },
					});
					expect(
						server.requests.filter(r => r.method === "events/subscribe"),
						testCase.label,
					).toEqual([]);
					expect(
						server.requests.filter(r => r.method === "events/stream"),
						testCase.label,
					).toEqual([]);
					expect(JSON.stringify(server.requests), testCase.label).not.toContain(ABSENT);
					expect(JSON.stringify(server.requests), testCase.label).not.toContain(validSecret);

					const status = manager.getEventSubscriptionStatus("alerts", badSub);
					expect(status?.status, testCase.label).toBe("failed");
					expect(status?.reason, testCase.label).toContain(testCase.expectedField);
					expect(status?.reason, testCase.label).toContain(ABSENT);
				} finally {
					await manager.disconnectAll();
					await server.close();
				}
			}

			// When every subscription has an unresolved placeholder, zero event RPCs (even events/list) are sent,
			// while the server and its tools still connect normally.
			const server = await startFakeEventServer();
			using dir = TempDir.createSync("veyyon-mcp-events-all-bad-");
			const manager = new MCPManager(dir.path());
			try {
				await fs.writeFile(
					dir.join("mcp.json"),
					JSON.stringify({
						mcpServers: {
							alerts: {
								type: "http",
								url: server.url,
								events: {
									enabled: true,
									subscriptions: [
										{
											name: "orders/changed",
											mode: "webhook",
											webhook: {
												callbackUrl: `https://${ref(ABSENT)}/hook`,
												listenPort,
												secretRef: `$${validSecretEnv}`,
											},
										},
									],
								},
							},
						},
					}),
				);
				const loaded = await loadAllMCPConfigs(dir.path(), { agentDir: dir.path(), filterExa: false });
				const badSub = loaded.configs.alerts?.events?.subscriptions?.[0];
				if (!badSub) throw new Error("Expected loaded broken subscription");
				manager.setOnEventCursor(async () => {});
				manager.setOnEvent(async () => "queued" as const);
				const connected = await manager.connectServers(loaded.configs, loaded.sources, undefined, 10_000);
				expect(connected.errors.size).toBe(0);
				expect(manager.getTools().map(t => t.name)).toContain("mcp__alerts_ping_tool");
				expect(manager.getActiveEventSubscriptionCount("alerts")).toBe(0);
				const status = manager.getEventSubscriptionStatus("alerts", badSub);
				expect(status?.status).toBe("failed");
				expect(status?.reason).toContain("events.subscriptions[0].webhook.callbackUrl");
				expect(status?.reason).toContain(ABSENT);
				expect(server.requests.filter(r => r.method.startsWith("events/"))).toEqual([]);
				expect(JSON.stringify(server.requests)).not.toContain(validSecret);
			} finally {
				await manager.disconnectAll();
				await server.close();
			}
		});
	}, 30_000);

	it("keeps the server and its tools connected with zero event RPCs when events.enabled is false even with a placeholder", async () => {
		const validSecretEnv = "VEYYON_TEST_MCP_EVENTS_DISABLED_SECRET";
		const validSecret = `whsec_${Buffer.alloc(32, 11).toString("base64")}`;
		const listenPort = await allocateLoopbackPort();
		await withEnv({ [ABSENT]: undefined, [validSecretEnv]: validSecret }, async () => {
			const server = await startFakeEventServer();
			using dir = TempDir.createSync("veyyon-mcp-events-disabled-");
			const manager = new MCPManager(dir.path());
			try {
				await fs.writeFile(
					dir.join("mcp.json"),
					JSON.stringify({
						mcpServers: {
							alerts: {
								type: "http",
								url: server.url,
								events: {
									enabled: false,
									subscriptions: [
										{
											name: "orders/changed",
											mode: "webhook",
											arguments: { tenant: ref(ABSENT) },
											webhook: {
												callbackUrl: `https://${ref(ABSENT)}/hook`,
												listenPort,
												secretRef: `$${validSecretEnv}`,
											},
										},
									],
								},
							},
						},
					}),
				);
				const loaded = await loadAllMCPConfigs(dir.path(), { agentDir: dir.path(), filterExa: false });
				manager.setOnEventCursor(async () => {});
				manager.setOnEvent(async () => "queued" as const);
				const connected = await manager.connectServers(loaded.configs, loaded.sources, undefined, 10_000);
				expect(connected.errors.size).toBe(0);
				expect(manager.getConnectedServers()).toContain("alerts");
				expect(manager.getTools().map(t => t.name)).toContain("mcp__alerts_ping_tool");
				expect(manager.getActiveEventSubscriptionCount("alerts")).toBe(0);
				expect(server.requests.filter(r => r.method.startsWith("events/"))).toEqual([]);
			} finally {
				await manager.disconnectAll();
				await server.close();
			}
		});
	}, 15_000);

	it("preserves unset webhook secretRef and marks both unset and non-explicit secretRef subscriptions failed without sending events/subscribe", async () => {
		const listenPort = await allocateLoopbackPort();
		const secretCases: Array<{
			label: string;
			secretRef: string;
			expectedReason: string;
		}> = [
			{ label: "braced unset secretRef", secretRef: ref(ABSENT), expectedReason: ABSENT },
			{ label: "unbraced unset secretRef", secretRef: `$${ABSENT}`, expectedReason: ABSENT },
			{
				label: "raw non-env secretRef",
				secretRef: "whsec_literal_not_an_env_ref",
				expectedReason: "explicit environment reference",
			},
			{
				label: "prefixed non-explicit secretRef",
				secretRef: `prefix-${ref(ABSENT)}`,
				expectedReason: "explicit environment reference",
			},
		];
		for (const testCase of secretCases) {
			await withEnv({ [ABSENT]: undefined }, async () => {
				const server = await startFakeEventServer();
				using dir = TempDir.createSync("veyyon-mcp-events-secretref-");
				const manager = new MCPManager(dir.path());
				try {
					await fs.writeFile(
						dir.join("mcp.json"),
						JSON.stringify({
							mcpServers: {
								alerts: {
									type: "http",
									url: server.url,
									events: {
										enabled: true,
										subscriptions: [
											{
												name: "orders/changed",
												mode: "webhook",
												webhook: {
													callbackUrl: "https://relay.example.test/events/secret-ref-check",
													listenPort,
													secretRef: testCase.secretRef,
												},
											},
										],
									},
								},
							},
						}),
					);
					const loaded = await loadAllMCPConfigs(dir.path(), { agentDir: dir.path(), filterExa: false });
					const sub = loaded.configs.alerts?.events?.subscriptions?.[0];
					expect(sub?.webhook?.secretRef, testCase.label).toBe(testCase.secretRef);
					expect(
						loaded.warnings.some(w => w.includes(ABSENT)),
						testCase.label,
					).toBe(false);
					if (!sub) throw new Error("Expected loaded webhook subscription");
					manager.setOnEvent(async () => "queued" as const);
					manager.setOnEventCursor(async () => {});
					const connected = await manager.connectServers(loaded.configs, loaded.sources, undefined, 10_000);
					expect(connected.errors.size, testCase.label).toBe(0);
					expect(
						manager.getTools().map(t => t.name),
						testCase.label,
					).toContain("mcp__alerts_ping_tool");
					const status = await waitFor(() => manager.getEventSubscriptionStatus("alerts", sub));
					expect(status?.status, testCase.label).toBe("failed");
					expect(status?.reason, testCase.label).toContain(testCase.expectedReason);
					expect(manager.getActiveEventSubscriptionCount("alerts"), testCase.label).toBe(0);
					expect(
						server.requests.some(r => r.method === "events/subscribe"),
						testCase.label,
					).toBe(false);
				} finally {
					await manager.disconnectAll();
					await server.close();
				}
			});
		}
	}, 30_000);

	it("allows fully resolved event placeholders to subscribe and poll normally alongside tools", async () => {
		const hostEnv = "VEYYON_TEST_MCP_EVENTS_HOST";
		const pathEnv = "VEYYON_TEST_MCP_EVENTS_PATH";
		const argEnv = "VEYYON_TEST_MCP_EVENTS_ARG";
		const nameEnv = "VEYYON_TEST_MCP_EVENTS_NAME";
		const secretEnv = "VEYYON_TEST_MCP_EVENTS_SECRET";
		const secretValue = `whsec_${Buffer.alloc(32, 13).toString("base64")}`;
		const listenPort = await allocateLoopbackPort();

		await withEnv(
			{
				[hostEnv]: "relay.example.test",
				[pathEnv]: "resolved-hook",
				[argEnv]: "tenant-42",
				[nameEnv]: "orders/changed",
				[secretEnv]: secretValue,
			},
			async () => {
				const server = await startFakeEventServer(["orders/changed"]);
				using dir = TempDir.createSync("veyyon-mcp-events-resolved-");
				const manager = new MCPManager(dir.path());
				try {
					await fs.writeFile(
						dir.join("mcp.json"),
						JSON.stringify({
							mcpServers: {
								alerts: {
									type: "http",
									url: server.url,
									events: {
										enabled: true,
										subscriptions: [
											{
												name: ref(nameEnv),
												mode: "webhook",
												arguments: { tenant: ref(argEnv) },
												webhook: {
													callbackUrl: `https://${ref(hostEnv)}/in/${ref(pathEnv)}`,
													listenPort,
													secretRef: ref(secretEnv),
												},
											},
											{
												name: ref(nameEnv),
												mode: "poll",
												arguments: { filter: { tenant: ref(argEnv) } },
											},
										],
									},
								},
							},
						}),
					);
					const loaded = await loadAllMCPConfigs(dir.path(), { agentDir: dir.path(), filterExa: false });
					expect(loaded.warnings).toEqual([]);
					expect(loaded.configs.alerts?.events?.subscriptions?.[0]?.webhook?.secretRef).toBe(ref(secretEnv));
					manager.setOnEventCursor(async () => {});
					manager.setOnEvent(async () => "queued" as const);
					const connected = await manager.connectServers(loaded.configs, loaded.sources, undefined, 10_000);
					expect(connected.errors.size).toBe(0);
					expect(manager.getTools().map(t => t.name)).toContain("mcp__alerts_ping_tool");

					const subscribed = await waitFor(() => server.requests.find(r => r.method === "events/subscribe"));
					const polled = await waitFor(() => server.requests.find(r => r.method === "events/poll"));
					expect(subscribed?.params).toMatchObject({
						name: "orders/changed",
						arguments: { tenant: "tenant-42" },
						delivery: {
							mode: "webhook",
							url: "https://relay.example.test/in/resolved-hook",
							secret: secretValue,
						},
					});
					expect(polled?.params).toMatchObject({
						name: "orders/changed",
						arguments: { filter: { tenant: "tenant-42" } },
					});
				} finally {
					await manager.disconnectAll();
					await server.close();
				}
			},
		);
	}, 15_000);
});
