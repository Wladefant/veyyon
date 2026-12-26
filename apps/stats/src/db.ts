import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import type { StopReason, Usage } from "@veyyon/ai";
import type { GeneratedProvider } from "@veyyon/catalog/models";
import { emptyCost, getBundledModel, hasBillableCost } from "@veyyon/catalog/models";
import { DAY_MS, getConfigRootDir, getStatsDbPath } from "@veyyon/utils";
import { openSqliteDatabaseSync, tableExists } from "@veyyon/utils/sqlite";
import { classifyAgentType } from "./parser";
import type {
	AgentType,
	AgentTypeStats,
	AggregatedStats,
	BehaviorModelStats,
	BehaviorOverallStats,
	BehaviorTimeSeriesPoint,
	CostTimeSeriesPoint,
	FolderStats,
	MessageStats,
	ModelPerformancePoint,
	ModelStats,
	ModelTimeSeriesPoint,
	TimeSeriesPoint,
	ToolCallStats,
	ToolModelStats,
	ToolResultLink,
	ToolTimeSeriesPoint,
	ToolUsageStats,
	UserMessageLink,
	UserMessageStats,
} from "./types";

type ModelCost = { input: number; output: number; cacheRead: number; cacheWrite: number };
type UsageCost = Usage["cost"];
type CostTokens = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">;

interface CostBackfillRow {
	id: number;
	provider: string;
	model: string;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
}

let db: Database | null = null;
let catalogCostsRepairedSince: number | undefined;

const BACKFILL_COMPLETE = "complete";
const BACKFILL_PENDING = "pending";
const USER_MESSAGES_BACKFILL_KEY = "user_messages_v8";
const USER_MESSAGE_LINKS_REPAIR_KEY = "user_message_links_v1";
const PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY = "premium_requests_priority_v1";
// v2 reclassifies pre-existing orphan-task-* transcripts in messages and tool_calls as subagent.
const AGENT_TYPE_BACKFILL_KEY = "agent_type_v2";
const FORK_DEDUPE_KEY = "fork_dedupe_v1";
// Replay history after #1619 excluded synthetic errors for tools that never ran.
const TOOL_CALLS_BACKFILL_KEY = "tool_calls_v2";
function shouldResetBackfill(value: string | undefined): boolean {
	return value !== BACKFILL_COMPLETE && value !== BACKFILL_PENDING;
}
/** The `user_messages` table and its indexes, created at init and again when a stale table is dropped. */
const USER_MESSAGES_SCHEMA = `
	CREATE TABLE IF NOT EXISTS user_messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_file TEXT NOT NULL,
		entry_id TEXT NOT NULL,
		folder TEXT NOT NULL,
		timestamp INTEGER NOT NULL,
		model TEXT,
		provider TEXT,
		chars INTEGER NOT NULL,
		words INTEGER NOT NULL,
		yelling INTEGER NOT NULL,
		profanity INTEGER NOT NULL,
		anguish INTEGER NOT NULL,
		negation INTEGER NOT NULL DEFAULT 0,
		repetition INTEGER NOT NULL DEFAULT 0,
		blame INTEGER NOT NULL DEFAULT 0,
		UNIQUE(session_file, entry_id)
	);
	CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp ON user_messages(timestamp);
	CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_model ON user_messages(timestamp, model, provider);
`;
/**
 * Open the database. A cutoff limits cost repair to the period a caller will read.
 */
export async function initDb(catalogCostCutoff?: number): Promise<Database> {
	if (db) {
		if (
			catalogCostsRepairedSince !== undefined &&
			(catalogCostCutoff === undefined || catalogCostCutoff < catalogCostsRepairedSince)
		) {
			backfillMissingCatalogCosts(db, catalogCostCutoff);
			catalogCostsRepairedSince = catalogCostCutoff;
		}
		return db;
	}

	// Ensure directory exists
	await fs.mkdir(getConfigRootDir(), { recursive: true });

	// Rows come from the live session files only: sessions the GC archived (archive/sessions/*.jsonl.gz) are
	// not re-parsed, so a rebuilt stats.db would silently lose their history. Corruption is left untouched.
	db = openSqliteDatabaseSync(getStatsDbPath(), database => prepareStatsDb(database, catalogCostCutoff), {
		failClosedReason:
			"stats.db holds usage history from GC-archived sessions that a rebuild cannot recover; restore it from a backup",
	});
	catalogCostsRepairedSince = catalogCostCutoff;
	return db;
}

function prepareStatsDb(db: Database, catalogCostCutoff?: number): Database {
	// Install the busy handler BEFORE any lock-taking statement.
	db.run("PRAGMA busy_timeout = 5000");
	db.run("PRAGMA journal_mode = WAL");
	// Whether `messages` predates this init — drives the one-time agent_type
	// backfill below, so it must be sampled before CREATE TABLE adds the table.
	const messagesTableExisted = tableExists(db, "messages");

	// Create tables
	db.run(`
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			api TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			duration INTEGER,
			ttft INTEGER,
			stop_reason TEXT NOT NULL,
			error_message TEXT,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			total_tokens INTEGER NOT NULL,
			premium_requests REAL NOT NULL,
			cost_input REAL NOT NULL,
			cost_output REAL NOT NULL,
			cost_cache_read REAL NOT NULL,
			cost_cache_write REAL NOT NULL,
			cost_total REAL NOT NULL,
			agent_type TEXT NOT NULL DEFAULT 'main',
			UNIQUE(session_file, entry_id)
		);

		CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
		CREATE INDEX IF NOT EXISTS idx_messages_model ON messages(model);
		CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(folder);
		CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_file);
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_model_provider ON messages(timestamp, model, provider);
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_folder ON messages(timestamp, folder);
		CREATE INDEX IF NOT EXISTS idx_messages_stop_reason_timestamp ON messages(stop_reason, timestamp);

		CREATE TABLE IF NOT EXISTS file_offsets (
			session_file TEXT PRIMARY KEY,
			offset INTEGER NOT NULL,
			last_modified INTEGER NOT NULL
		);

		${USER_MESSAGES_SCHEMA}

		CREATE TABLE IF NOT EXISTS tool_calls (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			agent_type TEXT NOT NULL DEFAULT 'main',
			calls_in_turn INTEGER NOT NULL DEFAULT 1,
			args_chars INTEGER NOT NULL DEFAULT 0,
			result_chars INTEGER,
			is_error INTEGER,
			UNIQUE(session_file, tool_call_id)
		);

		CREATE INDEX IF NOT EXISTS idx_tool_calls_timestamp ON tool_calls(timestamp);
		CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_timestamp ON tool_calls(tool_name, timestamp);

		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`);

	const messageColumns = db.prepare("PRAGMA table_info(messages)").all() as { name: string; notnull: number }[];
	const premiumRequests = messageColumns.find(column => column.name === "premium_requests");
	if (!premiumRequests) {
		db.run("ALTER TABLE messages ADD COLUMN premium_requests REAL NOT NULL DEFAULT 0");
	} else if (!premiumRequests.notnull) {
		db.run("UPDATE messages SET premium_requests = 0 WHERE premium_requests IS NULL");
	}
	// Token-usage-by-agent: each message is classified main / subagent / advisor
	// from its transcript path. A brand-new table gets the column from CREATE
	// TABLE and the parser labels rows at insert time; a pre-existing table gets
	// the column here (defaulting every prior row to 'main') and enrolls the
	// one-time path-based reclassification, gated by a meta sentinel.
	const hasAgentTypeColumn = messageColumns.some(column => column.name === "agent_type");
	if (!hasAgentTypeColumn) {
		db.run("ALTER TABLE messages ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'main'");
	}
	// For any pre-existing table, enroll the backfill PENDING unless a prior run
	// already settled the sentinel — `OR IGNORE` leaves an existing
	// COMPLETE/PENDING value intact, so an ALTER that committed before its
	// sentinel write (process killed in between) still reclassifies on the next
	// init instead of silently leaving every row as the 'main' default. A
	// brand-new empty table has nothing to reclassify, so it settles COMPLETE.
	db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run(
		AGENT_TYPE_BACKFILL_KEY,
		messagesTableExisted ? BACKFILL_PENDING : BACKFILL_COMPLETE,
	);
	db.run("CREATE INDEX IF NOT EXISTS idx_messages_timestamp_agent_type ON messages(timestamp, agent_type)");
	// Each behavior-metric bump invalidates previously-ingested rows. We detect
	// the stale schema by column name and drop the table; `IF NOT EXISTS` above
	// already produced the new schema, but we want a clean wipe + re-ingest.
	// `backfillUserMessages` then clears `file_offsets` so the next sync
	// re-parses every session under the current metric definitions.
	//   v1 -> v2: yelling sentences replace `caps_words`.
	//   v2 -> v3: `drama_runs` folded into a single `anguish` signal that
	//             also captures elongated interjections, `dude`, and dot runs,
	//             gated on a stripped prose-line budget.
	//   v3 -> v4: added `negation`, `repetition`, `blame` frustration signals
	//             plus profanity dictionary expansion + word-boundary fix.
	//   v4 -> v5: column `yelling_sentences` renamed to `yelling` to match
	//             the other single-word signal columns.
	//   v5 -> v6: dropped `git` from the profanity word list.
	//   v6 -> v7: dropped dot runs from `anguish`, technical-collision and
	//             opinion words from the profanity list; gated yelling on
	//             multi-word caps and bare `no` on interjection use.
	//   v7 -> v8: `no-op` compounds no longer count as negation; recovered
	//             measured false negatives: `:(` emoticons -> anguish,
	//             `why (would|did) you` -> blame, `makes no sense` -> negation.
	const userMessageColumns = db.prepare("PRAGMA table_info(user_messages)").all() as {
		name: string;
	}[];
	const hasStaleColumn =
		userMessageColumns.length > 0 &&
		(userMessageColumns.some(column => column.name === "caps_words") ||
			userMessageColumns.some(column => column.name === "drama_runs") ||
			userMessageColumns.some(column => column.name === "yelling_sentences"));
	const hasV4Columns = userMessageColumns.some(column => column.name === "negation");
	const hasOldUserMessages = userMessageColumns.length > 0;
	if (hasStaleColumn || (hasOldUserMessages && !hasV4Columns)) {
		db.run("DROP TABLE user_messages");
		db.run(USER_MESSAGES_SCHEMA);
	}
	backfillUserMessages(db);
	backfillToolCalls(db);
	repairUserMessageLinks(db);
	backfillPriorityPremiumRequests(db);
	backfillAgentType(db);
	backfillMissingCatalogCosts(db, catalogCostCutoff);
	backfillForkDuplicates(db);
	return db;
}

function getBundledModelCost(provider: string, modelId: string): ModelCost | null {
	const model = getBundledModel(provider as GeneratedProvider, modelId);
	return model?.cost ?? null;
}

function getCatalogCost(provider: string, modelId: string): ModelCost | null {
	const primaryCost = getBundledModelCost(provider, modelId);
	if (primaryCost && hasBillableCost(primaryCost)) {
		return primaryCost;
	}

	if (provider === "openai-codex") {
		const openAICost = getBundledModelCost("openai", modelId);
		if (openAICost && hasBillableCost(openAICost)) {
			return openAICost;
		}
	}

	return null;
}

function calculateCatalogCost(provider: string, modelId: string, tokens: CostTokens): UsageCost | null {
	const cost = getCatalogCost(provider, modelId);
	if (!cost) return null;

	const input = (cost.input / 1_000_000) * tokens.input;
	const output = (cost.output / 1_000_000) * tokens.output;
	const cacheRead = (cost.cacheRead / 1_000_000) * tokens.cacheRead;
	const cacheWrite = (cost.cacheWrite / 1_000_000) * tokens.cacheWrite;

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: input + output + cacheRead + cacheWrite,
	};
}

function resolveStoredCost(stats: MessageStats): UsageCost {
	// `usage.cost` was optional in older session files. Although current
	// MessageStats requires it, parsed JSONL can still carry that legacy shape.
	const storedCost: UsageCost | undefined = stats.usage.cost;
	if (storedCost && storedCost.total !== 0) {
		return storedCost;
	}

	return calculateCatalogCost(stats.provider, stats.model, stats.usage) ?? storedCost ?? emptyCost();
}

function backfillMissingCatalogCosts(database: Database, cutoff?: number): void {
	const ranged = cutoff !== undefined;
	const stmt = database.prepare(`
		SELECT id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
		FROM messages${ranged ? " INDEXED BY idx_messages_timestamp" : ""}
		WHERE ${ranged ? "timestamp >= ? AND " : ""}cost_total = 0 AND total_tokens > 0
	`);
	const rows = (ranged ? stmt.all(cutoff) : stmt.all()) as CostBackfillRow[];

	if (rows.length === 0) return;

	const update = database.prepare(`
		UPDATE messages
		SET cost_input = ?, cost_output = ?, cost_cache_read = ?, cost_cache_write = ?, cost_total = ?
		WHERE id = ?
	`);

	const applyBackfill = database.transaction(() => {
		for (const row of rows) {
			const cost = calculateCatalogCost(row.provider, row.model, {
				input: row.input_tokens,
				output: row.output_tokens,
				cacheRead: row.cache_read_tokens,
				cacheWrite: row.cache_write_tokens,
			});

			if (!cost || cost.total === 0) continue;

			update.run(cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total, row.id);
		}
	});

	applyBackfill();
}

/**
 * Get the stored offset for a session file.
 */
export function getFileOffset(sessionFile: string): { offset: number; lastModified: number } | null {
	if (!db) return null;

	const stmt = db.prepare("SELECT offset, last_modified FROM file_offsets WHERE session_file = ?");
	const row = stmt.get(sessionFile) as { offset: number; last_modified: number } | undefined;

	return row ? { offset: row.offset, lastModified: row.last_modified } : null;
}

/**
 * Update the stored offset for a session file.
 */
export function setFileOffset(sessionFile: string, offset: number, lastModified: number): void {
	if (!db) return;

	const stmt = db.prepare(`
		INSERT OR REPLACE INTO file_offsets (session_file, offset, last_modified)
		VALUES (?, ?, ?)
	`);
	stmt.run(sessionFile, offset, lastModified);
}

/**
 * Insert message stats into the database.
 *
 * Forked / branched sessions (see `SessionManager.fork()` and
 * `createBranchedSession()` in `@veyyon/coding-agent`) deep-copy a parent
 * session's entries into a new JSONL — same `entry_id`, `timestamp`, `model`,
 * `provider`, token counts, and `responseId`. The `UNIQUE(session_file,
 * entry_id)` constraint alone keys each row by file, so without the guard
 * below the same provider request would land twice and inflate every
 * aggregate. The `WHERE NOT EXISTS` clause skips inserts whose
 * `(entry_id, timestamp)` already exists under a different `session_file` —
 * first-write-wins across the lineage. Same-file re-syncs still hit the
 * `ON CONFLICT(session_file, entry_id)` upsert below so historical
 * `premium_requests` fix-ups continue to work.
 */
export function insertMessageStats(stats: MessageStats[]): number {
	if (!db || stats.length === 0) return 0;

	const stmt = db.prepare(`
		INSERT INTO messages (
			session_file, entry_id, folder, model, provider, api, timestamp,
			duration, ttft, stop_reason, error_message,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
			cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, agent_type
		)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE NOT EXISTS (
			SELECT 1 FROM messages
			WHERE entry_id = ? AND timestamp = ? AND session_file <> ?
		)
		ON CONFLICT(session_file, entry_id) DO UPDATE SET
			premium_requests = excluded.premium_requests
		WHERE messages.premium_requests < excluded.premium_requests
	`);

	let inserted = 0;
	const insert = db.transaction(() => {
		for (const s of stats) {
			const cost = resolveStoredCost(s);
			const result = stmt.run(
				s.sessionFile,
				s.entryId,
				s.folder,
				s.model,
				s.provider,
				s.api,
				s.timestamp,
				s.duration,
				s.ttft,
				s.stopReason,
				s.errorMessage,
				s.usage.input,
				s.usage.output,
				s.usage.cacheRead,
				s.usage.cacheWrite,
				s.usage.totalTokens,
				s.usage.premiumRequests ?? 0,
				cost.input,
				cost.output,
				cost.cacheRead,
				cost.cacheWrite,
				cost.total,
				s.agentType,
				// `WHERE NOT EXISTS` binds: skip when a different session_file
				// already holds this (entry_id, timestamp).
				s.entryId,
				s.timestamp,
				s.sessionFile,
			);
			if (result.changes > 0) inserted++;
		}
	});

	insert();
	return inserted;
}

/**
 * Raw row shapes for the SQL queries below. sqlite results cannot be
 * statically typed, so each query narrows once at this checked boundary
 * instead of flowing `any` through the mappers.
 */
interface AggregateRow {
	total_requests: number | null;
	failed_requests: number | null;
	total_input_tokens: number | null;
	total_output_tokens: number | null;
	total_cache_read_tokens: number | null;
	total_cache_write_tokens: number | null;
	total_premium_requests: number | null;
	total_cost: number | null;
	avg_duration: number | null;
	avg_ttft: number | null;
	avg_tokens_per_second: number | null;
	first_timestamp: number | null;
	last_timestamp: number | null;
}

interface AgentTypeTotalsRow {
	agent_type: string | null;
	total_requests: number | null;
	total_input_tokens: number | null;
	total_output_tokens: number | null;
	total_cache_read_tokens: number | null;
	total_cache_write_tokens: number | null;
	total_cost: number | null;
}

interface TimeSeriesRow {
	bucket: number;
	requests: number;
	errors: number;
	tokens: number | null;
	cost: number | null;
}

interface CostSeriesRow {
	bucket: number;
	model: string;
	provider: string;
	cost: number | null;
	cost_input: number | null;
	cost_output: number | null;
	cost_cache_read: number | null;
	cost_cache_write: number | null;
	requests: number;
}

/** Raw `messages` table row (SELECT *). */
interface MessageRow {
	id: number;
	session_file: string;
	entry_id: string;
	folder: string;
	model: string;
	provider: string;
	api: string;
	timestamp: number;
	duration: number;
	ttft: number | null;
	stop_reason: string;
	error_message: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_tokens: number;
	premium_requests: number | null;
	cost_input: number;
	cost_output: number;
	cost_cache_read: number;
	cost_cache_write: number;
	cost_total: number;
	agent_type: string | null;
}

/**
 * Build aggregated stats from query results.
 */
function buildAggregatedStats(rows: AggregateRow[]): AggregatedStats {
	if (rows.length === 0) {
		return {
			totalRequests: 0,
			successfulRequests: 0,
			failedRequests: 0,
			errorRate: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalCacheReadTokens: 0,
			totalCacheWriteTokens: 0,
			cacheRate: 0,
			totalCost: 0,
			totalPremiumRequests: 0,
			avgDuration: null,
			avgTtft: null,
			avgTokensPerSecond: null,
			firstTimestamp: 0,
			lastTimestamp: 0,
		};
	}

	const row = rows[0];
	const totalRequests = row.total_requests || 0;
	const failedRequests = row.failed_requests || 0;
	const successfulRequests = totalRequests - failedRequests;
	const totalInputTokens = row.total_input_tokens || 0;
	const totalCacheReadTokens = row.total_cache_read_tokens || 0;
	const totalPremiumRequests = row.total_premium_requests || 0;

	return {
		totalRequests,
		successfulRequests,
		failedRequests,
		errorRate: totalRequests > 0 ? failedRequests / totalRequests : 0,
		totalInputTokens,
		totalOutputTokens: row.total_output_tokens || 0,
		totalCacheReadTokens,
		totalCacheWriteTokens: row.total_cache_write_tokens || 0,
		cacheRate:
			totalInputTokens + totalCacheReadTokens > 0
				? totalCacheReadTokens / (totalInputTokens + totalCacheReadTokens)
				: 0,
		totalCost: row.total_cost || 0,
		totalPremiumRequests,
		avgDuration: row.avg_duration,
		avgTtft: row.avg_ttft,
		avgTokensPerSecond: row.avg_tokens_per_second,
		firstTimestamp: row.first_timestamp || 0,
		lastTimestamp: row.last_timestamp || 0,
	};
}

/**
 * One AggregateRow per distinct value of the `groupBy` columns among the messages at or after
 * `cutoff`, most requests first, or one row over all of them when `groupBy` is empty.
 */
function queryAggregateRows<Group>(
	database: Database,
	cutoff: number | undefined,
	groupBy: string,
): (AggregateRow & Group)[] {
	const hasCutoff = cutoff !== undefined && cutoff > 0;
	// With a cutoff, prefer a range seek over scanning a grouping index for all history.
	const rangeIndex = hasCutoff && groupBy ? " INDEXED BY idx_messages_timestamp" : "";
	const stmt = database.prepare(`
		SELECT
			${groupBy ? `${groupBy},` : ""}
			COUNT(*) as total_requests,
			SUM(CASE WHEN stop_reason = 'error' THEN 1 ELSE 0 END) as failed_requests,
			SUM(input_tokens) as total_input_tokens,
			SUM(output_tokens) as total_output_tokens,
			SUM(cache_read_tokens) as total_cache_read_tokens,
			SUM(cache_write_tokens) as total_cache_write_tokens,
			SUM(premium_requests) as total_premium_requests,
			SUM(cost_total) as total_cost,
			AVG(duration) as avg_duration,
			AVG(ttft) as avg_ttft,
			AVG(CASE WHEN duration > 0 THEN output_tokens * 1000.0 / duration ELSE NULL END) as avg_tokens_per_second,
			MIN(timestamp) as first_timestamp,
			MAX(timestamp) as last_timestamp
		FROM messages${rangeIndex}
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
		${groupBy ? `GROUP BY ${groupBy} ORDER BY total_requests DESC` : ""}
	`);
	return (hasCutoff ? stmt.all(cutoff) : stmt.all()) as (AggregateRow & Group)[];
}

/**
 * Get overall aggregated stats.
 */
export function getOverallStats(cutoff?: number): AggregatedStats {
	return buildAggregatedStats(db ? queryAggregateRows(db, cutoff, "") : []);
}

/**
 * Get stats grouped by model.
 */
export function getStatsByModel(cutoff?: number): ModelStats[] {
	if (!db) return [];
	return queryAggregateRows<{ model: string; provider: string }>(db, cutoff, "model, provider").map(row => ({
		model: row.model,
		provider: row.provider,
		...buildAggregatedStats([row]),
	}));
}

/**
 * Get stats grouped by folder.
 */
export function getStatsByFolder(cutoff?: number): FolderStats[] {
	if (!db) return [];
	return queryAggregateRows<{ folder: string }>(db, cutoff, "folder").map(row => ({
		folder: row.folder,
		...buildAggregatedStats([row]),
	}));
}

/**
 * Get token usage grouped by agent type (main agent, spawned agents, advisor).
 * Token columns are explicit so the dashboard's share denominator matches the
 * counts it renders. Rows missing `agent_type` (defensive) fall back to "main".
 */
export function getStatsByAgentType(cutoff?: number): AgentTypeStats[] {
	if (!db) return [];

	const hasCutoff = cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT
			agent_type,
			COUNT(*) as total_requests,
			SUM(input_tokens) as total_input_tokens,
			SUM(output_tokens) as total_output_tokens,
			SUM(cache_read_tokens) as total_cache_read_tokens,
			SUM(cache_write_tokens) as total_cache_write_tokens,
			SUM(cost_total) as total_cost
		FROM messages
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
		GROUP BY agent_type
	`);

	const rows = (hasCutoff ? stmt.all(cutoff) : stmt.all()) as AgentTypeTotalsRow[];
	return rows.map(row => ({
		agentType: (row.agent_type as AgentType | null) ?? "main",
		totalRequests: row.total_requests || 0,
		totalInputTokens: row.total_input_tokens || 0,
		totalOutputTokens: row.total_output_tokens || 0,
		totalCacheReadTokens: row.total_cache_read_tokens || 0,
		totalCacheWriteTokens: row.total_cache_write_tokens || 0,
		totalCost: row.total_cost || 0,
	}));
}

/**
 * `columns` of `table` aggregated per `bucketMs` bucket and per `groupBy`, oldest bucket first.
 * A `null` cutoff reads every row; an omitted one reads the last `windowMs`.
 */
function bucketedRows<Row>(
	table: "messages" | "tool_calls",
	columns: string,
	groupBy: string | undefined,
	windowMs: number,
	cutoff: number | null | undefined,
	bucketMs: number,
): Row[] {
	if (!db) return [];
	const hasCutoff = cutoff !== null;
	const stmt = db.prepare(`
		SELECT
			(timestamp / ?) * ? as bucket,
			${columns}
		FROM ${table}
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
		GROUP BY bucket${groupBy ? `, ${groupBy}` : ""}
		ORDER BY bucket ASC
	`);
	const rows = hasCutoff
		? stmt.all(bucketMs, bucketMs, cutoff ?? Date.now() - windowMs)
		: stmt.all(bucketMs, bucketMs);
	return rows as Row[];
}

/**
 * Get time series data.
 */
export function getTimeSeries(hours = 24, cutoff?: number | null, bucketMs = 60 * 60 * 1000): TimeSeriesPoint[] {
	const rows = bucketedRows<TimeSeriesRow>(
		"messages",
		`COUNT(*) as requests,
			SUM(CASE WHEN stop_reason = 'error' THEN 1 ELSE 0 END) as errors,
			SUM(total_tokens) as tokens,
			SUM(cost_total) as cost`,
		undefined,
		hours * 60 * 60 * 1000,
		cutoff,
		bucketMs,
	);
	return rows.map(row => ({
		timestamp: row.bucket,
		requests: row.requests,
		errors: row.errors,
		tokens: row.tokens ?? 0,
		cost: row.cost ?? 0,
	}));
}

/**
 * Get daily model usage time series data for the last N days.
 */
export function getModelTimeSeries(days = 14, cutoff?: number | null, bucketMs = DAY_MS): ModelTimeSeriesPoint[] {
	const rows = bucketedRows<{ bucket: number; model: string; provider: string; requests: number }>(
		"messages",
		"model, provider, COUNT(*) as requests",
		"model, provider",
		days * DAY_MS,
		cutoff,
		bucketMs,
	);
	return rows.map(row => ({
		timestamp: row.bucket,
		model: row.model,
		provider: row.provider,
		requests: row.requests,
	}));
}

/**
 * Get daily model performance time series data for the last N days.
 */
export function getModelPerformanceSeries(
	days = 14,
	cutoff?: number | null,
	bucketMs = DAY_MS,
): ModelPerformancePoint[] {
	const rows = bucketedRows<{
		bucket: number;
		model: string;
		provider: string;
		requests: number;
		avg_ttft: number | null;
		avg_tokens_per_second: number | null;
	}>(
		"messages",
		`model,
			provider,
			COUNT(*) as requests,
			AVG(ttft) as avg_ttft,
			AVG(CASE WHEN duration > 0 THEN output_tokens * 1000.0 / duration ELSE NULL END) as avg_tokens_per_second`,
		"model, provider",
		days * DAY_MS,
		cutoff,
		bucketMs,
	);
	return rows.map(row => ({
		timestamp: row.bucket,
		model: row.model,
		provider: row.provider,
		requests: row.requests,
		avgTtft: row.avg_ttft,
		avgTokensPerSecond: row.avg_tokens_per_second,
	}));
}

/**
 * Get total message count.
 */
export function getMessageCount(): number {
	if (!db) return 0;
	const stmt = db.prepare("SELECT COUNT(*) as count FROM messages");
	const row = stmt.get() as { count: number };
	return row.count;
}

/**
 * Close the database connection.
 */
export function closeDb(): void {
	if (db) {
		// Force immediate teardown instead of deferring handle release until
		// prepared statements are GC'd; otherwise Windows keeps stats.db-wal/-shm
		// locked after closeDb() and immediate directory removal fails with EBUSY.
		db.close(true);
		db = null;
	}
	catalogCostsRepairedSince = undefined;
}

function rowToMessageStats(row: MessageRow): MessageStats {
	return {
		id: row.id,
		sessionFile: row.session_file,
		entryId: row.entry_id,
		folder: row.folder,
		model: row.model,
		provider: row.provider,
		api: row.api,
		timestamp: row.timestamp,
		duration: row.duration,
		ttft: row.ttft,
		stopReason: row.stop_reason as StopReason,
		errorMessage: row.error_message,
		usage: {
			input: row.input_tokens,
			output: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
			totalTokens: row.total_tokens,
			premiumRequests: row.premium_requests ?? 0,
			cost: {
				input: row.cost_input,
				output: row.cost_output,
				cacheRead: row.cost_cache_read,
				cacheWrite: row.cost_cache_write,
				total: row.cost_total,
			},
		},
		agentType: (row.agent_type as AgentType) ?? "main",
	};
}

export function getRecentRequests(limit = 100): MessageStats[] {
	if (!db) return [];
	const stmt = db.prepare(`
		SELECT * FROM messages 
		ORDER BY timestamp DESC 
		LIMIT ?
	`);
	return (stmt.all(limit) as MessageRow[]).map(rowToMessageStats);
}

export function getRecentErrors(limit = 100): MessageStats[] {
	if (!db) return [];
	const stmt = db.prepare(`
		SELECT * FROM messages 
		WHERE stop_reason = 'error'
		ORDER BY timestamp DESC 
		LIMIT ?
	`);
	return (stmt.all(limit) as MessageRow[]).map(rowToMessageStats);
}

export function getMessageById(id: number): MessageStats | null {
	if (!db) return null;
	const stmt = db.prepare("SELECT * FROM messages WHERE id = ?");
	const row = stmt.get(id) as MessageRow | null;
	return row ? rowToMessageStats(row) : null;
}

/**
 * Get daily cost time series data for the last N days, broken down by model.
 */
export function getCostTimeSeries(days = 90, cutoff?: number | null): CostTimeSeriesPoint[] {
	const rows = bucketedRows<CostSeriesRow>(
		"messages",
		`model,
			provider,
			SUM(cost_total) as cost,
			SUM(cost_input) as cost_input,
			SUM(cost_output) as cost_output,
			SUM(cost_cache_read) as cost_cache_read,
			SUM(cost_cache_write) as cost_cache_write,
			COUNT(*) as requests`,
		"model, provider",
		days * DAY_MS,
		cutoff,
		DAY_MS,
	);
	return rows.map(row => ({
		timestamp: row.bucket,
		model: row.model,
		provider: row.provider,
		cost: row.cost ?? 0,
		costInput: row.cost_input ?? 0,
		costOutput: row.cost_output ?? 0,
		costCacheRead: row.cost_cache_read ?? 0,
		costCacheWrite: row.cost_cache_write ?? 0,
		requests: row.requests,
	}));
}

/**
 * Reset `file_offsets` (and any existing `user_messages` rows) so the next
 * successful sync re-parses every session and re-derives behavioral metrics.
 * Run once per metric-definition bump; the meta sentinel is only marked
 * complete after `syncAllSessions` finishes. Older timestamp sentinel values
 * are treated as pending so a failed compiled-binary sync cannot permanently
 * suppress the backfill.
 *
 * - v1: initial introduction of `user_messages`.
 * - v2: yelling-sentence metric replaces caps-word counts; existing rows are
 *   computed under the old definition and must be discarded.
 * - v3: drama runs collapsed into `anguish` (drama + elongated interjections
 *   + `dude` + dot runs), scored on a stripped prose body and gated on
 *   line count. Existing rows used the narrower definition.
 * - v4: added `negation` / `repetition` / `blame` signals and fixed a
 *   latent word-boundary bug in the profanity / anguish regexes that had
 *   left those metrics matching nothing in real prose.
 * - v5: renamed `yelling_sentences` column to `yelling` to match the other
 *   single-word signal columns (profanity, anguish, negation, ...).
 * - v6: dropped `git` from the profanity word list - it collided with the
 *   version-control tool name, so existing rows over-counted profanity.
 * - v7: false-positive trim measured against the real corpus: dot runs
 *   (`..`/`...`) no longer count as anguish; profanity list dropped
 *   technical-collision words (`dummy`, `blast`, `knob`, `trash`, `crud`,
 *   `garbage`, ...), opinion/dislike words (`useless`, `awful`, `hate`,
 *   `meh`, ...) and moved `ugh`/`argh`/`grr` interjections to anguish;
 *   yelling now requires multi-word caps (filenames like `AGENTS.md` no
 *   longer fragment into all-caps sentences); bare leading `no` only
 *   counts as negation when used as an interjection, not a determiner.
 * - v8: `no-op`-style compounds no longer count as corrective negation
 *   (hyphen after bare `no` only counts as a separator when it isn't
 *   gluing a compound word), and three measured false-negative clusters
 *   were recovered: sad emoticons (`:(`) score anguish, `why (would|did)
 *   you` scores blame, `makes (no|zero) sense` scores negation. v7
 *   shipped briefly without these, so any database that completed the v7
 *   backfill needs one more re-derive.
 *
 * Existing `messages` rows are unaffected - `INSERT OR IGNORE` keeps them.
 */
function backfillUserMessages(database: Database): void {
	if (!shouldResetBackfill(readBackfillState(database, USER_MESSAGES_BACKFILL_KEY))) return;

	database.run("DELETE FROM user_messages");
	database.run("DELETE FROM file_offsets");
	writeBackfillState(database, USER_MESSAGES_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * One-shot wipe of `tool_calls` + `file_offsets` when the `tool_calls` table
 * is introduced (or its schema version bumps), so the next sync re-parses
 * every session and ingests historical tool calls. `messages` and
 * `user_messages` re-inserts are idempotent, so the offset reset is safe.
 * Same sentinel protocol as {@link backfillUserMessages}: the PENDING value
 * written here prevents re-wiping on subsequent inits.
 */
function backfillToolCalls(database: Database): void {
	if (!shouldResetBackfill(readBackfillState(database, TOOL_CALLS_BACKFILL_KEY))) return;

	database.run("DELETE FROM tool_calls");
	database.run("DELETE FROM file_offsets");
	writeBackfillState(database, TOOL_CALLS_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Reclassify pre-existing `messages` and `tool_calls` rows by agent type once,
 * after the `agent_type` column is added or the path classification rules change
 * (for example v2 moving previously indexed `orphan-task-*` rows from `main` to
 * `subagent`). Classification is purely path-based — derived from the stored
 * `session_file` — so no session re-parse is needed. Idempotent and crash-safe:
 * enrolled (PENDING) at init time in {@link prepareStatsDb} and marked COMPLETE
 * inside the same transaction that applies the updates, so an interrupted run
 * rolls back and retries on the next init.
 */
function backfillAgentType(database: Database): void {
	if (readBackfillState(database, AGENT_TYPE_BACKFILL_KEY) !== BACKFILL_PENDING) return;

	const sessionFiles = database
		.prepare("SELECT DISTINCT session_file FROM messages UNION SELECT DISTINCT session_file FROM tool_calls")
		.all() as {
		session_file: string;
	}[];
	const updateMessages = database.prepare("UPDATE messages SET agent_type = ? WHERE session_file = ?");
	const updateToolCalls = database.prepare("UPDATE tool_calls SET agent_type = ? WHERE session_file = ?");
	const markComplete = database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		for (const { session_file } of sessionFiles) {
			const agentType = classifyAgentType(session_file);
			// Rows already default to 'main'; only non-main transcripts move.
			if (agentType !== "main") {
				updateMessages.run(agentType, session_file);
				updateToolCalls.run(agentType, session_file);
			}
		}
		markComplete.run(AGENT_TYPE_BACKFILL_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/**
 * One-shot collapse of forked-session duplicates that landed under the old
 * `UNIQUE(session_file, entry_id)`-only invariant. `SessionManager.fork()`
 * and `createBranchedSession()` deep-copy a parent's entries into the new
 * JSONL — same `entry_id`, `timestamp`, `model`, `responseId`, token counts,
 * cost — and the previous insert path counted both files toward request /
 * token / cost totals. The migration keeps the lowest-`id` row per
 * `(entry_id, timestamp)` group (almost always the parent — sessions are
 * filename-timestamped and sync processes them in name order, so the
 * originating file lands first) and drops every other copy. Same fix on
 * `user_messages` since forks copy user entries too. Idempotent and
 * crash-safe: enrolled at module-load via the `meta` sentinel, marked
 * COMPLETE inside the same transaction so an aborted run rolls back and
 * retries on the next init.
 */
function backfillForkDuplicates(database: Database): void {
	if (readBackfillState(database, FORK_DEDUPE_KEY) === BACKFILL_COMPLETE) return;

	const markComplete = database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		database.run(`
			DELETE FROM messages
			WHERE id NOT IN (
				SELECT MIN(id) FROM messages GROUP BY entry_id, timestamp
			)
		`);
		database.run(`
			DELETE FROM user_messages
			WHERE id NOT IN (
				SELECT MIN(id) FROM user_messages GROUP BY entry_id, timestamp
			)
		`);
		markComplete.run(FORK_DEDUPE_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/** The recorded state of one `meta` sentinel, or undefined when it was never enrolled. */
function readBackfillState(database: Database, key: string): string | undefined {
	const row = database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
	return row?.value;
}

function writeBackfillState(database: Database, key: string, value: string): void {
	database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

/**
 * One-shot wipe of `file_offsets` so the next sync re-parses every session from byte zero,
 * enrolled under `key` and idempotent through its `meta` sentinel.
 */
function resetFileOffsetsOnce(database: Database, key: string): void {
	if (!shouldResetBackfill(readBackfillState(database, key))) return;
	database.run("DELETE FROM file_offsets");
	writeBackfillState(database, key, BACKFILL_PENDING);
}

/**
 * Re-parse every session so that `parseSessionFile` emits a `UserMessageLink` for every
 * assistant->parent pair; `user_messages` is untouched, and the guarded `updateUserMessageLinks`
 * UPDATE fixes any row whose `model` was left NULL by the old in-pass-only linking logic.
 */
function repairUserMessageLinks(database: Database): void {
	resetFileOffsetsOnce(database, USER_MESSAGE_LINKS_REPAIR_KEY);
}

/**
 * Re-parse every session to re-derive `premium_requests` from recorded `service_tier_change`
 * entries. Earlier ingestions captured priority OpenAI traffic with `premium_requests = 0`
 * because the AI layer only set the field for GitHub Copilot traffic; the parser now folds
 * priority requests into the same counter, and the UPSERT in `insertMessageStats` brings the
 * messages table up to date without touching any other column.
 */
function backfillPriorityPremiumRequests(database: Database): void {
	resetFileOffsetsOnce(database, PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY);
}

/**
 * Insert user-message stats. Idempotent via UNIQUE(session_file, entry_id).
 * The `WHERE NOT EXISTS` clause matches {@link insertMessageStats}: forks
 * copy user entries verbatim into the child JSONL, so the same
 * `(entry_id, timestamp)` must not land twice across different session files.
 */
export function insertUserMessageStats(stats: UserMessageStats[]): number {
	if (!db || stats.length === 0) return 0;

	const stmt = db.prepare(`
		INSERT OR IGNORE INTO user_messages (
			session_file, entry_id, folder, timestamp, model, provider,
			chars, words, yelling, profanity, anguish,
			negation, repetition, blame
		)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE NOT EXISTS (
			SELECT 1 FROM user_messages
			WHERE entry_id = ? AND timestamp = ? AND session_file <> ?
		)
	`);

	let inserted = 0;
	const insert = db.transaction(() => {
		for (const s of stats) {
			const result = stmt.run(
				s.sessionFile,
				s.entryId,
				s.folder,
				s.timestamp,
				s.model,
				s.provider,
				s.chars,
				s.words,
				s.yelling,
				s.profanity,
				s.anguish,
				s.negation,
				s.repetition,
				s.blame,
				// `WHERE NOT EXISTS` binds: skip when a different session_file
				// already holds this (entry_id, timestamp).
				s.entryId,
				s.timestamp,
				s.sessionFile,
			);
			if (result.changes > 0) inserted++;
		}
	});
	insert();
	return inserted;
}

/**
 * Backfill the responding `model`/`provider` on user-message rows that were
 * persisted before their assistant reply was parsed (a side effect of
 * incremental `fromOffset` syncing: the `userByEntryId` map in
 * `parseSessionFile` only spans a single pass). Each row is updated at most
 * once because the `model IS NULL` guard short-circuits subsequent passes.
 *
 * Returns the number of rows actually updated.
 */
export function updateUserMessageLinks(links: UserMessageLink[]): number {
	if (!db || links.length === 0) return 0;

	const stmt = db.prepare(`
		UPDATE user_messages
		   SET model = ?, provider = ?
		 WHERE session_file = ? AND entry_id = ? AND model IS NULL
	`);

	let updated = 0;
	const apply = db.transaction(() => {
		for (const link of links) {
			const result = stmt.run(link.model, link.provider, link.sessionFile, link.entryId);
			if (result.changes > 0) updated++;
		}
	});
	apply();
	return updated;
}

const UNKNOWN_MODEL = "unknown";

interface BehaviorSeriesRow {
	bucket: number;
	model: string;
	provider: string;
	messages: number;
	yelling: number | null;
	profanity: number | null;
	anguish: number | null;
	negation: number | null;
	repetition: number | null;
	blame: number | null;
	chars: number | null;
}

/**
 * Daily behavioral time series, grouped by responding model+provider.
 */
export function getBehaviorTimeSeries(cutoff?: number | null): BehaviorTimeSeriesPoint[] {
	if (!db) return [];
	const hasCutoff = cutoff !== null && cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT
			(timestamp / ${DAY_MS}) * ${DAY_MS} as bucket,
			COALESCE(model, ?) as model,
			COALESCE(provider, ?) as provider,
			COUNT(*) as messages,
			SUM(yelling) as yelling,
			SUM(profanity) as profanity,
			SUM(anguish) as anguish,
			SUM(negation) as negation,
			SUM(repetition) as repetition,
			SUM(blame) as blame,
			SUM(chars) as chars
		FROM user_messages
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
		GROUP BY bucket, model, provider
		ORDER BY bucket ASC
	`);
	const rows = (
		hasCutoff ? stmt.all(UNKNOWN_MODEL, UNKNOWN_MODEL, cutoff) : stmt.all(UNKNOWN_MODEL, UNKNOWN_MODEL)
	) as BehaviorSeriesRow[];
	return rows.map(row => ({
		timestamp: row.bucket,
		model: row.model,
		provider: row.provider,
		messages: row.messages,
		yelling: row.yelling ?? 0,
		profanity: row.profanity ?? 0,
		anguish: row.anguish ?? 0,
		negation: row.negation ?? 0,
		repetition: row.repetition ?? 0,
		blame: row.blame ?? 0,
		chars: row.chars ?? 0,
	}));
}

interface BehaviorOverallRow {
	total_messages: number;
	total_yelling: number | null;
	total_profanity: number | null;
	total_anguish: number | null;
	total_negation: number | null;
	total_repetition: number | null;
	total_blame: number | null;
	total_chars: number | null;
	first_timestamp: number | null;
	last_timestamp: number | null;
}

/**
 * Overall behavioral totals across the cutoff window.
 */
export function getBehaviorOverall(cutoff?: number | null): BehaviorOverallStats {
	const empty: BehaviorOverallStats = {
		totalMessages: 0,
		totalYelling: 0,
		totalProfanity: 0,
		totalAnguish: 0,
		totalNegation: 0,
		totalRepetition: 0,
		totalBlame: 0,
		totalChars: 0,
		firstTimestamp: 0,
		lastTimestamp: 0,
	};
	if (!db) return empty;
	const hasCutoff = cutoff !== null && cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT
			COUNT(*) as total_messages,
			SUM(yelling) as total_yelling,
			SUM(profanity) as total_profanity,
			SUM(anguish) as total_anguish,
			SUM(negation) as total_negation,
			SUM(repetition) as total_repetition,
			SUM(blame) as total_blame,
			SUM(chars) as total_chars,
			MIN(timestamp) as first_timestamp,
			MAX(timestamp) as last_timestamp
		FROM user_messages
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
	`);
	const row = (hasCutoff ? stmt.get(cutoff) : stmt.get()) as BehaviorOverallRow | undefined;
	if (!row?.total_messages) return empty;
	return {
		totalMessages: row.total_messages,
		totalYelling: row.total_yelling ?? 0,
		totalProfanity: row.total_profanity ?? 0,
		totalAnguish: row.total_anguish ?? 0,
		totalNegation: row.total_negation ?? 0,
		totalRepetition: row.total_repetition ?? 0,
		totalBlame: row.total_blame ?? 0,
		totalChars: row.total_chars ?? 0,
		firstTimestamp: row.first_timestamp ?? 0,
		lastTimestamp: row.last_timestamp ?? 0,
	};
}

interface BehaviorByModelRow {
	model: string;
	provider: string;
	total_messages: number;
	total_yelling: number | null;
	total_profanity: number | null;
	total_anguish: number | null;
	total_negation: number | null;
	total_repetition: number | null;
	total_blame: number | null;
	total_chars: number | null;
	last_timestamp: number | null;
}

/**
 * Per-model behavioral totals over the cutoff window. "Unknown" represents
 * user messages that never received an assistant reply.
 */
export function getBehaviorByModel(cutoff?: number | null): BehaviorModelStats[] {
	if (!db) return [];
	const hasCutoff = cutoff !== null && cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT
			COALESCE(model, ?) as model,
			COALESCE(provider, ?) as provider,
			COUNT(*) as total_messages,
			SUM(yelling) as total_yelling,
			SUM(profanity) as total_profanity,
			SUM(anguish) as total_anguish,
			SUM(negation) as total_negation,
			SUM(repetition) as total_repetition,
			SUM(blame) as total_blame,
			SUM(chars) as total_chars,
			MAX(timestamp) as last_timestamp
		FROM user_messages
		${hasCutoff ? "WHERE timestamp >= ?" : ""}
		GROUP BY model, provider
		ORDER BY total_messages DESC
	`);
	const rows = (
		hasCutoff ? stmt.all(UNKNOWN_MODEL, UNKNOWN_MODEL, cutoff) : stmt.all(UNKNOWN_MODEL, UNKNOWN_MODEL)
	) as BehaviorByModelRow[];
	return rows.map(row => ({
		model: row.model,
		provider: row.provider,
		totalMessages: row.total_messages,
		totalYelling: row.total_yelling ?? 0,
		totalProfanity: row.total_profanity ?? 0,
		totalAnguish: row.total_anguish ?? 0,
		totalNegation: row.total_negation ?? 0,
		totalRepetition: row.total_repetition ?? 0,
		totalBlame: row.total_blame ?? 0,
		totalChars: row.total_chars ?? 0,
		lastTimestamp: row.last_timestamp ?? 0,
	}));
}

/**
 * Insert tool-call rows. Idempotent via UNIQUE(session_file, tool_call_id);
 * the `WHERE NOT EXISTS` guard mirrors {@link insertMessageStats}: forked
 * sessions deep-copy assistant entries (same `entry_id`, `timestamp`, and
 * tool-call ids under a new file), so first-write-wins across the lineage
 * keeps aggregates from double counting. Keyed on the assistant entry
 * identity, not the call id alone — provider call ids are not a global
 * namespace across unrelated sessions.
 */
export function insertToolCalls(calls: ToolCallStats[]): number {
	if (!db || calls.length === 0) return 0;

	const stmt = db.prepare(`
		INSERT OR IGNORE INTO tool_calls (
			session_file, entry_id, tool_call_id, folder, tool_name,
			model, provider, timestamp, agent_type, calls_in_turn, args_chars
		)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE NOT EXISTS (
			SELECT 1 FROM tool_calls
			WHERE entry_id = ? AND timestamp = ? AND tool_call_id = ? AND session_file <> ?
		)
	`);

	let inserted = 0;
	const insert = db.transaction(() => {
		for (const c of calls) {
			const result = stmt.run(
				c.sessionFile,
				c.entryId,
				c.toolCallId,
				c.folder,
				c.toolName,
				c.model,
				c.provider,
				c.timestamp,
				c.agentType,
				c.callsInTurn,
				c.argsChars,
				// `WHERE NOT EXISTS` binds: skip when a different session_file
				// already holds this (entry_id, timestamp, tool_call_id).
				c.entryId,
				c.timestamp,
				c.toolCallId,
				c.sessionFile,
			);
			if (result.changes > 0) inserted++;
		}
	});
	insert();
	return inserted;
}

/**
 * Attach result size / error flag to persisted tool-call rows. Results can
 * land in a later incremental sync pass than the call that produced them, so
 * this is an UPDATE keyed by (session_file, tool_call_id). The `IS NULL`
 * guard makes re-syncs idempotent; rows skipped by the fork guard simply
 * never match.
 */
export function updateToolResults(links: ToolResultLink[]): number {
	if (!db || links.length === 0) return 0;

	const stmt = db.prepare(`
		UPDATE tool_calls
		SET result_chars = ?, is_error = ?
		WHERE session_file = ? AND tool_call_id = ? AND result_chars IS NULL
	`);

	let updated = 0;
	const apply = db.transaction(() => {
		for (const link of links) {
			const result = stmt.run(link.resultChars, link.isError ? 1 : 0, link.sessionFile, link.toolCallId);
			updated += result.changes;
		}
	});
	apply();
	return updated;
}

/**
 * Shared SELECT list for tool aggregates. Real provider usage comes from the
 * invoking assistant turn (`messages` join) divided by `calls_in_turn`, so
 * per-tool token/cost shares stay additive across tools.
 */
const TOOL_AGGREGATE_COLUMNS = `
	COUNT(*) as calls,
	SUM(CASE WHEN t.is_error = 1 THEN 1 ELSE 0 END) as errors,
	SUM(t.args_chars) as args_chars,
	SUM(COALESCE(t.result_chars, 0)) as result_chars,
	SUM(COALESCE(m.total_tokens, 0) * 1.0 / t.calls_in_turn) as total_tokens_share,
	SUM(COALESCE(m.output_tokens, 0) * 1.0 / t.calls_in_turn) as output_tokens_share,
	SUM(COALESCE(m.cost_total, 0) / t.calls_in_turn) as cost_share,
	MAX(t.timestamp) as last_used
`;

interface ToolAggregateRow {
	tool_name: string;
	model?: string;
	provider?: string;
	calls: number;
	errors: number;
	args_chars: number | null;
	result_chars: number | null;
	total_tokens_share: number | null;
	output_tokens_share: number | null;
	cost_share: number | null;
	last_used: number;
}

function rowToToolUsage(row: ToolAggregateRow): ToolUsageStats {
	return {
		tool: row.tool_name,
		calls: row.calls,
		errors: row.errors,
		argsChars: row.args_chars ?? 0,
		resultChars: row.result_chars ?? 0,
		totalTokensShare: row.total_tokens_share ?? 0,
		outputTokensShare: row.output_tokens_share ?? 0,
		costShare: row.cost_share ?? 0,
		lastUsed: row.last_used,
	};
}

/**
 * Get tool usage aggregated by tool name.
 */
export function getToolStats(cutoff?: number): ToolUsageStats[] {
	if (!db) return [];

	const hasCutoff = cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT t.tool_name, ${TOOL_AGGREGATE_COLUMNS}
		FROM tool_calls t
		LEFT JOIN messages m ON m.session_file = t.session_file AND m.entry_id = t.entry_id
		${hasCutoff ? "WHERE t.timestamp >= ?" : ""}
		GROUP BY t.tool_name
		ORDER BY calls DESC
	`);

	const rows = (hasCutoff ? stmt.all(cutoff) : stmt.all()) as ToolAggregateRow[];
	return rows.map(rowToToolUsage);
}

/**
 * Get tool usage aggregated by (tool, model, provider).
 */
export function getToolStatsByModel(cutoff?: number): ToolModelStats[] {
	if (!db) return [];

	const hasCutoff = cutoff !== undefined && cutoff > 0;
	const stmt = db.prepare(`
		SELECT t.tool_name, t.model, t.provider, ${TOOL_AGGREGATE_COLUMNS}
		FROM tool_calls t
		LEFT JOIN messages m ON m.session_file = t.session_file AND m.entry_id = t.entry_id
		${hasCutoff ? "WHERE t.timestamp >= ?" : ""}
		GROUP BY t.tool_name, t.model, t.provider
		ORDER BY calls DESC
	`);

	const rows = (hasCutoff ? stmt.all(cutoff) : stmt.all()) as ToolAggregateRow[];
	return rows.map(row => ({
		...rowToToolUsage(row),
		model: row.model ?? "",
		provider: row.provider ?? "",
	}));
}

/**
 * Get tool-call time series (one point per bucket per tool).
 */
export function getToolTimeSeries(days = 14, cutoff?: number | null, bucketMs = DAY_MS): ToolTimeSeriesPoint[] {
	const rows = bucketedRows<{ bucket: number; tool_name: string; calls: number; errors: number }>(
		"tool_calls",
		"tool_name, COUNT(*) as calls, SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END) as errors",
		"tool_name",
		days * DAY_MS,
		cutoff,
		bucketMs,
	);
	return rows.map(row => ({
		timestamp: row.bucket,
		tool: row.tool_name,
		calls: row.calls,
		errors: row.errors,
	}));
}
