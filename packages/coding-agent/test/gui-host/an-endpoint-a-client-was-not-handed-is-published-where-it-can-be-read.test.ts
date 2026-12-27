/**
 * WHY: the `gui` command bound an endpoint and then told nobody but the
 * terminal it was started from. On Windows, loopback TCP is the only workable
 * transport and MUST carry a per-start 256-bit mutual-auth token stored with
 * owner-only permissions so other local/RDP users cannot execute terminal
 * commands and a rogue process on a stale port cannot capture secrets.
 *
 * The assertions go through a real bound server rather than a fixed string, so
 * what lands in the file is the authenticated endpoint a client can actually
 * connect to, including the port the OS picked for `tcp:127.0.0.1:0`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { verifyOwnerOnlyWindowsAclSync } from "@veyyon/utils";
import {
	computeTcpClientProof,
	computeTcpServerProof,
	createTcpAuthFrame,
	type GuiHostServer,
	isValidTcpAuthChallengeNonce,
	isValidTcpAuthToken,
	parseEndpoint,
	startGuiHostServer,
	TCP_AUTH_PROTOCOL_VERSION,
	verifyTcpClientProof,
	verifyTcpServerProof,
} from "../../src/gui-host";
import {
	ENDPOINT_FILENAME,
	guiHostEndpointPath,
	parsePublishedGuiHostEndpoint,
	publishGuiHostEndpoint,
	readPublishedGuiHostEndpoint,
	withdrawGuiHostEndpoint,
} from "../../src/gui-host/endpoint-file";
import { isolatedAuthStorage } from "../helpers/isolated-auth-storage";
import { TestSocketClient } from "./test-client";

const SAMPLE_TOKEN = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const WRONG_TOKEN = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
const SAMPLE_SERVER_NONCE = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_SERVER_NONCE = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

describe("an endpoint a client was not handed is published where it can be read", () => {
	let server: GuiHostServer | null = null;
	let tempDir: string | null = null;

	afterEach(async () => {
		await server?.close();
		server = null;
		if (tempDir !== null) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = null;
		}
	});

	test("the published file names the bound TCP endpoint + auth token with owner-only permissions", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-endpoint-"));
		server = await startGuiHostServer({
			endpoint: "tcp:127.0.0.1:0",
			cwd: tempDir,
			agentDir: tempDir,
			authStorage: await isolatedAuthStorage(tempDir),
		});

		expect(server.authToken).toBeDefined();
		expect(isValidTcpAuthToken(server.authToken!)).toBe(true);

		const written = await publishGuiHostEndpoint(server.endpoint, tempDir, server.authToken);
		expect(written).toBe(path.join(tempDir, ENDPOINT_FILENAME));

		if (process.platform === "win32") {
			expect(() => verifyOwnerOnlyWindowsAclSync(written)).not.toThrow();
		} else {
			const stat = await fs.stat(written);
			expect(stat.mode & 0o777).toBe(0o600);
		}

		// The OS chose the port, so a file holding the requested ":0" would be
		// useless. Read it back the way a client does.
		const published = readPublishedGuiHostEndpoint(tempDir);
		expect(published).toEqual({
			endpoint: server.endpoint,
			authToken: server.authToken,
		});
		expect(published?.endpoint).toMatch(/^tcp:127\.0\.0\.1:\d+$/);
		expect(published?.endpoint).not.toContain(":0");

		const client = await TestSocketClient.connect(published!.endpoint, published!.authToken);
		try {
			expect(await client.nextFrame()).toBeDefined();
		} finally {
			client.destroy();
		}
	});

	test("a clean shutdown withdraws the file, and a successor's endpoint or token is left alone", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-endpoint-"));
		const target = guiHostEndpointPath(tempDir);

		await publishGuiHostEndpoint("tcp:127.0.0.1:7699", tempDir, SAMPLE_TOKEN);
		expect(withdrawGuiHostEndpoint("tcp:127.0.0.1:7699", tempDir, SAMPLE_TOKEN)).toBe(true);
		expect(await fs.exists(target)).toBe(false);

		// Withdrawing what is not there is not an error: a host that crashed and
		// was replaced must not make its successor's shutdown throw.
		expect(withdrawGuiHostEndpoint("tcp:127.0.0.1:7699", tempDir, SAMPLE_TOKEN)).toBe(false);

		// A second host took the file over (even on a reused port with a new token).
		// The predecessor shutting down must not delete it.
		await publishGuiHostEndpoint("tcp:127.0.0.1:8800", tempDir, WRONG_TOKEN);
		expect(withdrawGuiHostEndpoint("tcp:127.0.0.1:7699", tempDir, SAMPLE_TOKEN)).toBe(false);
		expect(withdrawGuiHostEndpoint("tcp:127.0.0.1:8800", tempDir, SAMPLE_TOKEN)).toBe(false);
		expect(readPublishedGuiHostEndpoint(tempDir)).toEqual({
			endpoint: "tcp:127.0.0.1:8800",
			authToken: WRONG_TOKEN,
		});
	});

	test("publishing creates the agent directory it writes into and rejects TCP without token", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-endpoint-"));
		const nested = path.join(tempDir, "profiles", "work", "agent");

		const written = await publishGuiHostEndpoint("unix:/tmp/veyyon-gui.sock", nested);
		expect(written).toBe(path.join(nested, ENDPOINT_FILENAME));
		expect((await fs.readFile(written, "utf8")).trim()).toBe("unix:/tmp/veyyon-gui.sock");

		await expect(publishGuiHostEndpoint("tcp:127.0.0.1:7654", nested)).rejects.toThrow("auth token");
		await expect(publishGuiHostEndpoint("tcp:[]:5", nested, SAMPLE_TOKEN)).rejects.toThrow("Invalid TCP host");
		expect(parsePublishedGuiHostEndpoint("tcp:127.0.0.1:7654\n")).toBeNull();
		expect(parsePublishedGuiHostEndpoint("tcp:127.0.0.1:7654\ntoken=not-hex\n")).toBeNull();
		expect(parsePublishedGuiHostEndpoint(`tcp:[]:5\ntoken=${SAMPLE_TOKEN}\n`)).toBeNull();
		expect(parsePublishedGuiHostEndpoint(`tcp:127.0.0.1:0\ntoken=${SAMPLE_TOKEN}\n`)).toBeNull();
	});

	test("parseEndpoint defaults to tcp:127.0.0.1:0 on win32, unix socket on linux, and supports bracketed IPv6", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-endpoint-"));
		tempDir = dir;

		expect(parseEndpoint("", dir, "win32")).toEqual({
			type: "tcp",
			host: "127.0.0.1",
			port: 0,
			formatted: "tcp:127.0.0.1:0",
		});
		expect(parseEndpoint("   ", dir, "win32")).toEqual({
			type: "tcp",
			host: "127.0.0.1",
			port: 0,
			formatted: "tcp:127.0.0.1:0",
		});
		expect(parseEndpoint("tcp:127.0.0.1:7654", dir, "win32")).toEqual({
			type: "tcp",
			host: "127.0.0.1",
			port: 7654,
			formatted: "tcp:127.0.0.1:7654",
		});
		expect(parseEndpoint("tcp:[::1]:7654", dir, "win32")).toEqual({
			type: "tcp",
			host: "::1",
			port: 7654,
			formatted: "tcp:[::1]:7654",
		});
		expect(() => parseEndpoint("tcp:[]:5", dir, "win32")).toThrow("Invalid TCP host");
		expect(() => parseEndpoint("tcp:[   ]:5", dir, "win32")).toThrow("Invalid TCP host");
		expect(parseEndpoint("", dir, "linux")).toEqual({
			type: "unix",
			path: path.join(dir, "gui-host.sock"),
			formatted: `unix:${path.join(dir, "gui-host.sock")}`,
		});
	});

	test("TCP HMAC-SHA256 client and server proofs match the Rust desktop known-answer vectors", () => {
		// Pinned identically in `crates/veyyon-desktop/src/transport/auth_token.rs`.
		const client = computeTcpClientProof(SAMPLE_TOKEN, SAMPLE_SERVER_NONCE, "test-nonce-1");
		const serverProof = computeTcpServerProof(SAMPLE_TOKEN, SAMPLE_SERVER_NONCE, "test-nonce-1");
		expect(client).toBe("faa5a137952e0f4bb6eacbaa70b90b9a6f3e80679c7f21e410b768084c66fe4c");
		expect(serverProof).toBe("e6001df8dcf49e16f908609eeb3ec0e31d52d130046b3501a68143386413f259");
		expect(verifyTcpClientProof(SAMPLE_TOKEN, SAMPLE_SERVER_NONCE, "test-nonce-1", client)).toBe(true);
		expect(verifyTcpServerProof(SAMPLE_TOKEN, SAMPLE_SERVER_NONCE, "test-nonce-1", serverProof)).toBe(true);
		expect(verifyTcpClientProof(SAMPLE_TOKEN, OTHER_SERVER_NONCE, "test-nonce-1", client)).toBe(false);
		expect(verifyTcpServerProof(SAMPLE_TOKEN, SAMPLE_SERVER_NONCE, "test-nonce-1", client)).toBe(false);
	});

	test("TCP server enforces challenge-response mutual auth and rejects unauthenticated, wrong-token, idle, and replayed clients", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-tcp-auth-"));
		server = await startGuiHostServer({
			endpoint: "tcp:127.0.0.1:0",
			cwd: tempDir,
			agentDir: tempDir,
			authStorage: await isolatedAuthStorage(tempDir),
			tcpAuthTimeoutMs: 250,
		});

		// 1. Unauthenticated client receives a fresh server challenge on accept,
		//    and sending a HostAction directly drops the socket immediately without
		//    ConnectionChanged or executing any action.
		const unauth = await TestSocketClient.connect(server.endpoint);
		try {
			const challenge = (await unauth.nextFrame()) as Record<string, unknown>;
			expect(challenge.type).toBe("tcp_auth_challenge");
			expect(challenge.version).toBe(TCP_AUTH_PROTOCOL_VERSION);
			expect(typeof challenge.nonce).toBe("string");
			expect(isValidTcpAuthChallengeNonce(challenge.nonce as string)).toBe(true);

			unauth.send({ id: 1, action: "ListSessions" });
			await unauth.waitForClose();
			await expect(unauth.nextFrame()).rejects.toThrow();
		} finally {
			unauth.destroy();
		}

		// 2. Wrong-token client is rejected immediately without any server ack or greeting.
		await expect(TestSocketClient.connect(server.endpoint, WRONG_TOKEN)).rejects.toThrow();

		// 3. Idle unauthenticated client is dropped once tcpAuthTimeoutMs elapses.
		const idle = await TestSocketClient.connect(server.endpoint);
		try {
			const challenge = (await idle.nextFrame()) as Record<string, unknown>;
			expect(challenge.type).toBe("tcp_auth_challenge");
			await idle.waitForClose();
		} finally {
			idle.destroy();
		}

		// 4. Replaying a captured valid `tcp_auth` frame from connection 1 onto
		//    connection 2 fails because connection 2 mints a distinct single-use
		//    server challenge nonce.
		const first = await TestSocketClient.connect(server.endpoint);
		let capturedAuthFrame: unknown;
		let firstServerNonce = "";
		try {
			const challenge1 = (await first.nextFrame()) as { type: string; nonce: string };
			expect(challenge1.type).toBe("tcp_auth_challenge");
			firstServerNonce = challenge1.nonce;
			const built = createTcpAuthFrame(server.authToken!, firstServerNonce);
			capturedAuthFrame = built.frame;
			first.send(built.frame);
			const ack1 = (await first.nextFrame()) as { type: string; proof: string };
			expect(ack1.type).toBe("tcp_auth_ok");
			expect(verifyTcpServerProof(server.authToken!, firstServerNonce, built.nonce, ack1.proof)).toBe(true);
		} finally {
			first.destroy();
		}

		const replay = await TestSocketClient.connect(server.endpoint);
		try {
			const challenge2 = (await replay.nextFrame()) as { type: string; nonce: string };
			expect(challenge2.type).toBe("tcp_auth_challenge");
			expect(challenge2.nonce).not.toBe(firstServerNonce);
			replay.send(capturedAuthFrame);
			await replay.waitForClose();
			await expect(replay.nextFrame()).rejects.toThrow();
		} finally {
			replay.destroy();
		}

		// 5. Matching-token client completes mutual auth and executes actions cleanly.
		const authed = await TestSocketClient.connect(server.endpoint, server.authToken);
		try {
			const greeting = (await authed.nextFrame()) as { ConnectionChanged?: { Connected?: { endpoint: string } } };
			expect(greeting.ConnectionChanged?.Connected?.endpoint).toBe(server.endpoint);
			const caps = (await authed.nextFrame()) as { Snapshot?: { Capabilities?: unknown } };
			expect(caps.Snapshot?.Capabilities).toBeDefined();
			const { outcome } = await authed.request(7, "ListSessions");
			expect(outcome).toEqual({ RequestSucceeded: { request: 7 } });
		} finally {
			authed.destroy();
		}
	});

	test("invalid explicit authToken fails without echoing the secret", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-bad-token-"));
		const secretInput = "not-a-valid-hex-secret-value-12345";
		let caught: unknown;
		try {
			await startGuiHostServer({
				endpoint: "tcp:127.0.0.1:0",
				cwd: tempDir,
				agentDir: tempDir,
				authToken: secretInput,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).not.toContain(secretInput);
	});

	test.skipIf(process.platform !== "win32")(
		"startGuiHostServer without an explicit endpoint binds authenticated loopback TCP on win32",
		async () => {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-host-endpoint-"));
			server = await startGuiHostServer({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage: await isolatedAuthStorage(tempDir),
			});

			expect(server.endpoint).toMatch(/^tcp:127\.0\.0\.1:\d+$/);
			expect(server.endpoint).not.toContain(":0");
			expect(server.authToken).toBeDefined();
			expect(isValidTcpAuthToken(server.authToken!)).toBe(true);

			const client = await TestSocketClient.connect(server.endpoint, server.authToken);
			try {
				expect(await client.nextFrame()).toBeDefined();
			} finally {
				client.destroy();
			}
		},
	);
});
