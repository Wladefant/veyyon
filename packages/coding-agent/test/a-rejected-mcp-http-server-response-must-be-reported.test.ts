import { expect, it, vi } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { HttpTransport } from "@veyyon/coding-agent/mcp/transports/http";
import { logger } from "@veyyon/utils";

const question = { jsonrpc: "2.0", id: "question-1", method: "ping" };
const answer = { jsonrpc: "2.0", id: question.id, result: { value: "reply payload" } };
const timeout = 2_000;

for (const statuses of [[503], [401, 502], [202]]) {
	it(`uses the final HTTP ${statuses.join(" then ")} status to report reply delivery`, async () => {
		const posts: Array<{ body: unknown; refreshed: string | undefined }> = [];
		const posted = Promise.withResolvers<void>();
		const acknowledged = Promise.withResolvers<void>();
		const server = createServer(async (req, res) => {
			if (req.method === "GET") {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.write(`data: ${JSON.stringify(question)}\n\n`);
				return;
			}

			let raw = "";
			req.setEncoding("utf8");
			for await (const chunk of req) raw += chunk;
			posts.push({ body: JSON.parse(raw), refreshed: req.headers["x-test-refresh"]?.toString() });
			const status = statuses[posts.length - 1] ?? 500;
			res.writeHead(status, { "Content-Type": "text/plain", "WWW-Authenticate": 'Basic realm="peer"' });
			if (status === 202) {
				res.on("close", acknowledged.resolve);
				res.write("acknowledged");
			} else {
				res.end("peer diagnostic must stay out of the log");
			}
			if (posts.length === statuses.length) posted.resolve();
		});
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		const warning = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
			warning.resolve();
		});
		let transport: HttpTransport | undefined;
		try {
			await once(server.listen(0, "127.0.0.1"), "listening");
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
			const url = `http://127.0.0.1:${address.port}/mcp`;
			transport = new HttpTransport({ type: "http", url, timeout });
			let refreshAttempts = 0;
			transport.onAuthError = async () => {
				refreshAttempts += 1;
				return { "X-Test-Refresh": "yes" };
			};
			transport.onRequest = async () => answer.result;
			await transport.connect();
			await transport.startSSEListener();
			await posted.promise;

			const finalStatus = statuses.at(-1);
			if (finalStatus === 202) {
				await acknowledged.promise;
				expect(warnings).toEqual([]);
			} else {
				await warning.promise;
				expect(warnings).toEqual([
					{
						message: "Could not deliver a response to an MCP server request; the server is still waiting for it",
						fields: expect.objectContaining({
							server: url,
							requestId: question.id,
							responseKind: "result",
							error: `HTTP ${finalStatus}`,
						}),
					},
				]);
				expect(JSON.stringify(warnings)).not.toContain("peer diagnostic must stay out of the log");
			}
			expect(refreshAttempts).toBe(statuses.length - 1);
			expect(posts).toEqual(statuses.map((_, i) => ({ body: answer, refreshed: i === 0 ? undefined : "yes" })));
		} finally {
			await transport?.close();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			server.closeAllConnections();
			await closed.promise;
			warn.mockRestore();
		}
	});
}
