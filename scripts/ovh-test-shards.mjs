import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_SHARDS = 255;
export const DEFAULT_TARGET_MS = 480000;
export const DEFAULT_PER_FILE_CAP_MS = 120000;
export const ISOLATED_MIN_FILE_MS = 1500;

function validPath(file) {
	return (
		typeof file === "string" &&
		file.length > 0 &&
		!file.includes("\\") &&
		!file.startsWith("/") &&
		!/^[A-Za-z]:/.test(file) &&
		file.split("/").every(part => part !== "" && part !== "." && part !== "..") &&
		!/[\0\r\n]/.test(file)
	);
}

function validateFileList(files) {
	if (!Array.isArray(files)) throw new TypeError("files must be an array");
	const seen = new Set();
	for (const file of files) {
		if (!validPath(file)) throw new TypeError(`invalid selected path: ${String(file)}`);
		if (seen.has(file)) throw new Error(`duplicate selected path: ${file}`);
		seen.add(file);
	}
	return seen;
}

function validateDurationsMap(durations) {
	if (!durations || typeof durations !== "object" || Array.isArray(durations)) {
		throw new TypeError("durations must be a map");
	}
}

function readEntryDuration(file, durations, unknownDurationMs) {
	const duration = Object.hasOwn(durations, file) ? durations[file] : unknownDurationMs;
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
		throw new TypeError(`invalid duration for ${file}`);
	}
	return duration;
}

/** Budget isolated bwrap+Bun overhead on top of legacy non-isolated timings. */
export function scaleIsolatedDurationMs(rawMs) {
	if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0) {
		throw new TypeError(`invalid raw duration: ${String(rawMs)}`);
	}
	return Math.max(ISOLATED_MIN_FILE_MS, rawMs * 2);
}

/**
 * Resolve per-file isolated execution budgets from a duration manifest.
 * Files present in `manifest.isolated_durations` use their measured isolated
 * timings directly without double-scaling; legacy `manifest.durations` entries
 * keep the isolated-invocation budget multiplier.
 */
export function resolveFileDurations(files, manifest) {
	validateFileList(files);
	if (!manifest || !manifest.metadata || !manifest.durations || typeof manifest.durations !== "object" || Array.isArray(manifest.durations)) {
		throw new Error("duration manifest is malformed");
	}
	if (
		manifest.isolated_durations !== undefined &&
		(!manifest.isolated_durations || typeof manifest.isolated_durations !== "object" || Array.isArray(manifest.isolated_durations))
	) {
		throw new Error("duration manifest has malformed isolated_durations");
	}
	let unknownDurationMs;
	if (manifest.metadata.default_unknown_isolated_ms !== undefined) {
		const rawIsolatedUnknown = manifest.metadata.default_unknown_isolated_ms;
		if (typeof rawIsolatedUnknown !== "number" || !Number.isFinite(rawIsolatedUnknown) || rawIsolatedUnknown < 0) {
			throw new Error("duration manifest has invalid isolated unknown fallback");
		}
		unknownDurationMs = rawIsolatedUnknown;
	} else {
		const unknownDuration = manifest.metadata.default_unknown_duration_ms;
		if (typeof unknownDuration !== "number" || !Number.isFinite(unknownDuration) || unknownDuration < 0) {
			throw new Error("duration manifest has invalid unknown fallback");
		}
		unknownDurationMs = scaleIsolatedDurationMs(unknownDuration);
	}
	const isolatedMap = manifest.isolated_durations ?? null;
	const durations = {};
	const measuredFiles = [];
	const isolatedFiles = [];
	const legacyScaledFiles = [];
	const unmeasuredFiles = [];
	for (const file of files) {
		if (isolatedMap && Object.hasOwn(isolatedMap, file)) {
			const isolatedDuration = isolatedMap[file];
			if (typeof isolatedDuration !== "number" || !Number.isFinite(isolatedDuration) || isolatedDuration < 0) {
				throw new TypeError(`invalid isolated duration for ${file}`);
			}
			durations[file] = isolatedDuration;
			measuredFiles.push(file);
			isolatedFiles.push(file);
		} else if (Object.hasOwn(manifest.durations, file)) {
			const rawDuration = manifest.durations[file];
			if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration) || rawDuration < 0) {
				throw new TypeError(`invalid duration for ${file}`);
			}
			durations[file] = scaleIsolatedDurationMs(rawDuration);
			measuredFiles.push(file);
			legacyScaledFiles.push(file);
		} else {
			durations[file] = unknownDurationMs;
			unmeasuredFiles.push(file);
		}
	}
	measuredFiles.sort((a, b) => a.localeCompare(b, "en"));
	isolatedFiles.sort((a, b) => a.localeCompare(b, "en"));
	legacyScaledFiles.sort((a, b) => a.localeCompare(b, "en"));
	unmeasuredFiles.sort((a, b) => a.localeCompare(b, "en"));
	return { durations, unknownDurationMs, measuredFiles, isolatedFiles, legacyScaledFiles, unmeasuredFiles };
}

/** Pure deterministic LPT planner. Input paths and durations are repository-relative. */
export function planShards(files, durations, targetMs = DEFAULT_TARGET_MS, unknownDurationMs = 449) {
	validateDurationsMap(durations);
	if (typeof targetMs !== "number" || !Number.isFinite(targetMs) || targetMs <= 0) {
		throw new RangeError("targetMs must be a positive finite number");
	}
	if (typeof unknownDurationMs !== "number" || !Number.isFinite(unknownDurationMs) || unknownDurationMs < 0) {
		throw new RangeError("unknownDurationMs must be a non-negative finite number");
	}
	const seen = validateFileList(files);
	const entries = files.map(file => ({ file, duration: readEntryDuration(file, durations, unknownDurationMs) }));
	const totalDurationMs = entries.reduce((sum, entry) => sum + entry.duration, 0);
	if (!Number.isFinite(totalDurationMs)) throw new RangeError("total duration must be finite");

	// A single file at or above targetMs cannot be split across shards; give each
	// such file one dedicated shard and size the remaining shards from the rest so
	// oversized files never inflate the shard count or create empty runner jobs.
	let shardCount = 1;
	if (entries.length > 0) {
		let oversizedCount = 0;
		let regularDurationMs = 0;
		let regularCount = 0;
		for (const entry of entries) {
			if (entry.duration >= targetMs) {
				oversizedCount += 1;
			} else {
				regularDurationMs += entry.duration;
				regularCount += 1;
			}
		}
		const regularShards = regularCount === 0 ? 0 : Math.max(1, Math.ceil(regularDurationMs / targetMs));
		shardCount = oversizedCount + regularShards;
	}
	if (shardCount > MAX_SHARDS) {
		throw new RangeError(`required shard count ${shardCount} exceeds limit ${MAX_SHARDS}`);
	}
	const shards = Array.from({ length: shardCount }, (_, index) => ({ index, durationMs: 0, files: [] }));
	entries.sort((a, b) => b.duration - a.duration || a.file.localeCompare(b.file, "en"));
	for (const entry of entries) {
		let least = 0;
		for (let index = 1; index < shards.length; index++) {
			if (shards[index].durationMs < shards[least].durationMs) least = index;
		}
		shards[least].files.push(entry.file);
		shards[least].durationMs += entry.duration;
	}
	for (const shard of shards) shard.files.sort((a, b) => a.localeCompare(b, "en"));
	const assigned = shards.flatMap(shard => shard.files);
	if (assigned.length !== files.length || new Set(assigned).size !== seen.size || assigned.some(file => !seen.has(file))) {
		throw new Error("internal planner error: selected files were not assigned exactly once");
	}
	if (files.length > 0 && shards.some(shard => shard.files.length === 0)) {
		throw new Error("internal planner error: produced an empty shard for non-empty selection");
	}
	return { targetDurationMs: targetMs, shardCount, shards };
}

/**
 * Deterministic contiguous lexicographic (package-grouped) baseline for comparing
 * duration-balanced LPT shards against naive package-order sharding at the same shard count.
 */
export function planContiguousBaseline(files, durations, shardCount, unknownDurationMs = 449) {
	validateDurationsMap(durations);
	if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > MAX_SHARDS) {
		throw new RangeError(`shardCount must be an integer between 1 and ${MAX_SHARDS}`);
	}
	if (typeof unknownDurationMs !== "number" || !Number.isFinite(unknownDurationMs) || unknownDurationMs < 0) {
		throw new RangeError("unknownDurationMs must be a non-negative finite number");
	}
	const seen = validateFileList(files);
	const sorted = [...files].sort((a, b) => a.localeCompare(b, "en"));
	const baseSize = Math.floor(sorted.length / shardCount);
	const remainder = sorted.length % shardCount;
	const shards = [];
	let offset = 0;
	for (let index = 0; index < shardCount; index++) {
		const size = baseSize + (index < remainder ? 1 : 0);
		const shardFiles = sorted.slice(offset, offset + size);
		offset += size;
		let durationMs = 0;
		for (const file of shardFiles) {
			durationMs += readEntryDuration(file, durations, unknownDurationMs);
		}
		if (!Number.isFinite(durationMs)) throw new RangeError("baseline shard duration must be finite");
		shards.push({ index, durationMs, files: shardFiles });
	}
	const assigned = shards.flatMap(shard => shard.files);
	if (assigned.length !== files.length || new Set(assigned).size !== seen.size || assigned.some(file => !seen.has(file))) {
		throw new Error("internal baseline error: selected files were not assigned exactly once");
	}
	return { shardCount, shards };
}

function roundRatio(value) {
	return Math.round(value * 10000) / 10000;
}

function roundMean(value) {
	return Math.round(value * 100) / 100;
}

/**
 * Summarize shard balance, exact-once coverage, baseline comparison, and single-file
 * cap violations for an LPT shard plan.
 */
export function analyzeShardBalance(plan, durations, options = {}) {
	validateDurationsMap(durations);
	if (!plan || typeof plan !== "object" || !Array.isArray(plan.shards) || plan.shards.length === 0) {
		throw new TypeError("plan must contain a non-empty shards array");
	}
	if (typeof plan.targetDurationMs !== "number" || !Number.isFinite(plan.targetDurationMs) || plan.targetDurationMs <= 0) {
		throw new RangeError("plan.targetDurationMs must be a positive finite number");
	}
	if (plan.shardCount !== plan.shards.length) {
		throw new RangeError("plan.shardCount must match plan.shards.length");
	}
	const perFileCapMs = options.perFileCapMs ?? DEFAULT_PER_FILE_CAP_MS;
	const unknownDurationMs = options.unknownDurationMs ?? 449;
	if (typeof perFileCapMs !== "number" || !Number.isFinite(perFileCapMs) || perFileCapMs <= 0) {
		throw new RangeError("perFileCapMs must be a positive finite number");
	}
	if (typeof unknownDurationMs !== "number" || !Number.isFinite(unknownDurationMs) || unknownDurationMs < 0) {
		throw new RangeError("unknownDurationMs must be a non-negative finite number");
	}
	const assignedFiles = [];
	const seen = new Set();
	for (const shard of plan.shards) {
		for (const file of shard.files) {
			if (!validPath(file)) throw new TypeError(`invalid shard file path: ${String(file)}`);
			if (seen.has(file)) throw new Error(`duplicate file across shards: ${file}`);
			seen.add(file);
			assignedFiles.push(file);
		}
	}
	const measuredSet = options.measuredFiles ? new Set(options.measuredFiles) : null;
	let measuredFileCount = 0;
	const filesExceedingTarget = [];
	const filesExceedingPerFileCap = [];
	for (const file of assignedFiles) {
		const durationMs = readEntryDuration(file, durations, unknownDurationMs);
		const isMeasured = measuredSet ? measuredSet.has(file) : Object.hasOwn(durations, file);
		if (isMeasured) measuredFileCount += 1;
		if (durationMs > plan.targetDurationMs) filesExceedingTarget.push({ file, durationMs });
		if (durationMs > perFileCapMs) filesExceedingPerFileCap.push({ file, durationMs });
	}
	const sortByDurationDesc = (a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file, "en");
	filesExceedingTarget.sort(sortByDurationDesc);
	filesExceedingPerFileCap.sort(sortByDurationDesc);

	const shardDurations = plan.shards.map(shard => shard.durationMs);
	const totalDurationMs = shardDurations.reduce((sum, value) => sum + value, 0);
	const slowestShardMs = Math.max(...shardDurations);
	const fastestShardMs = Math.min(...shardDurations);
	const mean = totalDurationMs / plan.shardCount;
	const imbalanceRatio = mean > 0 ? roundRatio(slowestShardMs / mean) : 1;
	const emptyShardCount = assignedFiles.length === 0 ? 0 : plan.shards.filter(shard => shard.files.length === 0).length;

	const baselinePlan = planContiguousBaseline(assignedFiles, durations, plan.shardCount, unknownDurationMs);
	const baselineDurations = baselinePlan.shards.map(shard => shard.durationMs);
	const baselineSlowestShardMs = Math.max(...baselineDurations);
	const baselineFastestShardMs = Math.min(...baselineDurations);
	const baselineImbalanceRatio = mean > 0 ? roundRatio(baselineSlowestShardMs / mean) : 1;

	return {
		shardCount: plan.shardCount,
		targetDurationMs: plan.targetDurationMs,
		perFileCapMs,
		totalFiles: assignedFiles.length,
		uniqueFiles: seen.size,
		measuredFileCount,
		unmeasuredFileCount: assignedFiles.length - measuredFileCount,
		totalDurationMs,
		slowestShardMs,
		fastestShardMs,
		meanShardMs: roundMean(mean),
		imbalanceRatio,
		emptyShardCount,
		slowestShardSavedMs: baselineSlowestShardMs - slowestShardMs,
		baseline: {
			slowestShardMs: baselineSlowestShardMs,
			fastestShardMs: baselineFastestShardMs,
			imbalanceRatio: baselineImbalanceRatio,
			shards: baselinePlan.shards.map(shard => ({
				index: shard.index,
				files: shard.files.length,
				durationMs: shard.durationMs,
			})),
		},
		filesExceedingTarget,
		filesExceedingPerFileCap,
	};
}

export function formatBalanceSummary(balance) {
	return [
		"OVH_SHARD_BALANCE",
		`shards=${balance.shardCount}`,
		`files=${balance.totalFiles}`,
		`measured=${balance.measuredFileCount}`,
		`unmeasured=${balance.unmeasuredFileCount}`,
		`slowest_ms=${balance.slowestShardMs}`,
		`fastest_ms=${balance.fastestShardMs}`,
		`baseline_slowest_ms=${balance.baseline.slowestShardMs}`,
		`saved_ms=${balance.slowestShardSavedMs}`,
		`imbalance=${balance.imbalanceRatio}`,
		`baseline_imbalance=${balance.baseline.imbalanceRatio}`,
		`oversized_target=${balance.filesExceedingTarget.length}`,
		`oversized_file_cap=${balance.filesExceedingPerFileCap.length}`,
	].join(" ");
}

export function formatStepSummaryMarkdown(plan, balance) {
	const lines = [
		"### OVH CI Shard Balance Plan",
		`- Shards: ${balance.shardCount} (target ${balance.targetDurationMs}ms, per-file cap ${balance.perFileCapMs}ms)`,
		`- Files: ${balance.totalFiles} unique (${balance.measuredFileCount} measured, ${balance.unmeasuredFileCount} fallback)`,
		`- Projected slowest shard (LPT): ${balance.slowestShardMs}ms (fastest ${balance.fastestShardMs}ms, imbalance ${balance.imbalanceRatio}x)`,
		`- Contiguous baseline slowest shard: ${balance.baseline.slowestShardMs}ms (imbalance ${balance.baseline.imbalanceRatio}x, saved ${balance.slowestShardSavedMs}ms)`,
		`- Oversized single files: ${balance.filesExceedingTarget.length} above shard target, ${balance.filesExceedingPerFileCap.length} above per-file cap`,
	];
	if (plan.shards.length > 0) {
		lines.push("", "| Shard | Files | Projected (ms) |", "|---:|---:|---:|");
		for (const shard of plan.shards) {
			lines.push(`| ${shard.index} | ${shard.files.length} | ${shard.durationMs} |`);
		}
	}
	if (balance.filesExceedingPerFileCap.length > 0) {
		lines.push("", "Files exceeding per-file cap:");
		for (const entry of balance.filesExceedingPerFileCap.slice(0, 10)) {
			lines.push(`- \`${entry.file}\`: ${entry.durationMs}ms`);
		}
	}
	return `${lines.join("\n")}\n`;
}

const OVH_FILE_END_RE =
	/(?:^|\s)OVH_FILE_END ordinal=(\d+) exit=(\d+) elapsed_ms=(\d+) pass=(\d+) skip=(\d+) fail=(\d+) ran=(\d+) timeout=([01]) file=(\S+)\s*$/;
const OVH_RECEIPT_TEST_RE =
	/^test=(\S+) pass=(\d+) fail=(\d+) ran=(\d+) exit=(\d+) elapsed_ms=(\d+)(?: timeout=([01]))?\s*$/;

/** Parse per-file isolated timings from OVH job logs (`OVH_FILE_END`) or `ovh-receipt.txt` lines. */
export function parseOvhTimingLines(text) {
	if (typeof text !== "string") throw new TypeError("timing log input must be text");
	const records = [];
	for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		const endMatch = OVH_FILE_END_RE.exec(line);
		if (endMatch) {
			const file = endMatch[9];
			if (!validPath(file)) throw new TypeError(`invalid timing path: ${file}`);
			records.push({
				file,
				elapsedMs: Number(endMatch[3]),
				exitCode: Number(endMatch[2]),
				pass: Number(endMatch[4]),
				skip: Number(endMatch[5]),
				fail: Number(endMatch[6]),
				ran: Number(endMatch[7]),
				timedOut: endMatch[8] === "1",
				source: "log",
			});
			continue;
		}
		const receiptMatch = OVH_RECEIPT_TEST_RE.exec(line);
		if (receiptMatch) {
			const file = receiptMatch[1];
			if (!validPath(file)) throw new TypeError(`invalid timing path: ${file}`);
			records.push({
				file,
				elapsedMs: Number(receiptMatch[6]),
				exitCode: Number(receiptMatch[5]),
				pass: Number(receiptMatch[2]),
				skip: 0,
				fail: Number(receiptMatch[3]),
				ran: Number(receiptMatch[4]),
				timedOut: receiptMatch[7] === "1",
				source: "receipt",
			});
		}
	}
	return records;
}

/**
 * Merge verified isolated OVH timings into a copy of a duration manifest.
 * Only completed passing runs (`exitCode === 0`, `ran > 0`, `!timedOut`) update
 * `isolated_durations`, using max duration across duplicate observations so shard
 * budgets remain conservative.
 */
export function mergeIsolatedTimings(manifest, records, options = {}) {
	if (!manifest || !manifest.metadata || !manifest.durations || typeof manifest.durations !== "object" || Array.isArray(manifest.durations)) {
		throw new Error("duration manifest is malformed");
	}
	if (!Array.isArray(records)) throw new TypeError("records must be an array");
	const perFileCapMs = options.perFileCapMs ?? DEFAULT_PER_FILE_CAP_MS;
	if (typeof perFileCapMs !== "number" || !Number.isFinite(perFileCapMs) || perFileCapMs <= 0) {
		throw new RangeError("perFileCapMs must be a positive finite number");
	}
	const isolated = {};
	if (manifest.isolated_durations !== undefined) {
		if (!manifest.isolated_durations || typeof manifest.isolated_durations !== "object" || Array.isArray(manifest.isolated_durations)) {
			throw new Error("duration manifest has malformed isolated_durations");
		}
		for (const [file, ms] of Object.entries(manifest.isolated_durations)) {
			if (!validPath(file)) throw new TypeError(`invalid isolated manifest path: ${file}`);
			if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
				throw new TypeError(`invalid isolated duration for ${file}`);
			}
			isolated[file] = ms;
		}
	}
	let acceptedRecords = 0;
	let skippedTimedOut = 0;
	let skippedFailed = 0;
	let skippedZeroCase = 0;
	const updatedFiles = new Set();
	const timedOutFiles = new Set();
	for (const record of records) {
		if (!record || typeof record !== "object") throw new TypeError("timing record must be an object");
		if (!validPath(record.file)) throw new TypeError(`invalid timing path: ${String(record.file)}`);
		if (typeof record.elapsedMs !== "number" || !Number.isFinite(record.elapsedMs) || record.elapsedMs < 0) {
			throw new TypeError(`invalid elapsedMs for ${record.file}`);
		}
		if (record.timedOut) {
			skippedTimedOut += 1;
			timedOutFiles.add(record.file);
			continue;
		}
		if (record.exitCode !== 0 || (typeof record.fail === "number" && record.fail > 0)) {
			skippedFailed += 1;
			continue;
		}
		if (typeof record.ran !== "number" || record.ran <= 0) {
			skippedZeroCase += 1;
			continue;
		}
		acceptedRecords += 1;
		isolated[record.file] = Object.hasOwn(isolated, record.file)
			? Math.max(isolated[record.file], record.elapsedMs)
			: record.elapsedMs;
		updatedFiles.add(record.file);
	}
	const prunedFiles = [];
	if (options.validFiles) {
		const validSet = new Set(options.validFiles);
		for (const file of Object.keys(isolated)) {
			if (!validSet.has(file)) {
				delete isolated[file];
				prunedFiles.push(file);
			}
		}
		prunedFiles.sort((a, b) => a.localeCompare(b, "en"));
	}
	const sortedIsolated = {};
	for (const file of Object.keys(isolated).sort((a, b) => a.localeCompare(b, "en"))) {
		sortedIsolated[file] = isolated[file];
	}
	const values = Object.values(sortedIsolated);
	const totalMs = values.reduce((sum, value) => sum + value, 0);
	const nextMetadata = {
		...manifest.metadata,
		isolated_unique_files: values.length,
		isolated_min_duration_ms: values.length > 0 ? Math.min(...values) : 0,
		isolated_max_duration_ms: values.length > 0 ? Math.max(...values) : 0,
		isolated_total_duration_ms: totalMs,
		isolated_mean_duration_ms: values.length > 0 ? roundMean(totalMs / values.length) : 0,
		...(options.sourceRunId ? { isolated_source_run_id: String(options.sourceRunId) } : {}),
	};
	const filesExceedingPerFileCap = Object.entries(sortedIsolated)
		.filter(([, durationMs]) => durationMs > perFileCapMs)
		.map(([file, durationMs]) => ({ file, durationMs }))
		.sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file, "en"));
	const nextManifest = {
		...manifest,
		metadata: nextMetadata,
		isolated_durations: sortedIsolated,
	};
	return {
		manifest: nextManifest,
		summary: {
			acceptedRecords,
			uniqueUpdatedFiles: updatedFiles.size,
			skippedTimedOut,
			skippedFailed,
			skippedZeroCase,
			prunedFiles,
			timedOutFiles: [...timedOutFiles].sort((a, b) => a.localeCompare(b, "en")),
			filesExceedingPerFileCap,
		},
	};
}

export function parseSelectedLines(text) {
	if (typeof text !== "string") throw new TypeError("selected-lines input must be text");
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines.some(line => line.trim() === "")) throw new Error("selected-lines input contains an empty path");
	return lines;
}

/** Fail closed when a shard's test list is missing or disagrees with the planned count. */
export async function verifyShardFile(file, expected) {
	if (!Number.isInteger(expected) || expected < 0) {
		throw new RangeError(`expected test count must be a non-negative integer, got ${expected}`);
	}
	let text;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (error && error.code === "ENOENT") {
			throw new Error(`shard file is missing: ${file} (plan expected ${expected} tests)`);
		}
		throw error;
	}
	const lines = parseSelectedLines(text);
	if (lines.length !== expected) {
		throw new Error(`shard file lists ${lines.length} tests but the plan selected ${expected}: ${file}`);
	}
	return lines.length;
}

async function atomicWrite(file, content) {
	const temp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
	try {
		await writeFile(temp, content, { flag: "wx" });
		await rename(temp, file);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

function nextArg(args, index, flag) {
	if (index + 1 >= args.length) throw new Error(`missing value for ${flag}`);
	return args[index + 1];
}

export async function runCli(args = process.argv.slice(2), env = process.env) {
	let input;
	let output;
	let verify;
	let expected;
	let compare;
	let manifestArg;
	let targetArg;
	let fileCapArg;
	let sourceRunId;
	let writeInPlace = false;
	const ingestPaths = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--input" && input === undefined) {
			input = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--output" && output === undefined) {
			output = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--verify" && verify === undefined) {
			verify = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--expected" && expected === undefined) {
			expected = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--compare" && compare === undefined) {
			compare = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--ingest-timings") {
			ingestPaths.push(nextArg(args, i, arg));
			i += 1;
		} else if (arg === "--manifest" && manifestArg === undefined) {
			manifestArg = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--target-ms" && targetArg === undefined) {
			targetArg = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--file-cap-ms" && fileCapArg === undefined) {
			fileCapArg = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--source-run-id" && sourceRunId === undefined) {
			sourceRunId = nextArg(args, i, arg);
			i += 1;
		} else if (arg === "--write" && !writeInPlace) {
			writeInPlace = true;
		} else {
			throw new Error(`unexpected or duplicate argument: ${arg}`);
		}
	}

	const modeCount =
		Number(verify !== undefined || expected !== undefined) +
		Number(input !== undefined) +
		Number(compare !== undefined) +
		Number(ingestPaths.length > 0);
	if (modeCount !== 1) {
		throw new Error(
			"usage: ovh-test-shards.mjs --input <file> --output <dir> | --verify <file> --expected <count> | --compare <file> | --ingest-timings <log>...",
		);
	}

	if (verify !== undefined || expected !== undefined) {
		if (
			output !== undefined ||
			manifestArg !== undefined ||
			targetArg !== undefined ||
			fileCapArg !== undefined ||
			sourceRunId !== undefined ||
			writeInPlace ||
			!verify ||
			!/^[0-9]+$/.test(expected ?? "")
		) {
			throw new Error("usage: ovh-test-shards.mjs --verify <shard-file> --expected <count>");
		}
		return verifyShardFile(verify, Number(expected));
	}

	const manifestPath = manifestArg ?? fileURLToPath(new URL("./ovh-test-durations.json", import.meta.url));
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	const perFileCapMs =
		fileCapArg !== undefined
			? Number(fileCapArg)
			: env.OVH_FILE_CAP_MS
				? Number(env.OVH_FILE_CAP_MS)
				: DEFAULT_PER_FILE_CAP_MS;

	if (ingestPaths.length > 0) {
		if (targetArg !== undefined) {
			throw new Error("--target-ms is not supported with --ingest-timings");
		}
		if (output !== undefined && writeInPlace) {
			throw new Error("--output and --write cannot be combined");
		}
		const records = [];
		for (const timingPath of ingestPaths) {
			records.push(...parseOvhTimingLines(await readFile(timingPath, "utf8")));
		}
		const merged = mergeIsolatedTimings(manifest, records, { perFileCapMs, sourceRunId });
		const targetOutput = output ?? (writeInPlace ? manifestPath : undefined);
		if (targetOutput) {
			await mkdir(path.dirname(path.resolve(targetOutput)), { recursive: true });
			await atomicWrite(targetOutput, `${JSON.stringify(merged.manifest, null, 2)}\n`);
		}
		console.log(JSON.stringify(merged.summary, null, 2));
		return merged.summary;
	}

	const target =
		targetArg !== undefined
			? Number(targetArg)
			: env.OVH_TARGET_SHARD_MS
				? Number(env.OVH_TARGET_SHARD_MS)
				: manifest?.metadata?.target_shard_duration_ms;

	if (compare !== undefined) {
		if (output !== undefined || sourceRunId !== undefined || writeInPlace) {
			throw new Error("usage: ovh-test-shards.mjs --compare <selected-lines-file> [--target-ms <ms>] [--file-cap-ms <ms>]");
		}
		const files = parseSelectedLines(await readFile(compare, "utf8"));
		const resolved = resolveFileDurations(files, manifest);
		const plan = planShards(files, resolved.durations, target, resolved.unknownDurationMs);
		const balance = analyzeShardBalance(plan, resolved.durations, {
			perFileCapMs,
			unknownDurationMs: resolved.unknownDurationMs,
			measuredFiles: resolved.measuredFiles,
		});
		console.log(JSON.stringify(balance, null, 2));
		return balance;
	}

	if (!input || !output || sourceRunId !== undefined || writeInPlace) {
		throw new Error("usage: ovh-test-shards.mjs --input <selected-lines-file> --output <dir>");
	}
	const files = parseSelectedLines(await readFile(input, "utf8"));
	const resolved = resolveFileDurations(files, manifest);
	const plan = planShards(files, resolved.durations, target, resolved.unknownDurationMs);
	const balance = analyzeShardBalance(plan, resolved.durations, {
		perFileCapMs,
		unknownDurationMs: resolved.unknownDurationMs,
		measuredFiles: resolved.measuredFiles,
	});
	await mkdir(output, { recursive: true });
	for (const shard of plan.shards) {
		await atomicWrite(
			path.join(output, `shard-${shard.index}.txt`),
			shard.files.join("\n") + (shard.files.length ? "\n" : ""),
		);
	}
	await atomicWrite(path.join(output, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
	await atomicWrite(path.join(output, "balance.json"), `${JSON.stringify(balance, null, 2)}\n`);
	console.log(formatBalanceSummary(balance));
	for (const entry of balance.filesExceedingPerFileCap) {
		console.log(
			`::warning::Test file estimate exceeds per-file cap (${balance.perFileCapMs}ms): ${entry.file} (${entry.durationMs}ms)`,
		);
	}
	for (const entry of balance.filesExceedingTarget) {
		console.log(
			`::warning::Test file estimate exceeds shard target (${balance.targetDurationMs}ms): ${entry.file} (${entry.durationMs}ms)`,
		);
	}
	if (env.GITHUB_OUTPUT) {
		const matrix = JSON.stringify({
			include: plan.shards.map(shard => ({
				index: shard.index,
				count: plan.shardCount,
				files: shard.files.length,
				projected_ms: shard.durationMs,
			})),
		});
		await mkdir(path.dirname(path.resolve(env.GITHUB_OUTPUT)), { recursive: true });
		await writeFile(env.GITHUB_OUTPUT, `matrix=${matrix}\n`, { flag: "a" });
	}
	if (env.GITHUB_STEP_SUMMARY) {
		await mkdir(path.dirname(path.resolve(env.GITHUB_STEP_SUMMARY)), { recursive: true });
		await writeFile(env.GITHUB_STEP_SUMMARY, formatStepSummaryMarkdown(plan, balance), { flag: "a" });
	}
	return plan;
}

const invokedPath = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
	runCli().catch(error => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
