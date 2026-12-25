import { expect, it } from "bun:test";
import { OAuthCallbackFlow } from "@veyyon/ai/registry/oauth/callback-server";
import type { OAuthCredentials } from "@veyyon/ai/registry/oauth/types";

class CallbackFlow extends OAuthCallbackFlow {
	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		const url = new URL(redirectUri);
		url.searchParams.set("state", state);
		return { url: url.href };
	}

	async exchangeToken(code: string): Promise<OAuthCredentials> {
		return { access: code, refresh: "", expires: Date.now() + 60_000 };
	}
}

async function startLogin() {
	const ready = Promise.withResolvers<URL>();
	const flow = new CallbackFlow(
		{ onAuth: ({ url }) => ready.resolve(new URL(url)), signal: AbortSignal.timeout(3_000) },
		{ preferredPort: 0, callbackHostname: "127.0.0.1" },
	);
	const login = flow.login();
	// The provider can reject login before fetch receives the response.
	login.catch(ready.reject);
	return { callback: await ready.promise, login };
}

it("keeps the same login available after a callback with only state", async () => {
	const { callback, login } = await startLogin();
	const incomplete = await fetch(callback);
	expect(incomplete.status).toBe(400);
	expect(await incomplete.text()).toContain("Missing authorization code");

	callback.searchParams.set("code", "accepted");
	expect((await fetch(callback)).status).toBe(200);
	expect((await login).access).toBe("accepted");
});

it("rejects login when the provider explicitly denies authorization", async () => {
	const { callback, login } = await startLogin();
	callback.searchParams.set("error", "access_denied");
	callback.searchParams.set("error_description", "User declined");
	expect((await fetch(callback)).status).toBe(500);
	await expect(login).rejects.toBe("Authorization failed: User declined");
});
