import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Process } from "@veyyon/natives";
import { type ChildProcess, spawn } from "../src/ptree";

// Waits for the child to install its SIGTERM handler before printing "ready".
const POLITE_CHILD =
	'process.on("SIGTERM", () => process.exit(42)); console.log("ready"); setInterval(() => {}, 1000);';
// Ignores SIGTERM, so only the grace-period SIGKILL escalation ends it.
const STUBBORN_CHILD = 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);';

interface Restorable {
	mockRestore(): void;
}

const FAILURE_MODES: ReadonlyArray<readonly [string, () => Process]> = [
	[
		"throws synchronously",
		() =>
			({
				terminate() {
					throw new Error("Value is not an instance of class `Process`");
				},
			}) as unknown as Process,
	],
	[
		"rejects asynchronously",
		() =>
			({
				terminate() {
					return Promise.reject(new Error("terminate failed"));
				},
			}) as unknown as Process,
	],
];

async function waitForReady(child: ChildProcess): Promise<void> {
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let output = "";
	try {
		while (!output.includes("ready")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`child exited before printing ready; stdout=${JSON.stringify(output)}`);
			output += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

describe("ChildProcess.kill() fallback when handle.terminate() fails", () => {
	let fromPidSpy: Restorable | undefined;

	afterEach(() => {
		fromPidSpy?.mockRestore();
		fromPidSpy = undefined;
	});

	it.skipIf(process.platform === "win32").each(FAILURE_MODES)(
		"sends SIGTERM to a polite child when handle.terminate() %s",
		async (_label, makeHandle) => {
			const child = spawn([process.execPath, "-e", POLITE_CHILD]).nothrow();
			try {
				await waitForReady(child);
				fromPidSpy = spyOn(Process, "fromPid").mockImplementation(makeHandle);

				let threw: unknown;
				try {
					child.kill();
				} catch (error) {
					threw = error;
				}
				expect(threw).toBeUndefined();

				const outcome = await Promise.race([
					child.exited.then(code => ({ code })),
					sleep(3_000, "hung", { ref: false }),
				]);
				expect(outcome).toEqual({ code: 42 });
			} finally {
				if (child.proc.exitCode === null && child.proc.signalCode === null) {
					child.proc.kill("SIGKILL");
				}
			}
		},
	);

	it.skipIf(process.platform === "win32").each(FAILURE_MODES)(
		"escalates to SIGKILL after grace for a SIGTERM-ignoring child when handle.terminate() %s",
		async (_label, makeHandle) => {
			const child = spawn([process.execPath, "-e", STUBBORN_CHILD]).nothrow();
			try {
				await waitForReady(child);
				fromPidSpy = spyOn(Process, "fromPid").mockImplementation(makeHandle);

				const started = performance.now();
				let threw: unknown;
				try {
					child.kill();
				} catch (error) {
					threw = error;
				}
				expect(threw).toBeUndefined();

				const outcome = await Promise.race([
					child.exited.then(code => ({ code })),
					sleep(3_000, "hung", { ref: false }),
				]);
				const elapsedMs = performance.now() - started;

				expect(outcome).toEqual({ code: 137 });
				expect(child.proc.signalCode).toBe("SIGKILL");
				expect(elapsedMs).toBeGreaterThanOrEqual(900);
				expect(elapsedMs).toBeLessThan(3_000);
			} finally {
				if (child.proc.exitCode === null && child.proc.signalCode === null) {
					child.proc.kill("SIGKILL");
				}
			}
		},
	);
});
