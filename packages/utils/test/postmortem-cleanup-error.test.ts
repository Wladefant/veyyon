import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { postmortem } from "@veyyon/utils";

const postmortemModuleUrl = pathToFileURL(join(import.meta.dir, "../src/index.ts")).href;

async function runPostmortemProbe(
	source: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const root = await mkdtemp(join(tmpdir(), "veyyon-postmortem-probe-"));
	const probePath = join(root, "probe.ts");
	try {
		await Bun.write(probePath, source);
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: process.cwd(),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, VEYYON_CODING_AGENT_DIR: join(root, "agent") },
		});
		// Process-level regressions can hang the child; the watchdog bounds the fixture without slowing green runs.
		const watchdog = Bun.sleep(2000).then(() => {
			proc.kill();
			return -999;
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			Promise.race([proc.exited, watchdog]),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function wrapCause(reason: Error, wrapperCount: number): Error {
	let current = reason;
	for (let index = 0; index < wrapperCount; index++) {
		current = new Error(`wrapper ${index}`, { cause: current });
	}
	return current;
}

describe("postmortem expected cleanup errors", () => {
	it("marks errors with the well-known cleanup symbol and recognizes them", () => {
		const reason = new Error("browser run ended");

		const marked = postmortem.markExpectedCleanupError(reason);

		expect(marked).toBe(reason);
		expect(Reflect.get(reason, Symbol.for("veyyon.expectedCleanupError"))).toBe(true);
		expect(postmortem.isExpectedCleanupError(reason)).toBe(true);
	});

	it("recognizes marked cleanup errors through bounded cause chains", () => {
		const marked = postmortem.markExpectedCleanupError(new Error("browser run ended"));
		const withinLimit = wrapCause(marked, 7);
		const beyondLimit = wrapCause(marked, 8);

		expect(postmortem.isExpectedCleanupError(withinLimit)).toBe(true);
		expect(postmortem.isExpectedCleanupError(beyondLimit)).toBe(false);
	});

	it("lets the process survive an unhandled rejection whose cause chain is marked", async () => {
		const result = await runPostmortemProbe(`
			import { postmortem } from "${postmortemModuleUrl}";

			const marked = postmortem.markExpectedCleanupError(new Error("browser run ended"));
			Promise.reject(new Error("abort wrapper", { cause: marked }));
			await Promise.resolve();
			console.log("survived expected cleanup rejection");
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("survived expected cleanup rejection");
		expect(result.stderr).not.toContain("[Unhandled Rejection]");
	});

	it("lets the process survive an uncaught exception that is marked as expected cleanup", async () => {
		const result = await runPostmortemProbe(`
			import { postmortem } from "${postmortemModuleUrl}";

			queueMicrotask(() => {
				throw postmortem.markExpectedCleanupError(new Error("expected cleanup exception"));
			});
			await Promise.resolve();
			console.log("survived expected cleanup exception");
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("survived expected cleanup exception");
		expect(result.stderr).not.toContain("[Uncaught Exception]");
	});

	it("keeps unmarked uncaught exceptions fatal", async () => {
		const result = await runPostmortemProbe(`
			import "${postmortemModuleUrl}";

			queueMicrotask(() => {
				throw new Error("unexpected cleanup exception");
			});
			await Promise.resolve();
		`);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("[Uncaught Exception] Error: unexpected cleanup exception");
	});

	it("keeps unmarked unhandled rejections fatal", async () => {
		const result = await runPostmortemProbe(`
			import "${postmortemModuleUrl}";

			Promise.reject(new Error("unexpected cleanup rejection"));
			await Promise.resolve();
		`);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("[Unhandled Rejection] Error: unexpected cleanup rejection");
	});

	it("drains callbacks registered during waitable cleanup before it completes", async () => {
		const result = await runPostmortemProbe(`
			import { setImmediate } from "node:timers/promises";
			import { postmortem } from "${postmortemModuleUrl}";
			const lateEntered = Promise.withResolvers();
			const release = Promise.withResolvers();
			postmortem.register("first", async () => {
				await Promise.resolve();
				postmortem.register("late", async (reason, canWait) => {
					console.log("late", reason, canWait);
					lateEntered.resolve();
					await release.promise;
					postmortem.register("nested", async (_reason, wait) => {
						await Promise.resolve();
						console.log("nested", wait);
					});
				});
			});
			const drained = postmortem.cleanup().then(() => console.log("drained"));
			await lateEntered.promise;
			await setImmediate();
			release.resolve();
			await drained;
		`);
		expect(result.exitCode).toBe(0);
		expect(
			result.stdout
				.trim()
				.split("\n")
				.map(line => line.trim()),
		).toEqual(["late manual true", "nested true", "drained"]);
	});

	it("releases manual cleanup at the deadline even when a callback never settles", async () => {
		const result = await runPostmortemProbe(`
			import { vi } from "bun:test";
			import { postmortem } from "${postmortemModuleUrl}";

			vi.useFakeTimers();
			postmortem.register("never-settles", () => Promise.withResolvers<void>().promise);

			let settled = false;
			const cleanup = postmortem.cleanup().then(() => {
				settled = true;
			});
			await Promise.resolve();
			if (settled) {
				console.error("cleanup settled before the deadline");
				process.exit(2);
			}

			vi.advanceTimersByTime(9999);
			await Promise.resolve();
			if (settled) {
				console.error("cleanup settled before the full deadline");
				process.exit(3);
			}

			vi.advanceTimersByTime(1);
			await cleanup;
			if (!settled) {
				console.error("cleanup stayed pending after the deadline");
				process.exit(4);
			}
			console.log("cleanup deadline released");
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("cleanup deadline released");
		expect(result.stderr).not.toContain("cleanup stayed pending after the deadline");
	});

	it("skips exitOnly callbacks during keep-alive cleanup and runs them on real exit", async () => {
		const result = await runPostmortemProbe(`
			import { postmortem } from "${postmortemModuleUrl}";

			let normalCalls = 0;
			let exitOnlyCalls = 0;
			postmortem.register("normal", () => {
				normalCalls++;
				console.log("normal", normalCalls);
			});
			postmortem.register("exit-only", () => {
				exitOnlyCalls++;
				console.log("exit-only", exitOnlyCalls);
			}, { exitOnly: true });

			await postmortem.cleanup();
			console.log("after-keep-alive", normalCalls, exitOnlyCalls);
			await postmortem.quit(0, { drainStdout: false });
		`);

		expect(result.exitCode).toBe(0);
		expect(
			result.stdout
				.trim()
				.split("\n")
				.map(line => line.trim()),
		).toEqual(["normal 1", "after-keep-alive 1 0", "exit-only 1"]);
	});

	it("extends a cleanup pass up to deadlineMs while a callback is still pending and settles early when done", async () => {
		const result = await runPostmortemProbe(`
			import { vi } from "bun:test";
			import { postmortem } from "${postmortemModuleUrl}";

			vi.useFakeTimers();
			const finish = Promise.withResolvers<void>();
			postmortem.register("long-teardown", () => finish.promise, {
				deadlineMs: 120_000,
				waitMessage: "Finishing isolated task cleanup",
			});

			let settled = false;
			const pass = postmortem.cleanup().then(() => {
				settled = true;
			});
			await Promise.resolve();

			vi.advanceTimersByTime(10_000);
			await Promise.resolve();
			if (settled) {
				console.error("cleanup ended at the 10s default instead of honoring deadlineMs");
				process.exit(2);
			}

			finish.resolve();
			vi.advanceTimersByTime(1);
			await pass;
			console.log("extended cleanup settled early");
		`);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("extended cleanup settled early");
		expect(result.stderr).toContain("Finishing isolated task cleanup");
	});
});
