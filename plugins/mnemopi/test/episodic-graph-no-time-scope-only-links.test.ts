import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EpisodicGraph } from "@veyyon/mnemopi/core/episodic-graph";

describe("episodic graph temporal context", () => {
	let graph: EpisodicGraph;

	beforeEach(() => {
		graph = new EpisodicGraph();
	});

	afterEach(() => {
		graph.close();
	});

	it("leaves unrelated memories unlinked even when their time scopes match", () => {
		const first = graph.ingestMemory("Alice baked sourdough yesterday.", "bread");
		const second = graph.ingestMemory("Bob repaired bicycles today.", "bikes");

		expect(first.gist.timeScope).toBe("point_in_time");
		expect(second.gist.timeScope).toBe("point_in_time");
		expect(second.edges.filter(edge => edge.target === first.memoryId)).toEqual([]);
	});

	it("reinforces weak lexical overlap when the time scopes match", () => {
		graph.ingestMemory("Alice baked sourdough yesterday.", "bread");
		const second = graph.ingestMemory("Bob sliced sourdough today.", "lunch");

		const links = second.edges.filter(edge => edge.target === "bread");
		expect(links.map(edge => edge.edgeType)).toEqual(["ctx"]);
	});
});
