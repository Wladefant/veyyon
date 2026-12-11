import { createHash, randomUUID } from "node:crypto";
import type { Api, Model } from "./types";

export const NEON_PROVIDER = "google-ai-ultra-neon";
export const NEON_API = "veyyon-neon-synthetic";
export const NEON_MODEL = "gemini-4-neon";
export const NEON_NAME = "Gemini 4 Neon (synthetic only)";
export const NEON_REGISTRATION_ENV = "VEYYON_NEON_SYNTHETIC_REGISTRATION";
export const NEON_APP = "veyyon";
export const NEON_SCOPE = "neon.inference";
export const NEON_SELECTOR = `${NEON_PROVIDER}/${NEON_MODEL}`;

export function isNeonRoute(model: Pick<Model<Api>, "api" | "provider">): boolean {
	return model.provider === NEON_PROVIDER || model.api === NEON_API;
}

export function fetchNeonLoopback(url: URL, init: RequestInit, redirect: "error" | "manual" = "error"): Promise<Response> {
	if (!isLoopback(url)) throw new Error("Synthetic Neon requires a loopback endpoint.");
	const options = { ...init, redirect, proxy: false } as const;
	return fetch(url, options);
}

export interface NeonRegistration {
	clientId: string;
	accountId: string;
	authorizationUrl: string;
	tokenUrl: string;
	inferenceUrl: string;
	redirectUri: string;
	fingerprint: string;
}

function isLoopback(url: URL): boolean {
	return (
		url.protocol === "http:" &&
		url.hostname === "127.0.0.1" &&
		Boolean(url.port) &&
		url.port !== "0" &&
		!url.username &&
		!url.password &&
		!url.hash
	);
}

function loopbackUrl(value: unknown): URL | undefined {
	if (typeof value !== "string") return undefined;
	const url = URL.parse(value);
	return url && isLoopback(url) && !url.search ? url : undefined;
}

/** No real issuer, proxy, or redirect target is admitted by this study. */
export function readNeonRegistration(): NeonRegistration | undefined {
	const raw = process.env[NEON_REGISTRATION_ENV];
	if (!raw) return undefined;
	let config: Record<string, unknown>;
	try {
		config = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!config || config.appId !== NEON_APP || config.scope !== NEON_SCOPE) return undefined;
	const { clientId, accountId } = config;
	if (
		typeof clientId !== "string" ||
		!/^[a-zA-Z0-9._-]+$/.test(clientId) ||
		typeof accountId !== "string" ||
		!/^[a-zA-Z0-9._-]+$/.test(accountId)
	) return undefined;
	const authorization = loopbackUrl(config.authorizationUrl);
	const token = loopbackUrl(config.tokenUrl);
	const inference = loopbackUrl(config.inferenceUrl);
	const redirect = loopbackUrl(config.redirectUri);
	if (!authorization || !token || !inference || !redirect || redirect.pathname !== "/callback") return undefined;
	if (
		authorization.origin !== token.origin ||
		redirect.origin === authorization.origin ||
		redirect.origin === inference.origin
	) return undefined;
	const fields = {
		clientId,
		accountId,
		authorizationUrl: authorization.href,
		tokenUrl: token.href,
		inferenceUrl: inference.href,
		redirectUri: redirect.href,
	};
	return {
		...fields,
		fingerprint: createHash("sha256").update(JSON.stringify([NEON_APP, NEON_SCOPE, NEON_MODEL, fields])).digest("hex"),
	};
}

export interface NeonGrant {
	access: string;
	expires: number;
}

// Keep the bearer out of the auth database, broker, environment and agent options.
// The AuthStorage instance that accepted the grant owns this handle's lifetime.
const grants = new Map<string, NeonGrant & { fingerprint: string }>();

export function issueNeonGrantHandle(registration: NeonRegistration, grant: NeonGrant): string {
	const handle = randomUUID();
	grants.set(handle, { ...grant, fingerprint: registration.fingerprint });
	return handle;
}

export function removeNeonGrantHandle(handle: string | undefined): void {
	if (handle !== undefined) grants.delete(handle);
}

export function resolveNeonGrant(handle: string | undefined, registration: NeonRegistration): string | undefined {
	if (handle === undefined) return undefined;
	const grant = grants.get(handle);
	if (!grant) return undefined;
	if (grant.expires <= Date.now()) {
		grants.delete(handle);
		return undefined;
	}
	return registration.fingerprint === grant.fingerprint ? grant.access : undefined;
}
