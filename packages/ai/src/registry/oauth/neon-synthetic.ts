import * as AIError from "../../error";
import {
	fetchNeonLoopback,
	NEON_APP,
	NEON_MODEL,
	type NeonGrant,
	NEON_REGISTRATION_ENV,
	NEON_SCOPE,
	type NeonRegistration,
	readNeonRegistration,
} from "../../neon-registration";
import { generatePKCE } from "./pkce";

export async function loginSyntheticNeon(callerSignal?: AbortSignal) {
	const registration = readNeonRegistration();
	if (!registration) {
		throw new AIError.ConfigurationError(
			`Invalid synthetic Neon registration: set ${NEON_REGISTRATION_ENV} to a Veyyon loopback registration.`,
		);
	}
	const { verifier, challenge } = await generatePKCE();
	const state = crypto.randomUUID();
	const timeout = AbortSignal.timeout(10_000);
	const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
	const url = new URL(registration.authorizationUrl);
	url.search = new URLSearchParams({
		client_id: registration.clientId,
		redirect_uri: registration.redirectUri,
		response_type: "code",
		scope: NEON_SCOPE,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
	}).toString();

	// Do not open a browser: an issuer page could redirect it outside loopback.
	// The synthetic issuer returns the code only in the registered redirect.
	const response = await fetchNeonLoopback(url, { signal }, "manual");
	const location = response.headers.get("location");
	await response.body?.cancel();
	const redirect = location ? URL.parse(location) : null;
	const code = redirect?.searchParams.get("code");
	const matchesState = redirect?.searchParams.get("state") === state;
	const rejected = redirect?.searchParams.has("error");
	if (redirect) redirect.search = "";
	if (response.status !== 302 || redirect?.href !== registration.redirectUri || !matchesState || rejected || !code) {
		throw new AIError.ConfigurationError("Synthetic Neon authorization did not return a valid loopback callback.");
	}
	const grant = await exchangeGrant(registration, verifier, code, signal);
	return { grant, registration };
}

async function exchangeGrant(
	registration: NeonRegistration,
	verifier: string,
	code: string,
	signal: AbortSignal,
): Promise<NeonGrant> {
	const response = await fetchNeonLoopback(new URL(registration.tokenUrl), {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: registration.clientId,
			code,
			code_verifier: verifier,
			redirect_uri: registration.redirectUri,
		}),
		signal,
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new AIError.ConfigurationError(`Synthetic Neon OAuth exchange failed (HTTP ${response.status}).`);
	}
	const grant = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
	if (
		!grant ||
		grant.app_id !== NEON_APP ||
		grant.client_id !== registration.clientId ||
		grant.account_id !== registration.accountId ||
		grant.model !== NEON_MODEL ||
		grant.scope !== NEON_SCOPE ||
		grant.token_type !== "Bearer" ||
		typeof grant.access_token !== "string" ||
		!/^[A-Za-z0-9._~+/-]+=*$/.test(grant.access_token) ||
		typeof grant.expires_in !== "number" ||
		!Number.isInteger(grant.expires_in) ||
		grant.expires_in <= 0 ||
		grant.expires_in > 3_600
	) {
		throw new AIError.ConfigurationError("Neon OAuth grant does not match the registration.");
	}
	return {
		access: grant.access_token,
		expires: Date.now() + grant.expires_in * 1_000,
	};
}
