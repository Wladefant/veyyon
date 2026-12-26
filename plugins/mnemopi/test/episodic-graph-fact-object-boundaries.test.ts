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
		["Alice uses Bun and Windows services.", "Bun and Windows services"],
		["Alice uses Docker and Kubernetes clusters.", "Docker and Kubernetes clusters"],
		["Alice uses Git and GitHub actions.", "Git and GitHub actions"],
		["Alice uses Bun and React hooks.", "Bun and React hooks"],
		["Alice uses Rust and Cargo workspaces.", "Rust and Cargo workspaces"],
		["Alice is a developer and that helps.", "developer"],
		["Alice uses Bun and IS happy.", "Bun"],
		["Alice uses Bun and Bob supports Rust.", "Bun"],
	])("keeps the object in %s", (text, object) => {
		expect(graph.extractFacts(text, "memory").map(fact => fact.object)).toEqual([object]);
	});

	it.each(["the team", "a team", "an engineer"])("extracts a second fact with subject %s", subject => {
		const facts = graph.extractFacts(`The project uses Bun and ${subject} uses Rust.`, "memory");
		expect(facts.map(fact => [fact.subject, fact.object])).toEqual([
			["The project", "Bun"],
			[subject, "Rust"],
		]);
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
