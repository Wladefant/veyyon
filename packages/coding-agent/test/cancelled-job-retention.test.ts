import { describe, expect, it } from "bun:test";
import { AsyncJobManager } from "../src/async/job-manager";

describe("async job retention with zero retention time", () => {
	for (const action of ["cancel", "cancelAll"] as const) {
		it(`${action} keeps the job visible until execution settles`, async () => {
			const manager = new AsyncJobManager({ retentionMs: 0, onJobComplete: () => {} });
			const runner = Promise.withResolvers<string>();
			const id = manager.register("bash", "cleanup", () => runner.promise);
			const job = manager.getJob(id);
			expect(job?.status).toBe("running");

			if (action === "cancel") expect(manager.cancel(id)).toBe(true);
			else manager.cancelAll();

			expect(job?.abortController.signal.aborted).toBe(true);
			expect(manager.getJob(id)?.status).toBe("cancelled");
			if (action === "cancel") runner.resolve("cleanup complete");
			else runner.reject(new Error("aborted"));
			await manager.waitForAll();

			expect(job?.status).toBe("cancelled");
			expect(manager.getJob(id)).toBeUndefined();
		});
	}

	for (const status of ["completed", "failed"] as const) {
		it(`evicts a ${status} job after delivery`, async () => {
			const manager = new AsyncJobManager({ retentionMs: 0, onJobComplete: () => {} });
			const id = manager.register("bash", "ordinary job", async () => {
				if (status === "failed") throw new Error("failed");
				return "done";
			});
			const job = manager.getJob(id);
			await manager.waitForAll();
			await manager.drainDeliveries();

			expect(job?.status).toBe(status);
			expect(manager.getJob(id)).toBeUndefined();
		});
	}
});
