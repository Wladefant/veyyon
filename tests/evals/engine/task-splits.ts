import type { TaskDescriptor } from "./contracts";

export const TASK_SPLIT_SIZES = {
	feedback: 20,
	score: 20,
	final: 60,
} as const;

export const DECLARED_SKILL_COHORT_SIZES = {
	80: { feedback: 16, score: 16, final: 48 },
	100: TASK_SPLIT_SIZES,
} as const;

export type DeclaredSkillCohortSize = keyof typeof DECLARED_SKILL_COHORT_SIZES;

export interface TaskSplits {
	readonly feedback: readonly TaskDescriptor[];
	readonly score: readonly TaskDescriptor[];
	readonly final: readonly TaskDescriptor[];
}

export type TaskSplitPartition = keyof TaskSplits;

interface SplitSizes {
	readonly feedback: number;
	readonly score: number;
	readonly final: number;
}

interface IncidentFamilyGroup {
	readonly key: string;
	readonly tasks: readonly TaskDescriptor[];
}

/**
 * Create fixed-size learning, scoring, and final sets. An 80-task split is
 * available only when callers pass the explicitly declared manifest size.
 * Tasks declaring `metadata.incidentFamily` are partitioned as whole families
 * so related incidents never leak across feedback, score, and final splits.
 */
export function splitTasks(tasks: readonly TaskDescriptor[], seed: string, declaredCohortSize?: number): TaskSplits {
	const sizes =
		declaredCohortSize === undefined
			? TASK_SPLIT_SIZES
			: DECLARED_SKILL_COHORT_SIZES[declaredCohortSize as DeclaredSkillCohortSize];
	const expectedCount = declaredCohortSize ?? 100;
	if (!sizes || tasks.length !== expectedCount) {
		throw new Error(
			declaredCohortSize === undefined
				? `Expected exactly 100 tasks for a 20/20/60 split; received ${tasks.length}.`
				: `Expected a declared 80-task cohort for a 16/16/48 split; received ${tasks.length}.`,
		);
	}
	if (!seed) throw new Error("A non-empty split seed is required.");

	const byId = new Map<string, TaskDescriptor>();
	let hasDeclaredFamily = false;
	for (const task of tasks) {
		if (!task.id) throw new Error("Task ids must be non-empty.");
		if (byId.has(task.id)) throw new Error(`Duplicate task id in split input: ${task.id}`);
		if (readIncidentFamily(task) !== undefined) hasDeclaredFamily = true;
		byId.set(task.id, task);
	}

	if (!hasDeclaredFamily) {
		const ordered = orderTasksBySeed([...byId.values()], seed);
		return {
			feedback: ordered.slice(0, sizes.feedback),
			score: ordered.slice(sizes.feedback, sizes.feedback + sizes.score),
			final: ordered.slice(sizes.feedback + sizes.score),
		};
	}

	const splits = partitionIncidentFamilies([...byId.values()], seed, sizes);
	assertIncidentFamilyIsolation(splits);
	return splits;
}

/**
 * Reject any split where tasks sharing a declared `metadata.incidentFamily`
 * appear in more than one partition (`feedback`, `score`, `final`).
 */
export function assertIncidentFamilyIsolation(splits: TaskSplits): void {
	const partitions: readonly (readonly [TaskSplitPartition, readonly TaskDescriptor[]])[] = [
		["feedback", splits.feedback],
		["score", splits.score],
		["final", splits.final],
	];
	const ownerByFamily = new Map<string, { readonly partition: TaskSplitPartition; readonly taskId: string }>();
	for (const [partition, partitionTasks] of partitions) {
		for (const task of partitionTasks) {
			const family = readIncidentFamily(task);
			if (family === undefined) continue;
			const existing = ownerByFamily.get(family);
			if (existing && existing.partition !== partition) {
				throw new Error(
					`Incident family "${family}" leaks across split partitions: ${existing.partition} (${existing.taskId}) and ${partition} (${task.id}).`,
				);
			}
			if (!existing) {
				ownerByFamily.set(family, { partition, taskId: task.id });
			}
		}
	}
}

function readIncidentFamily(task: TaskDescriptor): string | undefined {
	if (!Object.hasOwn(task.metadata, "incidentFamily")) return undefined;
	const value = task.metadata.incidentFamily;
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
		throw new Error(`Task ${task.id} has an invalid incidentFamily; expected a non-empty trimmed string.`);
	}
	return value;
}

function orderTasksBySeed(tasks: readonly TaskDescriptor[], seed: string): TaskDescriptor[] {
	return [...tasks].sort((left, right) => {
		const leftHash = hash(`${seed}\0${left.id}`);
		const rightHash = hash(`${seed}\0${right.id}`);
		return compareCodeUnits(leftHash, rightHash) || compareCodeUnits(left.id, right.id);
	});
}

function partitionIncidentFamilies(tasks: readonly TaskDescriptor[], seed: string, sizes: SplitSizes): TaskSplits {
	const grouped = new Map<string, TaskDescriptor[]>();
	for (const task of tasks) {
		const family = readIncidentFamily(task);
		const key = family === undefined ? `task\0${task.id}` : `family\0${family}`;
		const members = grouped.get(key);
		if (members) {
			members.push(task);
		} else {
			grouped.set(key, [task]);
		}
	}

	const groups: IncidentFamilyGroup[] = [...grouped.entries()]
		.map(([key, members]) => ({
			key,
			tasks: orderTasksBySeed(members, seed),
		}))
		.sort((left, right) => {
			const leftHash = hash(`${seed}\0${left.key}`);
			const rightHash = hash(`${seed}\0${right.key}`);
			return compareCodeUnits(leftHash, rightHash) || compareCodeUnits(left.key, right.key);
		});

	const groupCount = groups.length;
	const strideScore = sizes.score + 1;
	const strideGroup = (sizes.feedback + 1) * strideScore;
	const reachable = new Uint8Array((groupCount + 1) * strideGroup);
	reachable[groupCount * strideGroup] = 1;

	for (let index = groupCount - 1; index >= 0; index -= 1) {
		const weight = groups[index]!.tasks.length;
		const rowOffset = index * strideGroup;
		const nextOffset = (index + 1) * strideGroup;
		for (let remFeedback = 0; remFeedback <= sizes.feedback; remFeedback += 1) {
			const feedbackOffset = remFeedback * strideScore;
			const nextFeedbackOffset = (remFeedback - weight) * strideScore;
			for (let remScore = 0; remScore <= sizes.score; remScore += 1) {
				if (
					reachable[nextOffset + feedbackOffset + remScore] === 1 ||
					(remFeedback >= weight && reachable[nextOffset + nextFeedbackOffset + remScore] === 1) ||
					(remScore >= weight && reachable[nextOffset + feedbackOffset + (remScore - weight)] === 1)
				) {
					reachable[rowOffset + feedbackOffset + remScore] = 1;
				}
			}
		}
	}

	if (reachable[sizes.feedback * strideScore + sizes.score] !== 1) {
		throw new Error(
			`Cannot partition ${groupCount} incident families into exact ${sizes.feedback}/${sizes.score}/${sizes.final} splits without splitting a family across partitions.`,
		);
	}

	const feedback: TaskDescriptor[] = [];
	const score: TaskDescriptor[] = [];
	const final: TaskDescriptor[] = [];
	let remFeedback = sizes.feedback;
	let remScore = sizes.score;

	for (let index = 0; index < groupCount; index += 1) {
		const group = groups[index]!;
		const weight = group.tasks.length;
		const nextOffset = (index + 1) * strideGroup;
		if (remFeedback >= weight && reachable[nextOffset + (remFeedback - weight) * strideScore + remScore] === 1) {
			feedback.push(...group.tasks);
			remFeedback -= weight;
		} else if (remScore >= weight && reachable[nextOffset + remFeedback * strideScore + (remScore - weight)] === 1) {
			score.push(...group.tasks);
			remScore -= weight;
		} else {
			final.push(...group.tasks);
		}
	}

	return { feedback, score, final };
}

export function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function hash(value: string): string {
	let result = 2166136261;
	for (let index = 0; index < value.length; index += 1) {
		result ^= value.charCodeAt(index);
		result = Math.imul(result, 16777619);
	}
	return (result >>> 0).toString(16).padStart(8, "0");
}
