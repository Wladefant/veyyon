import { expect, it } from "bun:test";
import type { Process } from "@veyyon/natives";
import type { Subprocess } from "bun";
import { BaseKernel } from "../src/eval/kernel-base";

class TestKernel extends BaseKernel {}

function gracefulKernel(owned?: Process, terminateGroup?: () => void) {
	const kernel = new TestKernel("graceful", { languageName: "test", shutdownGraceMs: 200 });
	const exit = Promise.withResolvers<number>();
	const stream = () => new ReadableStream<Uint8Array>({ start: controller => controller.close() });
	const proc = {
		stdin: { write: () => 0, flush: () => {}, end: () => exit.resolve(0) },
		stdout: stream(),
		stderr: stream(),
		exited: exit.promise,
		kill: () => {
			throw new Error("leader already exited");
		},
	} as unknown as Subprocess<"pipe", "pipe", "pipe">;
	kernel.setProcess(proc, owned, { terminateGroup });
	return kernel;
}

function handle(pid: number, children: Process[], terminate: () => void, exited: () => boolean): Process {
	return {
		pid,
		children: () => children,
		killTree: terminate,
		waitForExit: async () => exited(),
	} as unknown as Process;
}

it("stops retained descendants after a clean exit without escalating the leader", async () => {
	let childAlive = true;
	let grandchildAlive = true;
	const grandchild = handle(
		3,
		[],
		() => {
			grandchildAlive = false;
		},
		() => !grandchildAlive,
	);
	const child = handle(
		2,
		[grandchild],
		() => {
			childAlive = false;
		},
		() => !childAlive,
	);
	const leader = handle(
		1,
		[child],
		() => {
			throw new Error("leader already exited");
		},
		() => true,
	);
	expect(await gracefulKernel(leader).shutdown()).toEqual({ confirmed: true });
	expect(childAlive || grandchildAlive).toBe(false);
});

it("withholds confirmation while a descendant survives termination", async () => {
	const child = handle(
		2,
		[],
		() => {},
		() => false,
	);
	const leader = handle(
		1,
		[child],
		() => {},
		() => true,
	);
	expect(await gracefulKernel(leader).shutdown()).toEqual({ confirmed: false });
});

it("cleans up the detached group on leader exit", async () => {
	let alive = true;
	const kernel = gracefulKernel(undefined, () => {
		alive = false;
	});
	expect(await kernel.shutdown()).toEqual({ confirmed: true });
	expect(alive).toBe(false);
});

it("accepts an empty group but reports a denied group signal", async () => {
	for (const code of ["ESRCH", "EPERM"]) {
		const kernel = gracefulKernel(undefined, () => {
			throw Object.assign(new Error(code), { code });
		});
		expect((await kernel.shutdown()).confirmed).toBe(code === "ESRCH");
	}
});
