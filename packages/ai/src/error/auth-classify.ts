import { extractHttpStatusFromError } from "@veyyon/utils/fetch-retry";
import { withoutStackTrace } from "./domains/account";
import { isUsageLimit } from "./flags";

const EXPLICIT_INVALIDATED_OAUTH_TOKEN_PATTERN = new RegExp(
	[
		String.raw`\binvalidated\s+oauth\s+token\b`,
		String.raw`\b(?:oauth\s+|access\s+|refresh\s+|bearer\s+)?token\s+(?:has\s+been\s+|was\s+|is\s+)?invalidated\b`,
		String.raw`\b(?:invalid_grant|token_revoked|revoked_token|token_invalidated|invalid_oauth_token)\b`,
	].join("|"),
	"i",
);

const REVOKED_OAUTH_CREDENTIAL_PATTERN = new RegExp(
	[
		String.raw`\b(?:(?:oauth|access|refresh|bearer)\s+)?(?:token|grant|session|credential)s?\s+(?:(?:has\s+been|have\s+been|was|were|is|are)\s+)?(?:(?:expired|invalidated)\s+or\s+)?revoked\b`,
		String.raw`\brevoked\s+(?:or\s+(?:expired|invalidated)\s+)?(?:(?:oauth|access|refresh|bearer)\s+)?(?:token|grant|session|credential)s?\b`,
	].join("|"),
	"i",
);
const TLS_CERT_REVOKED_PATTERN = /\b(?:cert(?:ificate)?\s+(?:has\s+been\s+|was\s+|is\s+)?revoked|err_cert_revoked)\b/i;

const TRANSIENT_INVALIDATION_GUARD_PATTERN =
	/timeout|network|fetch failed|ECONN(?:REFUSED|RESET)|ETIMEDOUT|EAI_AGAIN|socket hang up|\b(?:408|425|429|5\d{2})\b|rate.?limit|too many requests|temporar|unavailable/i;

function isTransientStatusForInvalidation(httpStatus: number | undefined): boolean {
	return (
		httpStatus !== undefined && (httpStatus >= 500 || httpStatus === 429 || httpStatus === 408 || httpStatus === 425)
	);
}

function collectInvalidationSignals(link: unknown): string[] {
	if (typeof link === "string") return [link];
	if (typeof link !== "object" || link === null) return [];
	const signals: string[] = [];
	if (link instanceof Error && typeof link.message === "string") {
		signals.push(link.message);
	} else if ("message" in link && typeof (link as { message?: unknown }).message === "string") {
		signals.push((link as { message: string }).message);
	}
	if ("errorMessage" in link && typeof (link as { errorMessage?: unknown }).errorMessage === "string") {
		signals.push((link as { errorMessage: string }).errorMessage);
	}
	if ("code" in link && typeof (link as { code?: unknown }).code === "string") {
		signals.push((link as { code: string }).code);
	}
	const nested = (link as { error?: unknown }).error;
	if (typeof nested === "object" && nested !== null && "code" in nested) {
		const nestedCode = (nested as { code?: unknown }).code;
		if (typeof nestedCode === "string") signals.push(nestedCode);
	}
	return signals;
}

function matchesInvalidatedOAuthTokenText(diagnostic: string): boolean {
	if (EXPLICIT_INVALIDATED_OAUTH_TOKEN_PATTERN.test(diagnostic)) return true;
	return REVOKED_OAUTH_CREDENTIAL_PATTERN.test(diagnostic) && !TLS_CERT_REVOKED_PATTERN.test(diagnostic);
}

/**
 * Whether an upstream response explicitly says the supplied OAuth token or grant was invalidated
 * or revoked (for example Codex `invalidated oauth token`, RFC 6749 `invalid_grant`, `token_revoked`,
 * or revoked-token prose).
 *
 * Transient 5xx, 429, 408, 425, and transport failures always resolve to `false` even if their
 * body echoes a revocation token, and local refusals marked with {@link AUTH_EVIDENCE_LOCAL} opt
 * out so local policy never rotates or discards an operator's credential.
 */
export function isInvalidatedOAuthTokenError(error: unknown): boolean {
	if (isLocalEvidence(error)) return false;
	if (isTransientStatusForInvalidation(extractHttpStatusFromError(error))) return false;

	let matched = false;
	const seen = new Set<object>();
	let link: unknown = error;
	while (link !== undefined && link !== null) {
		if (isLocalEvidence(link)) return false;
		if (typeof link === "object") {
			if (seen.has(link)) break;
			seen.add(link);
		}
		for (const raw of collectInvalidationSignals(link)) {
			const diagnostic = withoutStackTrace(raw);
			if (TRANSIENT_INVALIDATION_GUARD_PATTERN.test(diagnostic)) return false;
			if (!matched && matchesInvalidatedOAuthTokenText(diagnostic)) {
				matched = true;
			}
		}
		link = typeof link === "object" && "cause" in link ? (link as { cause: unknown }).cause : undefined;
	}
	return matched;
}

/**
 * Whether an upstream failure should rotate to a sibling credential: the account's allowance is
 * spent (Codex `usage_limit_reached`, Anthropic account rate-limit, Google `resource_exhausted`,
 * OpenAI `insufficient_quota`, a bare `429`), the OAuth token was explicitly invalidated or
 * revoked, or the credential was refused outright with a `401`.
 *
 * A `403` is deliberately NOT rotation on its own. It is a refused credential and the registry's
 * auth family answers it with `reauth`, which is a different act: a sibling key has no more
 * permission than this one, and rotating on every `403` walks a whole pool for one misconfigured
 * account. A `403` that says the account is out of credits (xAI SuperGrok) rotates through the quota
 * question instead, on its wording rather than its status.
 *
 * Transient 429s (`Too many requests`, per-minute caps) stay in the upstream-backoff lane.
 *
 * A LOCAL FAILURE MAY OPT OUT. Both tests below read prose, so an error raised on this side of the
 * wire whose text happens to quote a status would rotate the operator's credential over a decision
 * nothing upstream made. `pi-native`'s payload hook is the case: a caller's sanitizer rejecting a
 * request is local policy, and it used to buy its safety by discarding the rejection's message
 * entirely, which left the operator with a seam name and no reason. An error setting
 * {@link AUTH_EVIDENCE_LOCAL} states that its text is its own, so it can say what went wrong.
 */
export function isAuthRetryableError(error: unknown): boolean {
	if (isLocalEvidence(error)) return false;
	if (isUsageLimit(error)) return true;
	if (isInvalidatedOAuthTokenError(error)) return true;
	if (extractHttpStatusFromError(error) === 401) return true;
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	return message !== undefined && extractHttpStatusFromError({ message }) === 401;
}

/**
 * Set on an error whose message describes a decision made here, not a response received from
 * upstream. Read by {@link isAuthRetryableError}; a `true` value is the only one that opts out.
 */
export const AUTH_EVIDENCE_LOCAL = "authEvidenceIsLocal";

function isLocalEvidence(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const marked = error as { [AUTH_EVIDENCE_LOCAL]?: unknown };
	return marked[AUTH_EVIDENCE_LOCAL] === true;
}
