import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// The OVH runner stages and verifies the official v19.4.11 release before entering the sandbox.
const ompBinDir = join(import.meta.dir, "../../../.ovh-tools/bin");
const schema = { type: "object", properties: {}, additionalProperties: false };
const hostTool = {
	name: "fixture_host_tool",
	label: "Host fixture",
	description: "Tool registered by this RPC host",
	parameters: schema,
	loadMode: "essential",
};

// A real stdio MCP peer, with no executable tool body and no network transport.
const mcpServer = `import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    if method == "initialize":
        result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "fixture", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "fixture_mcp_tool", "description": "Stock MCP catalog control",
                            "inputSchema": json.loads('${JSON.stringify(schema)}')}]}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"],
                          "error": {"code": -32601, "message": "Method not found"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
`;

const extension = `export default function (pi) {
  pi.registerTool({
    name: "fixture_extension_tool",
    label: "Extension fixture",
    description: "Stock extension catalog control",
    parameters: pi.zod.object({}),
    loadMode: "essential",
    async execute() { throw new Error("Catalog inspection must not execute tools"); },
  });
}`;

type ToolDescriptor = { name: string; description: string };
type RpcFrame = {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	protocolVersion?: number;
	data?: unknown;
};

test.skipIf(!existsSync(join(ompBinDir, "omp-19.4.11")))(
	"stock omp exposes host-owned tools without importing its other tool origins",
	async () => {
		// Fail closed even if invoked outside the intended network namespace.
		expect(
			Object.values(networkInterfaces())
				.flat()
				.filter(address => address && !address.internal),
		).toEqual([]);
		const root = await mkdtemp(join(tmpdir(), "stock-omp-catalog-"));
		const cwd = join(root, "workspace");
		const home = join(root, "home");
		const agentDir = join(home, "agent");
		const extensionPath = join(root, "extension.mjs");
		const mcpPath = join(root, "mcp.py");
		const config = join(root, "config.yml");
		try {
			await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(cwd, ".omp"), { recursive: true })]);
			await Promise.all([
				writeFile(extensionPath, extension),
				writeFile(mcpPath, mcpServer),
				writeFile(config, "tools:\n  commands: false\nmcp:\n  startupTimeoutMs: 0\n"),
				// Stock RPC needs a selected model even for get_state. No server listens here.
				writeFile(
					join(agentDir, "models.yml"),
					[
						"providers:",
						"  catalog-fixture:",
						"    baseUrl: http://127.0.0.1:1/v1",
						"    api: openai-completions",
						"    auth: none",
						"    models:",
						"      - id: not-invoked",
						"",
					].join("\n"),
				),
				writeFile(
					join(cwd, ".omp/mcp.json"),
					JSON.stringify({
						mcpServers: { fixture: { type: "stdio", command: "/usr/bin/python3", args: ["-B", mcpPath] } },
					}),
				),
			]);

			const child = spawn(
				join(ompBinDir, "omp-19.4.11"),
				[
					"--mode",
					"rpc",
					"--no-ui",
					"--no-session",
					"--config",
					config,
					"--extension",
					extensionPath,
					"--model",
					"catalog-fixture/not-invoked",
				],
				{
					cwd,
					env: {
						HOME: home,
						PI_CODING_AGENT_DIR: agentDir,
						PATH: "/usr/bin:/bin",
						TMPDIR: root,
						XDG_RUNTIME_DIR: root,
					},
					// A subprocess deadline bounds cleanup; successful calls wait only on RPC frames.
					timeout: 35_000,
					killSignal: "SIGKILL",
				},
			);
			const closed = once(child, "close");
			const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
			let stderr = "";
			child.stderr.setEncoding("utf8").on("data", chunk => {
				stderr = (stderr + chunk).slice(-4096);
			});
			async function frameWhere(predicate: (frame: RpcFrame) => boolean): Promise<RpcFrame> {
				while (true) {
					const line = await lines.next();
					if (line.done) throw new Error(`Stock omp closed RPC stdout: ${stderr}`);
					const frame = JSON.parse(line.value) as RpcFrame;
					if (predicate(frame)) return frame;
				}
			}
			async function rpc(type: string, id: string, args = {}): Promise<unknown> {
				child.stdin.write(`${JSON.stringify({ type, id, ...args })}\n`);
				const response = await frameWhere(frame => frame.type === "response" && frame.id === id);
				expect(response).toMatchObject({ command: type, success: true });
				return response.data;
			}
			try {
				expect(await frameWhere(frame => frame.type === "ready")).toMatchObject({ protocolVersion: 1 });
				const before = (await rpc("get_state", "before")) as { model?: unknown; dumpTools: ToolDescriptor[] };
				expect(before.model).toMatchObject({ provider: "catalog-fixture", id: "not-invoked" });
				const mcpTool = before.dumpTools.find(tool => tool.description.includes("Stock MCP catalog control"));
				if (!mcpTool) throw new Error("Stock omp did not mount the stdio MCP control tool");
				const excluded = ["read", "fixture_extension_tool", mcpTool.name];
				expect(before.dumpTools.map(tool => tool.name)).toEqual(expect.arrayContaining(excluded));
				const registration = (await rpc("set_host_tools", "register", { tools: [hostTool] })) as {
					toolNames: string[];
				};
				expect(registration.toolNames).toEqual([hostTool.name]);
				const after = (await rpc("get_state", "after")) as { dumpTools: ToolDescriptor[] };
				expect(after.dumpTools.map(tool => tool.name)).toEqual(expect.arrayContaining(excluded));
				// dumpTools has no origin field. Only inspect definitions this host registered.
				const hostNames = new Set(registration.toolNames);
				const catalog = after.dumpTools.filter(tool => hostNames.has(tool.name));
				expect(catalog).toEqual([
					expect.objectContaining({ name: hostTool.name, description: hostTool.description, parameters: schema }),
				]);
				child.stdin.end();
				expect(await closed).toEqual([0, null]);
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await closed;
			}
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
	45_000,
);
