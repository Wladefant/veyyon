import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EpisodicGraph } from "@veyyon/mnemopi/core/episodic-graph";

describe("episodic graph fact object boundaries", () => {
	let graph: EpisodicGraph;

	beforeEach(() => {
		graph = new EpisodicGraph();
	});

	afterEach(() => {
		graph.close();
	});

	it.each([
		["Alice is a senior staff engineer.", "senior staff engineer"],
		["Acme has 42 active nodes because demand grew.", "42 active nodes"],
		["Diana works at OpenAI Research Labs.", "OpenAI Research Labs"],
		["Alice uses this cluster's primary router.", "this cluster's primary router"],
		["Alice uses that router that handles traffic.", "that router"],
		["Alice uses analytics tools.", "analytics tools"],
		["Alice uses Bun and TypeScript.", "Bun and TypeScript"],
	])("keeps the object in %s", (text, object) => {
		expect(graph.extractFacts(text, "memory").map(fact => fact.object)).toEqual([object]);
	});

	it.each([", and", " and", " but", " while", " when", " since", " where", " which", ":", ";", "!", "?"])(
		"separates facts at %s",
		separator => {
			const facts = graph.extractFacts(`Bob uses Bun${separator} Carol uses Rust.`, "memory");
			expect(facts.map(({ subject, object }) => [subject, object])).toEqual([
				["Bob", "Bun"],
				["Carol", "Rust"],
			]);
		},
	);

	it("reads only the first 4096 characters", () => {
		const text = `${"Alice uses Bun.".padStart(4096)} Bob uses Rust.`;
		expect(graph.extractFacts(text, "memory").map(fact => fact.object)).toEqual(["Bun"]);
	});

	it("keeps at most five facts per memory", () => {
		expect(graph.extractFacts("Alice uses Bun. ".repeat(6), "memory")).toHaveLength(5);
	});
});
