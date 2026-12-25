import { describe, expect, test } from "bun:test";
import {
	type CheckpointBundle,
	CheckpointClient,
	type CheckpointFetch,
	decryptCheckpointBundle,
	encryptCheckpointBundle,
	filterCheckpointFiles,
} from "../src/checkpoints/cloud-checkpoints";
import { SynchronizedSession } from "../src/checkpoints/synchronized-session";

const bundle: CheckpointBundle = {
	version: 1,
	native: { sessionId: "s", header: { type: "session", id: "s", cwd: "/repo" }, sessionFile: "session.jsonl" },
	journal: { path: "session.jsonl", bytes: "e30K" },
	artifacts: { a: "YmxvYg==" },
	blobs: {},
	workspace: { dirty: ["src/a.ts"], files: [] },
	pins: { bun: "1", commit: "a".repeat(40), runtime: "v1" },
};
interface CommitHead {
	sequence: number;
	manifestHash: string;
	manifest: { version: 1; sessionId: string; sequence: number; objects: { hash: string; size: number }[] };
}

// Mirror the pinned authority Worker commit response, not a generic HTTP 200.
function commitHeadForRequest(init?: RequestInit): CommitHead {
	const { manifest } = JSON.parse(String(init?.body)) as {
		manifest: { version: 1; sessionId: string; sequence: number; objects: { hash: string; size: number }[] };
	};
	return {
		sequence: manifest.sequence,
		manifestHash: new Bun.SHA256().update(JSON.stringify(manifest)).digest("hex"),
		manifest,
	};
}

describe("cloud checkpoints", () => {
	test("the shared capture filter rejects private credential material before workspace reads", () => {
		const privatePaths = [
			".ssh/id_ed25519",
			".ssh/id_rsa",
			"project/.SSH/config",
			".npmrc",
			"src/.netrc",
			".pypirc",
			".aws/credentials",
			".azure/accessTokens.json",
			".gnupg/private-keys-v1.d/private.key",
			".kube/config",
			".docker/config.json",
			".terraform/terraform.tfstate",
			".terraform.d/credentials.tfrc.json",
			".git-credentials",
			".gitconfig",
			"project\\\\.SSH\\\\id_ed25519",
		];
		const safePaths = [
			"src/a.ts",
			"docs/.ssh-guide.md",
			"src/npmrc-example.txt",
			".github/workflows/ci.yml",
			"src/aws-client.ts",
		];
		const files = [...privatePaths, ...safePaths].map(path => ({
			path,
			content: new Uint8Array(),
		}));
		expect(filterCheckpointFiles(files).map(file => file.path)).toEqual(safePaths);
	});

	test("matching and fallback explicit source fences preserve legitimate handoff", async () => {
		for (const withCachedSource of [true, false]) {
			let transfers = 0;
			const fake: CheckpointFetch = async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (path.endsWith("/lease"))
					return Response.json({
						ownerNode: "00000000-0000-4000-8000-00000000000a",
						epoch: 3,
						expiresAt: "2099-01-01T00:00:00Z",
						headSequence: 0,
						manifestHash: "",
					});
				if (path.endsWith("/transfer")) {
					transfers++;
					const body = JSON.parse(String(init?.body));
					expect(body).toMatchObject({
						ownerNode: "00000000-0000-4000-8000-00000000000a",
						epoch: 3,
						targetNode: "target-node",
						transferId: "transfer-id",
					});
					return Response.json({
						ownerNode: "target-node",
						targetNode: "target-node",
						transferId: "transfer-id",
						epoch: 4,
						expiresAt: "2099-01-01T00:00:00Z",
						headSequence: 0,
						manifestHash: "",
					});
				}
				throw new Error("Unexpected authority endpoint");
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			if (withCachedSource) await client.acquireLease("s", "00000000-0000-4000-8000-00000000000a");
			const transferred = await client.transferLease("s", "target-node", "c".repeat(16), "transfer-id", {
				ownerNode: "00000000-0000-4000-8000-00000000000a",
				epoch: 3,
			});
			expect(transferred).toMatchObject({ ownerNode: "target-node", epoch: 4 });
			expect(transfers).toBe(1);
			await expect(client.assertWritable("s", 3, "00000000-0000-4000-8000-00000000000a")).rejects.toThrow(
				/lease lost/,
			);
		}
	});

	test("an old explicit transfer fence cannot spend a newer shared-client owner", async () => {
		let transfers = 0;
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/lease")) {
				const { ownerNode } = JSON.parse(String(init?.body));
				return Response.json({
					ownerNode,
					epoch: ownerNode === "00000000-0000-4000-8000-00000000000a" ? 1 : 2,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			}
			if (path.endsWith("/transfer")) {
				transfers++;
				throw new Error("Must not transfer another owner's lease");
			}
			throw new Error("Unexpected authority endpoint");
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const old = await client.acquireLease("s", "00000000-0000-4000-8000-00000000000a");
		const next = await client.acquireLease("s", "00000000-0000-4000-8000-00000000000b");
		await expect(
			client.transferLease("s", "target-node", "c".repeat(16), "transfer-id", {
				ownerNode: old.ownerNode,
				epoch: old.epoch,
			}),
		).rejects.toThrow(/source lease changed/);
		expect(transfers).toBe(0);
		await expect(
			client.assertWritable("s", next.epoch, "00000000-0000-4000-8000-00000000000b"),
		).resolves.toBeUndefined();
	});

	test("a late valid or invalid lease reply cannot change a newer owner's fence", async () => {
		for (const staleReply of ["valid", "wrong-owner"] as const) {
			let releaseOld!: (response: Response) => void;
			const pendingOld = new Promise<Response>(resolve => {
				releaseOld = resolve;
			});
			const grant = (ownerNode: string, epoch: number) => ({
				ownerNode,
				epoch,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
			const fake: CheckpointFetch = async (_input, init) => {
				const { ownerNode } = JSON.parse(String(init?.body));
				return ownerNode === "owner-old" ? pendingOld : Response.json(grant("owner-new", 9));
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			const earlier = client.acquireLease("s", "owner-old");
			const later = await client.acquireLease("s", "owner-new");
			// Release the deferred response before asking Bun to settle the rejection matcher.
			releaseOld(Response.json(grant(staleReply === "valid" ? "owner-old" : "foreign-owner", 1)));
			await expect(earlier).rejects.toThrow(/admission superseded/);
			expect(later).toMatchObject({ ownerNode: "owner-new", epoch: 9 });
			await expect(client.assertWritable("s", 9, "owner-new")).resolves.toBeUndefined();
			await expect(client.assertWritable("s", 1, "owner-old")).rejects.toThrow(/lease lost/);
		}
	});

	test("a pending one-use claim blocks competing claims, leases and transfers before dispatch", async () => {
		let releaseGrant!: (result: Response) => void;
		const pendingGrant = new Promise<Response>(resolve => {
			releaseGrant = resolve;
		});
		const requests: string[] = [];
		const fake: CheckpointFetch = async input => {
			const action = new URL(String(input)).pathname.split("/").pop()!;
			requests.push(action);
			if (action === "claim") return pendingGrant;
			throw new Error(`Unexpected overlapping authority request: ${action}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const primary = client.claimTransfer(
			"s",
			"target-node",
			"transfer-id",
			"c".repeat(16),
			4,
			"00000000-0000-4000-8000-00000000000a",
		);
		await expect(
			client.claimTransfer(
				"s",
				"target-node",
				"transfer-id",
				"c".repeat(16),
				4,
				"00000000-0000-4000-8000-00000000000b",
			),
		).rejects.toThrow(/transfer admission already in flight/);
		await expect(client.acquireLease("s", "00000000-0000-4000-8000-00000000000b")).rejects.toThrow(
			/transfer admission already in flight/,
		);
		await expect(
			client.transferLease("s", "target-node", "c".repeat(16), "transfer-id", {
				ownerNode: "00000000-0000-4000-8000-00000000000a",
				epoch: 4,
			}),
		).rejects.toThrow(/transfer admission already in flight/);
		expect(requests).toEqual(["claim"]);
		releaseGrant(
			Response.json({
				ownerNode: "00000000-0000-4000-8000-00000000000a",
				targetNode: "target-node",
				transferId: "transfer-id",
				resumeToken: "r".repeat(16),
				epoch: 5,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			}),
		);
		const granted = await primary;
		expect(granted.resumeToken).toBe("r".repeat(16));
		await expect(client.assertWritable("s", 5, "00000000-0000-4000-8000-00000000000a")).resolves.toBeUndefined();
		expect(requests).toEqual(["claim"]);
	});

	test("two actual guards retain winner admission and renewal after late former lease", async () => {
		for (const staleReply of ["valid", "invalid"] as const) {
			let releaseOld!: (reply: Response) => void;
			const pendingOld = new Promise<Response>(resolve => {
				releaseOld = resolve;
			});
			const actions: string[] = [];
			const grant = (ownerNode: string, epoch: number) => ({
				ownerNode,
				epoch,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
			const fake: CheckpointFetch = async (input, init) => {
				const path = new URL(String(input)).pathname;
				const action = path.split("/").pop()!;
				const body = JSON.parse(String(init?.body));
				actions.push(`${action}:${body.ownerNode}`);
				if (action === "lease") {
					return body.ownerNode === "00000000-0000-4000-8000-00000000000a"
						? pendingOld
						: Response.json(grant("00000000-0000-4000-8000-00000000000b", 2));
				}
				if (action === "renew") return Response.json(grant("00000000-0000-4000-8000-00000000000b", 2));
				if (action === "release") return Response.json(grant("00000000-0000-4000-8000-00000000000b", 3));
				throw new Error("Unexpected authority endpoint");
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			const old = new SynchronizedSession("s", client, undefined, "00000000-0000-4000-8000-00000000000a");
			const winner = new SynchronizedSession("s", client, undefined, "00000000-0000-4000-8000-00000000000b");
			const firstAdmission = old.admit();
			await winner.admit();
			releaseOld(
				Response.json(grant(staleReply === "valid" ? "00000000-0000-4000-8000-00000000000a" : "foreign", 1)),
			);
			await expect(firstAdmission).rejects.toThrow(/admission superseded/);
			await client.assertWritable("s", 2, "00000000-0000-4000-8000-00000000000b");
			await winner.admit();
			await old.close();
			await client.assertWritable("s", 2, "00000000-0000-4000-8000-00000000000b");
			await winner.close();
			expect(actions.filter(a => a === "renew:00000000-0000-4000-8000-00000000000b")).toHaveLength(2);
			expect(actions.filter(a => a === "release:00000000-0000-4000-8000-00000000000a")).toHaveLength(0);
			expect(actions.filter(a => a === "release:00000000-0000-4000-8000-00000000000b")).toHaveLength(1);
		}
	});

	test("a late transfer-claim reply settles only its own grant while competing admissions are refused", async () => {
		for (const staleReply of ["valid", "wrong-transfer"] as const) {
			let releaseClaim!: (response: Response) => void;
			const pendingClaim = new Promise<Response>(resolve => {
				releaseClaim = resolve;
			});
			const fake: CheckpointFetch = async input => {
				const path = new URL(String(input)).pathname;
				if (path.endsWith("/claim")) return pendingClaim;
				if (path.endsWith("/lease"))
					return Response.json({
						ownerNode: "owner-new",
						epoch: 9,
						expiresAt: "2099-01-01T00:00:00Z",
						headSequence: 0,
						manifestHash: "",
					});
				throw new Error("Unexpected authority endpoint");
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			const claim = client.claimTransfer("s", "target-node", "transfer-id", "c".repeat(16), 4, "owner-old");
			// An unresolved one-use claim is not superseded: a competing admission is refused before dispatch.
			await expect(client.acquireLease("s", "owner-new")).rejects.toThrow(/transfer admission already in flight/);
			releaseClaim(
				Response.json({
					ownerNode: "owner-old",
					targetNode: "target-node",
					transferId: staleReply === "valid" ? "transfer-id" : "different-transfer",
					resumeToken: "r".repeat(16),
					epoch: 5,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				}),
			);
			if (staleReply === "valid") {
				await expect(claim).resolves.toMatchObject({
					lease: { ownerNode: "owner-old", epoch: 5 },
					resumeToken: "r".repeat(16),
				});
			} else {
				await expect(claim).rejects.toThrow(/transfer grant identity mismatch/);
			}
			// Only after the claim settles can an ordinary admission take the fence.
			await expect(client.acquireLease("s", "owner-new")).resolves.toMatchObject({
				ownerNode: "owner-new",
				epoch: 9,
			});
			await expect(client.assertWritable("s", 9, "owner-new")).resolves.toBeUndefined();
			await expect(client.assertWritable("s", 5, "owner-old")).rejects.toThrow(/lease lost/);
		}
	});

	test("explicit lease loss invalidates a still-pending admission response", async () => {
		let releaseOld!: (response: Response) => void;
		const pendingOld = new Promise<Response>(resolve => {
			releaseOld = resolve;
		});
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: async () => pendingOld,
		});
		const earlier = client.acquireLease("s", "owner-old");
		client.loseLease("s");
		releaseOld(
			Response.json({
				ownerNode: "owner-old",
				epoch: 1,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			}),
		);
		await expect(earlier).rejects.toThrow(/admission superseded/);
		await expect(client.assertWritable("s", 1, "owner-old")).rejects.toThrow(/lease lost/);
	});

	test("commit preflight refuses impossible cloud identities and head numbers without uploads", async () => {
		const requests: string[] = [];
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			requests.push(path);
			if (path.endsWith("/lease"))
				return Response.json({
					ownerNode: "node-a",
					epoch: 1,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 99,
					manifestHash: "",
				});
			if (path.includes("/objects/")) return new Response(null, { status: 201 });
			if (path.endsWith("/commit")) {
				const { expectedHead, manifest } = JSON.parse(String(init?.body));
				if (expectedHead !== 99 || manifest.sequence !== 100)
					return Response.json({ error: "head conflict" }, { status: 409 });
				return Response.json(commitHeadForRequest(init));
			}
			throw new Error(`Unexpected checkpoint request: ${path}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		await client.acquireLease("s", "node-a");
		for (const invalidId of ["", "bad/path", "x".repeat(129)]) {
			await expect(client.commit(invalidId, bundle, 0)).rejects.toThrow(/Invalid checkpoint session identity/);
		}
		for (const invalidHead of [-1, 0.5, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(client.commit("s", bundle, invalidHead)).rejects.toThrow(/Invalid checkpoint expected head/);
		}
		await expect(
			client.commit(
				"s",
				{
					...bundle,
					native: { ...bundle.native, sessionId: "foreign" },
				},
				0,
			),
		).rejects.toThrow(/bundle session identity mismatch/);
		await expect(
			client.commit(
				"s",
				{
					...bundle,
					native: { ...bundle.native, header: { ...bundle.native.header, id: "foreign" } },
				},
				0,
			),
		).rejects.toThrow(/bundle session identity mismatch/);
		expect(requests).toEqual(["/v1/sessions/s/lease"]);
		// The last legal cloud head still permits sequence 100.
		expect(await client.commit("s", bundle, 99)).toMatchObject({ sequence: 100 });
		expect(requests.filter(path => path.includes("/objects/"))).toHaveLength(1);
		expect(requests.filter(path => path.endsWith("/commit"))).toHaveLength(1);
		const disabled = new CheckpointClient({
			baseUrl: "",
			token: "",
			key: new Uint8Array(),
			fetch: fake,
		});
		await expect(disabled.commit("s", bundle, 0)).rejects.toThrow(/disabled or not configured/);
		expect(requests).toHaveLength(3);
	});

	test("round trips ciphertext larger than the service object cap", async () => {
		const objects = new Map<string, Uint8Array>();
		let head: unknown = null;
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/lease"))
				return Response.json({
					ownerNode: "a",
					epoch: 1,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (path.includes("/objects/")) {
				const hash = path.split("/").pop()!;
				if (init?.method === "PUT") {
					const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
					if (bytes.length > 8388608) return new Response(null, { status: 413 });
					objects.set(hash, bytes);
					return new Response(null, { status: 201 });
				}
				const bytes = objects.get(hash);
				return bytes ? new Response(bytes) : new Response(null, { status: 404 });
			}
			if (path.endsWith("/commit")) {
				const body = JSON.parse(String(init?.body));
				head = {
					sequence: 1,
					manifest: body.manifest,
					manifestHash: new Bun.SHA256().update(JSON.stringify(body.manifest)).digest("hex"),
				};
				return Response.json(head);
			}
			return Response.json(head);
		};
		const client = new CheckpointClient({
			baseUrl: "https://test",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const large = { ...bundle, artifacts: { large: "x".repeat(9 * 1024 * 1024) } };
		await client.acquireLease("s", "a");
		await client.commit("s", large, 0);
		expect(objects.size).toBe(2);
		expect(await client.restore("s")).toEqual(large);
	});
	test("same-head concurrent commits share one encrypted operation and authority receipt", async () => {
		let uploads = 0;
		let commits = 0;
		let releaseReply!: () => void;
		let commitEntered!: () => void;
		const replyGate = new Promise<void>(resolve => {
			releaseReply = resolve;
		});
		const entered = new Promise<void>(resolve => {
			commitEntered = resolve;
		});
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/lease"))
				return Response.json({
					ownerNode: "node-a",
					epoch: 1,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (path.includes("/objects/")) {
				uploads++;
				return new Response(null, { status: 201 });
			}
			if (path.endsWith("/commit")) {
				commits++;
				commitEntered();
				await replyGate;
				return Response.json(commitHeadForRequest(init));
			}
			throw new Error(`Unexpected fake authority path: ${path}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		await client.acquireLease("s", "node-a");
		const first = client.commit("s", bundle, 0);
		const second = client.commit("s", bundle, 0);
		try {
			await entered;
		} finally {
			releaseReply();
		}
		const outcomes = await Promise.all([first, second]);
		expect(outcomes).toEqual([outcomes[0], outcomes[0]]);
		expect(outcomes[0]).toMatchObject({ sequence: 1 });
		expect(uploads).toBe(1);
		expect(commits).toBe(1);
	});
	test("a different concurrent same-head payload cannot replace the pending replay", async () => {
		let uploads = 0;
		let commits = 0;
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/lease"))
				return Response.json({
					ownerNode: "node-a",
					epoch: 1,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (path.includes("/objects/")) {
				uploads++;
				return new Response(null, { status: 201 });
			}
			if (path.endsWith("/commit")) {
				commits++;
				return Response.json(commitHeadForRequest(init));
			}
			throw new Error(`Unexpected fake authority path: ${path}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		await client.acquireLease("s", "node-a");
		const first = client.commit("s", bundle, 0);
		const conflicting = client.commit("s", { ...bundle, artifacts: { different: "AA==" } }, 0);
		await expect(conflicting).rejects.toThrow(/Pending checkpoint replay payload changed/);
		expect(await first).toMatchObject({ sequence: 1 });
		expect(uploads).toBe(1);
		expect(commits).toBe(1);
	});
	test("an ambiguous same-head commit retries with the original idempotency key", async () => {
		const keys: string[] = [];
		const fake: CheckpointFetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/lease"))
				return Response.json({
					ownerNode: "node-a",
					epoch: 1,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (path.includes("/objects/")) return new Response(null, { status: 201 });
			if (path.endsWith("/commit")) {
				keys.push(JSON.parse(String(init?.body)).idempotencyKey);
				if (keys.length === 1) throw new Error("synthetic ambiguous commit response");
				return Response.json(commitHeadForRequest(init));
			}
			throw new Error(`Unexpected fake authority path: ${path}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		await client.acquireLease("s", "node-a");
		const first = client.commit("s", bundle, 0);
		const second = client.commit("s", bundle, 0);
		await expect(Promise.all([first, second])).rejects.toThrow(/synthetic ambiguous commit response/);
		expect(await client.commit("s", bundle, 0)).toMatchObject({ sequence: 1 });
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(1);
	});

	test("an unverified 200 commit receipt retains the original idempotency key for reconciliation", async () => {
		const corruptions = [
			{ name: "missing receipt", change: (_head: CommitHead) => null },
			{
				name: "wrong sequence",
				change: (head: CommitHead) => ({ ...head, sequence: head.sequence + 1 }),
			},
			{
				name: "wrong manifest hash",
				change: (head: CommitHead) => ({ ...head, manifestHash: "0".repeat(64) }),
			},
			{
				name: "wrong manifest",
				change: (head: CommitHead) => ({
					...head,
					manifest: { ...head.manifest, sessionId: "other-session" },
				}),
			},
		];
		for (const corruption of corruptions) {
			let commitCalls = 0;
			const keys: string[] = [];
			const fake: CheckpointFetch = async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (path.endsWith("/lease"))
					return Response.json({
						ownerNode: "node-a",
						epoch: 1,
						expiresAt: "2099-01-01T00:00:00Z",
						headSequence: 0,
						manifestHash: "",
					});
				if (path.includes("/objects/")) return new Response(null, { status: 201 });
				if (path.endsWith("/commit")) {
					keys.push(JSON.parse(String(init?.body)).idempotencyKey);
					const head = commitHeadForRequest(init);
					return Response.json(++commitCalls === 1 ? corruption.change(head) : head);
				}
				throw new Error(`Unexpected authority call in ${corruption.name}: ${path}`);
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			await client.acquireLease("s", "node-a");
			await expect(client.commit("s", bundle, 0)).rejects.toThrow(/commit receipt mismatch/);
			expect(await client.commit("s", bundle, 0)).toMatchObject({ sequence: 1 });
			expect(commitCalls).toBe(2);
			expect(new Set(keys).size).toBe(1);
		}
	});

	test("is disabled by default and excludes credentials and caches", () => {
		expect(CheckpointClient.fromEnv({}).enabled).toBe(false);
		const files = ["src/a.ts", ".env", "node_modules/x", ".git/index", "package-lock.json"].map(path => ({
			path,
			content: new Uint8Array(),
		}));
		expect(filterCheckpointFiles(files).map(x => x.path)).toEqual(["src/a.ts", "package-lock.json"]);
	});
	test("authenticates encrypted bundle and rejects tampering", async () => {
		const key = new Uint8Array(32).fill(9);
		const encrypted = await encryptCheckpointBundle(bundle, key);
		expect(await decryptCheckpointBundle(encrypted, key)).toEqual(bundle);
		encrypted[encrypted.length - 1] = encrypted[encrypted.length - 1]! ^ 1;
		await expect(decryptCheckpointBundle(encrypted, key)).rejects.toThrow();
	});
	test("rejects authenticated ciphertext with an unsupported bundle shape", async () => {
		const key = new Uint8Array(32);
		// Deliberately forge an authenticated payload at the encryption boundary.
		const malformed = { ...bundle, version: 2 } as unknown as CheckpointBundle;
		const encrypted = await encryptCheckpointBundle(malformed, key);
		await expect(decryptCheckpointBundle(encrypted, key)).rejects.toThrow();
	});
	test("lease loss fences commits", async () => {
		const fakeFetch: CheckpointFetch = async () =>
			new Response(
				JSON.stringify({
					ownerNode: "node-a",
					epoch: 4,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				}),
			);
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32).fill(1),
			fetch: fakeFetch,
		});
		const lease = await client.acquireLease("s1", "node-a");
		client.loseLease("s1");
		await expect(client.assertWritable("s1", lease.epoch)).rejects.toThrow(/lease/i);
	});

	test("unparseable lease deadlines cannot authorize checkpoint writes", async () => {
		let expiresAt = "2099-01-01T00:00:00Z";
		const fake: CheckpointFetch = async () =>
			Response.json({
				ownerNode: "node-a",
				epoch: 4,
				expiresAt,
				headSequence: 0,
				manifestHash: "",
			});
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32).fill(1),
			fetch: fake,
		});
		for (const [index, invalid] of ["not-a-date", "", "2026-99-99T00:00:00Z"].entries()) {
			expiresAt = invalid;
			const id = `invalid-expiry-${index}`;
			await expect(client.acquireLease(id, "node-a")).rejects.toThrow(/lease fence invalid/);
			await expect(client.assertWritable(id, 4)).rejects.toThrow(/Checkpoint lease lost/);
		}
		expiresAt = "2099-01-01T00:00:00Z";
		const valid = await client.acquireLease("valid-expiry", "node-a");
		await expect(client.assertWritable("valid-expiry", valid.epoch)).resolves.toBeUndefined();
	});
	test("rejects invalid authority lease epochs before opening a writable lease", async () => {
		let epoch: unknown = 4;
		const fake: CheckpointFetch = async () =>
			Response.json({
				ownerNode: "node-a",
				epoch,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		for (const [index, invalid] of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4", null].entries()) {
			epoch = invalid;
			const id = `invalid-epoch-${index}`;
			await expect(client.acquireLease(id, "node-a")).rejects.toThrow(/lease fence invalid/);
			await expect(client.assertWritable(id, typeof invalid === "number" ? invalid : 4)).rejects.toThrow(
				/lease lost/,
			);
		}
		for (const valid of [0, 4]) {
			epoch = valid;
			const id = `valid-epoch-${valid}`;
			const acquired = await client.acquireLease(id, "node-a");
			await expect(client.assertWritable(id, acquired.epoch)).resolves.toBeUndefined();
		}
	});
	test("renewal rejects an expired authority fence and immediately loses local writability", async () => {
		let expiresAt = "2099-01-01T00:00:00Z";
		const fake: CheckpointFetch = async () =>
			Response.json({
				ownerNode: "node-a",
				epoch: 4,
				expiresAt,
				headSequence: 0,
				manifestHash: "",
			});
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const acquired = await client.acquireLease("s", "node-a");
		await expect(client.assertWritable("s", acquired.epoch)).resolves.toBeUndefined();
		expiresAt = "2000-01-01T00:00:00Z";
		await expect(client.renewLease("s")).rejects.toThrow(/lease fence invalid/);
		await expect(client.assertWritable("s", acquired.epoch)).rejects.toThrow(/lease lost/);
	});
});

test("lease response body remains inside the checkpoint timeout", async () => {
	let aborted = false;
	const fake: CheckpointFetch = async (_input, init) => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const timer = setTimeout(() => {
					controller.enqueue(
						new TextEncoder().encode(
							JSON.stringify({
								ownerNode: "node-a",
								epoch: 1,
								expiresAt: "2099-01-01T00:00:00Z",
								headSequence: 0,
								manifestHash: "",
							}),
						),
					);
					controller.close();
				}, 200);
				init?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						clearTimeout(timer);
						controller.error(new DOMException("synthetic response-body abort", "AbortError"));
					},
					{ once: true },
				);
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 40,
	});
	await expect(client.acquireLease("s", "node-a")).rejects.toThrow();
	expect(aborted).toBe(true);
	await expect(client.assertWritable("s", 1)).rejects.toThrow(/lease/i);
});

test("checkpoint authority JSON refuses an oversized first chunk without consuming a second", async () => {
	let pulls = 0;
	const fake: CheckpointFetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						pulls++;
						if (pulls === 1) controller.enqueue(new Uint8Array(256 * 1024 + 1));
						else controller.error(new Error("oversized JSON reader consumed a second chunk"));
					},
				},
				{ highWaterMark: 0 },
			),
			{ status: 200 },
		);
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	await expect(client.acquireLease("s", "node-a")).rejects.toThrow(/JSON exceeds 256 KiB/);
	expect(pulls).toBe(1);
	await expect(client.assertWritable("s", 1)).rejects.toThrow(/lease/i);
});

test("checkpoint authority JSON accepts a valid response split across streaming chunks", async () => {
	const receipt = {
		ownerNode: "node-a",
		epoch: 1,
		expiresAt: "2099-01-01T00:00:00Z",
		headSequence: 0,
		manifestHash: "",
	};
	const bytes = new TextEncoder().encode(JSON.stringify(receipt));
	const fake: CheckpointFetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.subarray(0, 7));
					controller.enqueue(bytes.subarray(7));
					controller.close();
				},
			}),
			{ status: 200 },
		);
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	expect(await client.acquireLease("s", "node-a")).toEqual(receipt);
	await expect(client.assertWritable("s", receipt.epoch)).resolves.toBeUndefined();
});

test("checkpoint control headers fail closed when custom fetch ignores abort", async () => {
	let calls = 0;
	const observed: { signal?: AbortSignal } = {};
	const fake: CheckpointFetch = async (_input, init) => {
		calls++;
		observed.signal = init?.signal ?? undefined;
		return new Promise<Response>(() => {});
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 30,
	});
	await expect(client.acquireLease("s", "node-a")).rejects.toThrow(/timed out/);
	expect(calls).toBe(1);
	expect(observed.signal?.aborted).toBe(true);
	await expect(client.assertWritable("s", 1)).rejects.toThrow(/lease lost/);
});

test("checkpoint object GET headers have a deadline when custom fetch ignores abort", async () => {
	const manifest = {
		version: 1,
		sessionId: "s",
		sequence: 1,
		objects: [{ hash: "a".repeat(64), size: 32 }],
	};
	const manifestHash = new Bun.SHA256().update(JSON.stringify(manifest)).digest("hex");
	let objectGets = 0;
	const fake: CheckpointFetch = async input => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/head")) return Response.json({ sequence: 1, manifestHash, manifest });
		if (path.includes("/objects/")) {
			objectGets++;
			return new Promise<Response>(() => {});
		}
		throw new Error("Unexpected checkpoint request");
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 30,
	});
	await expect(client.restore("s")).rejects.toThrow(/timed out/);
	expect(objectGets).toBe(1);
});

test("checkpoint object PUT headers have a deadline without acknowledging a commit", async () => {
	let uploads = 0;
	let commits = 0;
	const fake: CheckpointFetch = async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/lease"))
			return Response.json({
				ownerNode: "node-a",
				epoch: 1,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
		if (path.includes("/objects/") && init?.method === "PUT") {
			uploads++;
			return new Promise<Response>(() => {});
		}
		if (path.endsWith("/commit")) commits++;
		throw new Error("Unexpected checkpoint request");
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 30,
	});
	await client.acquireLease("s", "node-a");
	await expect(client.commit("s", bundle, 0)).rejects.toThrow(/timed out/);
	expect(uploads).toBe(1);
	expect(commits).toBe(0);
});

test("checkpoint JSON reader fails on deadline when fake stream ignores abort", async () => {
	let cancelled = 0;
	let pulls = 0;
	const fake: CheckpointFetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>(
				{
					pull() {
						pulls++;
						return new Promise<void>(() => {});
					},
					cancel() {
						cancelled++;
					},
				},
				{ highWaterMark: 0 },
			),
			{ status: 200 },
		);
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 30,
	});
	await expect(client.acquireLease("s", "node-a")).rejects.toThrow(/timed out/);
	expect(pulls).toBe(1);
	expect(cancelled).toBe(1);
	await expect(client.assertWritable("s", 1)).rejects.toThrow(/lease lost/);
});

test("checkpoint object reader fails on deadline when fake stream ignores abort", async () => {
	const manifest = {
		version: 1,
		sessionId: "s",
		sequence: 1,
		objects: [{ hash: "a".repeat(64), size: 32 }],
	};
	const manifestHash = new Bun.SHA256().update(JSON.stringify(manifest)).digest("hex");
	let cancelled = 0;
	let objectGets = 0;
	const fake: CheckpointFetch = async input => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/head")) return Response.json({ sequence: 1, manifestHash, manifest });
		if (path.includes("/objects/")) {
			objectGets++;
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						pull() {
							return new Promise<void>(() => {});
						},
						cancel() {
							cancelled++;
						},
					},
					{ highWaterMark: 0 },
				),
				{ status: 200 },
			);
		}
		throw new Error("Unexpected checkpoint request");
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 30,
	});
	await expect(client.restore("s")).rejects.toThrow(/timed out/);
	expect(objectGets).toBe(1);
	expect(cancelled).toBe(1);
});

test("restoration rejects an oversized streaming object without consuming a second chunk", async () => {
	const object = { hash: "a".repeat(64), size: 1 };
	// Match the Worker head shape so the streaming-object assertion is reached.
	const manifest = { version: 1, sessionId: "s", sequence: 1, objects: [object] };
	const manifestHash = new Bun.SHA256().update(JSON.stringify(manifest)).digest("hex");
	let pulls = 0;
	const fake: CheckpointFetch = async input => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/head")) return Response.json({ sequence: 1, manifestHash, manifest });
		if (path.includes("/objects/")) {
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						pulls++;
						if (pulls === 1) controller.enqueue(new Uint8Array([1, 2]));
						else controller.error(new Error("an unbounded reader consumed a second object chunk"));
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(stream, { status: 200 });
		}
		return new Response(null, { status: 404 });
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 1000,
	});
	await expect(client.restore("s")).rejects.toThrow(/Checkpoint object integrity check failed/);
	expect(pulls).toBe(1);
});

test("restoration aborts a stalled object body before its eventual bytes", async () => {
	const object = { hash: "a".repeat(64), size: 1 };
	// Match the Worker head shape so the streaming-object assertion is reached.
	const manifest = { version: 1, sessionId: "s", sequence: 1, objects: [object] };
	const manifestHash = new Bun.SHA256().update(JSON.stringify(manifest)).digest("hex");
	let aborted = false;
	const fake: CheckpointFetch = async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (path.endsWith("/head")) return Response.json({ sequence: 1, manifestHash, manifest });
		if (path.includes("/objects/")) {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const timer = setTimeout(() => {
						controller.enqueue(new Uint8Array([1]));
						controller.close();
					}, 200);
					init?.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							clearTimeout(timer);
							controller.error(new DOMException("synthetic object-body abort", "AbortError"));
						},
						{ once: true },
					);
				},
			});
			return new Response(stream, { status: 200 });
		}
		return new Response(null, { status: 404 });
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
		timeoutMs: 40,
	});
	await expect(client.restore("s")).rejects.toThrow();
	expect(aborted).toBe(true);
});

test("malformed transfer identities and capabilities fail before a claim request", async () => {
	let calls = 0;
	const fake: CheckpointFetch = async () => {
		calls++;
		throw new Error("Invalid transfer must never reach the authority");
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	const claim = "a-long-enough-claim-token";
	const resume = "a-long-enough-resume-capability";
	for (const epoch of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		await expect(
			client.claimTransfer("s", "destination", "transfer-1", claim, epoch, "00000000-0000-4000-8000-00000000000a"),
		).rejects.toThrow(/Invalid checkpoint transfer identity/);
		await expect(
			client.resumeTransfer("s", "destination", "transfer-1", resume, epoch, "00000000-0000-4000-8000-00000000000a"),
		).rejects.toThrow(/Invalid checkpoint transfer identity/);
	}
	for (const transferId of ["", "path/escape", "space id", "x".repeat(129)]) {
		await expect(
			client.claimTransfer("s", "destination", transferId, claim, 2, "00000000-0000-4000-8000-00000000000a"),
		).rejects.toThrow(/Invalid checkpoint transfer identity/);
	}
	for (const capability of ["", "short", "x".repeat(129)]) {
		await expect(
			client.claimTransfer("s", "destination", "transfer-1", capability, 2, "00000000-0000-4000-8000-00000000000a"),
		).rejects.toThrow(/Invalid checkpoint transfer capability/);
		await expect(
			client.resumeTransfer("s", "destination", "transfer-1", capability, 2, "00000000-0000-4000-8000-00000000000a"),
		).rejects.toThrow(/Invalid checkpoint transfer capability/);
	}
	expect(calls).toBe(0);
});

test("checkpoint transfer grants reject an authority response for a different runtime owner", async () => {
	const actions: string[] = [];
	const fake: CheckpointFetch = async input => {
		actions.push(new URL(String(input)).pathname.split("/").pop()!);
		return Response.json({
			ownerNode: "00000000-0000-4000-8000-00000000000b",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			headSequence: 0,
			manifestHash: "",
			resumeToken: "a-long-enough-resume-capability",
		});
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	await expect(
		client.claimTransfer(
			"s1",
			"destination",
			"transfer-1",
			"a-long-enough-claim-token",
			4,
			"00000000-0000-4000-8000-00000000000a",
		),
	).rejects.toThrow(/lease owner mismatch/);
	await expect(
		client.resumeTransfer(
			"s2",
			"destination",
			"transfer-2",
			"a-long-enough-resume-capability",
			4,
			"00000000-0000-4000-8000-00000000000a",
		),
	).rejects.toThrow(/lease owner mismatch/);
	await expect(client.assertWritable("s1", 5)).rejects.toThrow(/lease lost/);
	await expect(client.assertWritable("s2", 5)).rejects.toThrow(/lease lost/);
	expect(actions).toEqual(["claim", "claim"]);
});

// WHY: a successful /claim JSON response can carry a different transfer's
// runtime lease. The requested one-use transfer identity must match before
// admission for both initial claims and later resume-capability redemption.
test("claim and resume refuse the unredeemed transfer epoch under HTTP 200", async () => {
	for (const action of ["claim", "resume"] as const) {
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: async () =>
				Response.json({
					ownerNode: "00000000-0000-4000-8000-00000000000c",
					targetNode: "destination-device",
					transferId: "transfer-id",
					resumeToken: "r".repeat(16),
					// Reservation epoch 4 is not the claimed runtime lease (>= 5).
					epoch: 4,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				}),
		});
		const grant =
			action === "claim"
				? client.claimTransfer(
						"s",
						"destination-device",
						"transfer-id",
						"c".repeat(16),
						4,
						"00000000-0000-4000-8000-00000000000c",
					)
				: client.resumeTransfer(
						"s",
						"destination-device",
						"transfer-id",
						"r".repeat(16),
						4,
						"00000000-0000-4000-8000-00000000000c",
					);
		await expect(grant).rejects.toThrow(/invalid lease fence/);
		await expect(client.assertWritable("s", 4, "00000000-0000-4000-8000-00000000000c")).rejects.toThrow(/lease lost/);
	}
});

test("claim and resume receipts bind the requested target and transfer identity", async () => {
	const scenarios = [
		{ name: "valid", targetNode: "destination-device", transferId: "transfer-1", valid: true },
		{ name: "foreign target", targetNode: "other-device", transferId: "transfer-1", valid: false },
		{ name: "missing target", targetNode: undefined, transferId: "transfer-1", valid: false },
		{ name: "foreign transfer", targetNode: "destination-device", transferId: "transfer-2", valid: false },
		{ name: "missing transfer", targetNode: "destination-device", transferId: undefined, valid: false },
	] as const;
	for (const action of ["claim", "resume"] as const) {
		for (const scenario of scenarios) {
			const fake: CheckpointFetch = async input => {
				expect(new URL(String(input)).pathname.endsWith("/claim")).toBe(true);
				return Response.json({
					ownerNode: "00000000-0000-4000-8000-00000000000c",
					epoch: 5,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
					...(scenario.targetNode === undefined ? {} : { targetNode: scenario.targetNode }),
					...(scenario.transferId === undefined ? {} : { transferId: scenario.transferId }),
					resumeToken: "a-long-enough-pending-resume-capability",
				});
			};
			const client = new CheckpointClient({
				baseUrl: "https://checkpoint.invalid",
				token: "test",
				key: new Uint8Array(32),
				fetch: fake,
			});
			const grant =
				action === "claim"
					? client.claimTransfer(
							"identity-s",
							"destination-device",
							"transfer-1",
							"a-long-enough-claim-capability",
							4,
							"00000000-0000-4000-8000-00000000000c",
						)
					: client.resumeTransfer(
							"identity-s",
							"destination-device",
							"transfer-1",
							"a-long-enough-resume-capability",
							4,
							"00000000-0000-4000-8000-00000000000c",
						);
			if (scenario.valid) {
				const accepted = await grant;
				expect(accepted.lease.targetNode).toBe("destination-device");
				expect(accepted.lease.transferId).toBe("transfer-1");
				await expect(client.assertWritable("identity-s", 5)).resolves.toBeUndefined();
			} else {
				await expect(grant).rejects.toThrow(/transfer grant identity mismatch/);
				await expect(client.assertWritable("identity-s", 5)).rejects.toThrow(/lease lost/);
			}
		}
	}
});

test("an overlong authority resume capability cannot replace a one-time transfer claim", async () => {
	let calls = 0;
	const fake: CheckpointFetch = async () => {
		calls++;
		return Response.json({
			ownerNode: "00000000-0000-4000-8000-00000000000a",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			headSequence: 0,
			manifestHash: "",
			targetNode: "destination",
			transferId: "transfer-1",
			resumeToken: "x".repeat(129),
		});
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	await expect(
		client.claimTransfer(
			"session-a",
			"destination",
			"transfer-1",
			"a-long-enough-claim-token",
			4,
			"00000000-0000-4000-8000-00000000000a",
		),
	).rejects.toThrow(/valid resume capability/);
	await expect(client.assertWritable("session-a", 5)).rejects.toThrow(/lease lost/);
	expect(calls).toBe(1);
});

test("checkpoint renewal refuses a changed authority owner and revokes its cached lease", async () => {
	let wrongOwner = false;
	const fake: CheckpointFetch = async () =>
		Response.json({
			ownerNode: wrongOwner ? "00000000-0000-4000-8000-00000000000b" : "00000000-0000-4000-8000-00000000000a",
			epoch: 1,
			expiresAt: "2099-01-01T00:00:00Z",
			headSequence: 0,
			manifestHash: "",
		});
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	const valid = await client.acquireLease("s", "00000000-0000-4000-8000-00000000000a");
	await expect(client.assertWritable("s", valid.epoch)).resolves.toBeUndefined();
	wrongOwner = true;
	await expect(client.renewLease("s")).rejects.toThrow(/lease owner mismatch/);
	await expect(client.assertWritable("s", valid.epoch)).rejects.toThrow(/lease lost/);
});
test("an uncertain transfer fences the old writer before the remote answer and never reacquires after two errors", async () => {
	let signalFirst!: () => void;
	let finishFirst!: () => void;
	const firstStarted = new Promise<void>(resolve => {
		signalFirst = resolve;
	});
	const firstComplete = new Promise<void>(resolve => {
		finishFirst = resolve;
	});
	let transfers = 0;
	const fake: CheckpointFetch = async input => {
		const action = new URL(String(input)).pathname.split("/").pop()!;
		if (action === "lease")
			return Response.json({
				ownerNode: "source",
				epoch: 4,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
		if (action !== "transfer") throw new Error(`Unexpected authority call: ${action}`);
		transfers++;
		if (transfers === 1) {
			signalFirst();
			await firstComplete;
		}
		throw new Error(`synthetic transport failure ${transfers}`);
	};
	const client = new CheckpointClient({
		baseUrl: "https://checkpoint.invalid",
		token: "test",
		key: new Uint8Array(32),
		fetch: fake,
	});
	const grant = await client.acquireLease("ambiguous-transfer", "source");
	await expect(client.assertWritable("ambiguous-transfer", grant.epoch)).resolves.toBeUndefined();
	const transfer = client.transferLease(
		"ambiguous-transfer",
		"destination",
		"a-long-enough-claim-token",
		"transfer-1",
	);
	try {
		await firstStarted;
		await expect(client.assertWritable("ambiguous-transfer", grant.epoch)).rejects.toThrow(/lease lost/);
	} finally {
		finishFirst();
	}
	await expect(transfer).rejects.toThrow(/synthetic transport failure 1/);
	expect(transfers).toBe(2);
	await expect(client.assertWritable("ambiguous-transfer", grant.epoch)).rejects.toThrow(/lease lost/);
});

test("transfer receipt must bind target identity, transfer ID, next epoch, and live deadline", async () => {
	const scenarios: Array<{
		name: string;
		ownerNode: string;
		epoch: number | undefined;
		expiresAt: string;
		valid: boolean;
		targetNode?: string;
		transferId?: string;
	}> = [
		{ name: "valid", ownerNode: "destination", epoch: 5, expiresAt: "2099-01-01T00:00:00Z", valid: true },
		{ name: "wrong-owner", ownerNode: "foreign", epoch: 5, expiresAt: "2099-01-01T00:00:00Z", valid: false },
		{ name: "stale-epoch", ownerNode: "destination", epoch: 4, expiresAt: "2099-01-01T00:00:00Z", valid: false },
		{ name: "skipped-epoch", ownerNode: "destination", epoch: 6, expiresAt: "2099-01-01T00:00:00Z", valid: false },
		{
			name: "missing-epoch",
			ownerNode: "destination",
			epoch: undefined,
			expiresAt: "2099-01-01T00:00:00Z",
			valid: false,
		},
		{ name: "expired", ownerNode: "destination", epoch: 5, expiresAt: "2000-01-01T00:00:00Z", valid: false },
		{ name: "malformed-expiry", ownerNode: "destination", epoch: 5, expiresAt: "not-a-date", valid: false },
		{
			name: "wrong-target",
			ownerNode: "destination",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			targetNode: "other-device",
			valid: false,
		},
		{
			name: "missing-target",
			ownerNode: "destination",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			targetNode: undefined,
			valid: false,
		},
		{
			name: "wrong-transfer",
			ownerNode: "destination",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			transferId: "other-transfer",
			valid: false,
		},
		{
			name: "missing-transfer",
			ownerNode: "destination",
			epoch: 5,
			expiresAt: "2099-01-01T00:00:00Z",
			transferId: undefined,
			valid: false,
		},
	];
	for (const scenario of scenarios) {
		let transfers = 0;
		const fake: CheckpointFetch = async input => {
			const action = new URL(String(input)).pathname.split("/").pop()!;
			if (action === "lease")
				return Response.json({
					ownerNode: "source",
					epoch: 4,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (action !== "transfer") throw new Error(`Unexpected authority call: ${action}`);
			transfers++;
			return Response.json({
				ownerNode: scenario.ownerNode,
				epoch: scenario.epoch,
				expiresAt: scenario.expiresAt,
				targetNode: "targetNode" in scenario ? scenario.targetNode : "destination",
				transferId: "transferId" in scenario ? scenario.transferId : "transfer-2",
				headSequence: 0,
				manifestHash: "",
			});
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const sessionId = `transfer-receipt-${scenario.name}`;
		const grant = await client.acquireLease(sessionId, "source");
		if (scenario.valid) {
			const receipt = await client.transferLease(
				sessionId,
				"destination",
				"a-long-enough-claim-token",
				"transfer-2",
			);
			expect(receipt.ownerNode).toBe("destination");
			expect(receipt.targetNode).toBe("destination");
			expect(receipt.transferId).toBe("transfer-2");
			expect(receipt.epoch).toBe(5);
		} else {
			await expect(
				client.transferLease(sessionId, "destination", "a-long-enough-claim-token", "transfer-2"),
			).rejects.toThrow(/transfer receipt mismatch/);
		}
		expect(transfers).toBe(1);
		await expect(client.assertWritable(sessionId, grant.epoch)).rejects.toThrow(/lease lost/);
	}
});

// WHY: a definite HTTP rejection is not a lost transport response, so the
// one-use transfer must not be retried. Synthetic responses cannot prove a
// live checkpoint authority or a network timeout/reconciliation outcome.
test("definite transfer refusals are not replayed while ambiguous statuses retry at most once", async () => {
	for (const [status, expectedCalls] of [
		[400, 1],
		[401, 1],
		[403, 1],
		[404, 1],
		[409, 1],
		[422, 1],
		[408, 2],
		[429, 2],
		[500, 2],
		[503, 2],
	] as const) {
		let transfers = 0;
		const fake: CheckpointFetch = async input => {
			const action = new URL(String(input)).pathname.split("/").pop();
			if (action === "lease")
				return Response.json({
					ownerNode: "source",
					epoch: 4,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
				});
			if (action === "transfer") {
				transfers++;
				return new Response("synthetic authority rejection", { status });
			}
			throw new Error(`Unexpected authority call: ${action}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const sessionId = `definite-refusal-${status}`;
		const grant = await client.acquireLease(sessionId, "source");
		await expect(
			client.transferLease(sessionId, "destination", "a-long-enough-claim-token", "transfer-1"),
		).rejects.toThrow(new RegExp(`HTTP ${status}`));
		expect(transfers).toBe(expectedCalls);
		await expect(client.assertWritable(sessionId, grant.epoch)).rejects.toThrow(/lease lost/);
	}
});

// WHY: HTTP 200 from /finalize does not prove the one-use resume capability
// was promoted. A false-success receipt must not unlock the transferred session.
test("checkpoint finalization accepts only affirmative authority receipts", async () => {
	const cases = [
		{ name: "missing", receipt: null, valid: false },
		{ name: "negative", receipt: { ok: false }, valid: false },
		{ name: "wrong-type", receipt: { ok: "true" }, valid: false },
		{ name: "no-ok-field", receipt: {}, valid: false },
		{ name: "confirmed", receipt: { ok: true }, valid: true },
	] as const;
	for (const scenario of cases) {
		const actions: string[] = [];
		const fake: CheckpointFetch = async input => {
			const action = new URL(String(input)).pathname.split("/").pop()!;
			actions.push(action);
			if (action === "claim")
				return Response.json({
					ownerNode: "00000000-0000-4000-8000-00000000000c",
					epoch: 5,
					expiresAt: "2099-01-01T00:00:00Z",
					headSequence: 0,
					manifestHash: "",
					targetNode: "destination-device",
					transferId: "transfer-1",
					resumeToken: "a-long-enough-pending-resume-capability",
				});
			if (action === "finalize") return Response.json(scenario.receipt);
			throw new Error(`Unexpected fake authority call: ${action}`);
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		const sessionId = `confirm-${scenario.name}`;
		const grant = await client.claimTransfer(
			sessionId,
			"destination-device",
			"transfer-1",
			"a-long-enough-claim-capability",
			4,
			"00000000-0000-4000-8000-00000000000c",
		);
		const request = client.finalizeTransfer(
			sessionId,
			"destination-device",
			"transfer-1",
			4,
			grant.lease.epoch,
			grant.resumeToken,
		);
		if (scenario.valid) await expect(request).resolves.toBeUndefined();
		else await expect(request).rejects.toThrow(/finalization receipt mismatch/);
		expect(actions).toEqual(["claim", "finalize"]);
	}
});

test("nonconfirming transfer finalization fences session admission but permits one cleanup release", async () => {
	const previousNode = process.env.VEYYON_CHECKPOINT_NODE;
	process.env.VEYYON_CHECKPOINT_NODE = "destination-device";
	const actions: string[] = [];
	let persisted = 0;
	const fake: CheckpointFetch = async input => {
		const action = new URL(String(input)).pathname.split("/").pop()!;
		actions.push(action);
		if (action === "finalize") return Response.json({ ok: false });
		if (action === "claim")
			return Response.json({
				ownerNode: "00000000-0000-4000-8000-00000000000c",
				epoch: 5,
				expiresAt: "2099-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
				targetNode: "destination-device",
				transferId: "transfer-1",
				resumeToken: "a-long-enough-pending-resume-capability",
			});
		if (action === "release")
			return Response.json({
				ownerNode: "00000000-0000-4000-8000-00000000000c",
				epoch: 6,
				expiresAt: "1970-01-01T00:00:00Z",
				headSequence: 0,
				manifestHash: "",
			});
		throw new Error(`Unexpected fake authority call: ${action}`);
	};
	const session = new SynchronizedSession(
		"nonconfirming-finalize",
		new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		}),
		{
			version: 1,
			sessionId: "nonconfirming-finalize",
			targetNode: "destination-device",
			transferId: "transfer-1",
			transferEpoch: 4,
			claimToken: "a-long-enough-claim-capability",
			epoch: 4,
		},
		"00000000-0000-4000-8000-00000000000c",
		async () => {
			persisted++;
		},
	);
	try {
		await expect(session.admit()).rejects.toThrow(/finalization receipt mismatch/);
		await expect(session.admit()).rejects.toThrow(/Synchronized ownership lost/);
		await session.close();
		expect(actions).toEqual(["claim", "finalize", "release"]);
		expect(persisted).toBe(1);
	} finally {
		if (previousNode === undefined) delete process.env.VEYYON_CHECKPOINT_NODE;
		else process.env.VEYYON_CHECKPOINT_NODE = previousNode;
	}
});

/**
 * A corrupt authority head must not drive cross-session object retrievals or
 * exceed the pinned Worker's 1..1024 objects / 1..100 sequence contract.
 * All fakes are disposable; this is not a deployed Worker acceptance test.
 */
test("restoration rejects malformed and foreign heads before any object GET", async () => {
	const good = {
		version: 1,
		sessionId: "s",
		sequence: 1,
		objects: [{ hash: "a".repeat(64), size: 1 }],
	};
	const cases: Array<{
		name: string;
		manifest: unknown;
		headSequence: number;
		expectedError: RegExp;
	}> = [
		{
			name: "foreign-session",
			manifest: { ...good, sessionId: "other-session" },
			headSequence: 1,
			expectedError: /Invalid checkpoint head/,
		},
		{ name: "wrong-sequence", manifest: good, headSequence: 2, expectedError: /Invalid checkpoint head/ },
		{
			name: "unsupported-version",
			manifest: { ...good, version: 2 },
			headSequence: 1,
			expectedError: /Invalid checkpoint head/,
		},
		{
			name: "zero-sequence",
			manifest: { ...good, sequence: 0 },
			headSequence: 0,
			expectedError: /Invalid checkpoint head/,
		},
		{
			name: "sequence-over-limit",
			manifest: { ...good, sequence: 101 },
			headSequence: 101,
			expectedError: /Invalid checkpoint head/,
		},
		{
			name: "empty-objects",
			manifest: { ...good, objects: [] },
			headSequence: 1,
			expectedError: /Invalid checkpoint head/,
		},
		{
			name: "too-many-objects",
			manifest: { ...good, objects: Array.from({ length: 1025 }, () => good.objects[0]) },
			headSequence: 1,
			expectedError: /Invalid checkpoint head/,
		},
		{
			name: "null-object",
			manifest: { ...good, objects: [null] },
			headSequence: 1,
			expectedError: /Invalid checkpoint object reference/,
		},
	];
	for (const scenario of cases) {
		let objectRequests = 0;
		const fake: CheckpointFetch = async input => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/head"))
				return Response.json({
					sequence: scenario.headSequence,
					manifest: scenario.manifest,
					manifestHash: new Bun.SHA256().update(JSON.stringify(scenario.manifest)).digest("hex"),
				});
			objectRequests++;
			throw new Error("Unexpected checkpoint object request");
		};
		const client = new CheckpointClient({
			baseUrl: "https://checkpoint.invalid",
			token: "test",
			key: new Uint8Array(32),
			fetch: fake,
		});
		await expect(client.restore("s")).rejects.toThrow(scenario.expectedError);
		expect(objectRequests).toBe(0);
	}
});
