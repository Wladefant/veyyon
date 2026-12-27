import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import {
	appendFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeTitleSlot } from "../../../kernel/src/session/session-title-slot";
import {
	captureNativeCheckpoint,
	forkNativeCheckpoint,
	nativeCaptureByteBudget,
	persistNativeHandoffIdentity,
	readOpenedCheckpointFile,
	restoreNativeCheckpoint,
} from "../src/checkpoints/native-recovery";
import { readSessionOwnershipMarker } from "../src/checkpoints/session-ownership-marker";

const roots: string[] = [];
async function scratch(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "native-checkpoint-"));
	roots.push(root);
	return root;
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("native recovery", () => {
	test("captures blobs referenced only by a child lane journal", async () => {
		const root = await scratch();
		await mkdir(join(root, "sessions"));
		await mkdir(join(root, "blobs"));
		const file = join(root, "sessions/session.jsonl");
		const artifacts = join(root, "sessions/session");
		await mkdir(artifacts);
		await writeFile(file, `${JSON.stringify({ type: "session", id: "parent", cwd: root })}\n`);
		const bytes = Buffer.from("child tool output");
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		await writeFile(join(root, "blobs", hash), bytes);
		await writeFile(
			join(artifacts, "child.jsonl"),
			`${JSON.stringify({ type: "message", data: `blobtext:sha256:${hash}` })}\n`,
		);
		const bundle = await captureNativeCheckpoint(file, []);
		expect(Buffer.from(bundle.blobs[hash] ?? "", "base64")).toEqual(bytes);
	});
	test("rejects a symlinked artifact root before capturing unrelated sibling bytes", async () => {
		const root = await scratch();
		const outside = await scratch();
		const journal = join(root, "session.jsonl");
		await writeFile(journal, JSON.stringify({ type: "session", id: "s", cwd: root }) + "\n");
		await writeFile(join(outside, "child.jsonl"), "SYNTHETIC OUTSIDE; no private content");
		await symlink(outside, join(root, "session"), process.platform === "win32" ? "junction" : "dir");
		await expect(captureNativeCheckpoint(journal, [])).rejects.toThrow(
			/Symbolic links are not allowed in checkpoints/,
		);
		// The synthetic outside data is never an approved capture artifact.
		expect(await readFile(join(outside, "child.jsonl"), "utf8")).toBe("SYNTHETIC OUTSIDE; no private content");
	});

	test("artifact reader refuses a redirected nested directory even when the leaf descriptor matches", async () => {
		const root = await scratch();
		const outside = await scratch();
		const artifactRoot = join(root, "session");
		const nested = join(artifactRoot, "child");
		const renamed = join(artifactRoot, "child.original");
		await mkdir(nested, { recursive: true });
		await writeFile(join(nested, "evidence.txt"), "APPROVED");
		await writeFile(join(outside, "evidence.txt"), "SYNTHETIC OUTSIDE");
		expect((await lstat(nested)).isDirectory()).toBe(true);
		await rename(nested, renamed);
		await symlink(outside, nested, process.platform === "win32" ? "junction" : "dir");
		const redirected = join(nested, "evidence.txt");
		const preliminary = await lstat(redirected);
		const handle = await open(redirected, "r");
		try {
			const before = await handle.stat();
			await expect(
				readOpenedCheckpointFile(redirected, 4096, preliminary, handle, before, artifactRoot, "artifact"),
			).rejects.toThrow(/Checkpoint artifact source changed or escaped approved root/);
		} finally {
			await handle.close();
		}
	});

	test("rejects a linked blob store root even when a journal references a valid hash", async () => {
		const root = await scratch();
		const outside = await scratch();
		const sessions = join(root, "sessions");
		await mkdir(sessions);
		const bytes = Buffer.from("SYNTHETIC OUTSIDE BLOB");
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		await writeFile(join(outside, hash), bytes);
		await symlink(outside, join(root, "blobs"), process.platform === "win32" ? "junction" : "dir");
		const journal = join(sessions, "session.jsonl");
		await writeFile(
			journal,
			JSON.stringify({ type: "session", id: "s", cwd: root }) +
				"\n" +
				JSON.stringify({ type: "message", data: `blobtext:sha256:${hash}` }) +
				"\n",
		);
		await expect(captureNativeCheckpoint(journal, [])).rejects.toThrow(
			/Checkpoint blob source changed or escaped approved root/,
		);
	});

	test("captures stopped journals without a surviving cwd when no workspace files are selected", async () => {
		const root = await scratch();
		const gone = join(root, "removed-original-workspace");
		const session = join(root, "archived.jsonl");
		const original = JSON.stringify({ type: "session", id: "archived", cwd: gone }) + "\n";
		await writeFile(session, original);
		const bundle = await captureNativeCheckpoint(session, []);
		expect(Buffer.from(bundle.journal.bytes, "base64").toString("utf8")).toBe(original);
		expect(bundle.workspace.files).toEqual([]);
		await expect(captureNativeCheckpoint(session, [join(gone, "note.md")])).rejects.toThrow();
	});
	test("rejects an oversized journal before decoding or allocating its body", async () => {
		const root = await scratch();
		const file = join(root, "oversized.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "oversized", cwd: root })}\n`);
		// Sparse fixture: cross the raw-byte cap without a huge JS allocation.
		await truncate(file, 48 * 1024 * 1024 + 1);
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/capture exceeds raw-byte budget/);
	});
	test("rejects oversized artifact and approved dirty inputs against the aggregate cap", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "bounded", cwd: root })}\n`);
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		const large = join(artifacts, "large.bin");
		await writeFile(large, "");
		// Each file equals the per-file cap, but the journal already spent bytes.
		await truncate(large, 48 * 1024 * 1024);
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/capture exceeds raw-byte budget/);
		await rm(large);
		const dirty = join(root, "approved.txt");
		await writeFile(dirty, "");
		await truncate(dirty, 48 * 1024 * 1024);
		await expect(captureNativeCheckpoint(file, [dirty])).rejects.toThrow(/capture exceeds raw-byte budget/);
	});
	test("cloud metadata admission includes empty-directory fanout and limits traversal depth", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "empty-fanout", cwd: root }) + "\n");
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		for (let start = 0; start < 2049; start += 64) {
			await Promise.all(
				Array.from({ length: Math.min(64, 2049 - start) }, (_, index) =>
					mkdir(join(artifacts, `empty-${start + index}`)),
				),
			);
		}
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/metadata budget/);
		const local = await captureNativeCheckpoint(file, [], "local");
		expect(local.artifacts).toEqual({});
		await rm(artifacts, { recursive: true });
		await mkdir(artifacts);
		let nested = artifacts;
		for (let index = 0; index < 34; index++) {
			nested = join(nested, `d${index}`);
			await mkdir(nested);
		}
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/metadata budget/);
		expect((await captureNativeCheckpoint(file, [], "local")).artifacts).toEqual({});
	});
	test("cloud capture rejects excessive selected roots without enumerating them", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "selected-roots", cwd: root }) + "\n");
		const empty = join(root, "empty");
		await mkdir(empty);
		await expect(captureNativeCheckpoint(file, Array(2049).fill(empty))).rejects.toThrow(/metadata budget/);
	});
	// Reading 2049 real artifacts proves the local policy, not a five-second latency budget.
	test("cloud capture caps zero-byte artifact fanout while local forks retain their policy", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "fanout", cwd: root }) + "\n");
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		for (let start = 0; start < 2049; start += 64) {
			await Promise.all(
				Array.from({ length: Math.min(64, 2049 - start) }, (_, index) =>
					writeFile(join(artifacts, `zero-${start + index}.txt`), ""),
				),
			);
		}
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/metadata budget/);
		const local = await captureNativeCheckpoint(file, [], "local");
		expect(Object.keys(local.artifacts)).toHaveLength(2049);
	}, 30_000);
	test("cloud metadata path bytes are bounded independently of file count", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "paths", cwd: root }) + "\n");
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		for (let start = 0; start < 1700; start += 64) {
			await Promise.all(
				Array.from({ length: Math.min(64, 1700 - start) }, (_, index) =>
					writeFile(join(artifacts, `long-${"x".repeat(150)}-${String(start + index).padStart(4, "0")}`), ""),
				),
			);
		}
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/metadata budget/);
	});
	test("cloud encoded-envelope estimate rejects large allowed artifacts before base64 expansion", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "envelope", cwd: root }) + "\n");
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		const large = join(artifacts, "large.bin");
		await writeFile(large, "");
		await truncate(large, 45 * 1024 * 1024);
		await expect(captureNativeCheckpoint(file, [])).rejects.toThrow(/encoded envelope budget/);
	});
	test("local forks do not inherit the Cloudflare ciphertext byte ceiling", async () => {
		const root = await scratch();
		const file = join(root, "local.jsonl");
		await writeFile(file, JSON.stringify({ type: "session", id: "local", cwd: root }) + "\n");
		expect(nativeCaptureByteBudget("cloud")).toBe(48 * 1024 * 1024);
		expect(nativeCaptureByteBudget("local")).toBe(Number.MAX_SAFE_INTEGER);
		const local = await captureNativeCheckpoint(file, [], "local");
		expect(local.native.sessionId).toBe("local");
	});

	test("read-time budget fails on deterministic growth after the initial descriptor stat", async () => {
		const root = await scratch();
		const file = join(root, "growing.bin");
		await writeFile(file, Buffer.from("first approved bytes"));
		const preliminary = await lstat(file);
		const handle = await open(file, "r");
		try {
			const before = await handle.stat();
			await appendFile(file, Buffer.alloc(1024, 0x78));
			// Exact production descriptor-reader, not a copied loop or timing race.
			// Without the inner overrun check, the later signature failure would
			// have a different error, so this assertion catches that mutation.
			await expect(readOpenedCheckpointFile(file, before.size, preliminary, handle, before)).rejects.toThrow(
				/exceeds raw-byte budget/,
			);
		} finally {
			await handle.close();
		}
	});

	test("pre-open symlink substitution cannot inherit a regular-file capture approval", async () => {
		const root = await scratch();
		const file = join(root, "approved.txt");
		const moved = join(root, "moved.txt");
		const other = join(root, "other.txt");
		await writeFile(file, "APPROVED");
		await writeFile(other, "synthetic UNAPPROVED; no private files");
		const preliminary = await lstat(file);
		await rename(file, moved);
		await symlink(other, file, "file");
		// Model the Windows fallback where open can follow a link. The production
		// descriptor reader must reject against the preliminary no-follow stat.
		const handle = await open(file, "r");
		try {
			const before = await handle.stat();
			await expect(readOpenedCheckpointFile(file, 4096, preliminary, handle, before)).rejects.toThrow(
				/Checkpoint source changed during capture/,
			);
		} finally {
			await handle.close();
		}
		expect(await readFile(other, "utf8")).toBe("synthetic UNAPPROVED; no private files");
	});

	// POSIX can rename an opened source. A final path stat that *follows*
	// a symlink to the same inode would falsely accept the replacement; lstat
	// must reject the path even though the opened bytes themselves are stable.
	if (process.platform !== "win32") {
		test("post-open symlink alias is rejected by the final no-follow identity check", async () => {
			const root = await scratch();
			const source = join(root, "approved.txt");
			const moved = join(root, "moved.txt");
			await writeFile(source, "unchanged approved bytes");
			const preliminary = await lstat(source);
			const handle = await open(source, "r");
			try {
				const before = await handle.stat();
				await rename(source, moved);
				await symlink(moved, source, "file");
				await expect(readOpenedCheckpointFile(source, 4096, preliminary, handle, before)).rejects.toThrow(
					/Checkpoint source changed during capture/,
				);
			} finally {
				await handle.close();
			}
			expect(await readFile(moved, "utf8")).toBe("unchanged approved bytes");
		});
	}

	test("workspace capture rejects an ancestor redirected outside after initial approval", async () => {
		const root = await scratch();
		const outside = await scratch();
		const folder = join(root, "approved");
		const originalFolder = join(root, "original-approved");
		const file = join(folder, "evidence.txt");
		await mkdir(folder);
		await writeFile(file, "APPROVED ONLY");
		await writeFile(join(outside, "evidence.txt"), "SYNTHETIC OUTSIDE; no private data");
		// The initial approval sees a legitimate directory and ordinary leaf.
		expect((await lstat(folder)).isDirectory()).toBe(true);
		expect((await lstat(file)).isFile()).toBe(true);
		await rename(folder, originalFolder);
		await symlink(outside, folder, process.platform === "win32" ? "junction" : "dir");
		// A leaf-only check still sees a regular file, and the opened handle and
		// the final path can agree on the outside inode. Guard the actual reader.
		const preliminary = await lstat(file);
		expect(preliminary.isFile()).toBe(true);
		const handle = await open(file, "r");
		try {
			const before = await handle.stat();
			await expect(readOpenedCheckpointFile(file, 4096, preliminary, handle, before, root)).rejects.toThrow(
				/workspace source changed or escaped approved root/,
			);
		} finally {
			await handle.close();
		}
		expect(await readFile(join(outside, "evidence.txt"), "utf8")).toBe("SYNTHETIC OUTSIDE; no private data");
	});

	test("unchanged opened checkpoint descriptor still reads exact bytes", async () => {
		const root = await scratch();
		const file = join(root, "stable.txt");
		await writeFile(file, "stable bytes");
		const preliminary = await lstat(file);
		const handle = await open(file, "r");
		try {
			const before = await handle.stat();
			expect(
				Buffer.from(await readOpenedCheckpointFile(file, 4096, preliminary, handle, before, root)).toString(),
			).toBe("stable bytes");
		} finally {
			await handle.close();
		}
	});

	test("preserves the native first-line title slot and forks the second-line header", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		const title = serializeTitleSlot({ title: "canary", updatedAt: new Date().toISOString() });
		const journal = `${title + JSON.stringify({ type: "session", version: 3, id: "native", cwd: root })}\n`;
		await writeFile(file, journal);
		const bundle = await captureNativeCheckpoint(file, []);
		expect(Buffer.from(bundle.journal.bytes, "base64").toString()).toBe(journal);
		const fork = await forkNativeCheckpoint(bundle);
		roots.push(fork.directory);
		const restored = await readFile(join(fork.directory, "sessions", "session.jsonl"), "utf8");
		expect(restored.startsWith(title)).toBe(true);
		expect(JSON.parse(restored.split("\n")[1]!).id).toBe(fork.sessionId);
	});
	test("captures exact journal and nested artifact bytes, then restores without rewriting entries", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		const artifacts = join(root, "session");
		await mkdir(artifacts);
		const journal = Buffer.from(
			'{"type":"session","version":3,"id":"s1","cwd":"/repo"}\r\n{"type":"message","id":"x"}\n',
		);
		const blob = Buffer.from([0, 255, 1, 2]);
		await writeFile(session, journal);
		await writeFile(join(artifacts, "blob.bin"), blob);
		const bundle = await captureNativeCheckpoint(session, []);
		expect(Buffer.from(bundle.journal.bytes, "base64")).toEqual(journal);
		expect(Buffer.from(bundle.artifacts["blob.bin"]!, "base64")).toEqual(blob);
		const target = join(root, "restored");
		await restoreNativeCheckpoint(bundle, target);
		expect(await readFile(join(target, "sessions", "session.jsonl"))).toEqual(journal);
		expect(await readFile(join(target, "sessions", "session", "blob.bin"))).toEqual(blob);
	});
	test("restores checkpoint bytes privately on POSIX with a permissive umask", async () => {
		if (process.platform === "win32") return;
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "private-restore", cwd: root }) + "\n");
		const bundle = await captureNativeCheckpoint(session, []);
		const privateBytes = Buffer.from("synthetic private checkpoint contents");
		const hash = new Bun.SHA256().update(privateBytes).digest("hex");
		const encoded = privateBytes.toString("base64");
		bundle.blobs[hash] = encoded;
		bundle.artifacts["trace.txt"] = encoded;
		bundle.workspace.files = [{ path: "src/private.md", bytes: encoded }];
		bundle.workspace.dirty = ["src/private.md"];
		const previousUmask = process.umask(0o022);
		try {
			const destination = join(root, "private-restore-output");
			await restoreNativeCheckpoint(bundle, destination);
			const fork = await forkNativeCheckpoint(bundle);
			roots.push(fork.directory);
			for (const output of [destination, fork.directory]) {
				const dirs = [
					output,
					join(output, "sessions"),
					join(output, "sessions", "session"),
					join(output, "blobs"),
					join(output, "workspace"),
					join(output, "workspace", "src"),
				];
				for (const dir of dirs) expect((await stat(dir)).mode & 0o777).toBe(0o700);
				const files = [
					join(output, "sessions", "session.jsonl"),
					join(output, "sessions", "session", "trace.txt"),
					join(output, "blobs", hash),
					join(output, "workspace", "src", "private.md"),
					join(output, "recovery.json"),
				];
				for (const file of files) {
					expect((await stat(file)).mode & 0o777).toBe(0o600);
					expect((await readFile(file)).byteLength).toBeGreaterThan(0);
				}
			}
		} finally {
			process.umask(previousUmask);
		}
	});
	test("includes explicitly approved dirty files and rejects excluded and symlink paths", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, `${JSON.stringify({ type: "session", id: "s", cwd: root })}\n`);
		const source = join(root, "src");
		await mkdir(source);
		const code = join(source, "dirty.ts");
		await writeFile(code, "dirty");
		const bundle = await captureNativeCheckpoint(session, [code]);
		expect(bundle.workspace.dirty).toEqual(["src/dirty.ts"]);
		const excludedDir = join(root, "node_modules");
		await mkdir(excludedDir);
		const excluded = join(excludedDir, "large.bin");
		await writeFile(excluded, "");
		// Sparse excluded path: the old order read the file and hit the byte
		// budget before validating its forbidden ancestor.
		await truncate(excluded, 48 * 1024 * 1024 + 1);
		await expect(captureNativeCheckpoint(session, [excluded])).rejects.toThrow(/Unsafe checkpoint path/);
		const policyDir = join(root, "shared-auth");
		await mkdir(policyDir);
		const policyExcluded = join(policyDir, "private.bin");
		await writeFile(policyExcluded, "");
		await truncate(policyExcluded, 48 * 1024 * 1024 + 1);
		// Local safeRelative permits shared-auth but the cloud policy rejects it.
		// Capture must reject policy metadata *before* reading the large file.
		await expect(captureNativeCheckpoint(session, [policyExcluded])).rejects.toThrow(
			/Workspace paths include excluded checkpoint files/,
		);
		const secret = join(root, ".env");
		await writeFile(secret, "secret");
		await expect(captureNativeCheckpoint(session, [secret])).rejects.toThrow(/unsafe|excluded/i);
		const link = join(root, "linked");
		await symlink(code, link);
		await expect(captureNativeCheckpoint(session, [link])).rejects.toThrow(/symbolic/i);
		await expect(captureNativeCheckpoint(session, ["../outside.ts"])).rejects.toThrow(/unsafe/i);
		const outside = await scratch();
		const outsideFile = join(outside, "public.txt");
		await writeFile(outsideFile, "outside");
		const escapePath = join(root, "escape");
		await symlink(outside, escapePath, process.platform === "win32" ? "junction" : "dir");
		await expect(captureNativeCheckpoint(session, [join(escapePath, "public.txt")])).rejects.toThrow(
			/symbolic|escapes/i,
		);
	});
	test("native artifact named __proto__ survives capture and restore as an own JSON key", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "proto-name", cwd: root }) + "\n");
		const artifactRoot = join(root, "session");
		await mkdir(artifactRoot);
		await writeFile(join(artifactRoot, "__proto__"), "synthetic artifact with a safe filename");
		const bundle = await captureNativeCheckpoint(session, []);
		expect(Object.hasOwn(bundle.artifacts, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(bundle.artifacts)).toBe(Object.prototype);
		expect(Buffer.from(bundle.artifacts["__proto__"]!, "base64").toString("utf8")).toBe(
			"synthetic artifact with a safe filename",
		);
		const recovered = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
		const target = join(root, "restored-proto-name");
		await restoreNativeCheckpoint(recovered, target);
		expect(await readFile(join(target, "sessions", "session", "__proto__"), "utf8")).toBe(
			"synthetic artifact with a safe filename",
		);
	});
	test("rejects excluded nested artifact and workspace directories before descending", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "early-subtree-policy", cwd: root }) + "\n");
		const artifactRoot = join(root, "session");
		const artifactSecretDir = join(artifactRoot, "shared-auth");
		await mkdir(artifactSecretDir, { recursive: true });
		await writeFile(join(artifactSecretDir, ".env"), "synthetic name-only policy sentinel");
		// The old walker reached the child and rejected its .env name; the
		// corrected walker rejects the excluded parent *before* descending.
		await expect(captureNativeCheckpoint(session, [])).rejects.toThrow(
			/Artifact paths include excluded checkpoint files/,
		);
		await rm(artifactSecretDir, { recursive: true });
		await writeFile(join(artifactRoot, "ordinary.txt"), "approved artifact");

		const workspaceDir = join(root, "src");
		const workspaceSecretDir = join(workspaceDir, "credentials");
		await mkdir(workspaceSecretDir, { recursive: true });
		await writeFile(join(workspaceSecretDir, ".env"), "synthetic name-only policy sentinel");
		await expect(captureNativeCheckpoint(session, [workspaceDir])).rejects.toThrow(
			/Workspace paths include excluded checkpoint files/,
		);
		await rm(workspaceSecretDir, { recursive: true });
		await writeFile(join(workspaceDir, "clean.ts"), "export const harmless = true;");
		const accepted = await captureNativeCheckpoint(session, [workspaceDir]);
		expect(Object.keys(accepted.artifacts)).toEqual(["ordinary.txt"]);
		expect(accepted.workspace.dirty).toEqual(["src/clean.ts"]);
	});
	test("artifact capture and restore reject private shared-policy paths before publication", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "artifact-policy", cwd: root }) + "\n");
		const artifactRoot = join(root, "session");
		const denied = join(artifactRoot, "shared-auth");
		await mkdir(denied, { recursive: true });
		const privateFile = join(denied, "synthetic.bin");
		await writeFile(privateFile, "");
		await truncate(privateFile, 48 * 1024 * 1024 + 1);
		await expect(captureNativeCheckpoint(session, [])).rejects.toThrow(
			/Artifact paths include excluded checkpoint files/,
		);
		await rm(artifactRoot, { recursive: true });
		await mkdir(artifactRoot);
		await writeFile(join(artifactRoot, "safe.txt"), "synthetic safe artifact");
		const approved = await captureNativeCheckpoint(session, []);
		expect(Object.keys(approved.artifacts)).toEqual(["safe.txt"]);
		const tampered = {
			...approved,
			artifacts: { "credentials/private.json": Buffer.from("synthetic").toString("base64") },
		};
		const deniedDestination = join(root, "denied-artifact-policy");
		await expect(restoreNativeCheckpoint(tampered, deniedDestination)).rejects.toThrow(
			/Artifact paths include excluded checkpoint files/,
		);
		await expect(lstat(deniedDestination)).rejects.toMatchObject({ code: "ENOENT" });
		const allowedDestination = join(root, "allowed-artifact-policy");
		await restoreNativeCheckpoint(approved, allowedDestination);
		expect(await readFile(join(allowedDestination, "sessions", "session", "safe.txt"), "utf8")).toBe(
			"synthetic safe artifact",
		);
	});

	test("rejects a credential-named automatic artifact root before reading its children", async () => {
		const root = await scratch();
		for (const [stem, child, expectedError] of [
			[".ssh", "id_ed25519", /Unsafe checkpoint path/],
			["shared-auth", "private.bin", /Artifact root includes excluded checkpoint files/],
		] as const) {
			const session = join(root, `${stem}.jsonl`);
			const artifactRoot = join(root, stem);
			await mkdir(artifactRoot);
			await writeFile(session, JSON.stringify({ type: "session", id: "synthetic-root-policy", cwd: root }) + "\n");
			const excludedChild = join(artifactRoot, child);
			await writeFile(excludedChild, "");
			// A sparse, oversized synthetic leaf would hit the byte budget if
			// admitted. The expected root-policy error must win before its read.
			await truncate(excludedChild, 48 * 1024 * 1024 + 1);
			await expect(captureNativeCheckpoint(session, [])).rejects.toThrow(expectedError);
			await rm(artifactRoot, { recursive: true });
			await rm(session);
		}
		const session = join(root, "session.jsonl");
		const artifactRoot = join(root, "session");
		await mkdir(artifactRoot);
		await writeFile(session, JSON.stringify({ type: "session", id: "ordinary-root", cwd: root }) + "\n");
		await writeFile(join(artifactRoot, "ordinary.txt"), "synthetic ordinary artifact");
		const approved = await captureNativeCheckpoint(session, []);
		expect(Buffer.from(approved.artifacts["ordinary.txt"]!, "base64").toString("utf8")).toBe(
			"synthetic ordinary artifact",
		);
	});
	test("native capture and restore reject conventional credential names before reading", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "named-secrets", cwd: root }) + "\n");
		const ssh = join(root, ".ssh");
		await mkdir(ssh);
		const names = [join(ssh, "id_ed25519"), join(root, ".npmrc"), join(root, ".netrc")];
		for (const file of names) {
			await writeFile(file, "synthetic placeholder only");
			await expect(captureNativeCheckpoint(session, [file])).rejects.toThrow(/Unsafe checkpoint path/);
		}
		const approved = await captureNativeCheckpoint(session, []);
		for (const [index, name] of [".ssh/id_ed25519", ".npmrc", ".netrc"].entries()) {
			const destination = join(root, "reject-credential-artifact-" + index);
			const injected = { ...approved, artifacts: { [name]: Buffer.from("synthetic").toString("base64") } };
			await expect(restoreNativeCheckpoint(injected, destination)).rejects.toThrow(/Unsafe checkpoint path/);
			await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
		}
	});
	test("restore rejects workspace paths excluded by the capture policy", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "policy", cwd: root }) + "\n");
		const bundle = await captureNativeCheckpoint(session, []);
		for (const [index, path] of [
			"shared-auth/token.txt",
			"credentials/secret.json",
			"__pycache__/state.pyc",
		].entries()) {
			bundle.workspace.dirty = [path];
			bundle.workspace.files = [{ path, bytes: Buffer.from("SYNTHETIC; no secrets").toString("base64") }];
			const destination = join(root, "excluded-" + index);
			await expect(restoreNativeCheckpoint(bundle, destination)).rejects.toThrow(/excluded checkpoint files/);
			await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
		}
	});
	test("capture rejects DOS console aliases and COM0/LPT0 before reading artifacts", async () => {
		if (process.platform === "win32") return;
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "dos-aliases", cwd: root }) + "\n");
		const artifactRoot = join(root, "session");
		await mkdir(artifactRoot);
		for (const name of ["CONIN$", "conout$.txt", "COM0", "LPT0.md"]) {
			const file = join(artifactRoot, name);
			await writeFile(file, "synthetic safe fixture only");
			await expect(captureNativeCheckpoint(session, [])).rejects.toThrow(/Unsafe checkpoint path/);
			await rm(file);
		}
		await writeFile(join(artifactRoot, "COM10.txt"), "ordinary portable filename");
		const accepted = await captureNativeCheckpoint(session, []);
		expect(Object.keys(accepted.artifacts)).toEqual(["COM10.txt"]);
	});
	test("restore refuses Windows device aliases, ADS and invalid portable names before publication", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, JSON.stringify({ type: "session", id: "portable", cwd: root }) + "\n");
		const bundle = await captureNativeCheckpoint(session, []);
		const contents = Buffer.from("synthetic checkpoint data").toString("base64");
		const invalid = [
			"NUL",
			"nested/CON.txt",
			"nested/COM¹.md",
			"LPT²",
			"nested/CONIN$",
			"CONOUT$.txt",
			"COM0",
			"lpt0.md",
			"nested/file.txt:stream",
			"trailing. ",
			"notes?.md",
			"a/\u0001.md",
		];
		for (const [index, path] of invalid.entries()) {
			const candidate = {
				...bundle,
				workspace: { dirty: [path], files: [{ path, bytes: contents }] },
			};
			const destination = join(root, "denied-" + index);
			await expect(restoreNativeCheckpoint(candidate, destination)).rejects.toThrow(/Unsafe checkpoint path/);
			await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
		}

		// Artifact names pass through the same path grammar and must also fail.
		const unsafeArtifact = { ...bundle, artifacts: { "CON.txt": contents } };
		const artifactDestination = join(root, "denied-artifact");
		await expect(restoreNativeCheckpoint(unsafeArtifact, artifactDestination)).rejects.toThrow(
			/Unsafe checkpoint path/,
		);
		await expect(lstat(artifactDestination)).rejects.toMatchObject({ code: "ENOENT" });

		const allowed = {
			...bundle,
			workspace: {
				dirty: ["portable/notes.md", "COM10.txt"],
				files: [
					{ path: "portable/notes.md", bytes: contents },
					{ path: "COM10.txt", bytes: contents },
				],
			},
		};
		const destination = join(root, "portable-restore");
		await restoreNativeCheckpoint(allowed, destination);
		expect(await readFile(join(destination, "workspace", "portable", "notes.md"), "utf8")).toBe(
			"synthetic checkpoint data",
		);
		expect(await readFile(join(destination, "workspace", "COM10.txt"), "utf8")).toBe("synthetic checkpoint data");
	});

	test("restore refuses overwrite and explicit fork writes a different native session id", async () => {
		const root = await scratch();
		const session = join(root, "session.jsonl");
		await writeFile(session, `${JSON.stringify({ type: "session", version: 3, id: "parent", cwd: root })}\n`);
		const bundle = await captureNativeCheckpoint(session, []);
		const target = join(root, "restore");
		await restoreNativeCheckpoint(bundle, target);
		await expect(restoreNativeCheckpoint(bundle, target)).rejects.toThrow(/already exists/i);
		const fork = await forkNativeCheckpoint(bundle);
		roots.push(fork.directory);
		expect(fork.sessionId).not.toBe("parent");
		const forkHeader = JSON.parse(
			(await readFile(join(fork.directory, "sessions", "session.jsonl"), "utf8")).split("\n", 1)[0]!,
		);
		expect(forkHeader.id).toBe(fork.sessionId);
		expect(forkHeader.parentSessionId).toBe("parent");
	});
	test("transferred native journals fence the source, restore identity, and clear it only on an explicit fork", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		const original = `${JSON.stringify({ type: "session", id: "native-transfer", cwd: root })}\n`;
		await writeFile(file, original);
		const identity = { version: 1 as const, targetNode: "laptop-b", transferId: "transfer-1", transferEpoch: 9 };
		await persistNativeHandoffIdentity(file, identity);
		if (process.platform !== "win32") {
			expect((await stat(file)).mode & 0o777).toBe(0o600);
		}
		expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
		const source = await readFile(file, "utf8");
		const sourceHeader = JSON.parse(source.split("\n")[0]!) as Record<string, unknown>;
		expect(sourceHeader.checkpointHandoff).toEqual(identity);
		expect(source.split("\n").slice(1).join("\n")).toBe(original.split("\n").slice(1).join("\n"));

		await expect(readSessionOwnershipMarker(file, "native-transfer")).rejects.toThrow(/marker is missing/i);
		const bundle = await captureNativeCheckpoint(file, []);
		bundle.handoff = {
			targetNode: "laptop-b",
			transferId: "transfer-1",
			claimToken: "one-use-claim-capability-long",
			epoch: 9,
		};
		const restoredDirectory = join(root, "restored");
		await restoreNativeCheckpoint(bundle, restoredDirectory);
		roots.push(restoredDirectory);
		const restoredHeader = JSON.parse(
			(await readFile(join(restoredDirectory, "sessions", "session.jsonl"), "utf8")).split("\n")[0]!,
		) as Record<string, unknown>;
		expect(restoredHeader.checkpointHandoff).toEqual(identity);
		const restoredMarker = JSON.parse(
			await readFile(join(restoredDirectory, "sessions", "checkpoint-ownership.json"), "utf8"),
		) as { transferId: string; claimToken: string };
		expect(restoredMarker.transferId).toBe(identity.transferId);
		expect(restoredMarker.claimToken).toBe(bundle.handoff.claimToken);

		const fork = await forkNativeCheckpoint(bundle);
		roots.push(fork.directory);
		const forkHeader = JSON.parse(
			(await readFile(join(fork.directory, "sessions", "session.jsonl"), "utf8")).split("\n")[0]!,
		) as Record<string, unknown>;
		expect(forkHeader.id).toBe(fork.sessionId);
		expect(forkHeader).not.toHaveProperty("checkpointHandoff");
		expect(await readFile(file, "utf8")).toBe(source);
	});

	test("persistNativeHandoffIdentity refuses a symlinked session journal without modifying its target", async () => {
		const root = await scratch();
		const outside = join(root, "outside.jsonl");
		const originalOutside = `${JSON.stringify({ type: "session", id: "outside-session", cwd: root })}\n`;
		await writeFile(outside, originalOutside);
		const link = join(root, "session.jsonl");
		await symlink(outside, link, "file");
		const identity = { version: 1 as const, targetNode: "laptop-b", transferId: "transfer-sym", transferEpoch: 9 };

		await expect(persistNativeHandoffIdentity(link, identity)).rejects.toThrow(/Symbolic links are not allowed/);
		expect(await readFile(outside, "utf8")).toBe(originalOutside);
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	test("persistNativeHandoffIdentity refuses a journal swapped to a symlink after readStable without modifying the symlink target", async () => {
		const root = await scratch();
		const outside = join(root, "outside.jsonl");
		await writeFile(outside, "ORIGINAL_OUTSIDE_JOURNAL\n");
		const file = join(root, "session.jsonl");
		const original = `${JSON.stringify({ type: "session", id: "native-toctou", cwd: root })}\n`;
		await writeFile(file, original);
		const identity = { version: 1 as const, targetNode: "laptop-b", transferId: "transfer-race", transferEpoch: 9 };

		const realOpen = fsp.open.bind(fsp);
		let journalReads = 0;
		let swapped = false;
		const openSpy = spyOn(fsp, "open").mockImplementation((async (targetPath, flags, mode) => {
			const handle = await realOpen(targetPath, flags, mode);
			if (String(targetPath) === file) {
				journalReads++;
				if (journalReads === 2) {
					const origClose = handle.close.bind(handle);
					handle.close = async () => {
						await origClose();
						if (!swapped) {
							swapped = true;
							await rm(file);
							await symlink(outside, file, "file");
						}
					};
				}
			}
			return handle;
		}) as typeof fsp.open);

		try {
			await expect(persistNativeHandoffIdentity(file, identity)).rejects.toThrow(
				/Could not persist the native session handoff identity/,
			);
		} finally {
			openSpy.mockRestore();
		}

		expect(swapped).toBe(true);
		expect(await readFile(outside, "utf8")).toBe("ORIGINAL_OUTSIDE_JOURNAL\n");
		expect((await lstat(file)).isSymbolicLink()).toBe(true);
		expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	test("persistNativeHandoffIdentity fails immediately on a Windows rename denial without retrying after its staleness check", async () => {
		const root = await scratch();
		const file = join(root, "session.jsonl");
		const original = `${JSON.stringify({ type: "session", id: "native-no-retry", cwd: root })}\n`;
		await writeFile(file, original);
		const identity = {
			version: 1 as const,
			targetNode: "laptop-b",
			transferId: "transfer-noretry",
			transferEpoch: 9,
		};

		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const realRename = fsp.rename.bind(fsp);
		let renameAttempts = 0;
		const renameSpy = spyOn(fsp, "rename").mockImplementation(async (oldPath, newPath) => {
			if (String(newPath) === file && String(oldPath).endsWith(".tmp")) {
				renameAttempts++;
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
				throw Object.assign(new Error("EPERM: simulated Windows rename denial"), { code: "EPERM" });
			}
			return realRename(oldPath, newPath);
		});

		try {
			await expect(persistNativeHandoffIdentity(file, identity)).rejects.toThrow(
				/Could not persist the native session handoff identity/,
			);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
			renameSpy.mockRestore();
		}

		expect(renameAttempts).toBe(1);
		expect(await readFile(file, "utf8")).toBe(original);
		expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
});
