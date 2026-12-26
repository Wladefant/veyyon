import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { removeSyncWithRetries, removeWithRetries } from "../src/temp";

for (const remove of [removeWithRetries, removeSyncWithRetries]) {
	describe(remove.name, () => {
		for (const [platform, code] of [
			["win32", "EBUSY"],
			["win32", "ENOENT"],
			["win32", "EINVAL"],
			["linux", "EBUSY"],
		] as const) {
			it(`${platform} ${code} collects only before the first eligible retry`, async () => {
				const originalPlatform = process.platform;
				const originalGc = Bun.gc;
				const calls: (boolean | undefined)[] = [];
				const error = Object.assign(new Error(code), { code });
				let attempts = 0;
				function attemptRemove() {
					if (++attempts <= 2) throw error;
				}

				const stub =
					remove === removeWithRetries
						? spyOn(fsPromises, "rm").mockImplementation(async () => attemptRemove())
						: spyOn(fs, "rmSync").mockImplementation(attemptRemove);
				try {
					Object.defineProperty(process, "platform", { value: platform });
					Bun.gc = force => {
						calls.push(force);
						expect(attempts).toBe(1);
					};
					const run = async () => remove("unused-temp-retry-target");
					if (platform === "win32" && code === "EBUSY") {
						await run();
						expect(attempts).toBe(3);
						expect(calls).toEqual([true]);
					} else {
						await expect(run()).rejects.toBe(error);
						expect(attempts).toBe(1);
						expect(calls).toEqual([]);
					}
				} finally {
					Bun.gc = originalGc;
					Object.defineProperty(process, "platform", { value: originalPlatform });
					stub.mockRestore();
				}
			});
		}
	});
}
