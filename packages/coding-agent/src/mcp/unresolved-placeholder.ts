/**
 * The last stop for a `${VAR}` that nothing resolved.
 *
 * A discovered MCP config is expanded once at load time (`expandEnvVarsDeep` in
 * `discovery/env-expansion.ts`): `${VAR}` becomes the variable's value, `${VAR:-default}` falls
 * back to the default, and an unset variable with no default is reported to that call's sink and
 * left as the literal text `${VAR}`. That literal is what this module rejects, and the grammar it
 * matches (`UNRESOLVED_ENV_REFERENCE`) is imported from the expansion so the two cannot disagree. Credential-bearing `env` and `headers` values are
 * resolved again through the config-value grammar at connect and already fail closed there
 * (`MCPUnresolvedEnvReferenceError`), so their bytes are a resolved secret by the time a transport
 * sees them and are never scanned here: a password may contain `${`.
 *
 * The fields below are split by enforcement boundary:
 * - `PLACEHOLDER_CHECKED_FIELDS` become a spawned process or transport dial target, so
 *   `assertNoUnresolvedPlaceholder` rejects them before creating a transport (left alone, `${VAR}`
 *   reaches `Bun.spawn` as an argument, a missing working directory, or a hostname nobody meant).
 * - `PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS` (`events`) are enforced per subscription in
 *   `MCPManager.#startConfiguredEvents` via `findUnresolvedEventSubscriptionPlaceholder`, so one
 *   broken subscription fails closed without disconnecting the server, its tools, disabled `events`,
 *   or healthy sibling subscriptions.
 */

import { UNRESOLVED_ENV_REFERENCE } from "../discovery/env-expansion";
import { describeMCPServerTarget } from "./transports/transport-failure";
import type { MCPServerConfig } from "./types";

/**
 * Config fields scanned at connect time for an unresolved placeholder, each named as it appears in
 * the config file.
 *
 * All five hold process or transport structure rather than secret material: an executable, its
 * arguments, a directory, a URL, and a list of variable NAMES. Scanning them cannot reject a
 * legitimate credential.
 */
export const PLACEHOLDER_CHECKED_FIELDS = ["command", "args", "cwd", "url", "envPassthrough"] as const;

/**
 * Config fields whose unresolved placeholders are enforced per subscription at startup by
 * `MCPManager.#startConfiguredEvents` via {@link findUnresolvedEventSubscriptionPlaceholder}
 * rather than at `connectToServer`.
 *
 * Checking `events` per subscription keeps the MCP server, its tools, disabled `events` blocks,
 * and healthy sibling subscriptions usable while still refusing any subscription with an
 * unresolved `${VAR}` (exempting only canonical `events.subscriptions[N].webhook.secretRef`, which
 * `discovery/builtin.ts` preserves and `MCPManager.#subscribeWebhook` resolves fail-closed).
 */
export const PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS = ["events"] as const;

/**
 * Fields not scanned, because their strings are resolved credential material and a real secret may
 * contain the characters `${`.
 *
 * `env` and `headers` are resolved again at connect through the config-value grammar, which fails
 * closed on an unresolved reference (`MCPUnresolvedEnvReferenceError` in `manager.ts`). An
 * unresolved placeholder in `auth` or `oauth` reaches the authorization server, which rejects the
 * exchange, and `/mcp reauth` reports that rejection with the server named.
 */
export const PLACEHOLDER_DELEGATED_FIELDS = ["env", "headers", "auth", "oauth"] as const;

/**
 * `type` selects the transport, so a placeholder in it is neither scanned nor delegated: it matches
 * no transport and `createTransport` rejects it by name before this scan would matter.
 */
export const PLACEHOLDER_TRANSPORT_SELECTOR_FIELDS = ["type"] as const;

/** An unresolved placeholder, named by the field it sits in and the variable it asks for. */
export interface UnresolvedPlaceholder {
	/** Config field, `args[2]` or `events.subscriptions[0].webhook.callbackUrl` for nested elements. */
	field: string;
	/** Variable name inside the placeholder. */
	variable: string;
}

type PathSegment = string | number;

function formatFieldPath(segments: readonly PathSegment[]): string {
	let out = "";
	for (const segment of segments) {
		if (typeof segment === "number") {
			out += `[${segment}]`;
		} else {
			out += out.length === 0 ? segment : `.${segment}`;
		}
	}
	return out;
}

/**
 * True only for the canonical `events.subscriptions[N].webhook.secretRef` credential locator,
 * which `discovery/builtin.ts` explicitly preserves as `$ENV` / `${ENV}` and `manager.ts`
 * resolves fail-closed via `resolveConfigValue` when subscribing.
 *
 * Checked against structural path segments rather than a dot-joined string so an argument key
 * containing dots or a nested object mirroring the path under `arguments` cannot spoof it.
 */
function isDelegatedEventSecretRef(segments: readonly PathSegment[]): boolean {
	return (
		segments.length === 5 &&
		segments[0] === "events" &&
		segments[1] === "subscriptions" &&
		typeof segments[2] === "number" &&
		segments[3] === "webhook" &&
		segments[4] === "secretRef"
	);
}

function scanNestedValue(
	value: unknown,
	segments: PathSegment[],
	seen: WeakSet<object>,
	skip?: (path: readonly PathSegment[]) => boolean,
): UnresolvedPlaceholder | undefined {
	if (skip?.(segments)) return undefined;
	if (typeof value === "string") {
		const match = UNRESOLVED_ENV_REFERENCE.exec(value);
		if (match) return { field: formatFieldPath(segments), variable: match[1] };
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	if (seen.has(value)) return undefined;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			segments.push(index);
			const found = scanNestedValue(value[index], segments, seen, skip);
			segments.pop();
			if (found) return found;
		}
		return undefined;
	}
	for (const [key, child] of Object.entries(value)) {
		segments.push(key);
		if (!skip?.(segments)) {
			const keyMatch = UNRESOLVED_ENV_REFERENCE.exec(key);
			if (keyMatch) {
				const field = formatFieldPath(segments);
				segments.pop();
				return { field, variable: keyMatch[1] };
			}
			const found = scanNestedValue(child, segments, seen, skip);
			if (found) {
				segments.pop();
				return found;
			}
		}
		segments.pop();
	}
	return undefined;
}

/**
 * Find the first unresolved `${VAR}` placeholder in a single MCP event subscription,
 * skipping only its canonical `webhook.secretRef` credential locator.
 */
export function findUnresolvedEventSubscriptionPlaceholder(
	subscription: unknown,
	index: number,
): UnresolvedPlaceholder | undefined {
	return scanNestedValue(subscription, ["events", "subscriptions", index], new WeakSet(), isDelegatedEventSecretRef);
}

/**
 * The first unresolved placeholder in a connect-time field (`PLACEHOLDER_CHECKED_FIELDS`), or
 * undefined.
 */
export function findUnresolvedPlaceholder(config: MCPServerConfig): UnresolvedPlaceholder | undefined {
	const record = config as unknown as Record<string, unknown>;
	for (const field of PLACEHOLDER_CHECKED_FIELDS) {
		const value = record[field];
		if (typeof value === "string") {
			const match = UNRESOLVED_ENV_REFERENCE.exec(value);
			if (match) return { field, variable: match[1] };
			continue;
		}
		if (!Array.isArray(value)) continue;
		for (let index = 0; index < value.length; index++) {
			const item = value[index];
			if (typeof item !== "string") continue;
			const match = UNRESOLVED_ENV_REFERENCE.exec(item);
			if (match) return { field: `${field}[${index}]`, variable: match[1] };
		}
	}
	return undefined;
}

/** Raised instead of spawning or dialling a server whose config still names an unset variable. */
export class MCPUnresolvedPlaceholderError extends Error {
	readonly field: string;
	readonly variable: string;

	constructor(details: { field: string; variable: string; target: string }) {
		super(
			`The ${details.field} for ${details.target} still contains \${${details.variable}}, because that environment variable is not set, so the server was not started rather than run with a variable name in place of the value. Fix: export ${details.variable}, or write a default in the config as \${${details.variable}:-value}.`,
		);
		this.name = "MCPUnresolvedPlaceholderError";
		this.field = details.field;
		this.variable = details.variable;
	}
}

/**
 * Throw when a connect-time field (`PLACEHOLDER_CHECKED_FIELDS`) that becomes a process or a
 * hostname still names an unset variable.
 *
 * Called before a transport exists, so a rejected config has spawned nothing and opened no socket.
 * Per-subscription `events` placeholders (`PLACEHOLDER_SUBSCRIPTION_CHECKED_FIELDS`) are enforced
 * separately in `MCPManager.#startConfiguredEvents` so one bad subscription cannot disable the
 * server, its tools, disabled `events`, or healthy sibling subscriptions.
 */
export function assertNoUnresolvedPlaceholder(config: MCPServerConfig): void {
	const found = findUnresolvedPlaceholder(config);
	if (!found) return;
	throw new MCPUnresolvedPlaceholderError({
		field: found.field,
		variable: found.variable,
		target: describeMCPServerTarget(config),
	});
}
