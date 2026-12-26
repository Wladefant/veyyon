import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@veyyon/ai/types";
import { MCPOAuthFlow, refreshMCPOAuthToken } from "@veyyon/coding-agent/mcp/oauth-flow";

const tokenUrl = "https://provider.example/token";

function exchange(fetch: FetchImpl) {
	const flow = new MCPOAuthFlow({ authorizationUrl: "https://provider.example/authorize", tokenUrl, fetch }, {});
	return flow.exchangeToken("code", "state", "http://127.0.0.1/callback");
}

function refresh(fetch: FetchImpl) {
	return refreshMCPOAuthToken(tokenUrl, "refresh", undefined, undefined, { fetch });
}

describe("MCP OAuth token response negotiation", () => {
	for (const request of [exchange, refresh]) {
		it(`${request.name} posts form data and requests JSON`, async () => {
			let headers = new Headers();
			await request(async (_, init) => {
				headers = new Headers(init?.headers);
				return Response.json({ access_token: "access" });
			});
			expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
			expect(headers.get("Accept")).toBe("application/json");
		});
	}

	it("exchanges and refreshes with a provider that defaults to form-encoded responses", async () => {
		const provider: FetchImpl = async (_, init) => {
			const grant = new URLSearchParams(String(init?.body)).get("grant_type");
			if (new Headers(init?.headers).get("Accept") === "application/json") {
				return Response.json({ access_token: grant });
			}
			return new Response(`access_token=${grant}`, {
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
			});
		};
		expect((await exchange(provider)).access).toBe("authorization_code");
		expect((await refresh(provider)).access).toBe("refresh_token");
	});
});
