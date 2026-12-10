import { expect, test } from "bun:test";
import { getBundledModel } from "@veyyon/catalog/models";

test("the bundled catalog labels Neon as a simulator, not a live model", () => {
	expect(getBundledModel("omp-sim", "gemini-4-neon")).toMatchObject({
		provider: "omp-sim",
		name: "Neon (Offline Simulator)",
	});
});
