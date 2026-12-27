/**
 * Where a running GUI host states the endpoint it bound, for clients that were
 * not handed it.
 *
 * The desktop client knows the endpoint because it either passed one or applies
 * `socket-path.ts`'s rule to derive the default socket. A client that is neither —
 * the standalone Telegram bot daemon is the case this exists for — has no way to
 * learn a `tcp:` endpoint at all, and on Windows `tcp:` is the ONLY option, since
 * a Windows AF_UNIX listen through libuv needs a `\\.\pipe\` name rather than the
 * filesystem path `guiHostSocketPath` returns. Printing the endpoint on stdout,
 * which is all the `gui` command used to do, reaches a human reading a terminal
 * and nothing else.
 *
 * So the host writes it down in the active profile's agent directory:
 * - Line 1: the exact `GuiHostServer.endpoint` string (`unix:...` or `tcp:...`).
 * - Line 2 (for `tcp:` endpoints only): `token=<64-hex>` holding the per-start
 *   256-bit CSPRNG secret that mutually authenticates loopback TCP clients and
 *   proves host identity against a stale-port hijacker.
 *
 * The file is written atomically with owner-only permissions (`0o600` on POSIX,
 * protected owner-only DACL via `applyOwnerOnlyWindowsAcl` on Windows) before
 * any secret byte lands on disk. It is removed on a clean shutdown.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { applyOwnerOnlyWindowsAcl, atomicWriteFileWith, getAgentDir } from "@veyyon/utils";
import { isValidTcpAuthToken, tcpTokensEqual } from "./tcp-auth";

/** Filename inside an agent profile directory. The mirror of `SOCKET_FILENAME`. */
export const ENDPOINT_FILENAME = "gui-host.endpoint";

const TOKEN_PREFIX = "token=";

export interface PublishedGuiHostEndpoint {
	endpoint: string;
	authToken?: string;
}

export interface ParsedTcpAuthority {
	host: string;
	port: number;
	formatted: string;
}

const DIGITS_RE = /^\d+$/;

/**
 * Parse and validate a `tcp:<host>:<port>` endpoint string (including bracketed
 * IPv6 such as `tcp:[::1]:7654`). Rejects empty bracket hosts like `tcp:[]:5`.
 */
export function parseTcpAuthority(written: string, options?: { allowZeroPort?: boolean }): ParsedTcpAuthority {
	if (!written.startsWith("tcp:")) {
		throw new Error(`Expected tcp: endpoint: '${written}'`);
	}
	const authority = written.slice(4);
	let rawHost: string;
	let portStr: string;
	if (authority.startsWith("[")) {
		const closingBracket = authority.lastIndexOf("]");
		if (closingBracket === -1 || authority[closingBracket + 1] !== ":") {
			throw new Error(`TCP endpoint must specify a port (e.g. tcp:127.0.0.1:7654): '${written}'`);
		}
		rawHost = authority.slice(1, closingBracket);
		if (rawHost.trim().length === 0 || rawHost.includes("[") || rawHost.includes("]")) {
			throw new Error(`Invalid TCP host in endpoint: '${written}'`);
		}
		portStr = authority.slice(closingBracket + 2);
	} else {
		const colonIndex = authority.lastIndexOf(":");
		if (colonIndex === -1) {
			throw new Error(`TCP endpoint must specify a port (e.g. tcp:127.0.0.1:7654): '${written}'`);
		}
		rawHost = authority.slice(0, colonIndex);
		if (rawHost.includes("[") || rawHost.includes("]")) {
			throw new Error(`Invalid TCP host in endpoint: '${written}'`);
		}
		portStr = authority.slice(colonIndex + 1);
	}
	const host = rawHost || "127.0.0.1";
	const minPort = options?.allowZeroPort ? 0 : 1;
	const port = DIGITS_RE.test(portStr) ? Number.parseInt(portStr, 10) : Number.NaN;
	if (Number.isNaN(port) || port < minPort || port > 65535) {
		throw new Error(`Invalid TCP port number: '${portStr}'`);
	}
	const formattedHost = host.includes(":") ? `[${host}]` : host;
	return {
		host,
		port,
		formatted: `tcp:${formattedHost}:${port}`,
	};
}

/** Absolute path of the endpoint file for `agentDir`. */
export function guiHostEndpointPath(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, ENDPOINT_FILENAME);
}

/**
 * Parse the contents of a `gui-host.endpoint` file.
 *
 * `tcp:` endpoints require valid host/port syntax (nonzero port, no empty
 * bracket host) and a valid 64-character lowercase hex `token=` line, failing
 * closed (`null`) if absent or malformed.
 */
export function parsePublishedGuiHostEndpoint(raw: string): PublishedGuiHostEndpoint | null {
	const lines = raw
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0);
	if (lines.length === 0) {
		return null;
	}

	const endpoint = lines[0];
	if (!endpoint.startsWith("tcp:") && !endpoint.startsWith("unix:")) {
		return null;
	}

	if (endpoint.startsWith("unix:") && endpoint.slice(5).trim().length === 0) {
		return null;
	}

	let authToken: string | undefined;
	for (const line of lines.slice(1)) {
		if (!line.startsWith(TOKEN_PREFIX) || authToken !== undefined) {
			return null;
		}
		const candidate = line.slice(TOKEN_PREFIX.length);
		if (!isValidTcpAuthToken(candidate)) {
			return null;
		}
		authToken = candidate;
	}

	if (endpoint.startsWith("tcp:")) {
		try {
			parseTcpAuthority(endpoint, { allowZeroPort: false });
		} catch {
			return null;
		}
		if (authToken === undefined) {
			return null;
		}
		return { endpoint, authToken };
	}

	return { endpoint };
}

/** Read and parse `<agentDir>/gui-host.endpoint`, returning `null` when missing or invalid. */
export function readPublishedGuiHostEndpoint(agentDir: string = getAgentDir()): PublishedGuiHostEndpoint | null {
	try {
		return parsePublishedGuiHostEndpoint(fs.readFileSync(guiHostEndpointPath(agentDir), "utf8"));
	} catch {
		return null;
	}
}

/**
 * Record `endpoint` (and, for TCP endpoints, its per-start `authToken`) as this
 * profile's GUI host endpoint with owner-only file permissions.
 *
 * @returns the path written.
 */
export async function publishGuiHostEndpoint(
	endpoint: string,
	agentDir: string = getAgentDir(),
	authToken?: string,
): Promise<string> {
	const trimmedEndpoint = endpoint.trim();
	if (trimmedEndpoint.startsWith("tcp:")) {
		parseTcpAuthority(trimmedEndpoint, { allowZeroPort: false });
		if (authToken === undefined || !isValidTcpAuthToken(authToken)) {
			throw new Error("Publishing a TCP GUI host endpoint requires a valid 256-bit hex auth token");
		}
	}

	const content =
		trimmedEndpoint.startsWith("tcp:") && authToken !== undefined
			? `${trimmedEndpoint}\n${TOKEN_PREFIX}${authToken}\n`
			: `${trimmedEndpoint}\n`;

	const target = guiHostEndpointPath(agentDir);
	await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
	await atomicWriteFileWith(
		target,
		async temporary => {
			await applyOwnerOnlyWindowsAcl(temporary);
			await fsp.writeFile(temporary, content, { mode: 0o600 });
		},
		{
			mode: 0o600,
			// Ephemeral per-start endpoint record; avoid extra flush cost on startup.
			fsync: false,
			retryRename: true,
		},
	);
	return target;
}

/**
 * Remove the endpoint file, but only when it still names `endpoint` (and matches
 * `authToken` when supplied).
 *
 * A second host that took over the file owns it now, and a shutting-down
 * predecessor deleting it would leave the live host undiscoverable.
 */
export function withdrawGuiHostEndpoint(
	endpoint: string,
	agentDir: string = getAgentDir(),
	authToken?: string,
): boolean {
	const target = guiHostEndpointPath(agentDir);
	try {
		const raw = fs.readFileSync(target, "utf8");
		const parsed = parsePublishedGuiHostEndpoint(raw);
		const firstLine = raw
			.split(/\r?\n/)
			.map(line => line.trim())
			.find(line => line.length > 0);
		if (firstLine !== endpoint.trim()) {
			return false;
		}
		if (authToken !== undefined) {
			if (!parsed?.authToken || !tcpTokensEqual(parsed.authToken, authToken)) {
				return false;
			}
		}
		fs.rmSync(target, { force: true });
		return true;
	} catch {
		return false;
	}
}
