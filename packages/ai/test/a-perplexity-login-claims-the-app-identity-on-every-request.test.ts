/**
 * The email-OTP login sends the macOS app identity on every request it makes.
 *
 * The session JWT this flow mints is later spent by the search provider, which claims the same app
 * User-Agent and API version. A login request that omits the pair, or claims a different version,
 * mints a session the ask endpoint treats as a different client: it answers 200 with the anonymous
 * free model, so the drift shows up as worse answers rather than as an error. This drives the real
 * flow through a recording `fetch` and checks each request's URL and headers against the catalog
 * owner of the identity.
 *
 * Not caught: a request added to the flow that this fake answers with a 404, since the flow then
 * fails before reaching the assertion; the test fails in that case, but for the status, not for the
 * missing headers.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { loginPerplexity } from "@veyyon/ai/registry/oauth/perplexity";
import type { OAuthController } from "@veyyon/ai/registry/oauth/types";
import {
	PERPLEXITY_HEADERS,
	PERPLEXITY_NATIVE_APP_API_VERSION,
	PERPLEXITY_NATIVE_APP_USER_AGENT,
	PERPLEXITY_WEB_ORIGIN,
} from "@veyyon/catalog/wire/perplexity";

interface RecordedRequest {
	url: string;
	headers: Headers;
}

const SAVED_NO_BORROW = process.env.VEYYON_AUTH_NO_BORROW;

afterEach(() => {
	vi.restoreAllMocks();
	if (SAVED_NO_BORROW === undefined) delete process.env.VEYYON_AUTH_NO_BORROW;
	else process.env.VEYYON_AUTH_NO_BORROW = SAVED_NO_BORROW;
});

/** Answers the three OTP endpoints the way Perplexity does and records each request. */
function recordLoginRequests(verification: Record<string, unknown>): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		requests.push({ url, headers: new Headers(init?.headers) });
		const path = new URL(url).pathname;
		if (path === "/api/auth/csrf") return Response.json({ csrfToken: "csrf-fixture" });
		if (path === "/api/auth/signin-email") return Response.json({ status: "sent" });
		if (path === "/api/auth/signin-otp") return Response.json(verification);
		return new Response("not found", { status: 404 });
	}) as typeof fetch);
	return requests;
}

function otpController(): OAuthController {
	// Skip the native app so every host exercises email OTP.
	process.env.VEYYON_AUTH_NO_BORROW = "1";
	const answers = ["someone@example.com", "123456"];
	return { onPrompt: async () => answers.shift() ?? "" };
}

describe("the Perplexity email login", () => {
	it("accepts challenge_token when token is absent", async () => {
		recordLoginRequests({ challenge_token: "challenge-fixture" });
		const credentials = await loginPerplexity(otpController());
		expect(credentials.access).toBe("challenge-fixture");
	});

	for (const token of ["", " \t ", 42]) {
		it(`accepts a trimmed challenge_token when token is ${JSON.stringify(token)}`, async () => {
			recordLoginRequests({ token, challenge_token: " challenge-fixture " });
			const credentials = await loginPerplexity(otpController());
			expect(credentials.access).toBe("challenge-fixture");
		});
	}

	for (const verification of [
		{ token: "  ", challenge_token: "\t" },
		{ token: 42, challenge_token: true },
	]) {
		it(`rejects unusable token fields ${JSON.stringify(verification)}`, async () => {
			recordLoginRequests(verification);
			await expect(loginPerplexity(otpController())).rejects.toThrow(
				"Perplexity OTP verification response missing token",
			);
		});
	}

	it("prefers token when both fields are present", async () => {
		recordLoginRequests({ token: " session-jwt-fixture ", challenge_token: "challenge-fixture" });
		const credentials = await loginPerplexity(otpController());
		expect(credentials.access).toBe("session-jwt-fixture");
	});

	it("rejects a verification response with neither token field", async () => {
		recordLoginRequests({});
		await expect(loginPerplexity(otpController())).rejects.toThrow(
			"Perplexity OTP verification response missing token",
		);
	});

	it("sends the app User-Agent and API version on the csrf, email and code requests", async () => {
		const requests = recordLoginRequests({ token: "session-jwt-fixture" });
		const credentials = await loginPerplexity(otpController());

		expect(credentials.access).toBe("session-jwt-fixture");
		expect(requests.map(request => request.url)).toEqual([
			`${PERPLEXITY_WEB_ORIGIN}/api/auth/csrf`,
			`${PERPLEXITY_WEB_ORIGIN}/api/auth/signin-email`,
			`${PERPLEXITY_WEB_ORIGIN}/api/auth/signin-otp`,
		]);
		for (const request of requests) {
			expect(request.headers.get("user-agent"), request.url).toBe(PERPLEXITY_NATIVE_APP_USER_AGENT);
			expect(request.headers.get(PERPLEXITY_HEADERS.API_VERSION), request.url).toBe(
				PERPLEXITY_NATIVE_APP_API_VERSION,
			);
		}
	});
});
