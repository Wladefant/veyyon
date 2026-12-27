import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type * as net from "node:net";

/** Wire version for the loopback TCP mutual-authentication handshake. */
export const TCP_AUTH_PROTOCOL_VERSION = 1;

/**
 * Maximum byte length of the initial TCP authentication line before `\n`.
 *
 * Pre-auth connections never reach the 32 MiB `FrameDecoder`, so an
 * unauthenticated local peer cannot buffer large payloads in memory.
 */
export const MAX_TCP_AUTH_FRAME_BYTES = 4096;

/** Maximum time a TCP client has to complete its initial authentication frame. */
export const DEFAULT_TCP_AUTH_TIMEOUT_MS = 5_000;

const CLIENT_PROOF_DOMAIN = "veyyon-gui-host-tcp-auth-v1:client:";
const SERVER_PROOF_DOMAIN = "veyyon-gui-host-tcp-auth-v1:server:";
const HEX_TOKEN_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface TcpAuthChallengeFrame {
	type: "tcp_auth_challenge";
	version: 1;
	nonce: string;
}

export interface TcpAuthClientFrame {
	type: "tcp_auth";
	version: 1;
	nonce: string;
	proof: string;
}

export interface TcpAuthServerFrame {
	type: "tcp_auth_ok";
	version: 1;
	proof: string;
}

/** Generate a fresh 256-bit CSPRNG lowercase hex token for a TCP listener. */
export function generateTcpAuthToken(): string {
	return randomBytes(32).toString("hex");
}

/** Generate a fresh 256-bit CSPRNG lowercase hex server challenge nonce. */
export function generateTcpAuthChallengeNonce(): string {
	return randomBytes(32).toString("hex");
}

/** Validate a 256-bit (64 lowercase hex character) TCP auth token. */
export function isValidTcpAuthToken(value: string): boolean {
	return HEX_TOKEN_RE.test(value);
}

/** Validate a 256-bit (64 lowercase hex character) server challenge nonce. */
export function isValidTcpAuthChallengeNonce(value: string): boolean {
	return HEX_TOKEN_RE.test(value);
}

/** Validate a per-connection authentication nonce. */
export function isValidTcpAuthNonce(value: string): boolean {
	return NONCE_RE.test(value);
}

function hmacProofBytes(token: string, domain: string, serverNonce: string, clientNonce: string): Buffer {
	if (!isValidTcpAuthToken(token)) {
		throw new Error("Invalid GUI host TCP auth token format");
	}
	if (!isValidTcpAuthNonce(serverNonce) || !isValidTcpAuthNonce(clientNonce)) {
		throw new Error("Invalid GUI host TCP auth nonce format");
	}
	return createHmac("sha256", Buffer.from(token, "hex"))
		.update(`${domain}${serverNonce}:${clientNonce}`, "utf8")
		.digest();
}

function verifyProofConstantTime(expected: Buffer, actualHex: string): boolean {
	if (!HEX_TOKEN_RE.test(actualHex)) {
		return false;
	}
	const actual = Buffer.from(actualHex, "hex");
	if (actual.length !== expected.length) {
		return false;
	}
	return timingSafeEqual(actual, expected);
}

/** Compute the client authentication proof for `(token, serverNonce, clientNonce)` without transmitting `token`. */
export function computeTcpClientProof(token: string, serverNonce: string, clientNonce: string): string {
	return hmacProofBytes(token, CLIENT_PROOF_DOMAIN, serverNonce, clientNonce).toString("hex");
}

/** Compute the server proof/ack for `(token, serverNonce, clientNonce)` proving host identity to the desktop client. */
export function computeTcpServerProof(token: string, serverNonce: string, clientNonce: string): string {
	return hmacProofBytes(token, SERVER_PROOF_DOMAIN, serverNonce, clientNonce).toString("hex");
}

/** Constant-time verification of a client TCP auth proof against the connection's server challenge nonce. */
export function verifyTcpClientProof(token: string, serverNonce: string, clientNonce: string, proof: string): boolean {
	if (!isValidTcpAuthToken(token) || !isValidTcpAuthNonce(serverNonce) || !isValidTcpAuthNonce(clientNonce)) {
		return false;
	}
	const expected = hmacProofBytes(token, CLIENT_PROOF_DOMAIN, serverNonce, clientNonce);
	return verifyProofConstantTime(expected, proof);
}

/** Constant-time verification of a server TCP auth proof/ack. */
export function verifyTcpServerProof(token: string, serverNonce: string, clientNonce: string, proof: string): boolean {
	if (!isValidTcpAuthToken(token) || !isValidTcpAuthNonce(serverNonce) || !isValidTcpAuthNonce(clientNonce)) {
		return false;
	}
	const expected = hmacProofBytes(token, SERVER_PROOF_DOMAIN, serverNonce, clientNonce);
	return verifyProofConstantTime(expected, proof);
}

/** Build the server's initial per-connection challenge frame. */
export function createTcpAuthChallengeFrame(nonce: string = generateTcpAuthChallengeNonce()): TcpAuthChallengeFrame {
	if (!isValidTcpAuthChallengeNonce(nonce)) {
		throw new Error("Invalid GUI host TCP auth challenge nonce format");
	}
	return {
		type: "tcp_auth_challenge",
		version: TCP_AUTH_PROTOCOL_VERSION,
		nonce,
	};
}

/** Build the client TCP authentication response bound to `serverNonce` with a fresh client nonce. */
export function createTcpAuthFrame(
	token: string,
	serverNonce: string,
	clientNonce: string = randomBytes(16).toString("hex"),
): { nonce: string; frame: TcpAuthClientFrame } {
	return {
		nonce: clientNonce,
		frame: {
			type: "tcp_auth",
			version: TCP_AUTH_PROTOCOL_VERSION,
			nonce: clientNonce,
			proof: computeTcpClientProof(token, serverNonce, clientNonce),
		},
	};
}

/** Constant-time comparison of two 256-bit hex tokens. */
export function tcpTokensEqual(left: string, right: string): boolean {
	if (!isValidTcpAuthToken(left) || !isValidTcpAuthToken(right)) {
		return false;
	}
	return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

/**
 * Authenticate an incoming TCP client via challenge-response mutual HMAC-SHA256.
 *
 * Immediately upon accept, emits a fresh single-use 256-bit `tcp_auth_challenge`
 * frame and requires the client's first newline-delimited frame to prove
 * possession of `token` bound to that connection's `serverNonce`. Drops the
 * socket immediately on missing auth, replayed or wrong proof, malformed JSON,
 * oversized pre-auth data, or timeout. On success, writes `tcp_auth_ok` and
 * invokes `onAuthenticated` with any pipelined bytes after the first newline.
 */
export function authenticateIncomingTcpSocket(
	socket: net.Socket,
	token: string,
	timeoutMs: number,
	onAuthenticated: (leftover: Buffer) => void,
	onRejected: () => void,
): () => void {
	let settled = false;
	let buffer = Buffer.alloc(0);
	const serverNonce = generateTcpAuthChallengeNonce();

	const cleanup = (): void => {
		clearTimeout(timer);
		socket.off("data", onData);
	};

	const reject = (): void => {
		if (settled) return;
		settled = true;
		cleanup();
		buffer = Buffer.alloc(0);
		socket.destroy();
		onRejected();
	};

	const onData = (chunk: Buffer): void => {
		if (settled) return;
		const data = Buffer.from(chunk);
		buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);

		const newlineIndex = buffer.indexOf(0x0a);
		if (newlineIndex === -1) {
			if (buffer.length > MAX_TCP_AUTH_FRAME_BYTES) {
				reject();
			}
			return;
		}

		if (newlineIndex > MAX_TCP_AUTH_FRAME_BYTES) {
			reject();
			return;
		}

		const line = buffer.subarray(0, newlineIndex).toString("utf8").trim();
		const leftover = buffer.subarray(newlineIndex + 1);
		buffer = Buffer.alloc(0);

		if (line.length === 0) {
			reject();
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			reject();
			return;
		}

		if (
			typeof parsed !== "object" ||
			parsed === null ||
			!("type" in parsed) ||
			!("version" in parsed) ||
			!("nonce" in parsed) ||
			!("proof" in parsed)
		) {
			reject();
			return;
		}

		const candidate = parsed as Record<string, unknown>;
		if (
			candidate.type !== "tcp_auth" ||
			candidate.version !== TCP_AUTH_PROTOCOL_VERSION ||
			typeof candidate.nonce !== "string" ||
			typeof candidate.proof !== "string" ||
			!verifyTcpClientProof(token, serverNonce, candidate.nonce, candidate.proof)
		) {
			reject();
			return;
		}

		settled = true;
		cleanup();

		const ack: TcpAuthServerFrame = {
			type: "tcp_auth_ok",
			version: TCP_AUTH_PROTOCOL_VERSION,
			proof: computeTcpServerProof(token, serverNonce, candidate.nonce),
		};
		socket.write(`${JSON.stringify(ack)}\n`, "utf8");
		onAuthenticated(leftover);
	};

	const timer = setTimeout(reject, timeoutMs);
	timer.unref?.();
	socket.on("data", onData);

	if (socket.destroyed) {
		reject();
	} else {
		try {
			socket.write(`${JSON.stringify(createTcpAuthChallengeFrame(serverNonce))}\n`, "utf8");
		} catch {
			reject();
		}
	}

	return () => {
		if (settled) return;
		settled = true;
		cleanup();
		buffer = Buffer.alloc(0);
	};
}
