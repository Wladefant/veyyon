import { describe, expect, it, vi } from "bun:test";
import {
	analyzeAuthError,
	discoverOAuthEndpoints,
	extractMcpAuthServerUrl,
	extractOAuthChallengeScopes,
	fetchResourceMetadataScopes,
	OAuthIssuerMismatchError,
} from "@veyyon/coding-agent/mcp/oauth-discovery";
import { mcpHttpFailure } from "@veyyon/coding-agent/mcp/transports/http-failure";
import { type FetchInput, mockFetch } from "./helpers/fetch-mock";

describe("mcp oauth discovery", () => {
	it("extracts Mcp-Auth-Server from transport error headers", async () => {
		const error = await mcpHttpFailure(
			"https://mcp.figma.com/mcp",
			new Response("unauthorized", {
				status: 401,
				headers: {
					"WWW-Authenticate":
						'Bearer resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource"',
					"Mcp-Auth-Server": "https://www.figma.com",
				},
			}),
		);

		expect(extractMcpAuthServerUrl(error)).toBe("https://www.figma.com/");
		const auth = analyzeAuthError(error);
		expect(auth.requiresAuth).toBe(true);
		expect(auth.authServerUrl).toBe("https://www.figma.com/");
	});

	it("discovers oauth endpoints from auth server metadata", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://www.figma.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://www.figma.com/oauth",
						token_endpoint: "https://api.figma.com/v1/oauth/token",
						client_id: "figma-client-id",
						scopes_supported: ["file_read", "file_write"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://mcp.figma.com/mcp", "https://www.figma.com", undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://www.figma.com/oauth",
			tokenUrl: "https://api.figma.com/v1/oauth/token",
			clientId: "figma-client-id",
			scopes: "file_read file_write",
		});
		expect(calls[0]).toBe("https://www.figma.com/.well-known/oauth-authorization-server");
	});
});

describe("path-prefixed auth servers", () => {
	it("discovers endpoints via relative well-known path when server URL has a sub-path", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			// Absolute well-known fails (at origin root)
			if (url === "https://gateway.example.com/.well-known/oauth-authorization-server") {
				return new Response("not found", { status: 404 });
			}
			// Relative well-known succeeds (under /my-service/)
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://gateway.example.com/my-service/oauth/authorize",
						token_endpoint: "https://gateway.example.com/my-service/oauth/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://gateway.example.com/my-service/mcp", undefined, undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://gateway.example.com/my-service/oauth/authorize",
			tokenUrl: "https://gateway.example.com/my-service/oauth/token",
		});
		// Absolute well-known was tried first (existing behavior)
		expect(calls[0]).toBe("https://gateway.example.com/.well-known/oauth-authorization-server");
		// Relative well-known was tried as fallback
		expect(calls).toContain("https://gateway.example.com/my-service/.well-known/oauth-authorization-server");
	});

	it("discovers endpoints via single-segment path prefix (no trailing endpoint segment)", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://gateway.example.com/.well-known/oauth-authorization-server") {
				return new Response("not found", { status: 404 });
			}
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://gateway.example.com/my-service/oauth/authorize",
						token_endpoint: "https://gateway.example.com/my-service/oauth/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://gateway.example.com/my-service", undefined, undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://gateway.example.com/my-service/oauth/authorize",
			tokenUrl: "https://gateway.example.com/my-service/oauth/token",
		});
		expect(calls[0]).toBe("https://gateway.example.com/.well-known/oauth-authorization-server");
		expect(calls).toContain("https://gateway.example.com/my-service/.well-known/oauth-authorization-server");
	});

	it("falls back to RFC 8414 path-ful issuer form (/.well-known/oauth-authorization-server/<path>)", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://gateway.example.com/.well-known/oauth-authorization-server/my-service") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://gateway.example.com/my-service/oauth",
						token_endpoint: "https://gateway.example.com/my-service/token",
						registration_endpoint: "https://gateway.example.com/my-service/register",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://gateway.example.com/my-service", undefined, undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://gateway.example.com/my-service/oauth",
			tokenUrl: "https://gateway.example.com/my-service/token",
			registrationUrl: "https://gateway.example.com/my-service/register",
		});
		expect(calls).toContain("https://gateway.example.com/.well-known/oauth-authorization-server/my-service");
	});

	it("prefers absolute well-known when it succeeds (origin-root servers still work)", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://auth.example.com/oauth",
						token_endpoint: "https://auth.example.com/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://mcp.example.com", "https://auth.example.com", undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://auth.example.com/oauth",
			tokenUrl: "https://auth.example.com/token",
		});
		// Only the absolute path was needed
		expect(calls).toHaveLength(1);
		expect(calls[0]).toBe("https://auth.example.com/.well-known/oauth-authorization-server");
	});
});

describe("WWW-Authenticate scopes", () => {
	it.each([
		['Bearer realm="team, west", scope="read write"', "read write"],
		[String.raw`Bearer error_description="he said \"scope=ignored\", retry", scope="write"`, "write"],
		['Basic realm="example", scope="ignored", Bearer scope=read', "read"],
		["Negotiate YWJjZA==, Bearer scope=read", "read"],
		["Bearer scope=read", "read"],
		['Bearer scope=""', undefined],
		['Bearer scope="   "', undefined],
		['Bearer realm="https://[::1]/authorize", scope="read"', "read"],
		[undefined, undefined],
	] as const)("reads %s as %s without parsing the JSON body or neighboring header", async (header, expected) => {
		const headers = new Headers({ "Mcp-Auth-Server": "https://[::1]/issuer" });
		if (header) headers.set("WWW-Authenticate", header);
		const error = await mcpHttpFailure(
			"https://mcp.example.com",
			new Response(
				'{"authorization_endpoint":"https://auth.example.com/authorize?scope=","token_endpoint":"https://auth.example.com/token"}',
				{
					status: 401,
					headers,
				},
			),
		);
		expect(extractOAuthChallengeScopes(error)).toBe(expected);
		expect(extractMcpAuthServerUrl(error)).toBe("https://[::1]/issuer");
	});

	it("uses the complete Bearer challenge without borrowing hints from an earlier realm", async () => {
		const error = await mcpHttpFailure(
			"https://mcp.example.com",
			new Response(null, {
				status: 401,
				headers: {
					"WWW-Authenticate":
						'Bearer realm="MCP", scope=old, resource_metadata="https://mcp.example.com/old", Bearer realm="https://auth.example.com/authorize", token_url="https://auth.example.com/token", scope=read, resource_metadata="https://mcp.example.com/current"',
				},
			}),
		);
		expect(extractOAuthChallengeScopes(error)).toBe("read");
		expect(analyzeAuthError(error)).toMatchObject({
			scopes: "read",
			resourceMetadataUrl: "https://mcp.example.com/current",
			oauth: {
				authorizationUrl: "https://auth.example.com/authorize",
				tokenUrl: "https://auth.example.com/token",
				scopes: "read",
				explicitScopes: true,
			},
		});
	});

	it("does not assemble an endpoint pair from two incomplete challenges", () => {
		const error = new Error(
			'HTTP 401: Bearer authorization_uri="https://auth.example.com/authorize", scope=read, Bearer token_url="https://other.example.com/token"',
		);
		const result = analyzeAuthError(error);
		expect(result.oauth).toBeUndefined();
		expect(result.scopes).toBe("read");
	});

	it.each([
		["urn:example:legacy", "https://legacy.example.com/token"],
		["https://legacy.example.com/authorize", "ftp://legacy.example.com/token"],
	] as const)("does not use a direct pair with realm %s and token URL %s", (realm, tokenUrl) => {
		const metadata = "https://mcp.example.com/current";
		const unusable = `Bearer realm="${realm}", token_url="${tokenUrl}", resource_metadata="${metadata}", scope=legacy`;
		const usable =
			'Bearer realm="https://auth.example.com/authorize", token_url="https://auth.example.com/token", scope=read';

		const discovery = analyzeAuthError(new Error(`HTTP 401: WWW-Authenticate: ${unusable}`));
		expect(discovery.oauth).toBeUndefined();
		expect(discovery.resourceMetadataUrl).toBe(metadata);
		expect(discovery.scopes).toBe("legacy");

		const direct = analyzeAuthError(new Error(`HTTP 401: WWW-Authenticate: ${unusable}, ${usable}`));
		expect(direct.resourceMetadataUrl).toBeUndefined();
		expect(direct.oauth).toMatchObject({
			authorizationUrl: "https://auth.example.com/authorize",
			tokenUrl: "https://auth.example.com/token",
			scopes: "read",
		});
	});

	const challenges = {
		direct:
			'Bearer realm="https://auth.example.com/authorize", token_url="https://auth.example.com/token", scope=direct',
		metadata: 'Bearer resource_metadata="https://mcp.example.com/current", scope=metadata',
		scope: "Bearer scope=standalone",
		incomplete: 'Bearer realm="https://legacy.example.com/authorize", resource_metadata=invalid',
	};
	it.each([
		["direct", "metadata", "direct"],
		["metadata", "direct", "direct"],
		["direct", "scope", "direct"],
		["scope", "direct", "direct"],
		["direct", "incomplete", "direct"],
		["incomplete", "direct", "direct"],
		["metadata", "scope", "metadata"],
		["scope", "metadata", "metadata"],
		["metadata", "incomplete", "metadata"],
		["incomplete", "metadata", "metadata"],
		["scope", "incomplete", "scope"],
		["incomplete", "scope", "scope"],
	] as const)("selects %s + %s as %s without mixing parameters", (first, second, selected) => {
		const auth = analyzeAuthError(
			new Error(`HTTP 401: WWW-Authenticate: ${challenges[first]}, ${challenges[second]}`),
		);
		expect(auth.scopes).toBe(selected === "scope" ? "standalone" : selected);
		expect(auth.resourceMetadataUrl).toBe(selected === "metadata" ? "https://mcp.example.com/current" : undefined);
		expect(auth.oauth?.authorizationUrl).toBe(
			selected === "direct" ? "https://auth.example.com/authorize" : undefined,
		);
		expect(auth.oauth?.tokenUrl).toBe(selected === "direct" ? "https://auth.example.com/token" : undefined);
	});
});

describe("resource_metadata chain", () => {
	it("extracts resourceMetadataUrl from error message", () => {
		const error = new Error(
			'HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://gateway.example.com/my-service/.well-known/oauth-protected-resource"',
		);

		const auth = analyzeAuthError(error);
		expect(auth.requiresAuth).toBe(true);
		expect(auth.resourceMetadataUrl).toBe(
			"https://gateway.example.com/my-service/.well-known/oauth-protected-resource",
		);
	});

	it("extracts scope= from insufficient_scope challenge alongside resource_metadata", async () => {
		const error = await mcpHttpFailure(
			"https://gateway.example.com/jit",
			new Response('{"error":"insufficient_scope","required":["jit"]}', {
				status: 403,
				headers: {
					"WWW-Authenticate":
						'Bearer error="insufficient_scope", scope="jit", resource_metadata="https://gateway.example.com/jit/.well-known/oauth-protected-resource"',
				},
			}),
		);

		expect(extractOAuthChallengeScopes(error)).toBe("jit");
		const auth = analyzeAuthError(error);
		expect(auth.requiresAuth).toBe(true);
		expect(auth.scopes).toBe("jit");
		expect(auth.resourceMetadataUrl).toBe("https://gateway.example.com/jit/.well-known/oauth-protected-resource");
	});

	it("merges challenge scopes into oauth endpoints when the JSON body omits them", async () => {
		const error = await mcpHttpFailure(
			"https://gateway.example.com/jit",
			new Response(
				'{"error":"insufficient_scope","oauth":{"authorization_url":"https://auth.example.com/oauth/auth","token_url":"https://auth.example.com/oauth/token"}}',
				{ status: 403, headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="jit"' } },
			),
		);

		const auth = analyzeAuthError(error);
		expect(auth.requiresAuth).toBe(true);
		expect(auth.authType).toBe("oauth");
		expect(auth.scopes).toBe("jit");
		// Callers on the JSON-body path use `authResult.oauth` directly and skip
		// discovery — the merged scope must land on the returned endpoints.
		expect(auth.oauth?.scopes).toBe("jit");
		expect(auth.oauth?.authorizationUrl).toBe("https://auth.example.com/oauth/auth");
		expect(auth.oauth?.tokenUrl).toBe("https://auth.example.com/oauth/token");
	});

	it("fetches scopes from resource_metadata when JSON body endpoints omit them", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://gateway.example.com/jit/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://auth.example.com"],
						resource: "https://gateway.example.com",
						scopes_supported: ["jit", "read"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const scopes = await fetchResourceMetadataScopes(
			"https://gateway.example.com/jit/.well-known/oauth-protected-resource",
			{ fetch: fetchImpl },
		);
		expect(scopes).toBe("jit read");
	});

	it("returns undefined when resource_metadata fetch fails or lacks scopes", async () => {
		const notFound = mockFetch(() => new Response("not found", { status: 404 }));
		const emptyMeta = mockFetch(
			() =>
				new Response(JSON.stringify({ authorization_servers: ["https://auth.example.com"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);

		expect(
			await fetchResourceMetadataScopes("https://gateway.example.com/x/.well-known/oauth-protected-resource", {
				fetch: notFound,
			}),
		).toBeUndefined();
		expect(
			await fetchResourceMetadataScopes("https://gateway.example.com/x/.well-known/oauth-protected-resource", {
				fetch: emptyMeta,
			}),
		).toBeUndefined();
	});

	it("clears the resource_metadata timeout timer on settle and returns undefined on timeout", async () => {
		vi.useFakeTimers();
		try {
			let settledSignal: AbortSignal | undefined;
			const fastFetch = mockFetch((_input: FetchInput, init?: RequestInit) => {
				settledSignal = init?.signal ?? undefined;
				expect(vi.getTimerCount()).toBe(1);
				return new Response(JSON.stringify({ scopes_supported: ["jit"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			expect(
				await fetchResourceMetadataScopes("https://gateway.example.com/jit/.well-known/oauth-protected-resource", {
					fetch: fastFetch,
				}),
			).toBe("jit");
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(10_000);
			expect(settledSignal?.aborted).toBe(false);

			const started = Promise.withResolvers<void>();
			let stalledSignal: AbortSignal | undefined;
			const stalledFetch = mockFetch((_input: FetchInput, init?: RequestInit) => {
				stalledSignal = init?.signal ?? undefined;
				started.resolve();
				const pending = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
				return pending.promise;
			});
			const request = fetchResourceMetadataScopes(
				"https://gateway.example.com/jit/.well-known/oauth-protected-resource",
				{ fetch: stalledFetch },
			);
			await started.promise;
			expect(vi.getTimerCount()).toBe(1);
			vi.advanceTimersByTime(4_999);
			expect(stalledSignal?.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(await request).toBeUndefined();
			expect(stalledSignal?.aborted).toBe(true);
			expect((stalledSignal?.reason as Error | undefined)?.name).toBe("TimeoutError");
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("carries scopes_supported from resource metadata into discovered auth-server endpoints", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://gateway.example.com/my-service/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://sso.example.com"],
						resource: "https://gateway.example.com",
						scopes_supported: ["k8s.logging-mcp-server", "k8s.annotations"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://sso.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://sso.example.com",
						authorization_endpoint: "https://sso.example.com/oauth/auth",
						token_endpoint: "https://sso.example.com/oauth/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://gateway.example.com/my-service/mcp",
			undefined,
			"https://gateway.example.com/my-service/.well-known/oauth-protected-resource",
			{ fetch: fetchImpl },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://sso.example.com/oauth/auth",
			tokenUrl: "https://sso.example.com/oauth/token",
			scopes: "k8s.logging-mcp-server k8s.annotations",
			resource: "https://gateway.example.com",
		});
	});

	it("prioritizes PRM scopes over authorization-server scopes (RFC 9728)", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://api.supabase.com"],
						resource: "https://mcp.supabase.com/mcp",
						scopes_supported: ["organizations:read", "projects:read", "database:write"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://api.supabase.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://api.supabase.com",
						authorization_endpoint: "https://api.supabase.com/platform/oauth/authorize",
						token_endpoint: "https://api.supabase.com/platform/oauth/token",
						registration_endpoint: "https://api.supabase.com/platform/oauth/apps/register",
						scopes_supported: [
							"all",
							"organizations:read",
							"projects:read",
							"database:write",
							"unsupported:scope",
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://mcp.supabase.com/mcp",
			undefined,
			"https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp",
			{ fetch: fetchImpl },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://api.supabase.com/platform/oauth/authorize",
			tokenUrl: "https://api.supabase.com/platform/oauth/token",
			registrationUrl: "https://api.supabase.com/platform/oauth/apps/register",
			scopes: "organizations:read projects:read database:write",
			resource: "https://mcp.supabase.com/mcp",
		});
	});

	it("falls back to authorization-server scopes when PRM omits scopes_supported", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://gateway.example.com/api/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://sso.example.com"],
						resource: "https://gateway.example.com",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://sso.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://sso.example.com",
						authorization_endpoint: "https://sso.example.com/oauth/auth",
						token_endpoint: "https://sso.example.com/oauth/token",
						scopes_supported: ["openid", "profile", "email"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://gateway.example.com/api/mcp",
			undefined,
			"https://gateway.example.com/api/.well-known/oauth-protected-resource",
			{ fetch: fetchImpl },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://sso.example.com/oauth/auth",
			tokenUrl: "https://sso.example.com/oauth/token",
			scopes: "openid profile email",
			resource: "https://gateway.example.com",
		});
	});

	it("prioritizes configured oauth.scopes over both PRM and authorization-server scopes", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://api.supabase.com"],
						resource: "https://mcp.supabase.com/mcp",
						scopes_supported: ["organizations:read", "projects:read"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://api.supabase.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://api.supabase.com",
						authorization_endpoint: "https://api.supabase.com/platform/oauth/authorize",
						token_endpoint: "https://api.supabase.com/platform/oauth/token",
						scopes_supported: ["all", "admin"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://mcp.supabase.com/mcp",
			undefined,
			"https://mcp.supabase.com/.well-known/oauth-protected-resource/mcp",
			{ fetch: fetchImpl, scopes: "custom:scope1 custom:scope2" },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://api.supabase.com/platform/oauth/authorize",
			tokenUrl: "https://api.supabase.com/platform/oauth/token",
			scopes: "custom:scope1 custom:scope2",
			resource: "https://mcp.supabase.com/mcp",
		});
	});

	it("prioritizes top-level resource scopes over nested authorization-server endpoints in error body", () => {
		const error = new Error(
			"HTTP 403: " +
				JSON.stringify({
					error: "insufficient_scope",
					scopes_supported: ["resource:read", "resource:write"],
					oauth: {
						authorization_url: "https://auth.example.com/oauth/auth",
						token_url: "https://auth.example.com/oauth/token",
						scopes_supported: ["all", "admin", "resource:read", "resource:write"],
					},
				}),
		);

		const auth = analyzeAuthError(error);
		expect(auth.scopes).toBe("resource:read resource:write");
		expect(auth.oauth?.scopes).toBe("resource:read resource:write");
	});

	it("threads challenge-derived scopes into endpoints discovered via resource metadata", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://gateway.example.com/jit/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://sso.example.com"],
						resource: "https://gateway.example.com",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://sso.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://sso.example.com",
						authorization_endpoint: "https://sso.example.com/oauth/auth",
						token_endpoint: "https://sso.example.com/oauth/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://gateway.example.com/jit/mcp",
			undefined,
			"https://gateway.example.com/jit/.well-known/oauth-protected-resource",
			{ fetch: fetchImpl, protectedScopes: "jit" },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://sso.example.com/oauth/auth",
			tokenUrl: "https://sso.example.com/oauth/token",
			scopes: "jit",
			resource: "https://gateway.example.com",
		});
	});

	it("follows resource_metadata URL to discover authorization servers", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			// resource_metadata URL returns authorization_servers
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://gateway.example.com/my-service"],
						resource: "https://gateway.example.com/my-service/mcp",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			// Well-known at the discovered auth server (absolute fails, relative succeeds)
			if (url === "https://gateway.example.com/.well-known/oauth-authorization-server") {
				return new Response("not found", { status: 404 });
			}
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://gateway.example.com/my-service/oauth",
						token_endpoint: "https://gateway.example.com/my-service/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://gateway.example.com/my-service/mcp",
			undefined,
			"https://gateway.example.com/my-service/.well-known/oauth-protected-resource",
			{ fetch: fetchImpl },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://gateway.example.com/my-service/oauth",
			tokenUrl: "https://gateway.example.com/my-service/token",
			resource: "https://gateway.example.com/my-service/mcp",
		});
		// resource_metadata fetched first
		expect(calls[0]).toBe("https://gateway.example.com/my-service/.well-known/oauth-protected-resource");
	});

	it("carries resource from fallback protected-resource discovery", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://gateway.example.com/.well-known/oauth-protected-resource") {
				return new Response("not found", { status: 404 });
			}
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-protected-resource") {
				return new Response(
					JSON.stringify({
						authorization_servers: ["https://auth.example.com/my-service"],
						resource: "https://gateway.example.com/my-service/custom-resource",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "https://gateway.example.com/.well-known/oauth-authorization-server") {
				return new Response("not found", { status: 404 });
			}
			if (url === "https://gateway.example.com/my-service/.well-known/oauth-authorization-server") {
				return new Response("not found", { status: 404 });
			}
			if (url === "https://auth.example.com/my-service/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://auth.example.com/my-service/oauth",
						token_endpoint: "https://auth.example.com/my-service/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://gateway.example.com/my-service/mcp", undefined, undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://auth.example.com/my-service/oauth",
			tokenUrl: "https://auth.example.com/my-service/token",
			resource: "https://gateway.example.com/my-service/custom-resource",
		});
		expect(calls).toContain("https://gateway.example.com/my-service/.well-known/oauth-protected-resource");
	});

	it("prefers the RFC 9728 protected-resource audience over the auth server's own resource field", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://mcp.firecrawl.dev/.well-known/oauth-protected-resource/v2/mcp-oauth") {
				return Response.json({
					resource: "https://mcp.firecrawl.dev/v2/mcp-oauth",
					authorization_servers: ["https://www.firecrawl.dev"],
				});
			}

			if (url === "https://www.firecrawl.dev/.well-known/oauth-authorization-server") {
				return Response.json({
					issuer: "https://www.firecrawl.dev",
					// The issuer's default audience (its REST API), not this MCP server.
					resource: "https://api.firecrawl.dev/",
					authorization_endpoint: "https://www.firecrawl.dev/api/oauth/authorize",
					token_endpoint: "https://www.firecrawl.dev/api/oauth/token",
				});
			}

			return new Response("not found", { status: 404 });
		});

		for (const resourceMetadataUrl of [
			"https://mcp.firecrawl.dev/.well-known/oauth-protected-resource/v2/mcp-oauth",
			undefined,
		]) {
			const oauth = await discoverOAuthEndpoints(
				"https://mcp.firecrawl.dev/v2/mcp-oauth",
				undefined,
				resourceMetadataUrl,
				{ fetch: fetchImpl },
			);
			expect(oauth).toMatchObject({
				authorizationUrl: "https://www.firecrawl.dev/api/oauth/authorize",
				tokenUrl: "https://www.firecrawl.dev/api/oauth/token",
				resource: "https://mcp.firecrawl.dev/v2/mcp-oauth",
			});
		}
	});

	it("preserves protected-resource audience over nested oauth metadata resource and falls back when PRM omits resource", async () => {
		const fetchWithResource = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/svc") {
				return Response.json({
					resource: "https://mcp.example.com/svc",
					authorization_servers: ["https://auth.example.com"],
				});
			}

			if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
				return Response.json({
					issuer: "https://auth.example.com",
					oauth: {
						authorization_url: "https://auth.example.com/authorize",
						token_url: "https://auth.example.com/token",
						resource: "https://api.example.com/",
					},
				});
			}

			return new Response("not found", { status: 404 });
		});

		const preserved = await discoverOAuthEndpoints(
			"https://mcp.example.com/svc",
			undefined,
			"https://mcp.example.com/.well-known/oauth-protected-resource/svc",
			{ fetch: fetchWithResource },
		);
		expect(preserved?.resource).toBe("https://mcp.example.com/svc");

		const fetchWithoutResource = mockFetch((input: FetchInput) => {
			const url = String(input);

			if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/svc") {
				return Response.json({
					authorization_servers: ["https://auth.example.com"],
				});
			}

			if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
				return Response.json({
					issuer: "https://auth.example.com",
					resource: "https://api.example.com/",
					authorization_endpoint: "https://auth.example.com/authorize",
					token_endpoint: "https://auth.example.com/token",
				});
			}

			return new Response("not found", { status: 404 });
		});

		const fallback = await discoverOAuthEndpoints(
			"https://mcp.example.com/svc",
			undefined,
			"https://mcp.example.com/.well-known/oauth-protected-resource/svc",
			{ fetch: fetchWithoutResource },
		);
		expect(fallback?.resource).toBe("https://api.example.com/");
	});

	it("reports advertised AS issuer mismatch instead of falling back to unadvertised origin-root, hint, or resource servers", async () => {
		const gw = "https://gw.example";
		const unadvertisedHint = "https://hint.example";
		const serverUrl = `${gw}/slack/mcp`;
		const resourceMetadataUrl = `${gw}/.well-known/oauth-protected-resource/slack/mcp`;
		const slackAs = {
			issuer: gw,
			authorization_endpoint: `${gw}/slack/authorize`,
			token_endpoint: `${gw}/slack/token`,
		};
		const rootAs = {
			issuer: gw,
			authorization_endpoint: `${gw}/v1/mcp/oauth/authorize`,
			token_endpoint: `${gw}/v1/mcp/oauth/token`,
		};
		const hintAs = {
			issuer: unadvertisedHint,
			authorization_endpoint: `${unadvertisedHint}/authorize`,
			token_endpoint: `${unadvertisedHint}/token`,
		};
		const routes: Record<string, unknown> = {
			[resourceMetadataUrl]: { resource: serverUrl, authorization_servers: [`${gw}/slack`] },
			[`${gw}/.well-known/oauth-authorization-server/slack`]: slackAs,
			[`${gw}/slack/.well-known/oauth-authorization-server`]: slackAs,
			[`${gw}/.well-known/oauth-protected-resource`]: { resource: gw, authorization_servers: [gw] },
			[`${gw}/.well-known/oauth-authorization-server`]: rootAs,
			[`${gw}/.well-known/openid-configuration`]: rootAs,
			[`${gw}/slack/oauth/metadata`]: undefined,
			[`${unadvertisedHint}/.well-known/oauth-authorization-server`]: hintAs,
		};

		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);
			const body = routes[url];
			return body ? Response.json(body) : new Response("not found", { status: 404 });
		});

		const expectedError = new OAuthIssuerMismatchError([
			{
				authServer: `${gw}/slack`,
				advertisedBy: resourceMetadataUrl,
				issuer: gw,
			},
		]);

		// Explicit resource_metadata hint without Mcp-Auth-Server
		await expect(
			discoverOAuthEndpoints(serverUrl, undefined, resourceMetadataUrl, { fetch: fetchImpl }),
		).rejects.toThrow(expectedError);

		// Explicit resource_metadata hint alongside an unadvertised Mcp-Auth-Server hint (same origin or distinct host)
		calls.length = 0;
		await expect(
			discoverOAuthEndpoints(serverUrl, unadvertisedHint, resourceMetadataUrl, { fetch: fetchImpl }),
		).rejects.toThrow(expectedError);
		expect(calls.some(u => u.startsWith(unadvertisedHint))).toBe(false);
		expect(calls).not.toContain(`${gw}/.well-known/oauth-protected-resource`);

		await expect(discoverOAuthEndpoints(serverUrl, gw, resourceMetadataUrl, { fetch: fetchImpl })).rejects.toThrow(
			expectedError,
		);
	});

	it("does not fall back to unadvertised authServerUrl or serverUrl when advertised AS returns 404, but falls back when authorization_servers is omitted", async () => {
		const serverUrl = "https://mcp.example/service/mcp";
		const unadvertisedHint = "https://hint.example";
		const advertisedAs = "https://advertised.example";
		const metadataUrl = "https://mcp.example/.well-known/oauth-protected-resource/service/mcp";

		const restrictedCalls: string[] = [];
		const restrictedFetch = mockFetch((input: FetchInput) => {
			const url = String(input);
			restrictedCalls.push(url);
			if (url === metadataUrl) {
				return Response.json({
					resource: serverUrl,
					authorization_servers: [advertisedAs],
				});
			}
			if (url === `${unadvertisedHint}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: unadvertisedHint,
					authorization_endpoint: `${unadvertisedHint}/authorize`,
					token_endpoint: `${unadvertisedHint}/token`,
				});
			}
			if (url === "https://mcp.example/.well-known/oauth-authorization-server") {
				return Response.json({
					issuer: "https://mcp.example",
					authorization_endpoint: "https://mcp.example/authorize",
					token_endpoint: "https://mcp.example/token",
				});
			}
			return new Response("not found", { status: 404 });
		});

		const rejected = await discoverOAuthEndpoints(serverUrl, unadvertisedHint, metadataUrl, {
			fetch: restrictedFetch,
		});
		expect(rejected).toBeNull();
		expect(restrictedCalls.some(u => u.startsWith(unadvertisedHint))).toBe(false);
		expect(restrictedCalls).not.toContain("https://mcp.example/.well-known/oauth-authorization-server");

		// Positive control: when authorization_servers is omitted or empty, fallback proceeds and keeps protectedResource.
		for (const prmBody of [{ resource: serverUrl }, { resource: serverUrl, authorization_servers: [] }]) {
			const fallbackFetch = mockFetch((input: FetchInput) => {
				const url = String(input);
				if (url === metadataUrl) return Response.json(prmBody);
				if (url === `${unadvertisedHint}/.well-known/oauth-authorization-server`) {
					return Response.json({
						issuer: unadvertisedHint,
						resource: "https://wrong-audience.example/",
						authorization_endpoint: `${unadvertisedHint}/authorize`,
						token_endpoint: `${unadvertisedHint}/token`,
					});
				}
				return new Response("not found", { status: 404 });
			});

			const discovered = await discoverOAuthEndpoints(serverUrl, unadvertisedHint, metadataUrl, {
				fetch: fallbackFetch,
			});
			expect(discovered).toMatchObject({
				authorizationUrl: `${unadvertisedHint}/authorize`,
				tokenUrl: `${unadvertisedHint}/token`,
				resource: serverUrl,
			});
		}
	});

	it("stops probing resource-server fallbacks after fallback oauth-protected-resource advertises an invalid AS", async () => {
		const gw = "https://gw.example";
		const authHost = "https://auth.example";
		const advertisedAs = `${authHost}/slack`;
		const serverUrl = `${gw}/slack/mcp`;
		const prmUrl = `${gw}/.well-known/oauth-protected-resource/slack/mcp`;
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);
			if (url === prmUrl) {
				return Response.json({
					resource: serverUrl,
					authorization_servers: [advertisedAs],
				});
			}
			if (url === `${advertisedAs}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: authHost,
					authorization_endpoint: `${advertisedAs}/authorize`,
					token_endpoint: `${advertisedAs}/token`,
				});
			}
			// Unadvertised origin-root protected-resource metadata on the AS host must never be followed.
			if (url === `${authHost}/.well-known/oauth-protected-resource`) {
				return Response.json({ resource: authHost, authorization_servers: [authHost] });
			}
			if (url === `${authHost}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: authHost,
					authorization_endpoint: `${authHost}/authorize`,
					token_endpoint: `${authHost}/token`,
				});
			}
			// Remaining resource-server fallback endpoints must not be probed after PRM advertises AS.
			if (url === `${gw}/oauth/metadata` || url === `${gw}/slack/oauth/metadata`) {
				return Response.json({
					authorization_endpoint: `${gw}/fallback/authorize`,
					token_endpoint: `${gw}/fallback/token`,
				});
			}
			return new Response("not found", { status: 404 });
		});

		await expect(discoverOAuthEndpoints(serverUrl, undefined, undefined, { fetch: fetchImpl })).rejects.toThrow(
			new OAuthIssuerMismatchError([
				{
					authServer: advertisedAs,
					advertisedBy: prmUrl,
					issuer: authHost,
				},
			]),
		);
		expect(calls).not.toContain(`${gw}/oauth/metadata`);
		expect(calls).not.toContain(`${gw}/slack/oauth/metadata`);
		expect(calls).not.toContain(`${authHost}/.well-known/oauth-protected-resource`);
	});

	it("uses a self-advertised authorization server at the resource's own URL", async () => {
		const serverUrl = "https://host.example";
		const metadataUrl = `${serverUrl}/.well-known/oauth-protected-resource`;

		// Explicit resource_metadata hint pointing back to the resource server as AS
		const hintFetch = mockFetch((input: FetchInput) => {
			if (String(input) === metadataUrl) {
				return Response.json({ resource: serverUrl, authorization_servers: [serverUrl] });
			}
			if (String(input) === `${serverUrl}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: serverUrl,
					authorization_endpoint: `${serverUrl}/authorize`,
					token_endpoint: `${serverUrl}/token`,
				});
			}
			return new Response("not found", { status: 404 });
		});
		const fromHint = await discoverOAuthEndpoints(serverUrl, undefined, metadataUrl, { fetch: hintFetch });
		expect(fromHint).toMatchObject({
			authorizationUrl: `${serverUrl}/authorize`,
			tokenUrl: `${serverUrl}/token`,
			resource: serverUrl,
		});

		// Fallback probing without resource_metadata hint: resource server advertises itself as AS
		// and exposes endpoints on /.mcp/auth (reached only after self-requeue as an issuer candidate).
		const fallbackFetch = mockFetch((input: FetchInput) => {
			if (String(input) === metadataUrl) {
				return Response.json({ resource: serverUrl, authorization_servers: [serverUrl] });
			}
			if (String(input) === `${serverUrl}/.mcp/auth`) {
				return Response.json({
					authorization_endpoint: `${serverUrl}/authorize`,
					token_endpoint: `${serverUrl}/token`,
				});
			}
			return new Response("not found", { status: 404 });
		});
		const fromFallback = await discoverOAuthEndpoints(serverUrl, undefined, undefined, { fetch: fallbackFetch });
		expect(fromFallback).toMatchObject({
			authorizationUrl: `${serverUrl}/authorize`,
			tokenUrl: `${serverUrl}/token`,
			resource: serverUrl,
		});
	});

	it("succeeds on a later advertised AS when an earlier advertised AS fails issuer validation", async () => {
		const serverUrl = "https://mcp.example/svc";
		const metadataUrl = "https://mcp.example/.well-known/oauth-protected-resource/svc";
		const badAs = "https://bad.example/tenant";
		const goodAs = "https://good.example/tenant";
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			if (url === metadataUrl) {
				return Response.json({
					resource: serverUrl,
					authorization_servers: [badAs, goodAs],
				});
			}
			if (url === `${badAs}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: "https://bad.example",
					authorization_endpoint: `${badAs}/authorize`,
					token_endpoint: `${badAs}/token`,
				});
			}
			if (url === `${goodAs}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: goodAs,
					resource: "https://api.good.example/",
					authorization_endpoint: `${goodAs}/authorize`,
					token_endpoint: `${goodAs}/token`,
				});
			}
			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(serverUrl, undefined, metadataUrl, { fetch: fetchImpl });
		expect(oauth).toMatchObject({
			authorizationUrl: `${goodAs}/authorize`,
			tokenUrl: `${goodAs}/token`,
			resource: serverUrl,
		});
	});
});

describe("relative Mcp-Auth-Server URL", () => {
	it("resolves relative Mcp-Auth-Server against server URL", () => {
		const error = new Error("HTTP 401: WWW-Authenticate: Bearer; Mcp-Auth-Server: /my-service/oauth");

		// Without serverUrl, relative URL returns undefined
		expect(extractMcpAuthServerUrl(error)).toBeUndefined();

		// With serverUrl, relative URL is resolved
		expect(extractMcpAuthServerUrl(error, "https://gateway.example.com/my-service/mcp")).toBe(
			"https://gateway.example.com/my-service/oauth",
		);
	});
});

describe("RFC 8414 §3.3 issuer validation", () => {
	it("accepts cross-host issuer metadata on resource-server fallback (Atlassian regression)", async () => {
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://mcp.atlassian.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://cf.mcp.atlassian.com",
						authorization_endpoint: "https://mcp.atlassian.com/v1/authorize",
						token_endpoint: "https://cf.mcp.atlassian.com/v1/token",
						registration_endpoint: "https://cf.mcp.atlassian.com/v1/register",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://mcp.atlassian.com/v1/mcp", undefined, undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://mcp.atlassian.com/v1/authorize",
			tokenUrl: "https://cf.mcp.atlassian.com/v1/token",
			registrationUrl: "https://cf.mcp.atlassian.com/v1/register",
		});
		expect(calls[0]).toBe("https://mcp.atlassian.com/.well-known/oauth-authorization-server");
	});

	it("rejects origin-root metadata whose issuer mismatches the path-scoped auth server (Plane regression)", async () => {
		// Plane hosts both a root issuer (`https://mcp.plane.so/`) at the
		// origin-root well-known *and* a path-scoped issuer
		// (`https://mcp.plane.so/http`) at the path-prefixed well-known. The
		// `/http/mcp` endpoint advertises only the path-scoped issuer via
		// protected-resource metadata, but the discovery loop probes origin-root
		// first; before the fix it accepted the wrong-issuer metadata and routed
		// the OAuth flow to `https://mcp.plane.so/authorize`, which rejects every
		// grant with `server_error`.
		const calls: string[] = [];
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			calls.push(url);

			if (url === "https://mcp.plane.so/.well-known/oauth-protected-resource/http/mcp") {
				return new Response(
					JSON.stringify({
						resource: "https://mcp.plane.so/http/mcp",
						authorization_servers: ["https://mcp.plane.so/http"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://mcp.plane.so/.well-known/oauth-authorization-server") {
				// Root-issuer metadata served at origin root — wrong issuer for the
				// `/http` auth server we asked about.
				return new Response(
					JSON.stringify({
						issuer: "https://mcp.plane.so/",
						authorization_endpoint: "https://mcp.plane.so/authorize",
						token_endpoint: "https://mcp.plane.so/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			if (url === "https://mcp.plane.so/http/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						issuer: "https://mcp.plane.so/http",
						authorization_endpoint: "https://mcp.plane.so/http/authorize",
						token_endpoint: "https://mcp.plane.so/http/token",
						registration_endpoint: "https://mcp.plane.so/http/register",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}

			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints(
			"https://mcp.plane.so/http/mcp",
			undefined,
			"https://mcp.plane.so/.well-known/oauth-protected-resource/http/mcp",
			{ fetch: fetchImpl },
		);

		expect(oauth).toMatchObject({
			authorizationUrl: "https://mcp.plane.so/http/authorize",
			tokenUrl: "https://mcp.plane.so/http/token",
			registrationUrl: "https://mcp.plane.so/http/register",
			resource: "https://mcp.plane.so/http/mcp",
		});
		// Wrong-issuer origin-root metadata WAS fetched and skipped.
		expect(calls).toContain("https://mcp.plane.so/.well-known/oauth-authorization-server");
		// Path-prefixed well-known is the one that supplied the result.
		expect(calls).toContain("https://mcp.plane.so/http/.well-known/oauth-authorization-server");
	});

	it("treats trailing-slash issuer differences as a match", async () => {
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						// Issuer with trailing slash; queried base without.
						issuer: "https://auth.example.com/",
						authorization_endpoint: "https://auth.example.com/oauth/authorize",
						token_endpoint: "https://auth.example.com/oauth/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://mcp.example.com", "https://auth.example.com", undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://auth.example.com/oauth/authorize",
			tokenUrl: "https://auth.example.com/oauth/token",
		});
	});

	it("accepts metadata without an issuer field (legacy / nonstandard servers)", async () => {
		// Some servers omit `issuer` from their well-known document. Keep today's
		// permissive behavior so this fix never regresses an already-working flow.
		const fetchImpl = mockFetch((input: FetchInput) => {
			const url = String(input);
			if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
				return new Response(
					JSON.stringify({
						authorization_endpoint: "https://auth.example.com/oauth",
						token_endpoint: "https://auth.example.com/token",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		});

		const oauth = await discoverOAuthEndpoints("https://mcp.example.com", "https://auth.example.com", undefined, {
			fetch: fetchImpl,
		});

		expect(oauth).toMatchObject({
			authorizationUrl: "https://auth.example.com/oauth",
			tokenUrl: "https://auth.example.com/token",
		});
	});
});
