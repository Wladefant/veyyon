export interface TestShard {
	index: number;
	durationMs: number;
	files: string[];
}

export interface TestShardPlan {
	targetDurationMs: number;
	shardCount: number;
	shards: TestShard[];
}

export interface BaselineShardPlan {
	shardCount: number;
	shards: TestShard[];
}

export interface OversizedTestFile {
	file: string;
	durationMs: number;
}

export interface BaselineShardSummary {
	index: number;
	files: number;
	durationMs: number;
}

export interface ShardBalanceAnalysis {
	shardCount: number;
	targetDurationMs: number;
	perFileCapMs: number;
	totalFiles: number;
	uniqueFiles: number;
	measuredFileCount: number;
	unmeasuredFileCount: number;
	totalDurationMs: number;
	slowestShardMs: number;
	fastestShardMs: number;
	meanShardMs: number;
	imbalanceRatio: number;
	emptyShardCount: number;
	slowestShardSavedMs: number;
	baseline: {
		slowestShardMs: number;
		fastestShardMs: number;
		imbalanceRatio: number;
		shards: BaselineShardSummary[];
	};
	filesExceedingTarget: OversizedTestFile[];
	filesExceedingPerFileCap: OversizedTestFile[];
}

export interface DurationManifestMetadata {
	default_unknown_duration_ms: number;
	default_unknown_isolated_ms?: number;
	target_shard_duration_ms: number;
	isolated_unique_files?: number;
	isolated_min_duration_ms?: number;
	isolated_max_duration_ms?: number;
	isolated_total_duration_ms?: number;
	isolated_mean_duration_ms?: number;
	isolated_source_run_id?: string;
	[key: string]: unknown;
}

export interface DurationManifest {
	version: number;
	metadata: DurationManifestMetadata;
	durations: Record<string, number>;
	isolated_durations?: Record<string, number>;
	observations?: unknown[];
}

export interface ResolvedFileDurations {
	durations: Record<string, number>;
	unknownDurationMs: number;
	measuredFiles: string[];
	isolatedFiles: string[];
	legacyScaledFiles: string[];
	unmeasuredFiles: string[];
}

export interface OvhTimingRecord {
	file: string;
	elapsedMs: number;
	exitCode: number;
	pass: number;
	skip: number;
	fail: number;
	ran: number;
	timedOut: boolean;
	source: "log" | "receipt";
}

export interface MergeIsolatedTimingsSummary {
	acceptedRecords: number;
	uniqueUpdatedFiles: number;
	skippedTimedOut: number;
	skippedFailed: number;
	skippedZeroCase: number;
	prunedFiles: string[];
	timedOutFiles: string[];
	filesExceedingPerFileCap: OversizedTestFile[];
}

export interface MergeIsolatedTimingsResult {
	manifest: DurationManifest;
	summary: MergeIsolatedTimingsSummary;
}

export const MAX_SHARDS: number;
export const DEFAULT_TARGET_MS: number;
export const DEFAULT_PER_FILE_CAP_MS: number;
export const ISOLATED_MIN_FILE_MS: number;

export function scaleIsolatedDurationMs(rawMs: number): number;
export function resolveFileDurations(files: string[], manifest: DurationManifest): ResolvedFileDurations;
export function planShards(
	files: string[],
	durations: Record<string, number>,
	targetMs?: number,
	unknownDurationMs?: number,
): TestShardPlan;
export function planContiguousBaseline(
	files: string[],
	durations: Record<string, number>,
	shardCount: number,
	unknownDurationMs?: number,
): BaselineShardPlan;
export function analyzeShardBalance(
	plan: TestShardPlan,
	durations: Record<string, number>,
	options?: {
		perFileCapMs?: number;
		unknownDurationMs?: number;
		measuredFiles?: Iterable<string> | null;
	},
): ShardBalanceAnalysis;
export function formatBalanceSummary(balance: ShardBalanceAnalysis): string;
export function formatStepSummaryMarkdown(plan: TestShardPlan, balance: ShardBalanceAnalysis): string;
export function parseOvhTimingLines(text: string): OvhTimingRecord[];
export function mergeIsolatedTimings(
	manifest: DurationManifest,
	records: OvhTimingRecord[],
	options?: {
		validFiles?: Iterable<string>;
		perFileCapMs?: number;
		sourceRunId?: string;
	},
): MergeIsolatedTimingsResult;
export function parseSelectedLines(text: string): string[];
export function verifyShardFile(file: string, expected: number): Promise<number>;
export function runCli(
	args?: string[],
	env?: NodeJS.ProcessEnv,
): Promise<TestShardPlan | ShardBalanceAnalysis | MergeIsolatedTimingsSummary | number>;
