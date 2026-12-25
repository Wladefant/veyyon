import { describe, expect, test } from "bun:test";
import type { TaskDescriptor } from "../../engine/contracts";
import { assertIncidentFamilyIsolation, splitTasks, type TaskSplits } from "../../engine/task-splits";

function makeTask(id: string, metadata: Readonly<Record<string, unknown>> = {}): TaskDescriptor {
	return {
		id,
		path: null,
		timeBudgetSec: 1,
		instructionPath: null,
		metadata,
	};
}

function makeFamilyCorpus(familySizes: readonly number[], prefix = "family"): TaskDescriptor[] {
	const result: TaskDescriptor[] = [];
	let taskIndex = 0;
	for (let familyIndex = 0; familyIndex < familySizes.length; familyIndex += 1) {
		const count = familySizes[familyIndex]!;
		const familyName = `${prefix}-${familyIndex}`;
		for (let member = 0; member < count; member += 1) {
			result.push(makeTask(`task-${taskIndex}`, { incidentFamily: familyName }));
			taskIndex += 1;
		}
	}
	return result;
}

function familiesIn(tasks: readonly TaskDescriptor[]): Set<string> {
	const families = new Set<string>();
	for (const task of tasks) {
		if (typeof task.metadata.incidentFamily === "string") {
			families.add(task.metadata.incidentFamily);
		}
	}
	return families;
}

describe("incident-family split isolation", () => {
	test("keeps every incident family wholly inside one 20/20/60 partition and stays input-order invariant", () => {
		// 12 + 8 + 7 + 6 + 5 + 4 + 3 + 2 + 53 singletons = 100 tasks
		const corpus = makeFamilyCorpus([12, 8, 7, 6, 5, 4, 3, 2, ...Array<number>(53).fill(1)]);
		const first = splitTasks(corpus, "corpus-695-v1");
		const reversed = splitTasks([...corpus].reverse(), "corpus-695-v1");
		const alternateSeed = splitTasks(corpus, "corpus-695-v2");

		expect([first.feedback.length, first.score.length, first.final.length]).toEqual([20, 20, 60]);
		expect(new Set([...first.feedback, ...first.score, ...first.final].map(task => task.id)).size).toBe(100);
		expect(first.feedback.map(task => task.id)).toEqual(reversed.feedback.map(task => task.id));
		expect(first.score.map(task => task.id)).toEqual(reversed.score.map(task => task.id));
		expect(first.final.map(task => task.id)).toEqual(reversed.final.map(task => task.id));

		const feedbackFamilies = familiesIn(first.feedback);
		const scoreFamilies = familiesIn(first.score);
		const finalFamilies = familiesIn(first.final);
		for (const family of feedbackFamilies) {
			expect(scoreFamilies.has(family)).toBe(false);
			expect(finalFamilies.has(family)).toBe(false);
		}
		for (const family of scoreFamilies) {
			expect(finalFamilies.has(family)).toBe(false);
		}
		expect(feedbackFamilies.size + scoreFamilies.size + finalFamilies.size).toBe(61);
		assertIncidentFamilyIsolation(first);
		assertIncidentFamilyIsolation(alternateSeed);
		expect(first.feedback.map(task => task.id)).not.toEqual(alternateSeed.feedback.map(task => task.id));
	});

	test("finds exact whole-family 20/20/60 partitions when greedy prefix cuts would cross a family boundary", () => {
		// 5 families of size 8 (40) + 10 families of size 6 (60) = 100 tasks.
		// Exact partition requires 8 + 6 + 6 = 20 in feedback, 8 + 6 + 6 = 20 in score, and 60 in final.
		const corpus = makeFamilyCorpus([...Array<number>(5).fill(8), ...Array<number>(10).fill(6)]);
		for (let seedIndex = 0; seedIndex < 10; seedIndex += 1) {
			const seed = `exact-pack-seed-${seedIndex}`;
			const split = splitTasks(corpus, seed);
			const reversed = splitTasks([...corpus].reverse(), seed);
			expect([split.feedback.length, split.score.length, split.final.length]).toEqual([20, 20, 60]);
			expect(split.feedback.map(task => task.id)).toEqual(reversed.feedback.map(task => task.id));
			expect(split.score.map(task => task.id)).toEqual(reversed.score.map(task => task.id));
			expect(split.final.map(task => task.id)).toEqual(reversed.final.map(task => task.id));
			assertIncidentFamilyIsolation(split);
		}
	});

	test("routes a family larger than feedback/score (33 cases) wholly into final without splitting", () => {
		const corpus: TaskDescriptor[] = [
			...Array.from({ length: 33 }, (_, index) =>
				makeTask(`read-selector-${index}`, { incidentFamily: "read-selector-resolution" }),
			),
			...Array.from({ length: 7 }, (_, index) =>
				makeTask(`stale-anchor-${index}`, { incidentFamily: "edit-stale-anchor-refresh" }),
			),
			...Array.from({ length: 60 }, (_, index) =>
				makeTask(`control-${index}`, { incidentFamily: `independent-control-${index}` }),
			),
		];
		const split = splitTasks(corpus, "tool-failure-corpus-v1");
		expect([split.feedback.length, split.score.length, split.final.length]).toEqual([20, 20, 60]);
		const inFinal = split.final.filter(task => task.metadata.incidentFamily === "read-selector-resolution");
		expect(inFinal).toHaveLength(33);
		expect(familiesIn(split.feedback).has("read-selector-resolution")).toBe(false);
		expect(familiesIn(split.score).has("read-selector-resolution")).toBe(false);
		assertIncidentFamilyIsolation(split);
	});

	test("isolates declared families in mixed corpora without colliding with unlabeled task ids", () => {
		const corpus: TaskDescriptor[] = [
			...Array.from({ length: 10 }, (_, index) => makeTask(`shared-${index}`, { incidentFamily: "unlabeled-0" })),
			...Array.from({ length: 90 }, (_, index) => makeTask(`unlabeled-${index}`)),
		];
		const split = splitTasks(corpus, "mixed-corpus-seed");
		expect([split.feedback.length, split.score.length, split.final.length]).toEqual([20, 20, 60]);
		assertIncidentFamilyIsolation(split);
		const sharedPartitions = (["feedback", "score", "final"] as const).filter(partition =>
			split[partition].some(task => task.metadata.incidentFamily === "unlabeled-0"),
		);
		expect(sharedPartitions).toHaveLength(1);
		const sharedTasks = split[sharedPartitions[0]!].filter(task => task.metadata.incidentFamily === "unlabeled-0");
		expect(sharedTasks).toHaveLength(10);
	});

	test("isolates incident families for a declared 80-task (16/16/48) cohort and rejects unsatisfiable 80-task families", () => {
		const satisfiable = makeFamilyCorpus(Array<number>(10).fill(8));
		const split = splitTasks(satisfiable, "cohort-80-families", 80);
		expect([split.feedback.length, split.score.length, split.final.length]).toEqual([16, 16, 48]);
		assertIncidentFamilyIsolation(split);

		const unsatisfiable = makeFamilyCorpus([49, ...Array<number>(31).fill(1)]);
		expect(() => splitTasks(unsatisfiable, "cohort-80-oversized", 80)).toThrow(
			/Cannot partition .*16\/16\/48.*without splitting a family/,
		);
	});

	test("refuses corpora whose incident-family sizes cannot satisfy exact 20/20/60 counts without leakage", () => {
		const oversizedSingle = makeFamilyCorpus([61, ...Array<number>(39).fill(1)]);
		expect(() => splitTasks(oversizedSingle, "seed-oversized")).toThrow(
			/Cannot partition .*20\/20\/60.*without splitting a family/,
		);

		const fourQuarters = makeFamilyCorpus([25, 25, 25, 25]);
		expect(() => splitTasks(fourQuarters, "seed-quarters")).toThrow(
			/Cannot partition .*20\/20\/60.*without splitting a family/,
		);

		const twoLargeFamilies = makeFamilyCorpus([33, 33, ...Array<number>(34).fill(1)]);
		expect(() => splitTasks(twoLargeFamilies, "seed-two-large")).toThrow(
			/Cannot partition .*20\/20\/60.*without splitting a family/,
		);
	});

	test("rejects malformed metadata.incidentFamily values", () => {
		for (const invalidValue of ["", "   ", " untrimmed ", null, 42, ["family-a"]]) {
			const corpus = [
				makeTask("task-0", { incidentFamily: invalidValue }),
				...Array.from({ length: 99 }, (_, index) => makeTask(`task-${index + 1}`)),
			];
			expect(() => splitTasks(corpus, "invalid-family-seed")).toThrow(/invalid incidentFamily/);
			expect(() =>
				assertIncidentFamilyIsolation({
					feedback: [makeTask("task-0", { incidentFamily: invalidValue })],
					score: [],
					final: [],
				}),
			).toThrow(/invalid incidentFamily/);
		}
	});

	test("assertIncidentFamilyIsolation rejects cross-partition family leakage across every partition pair", () => {
		const leakedFeedbackScore: TaskSplits = {
			feedback: [makeTask("a", { incidentFamily: "fam-leak" })],
			score: [makeTask("b", { incidentFamily: "fam-leak" })],
			final: [makeTask("c", { incidentFamily: "fam-other" })],
		};
		expect(() => assertIncidentFamilyIsolation(leakedFeedbackScore)).toThrow(
			/Incident family "fam-leak" leaks across split partitions: feedback \(a\) and score \(b\)/,
		);

		const leakedFeedbackFinal: TaskSplits = {
			feedback: [makeTask("a", { incidentFamily: "fam-leak" })],
			score: [makeTask("b", { incidentFamily: "fam-other" })],
			final: [makeTask("c", { incidentFamily: "fam-leak" })],
		};
		expect(() => assertIncidentFamilyIsolation(leakedFeedbackFinal)).toThrow(
			/Incident family "fam-leak" leaks across split partitions: feedback \(a\) and final \(c\)/,
		);

		const leakedScoreFinal: TaskSplits = {
			feedback: [makeTask("a", { incidentFamily: "fam-other" })],
			score: [makeTask("b", { incidentFamily: "fam-leak" })],
			final: [makeTask("c", { incidentFamily: "fam-leak" })],
		};
		expect(() => assertIncidentFamilyIsolation(leakedScoreFinal)).toThrow(
			/Incident family "fam-leak" leaks across split partitions: score \(b\) and final \(c\)/,
		);
	});
});
