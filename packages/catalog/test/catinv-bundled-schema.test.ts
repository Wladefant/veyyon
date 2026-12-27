/**
 * WHY: every bundled models.json row must round-trip the one Model constructor,
 * because the registry builds rows LAZILY and a malformed row only detonates
 * when a user opens that provider. This is the incident class of
 * openrouter-pricing-nan (a NaN price shipped in the bundle and was read as a
 * real number downstream) and of every generator regression that writes a row
 * shape `buildModel` never validates: a typo'd `api` silently resolves
 * `compat: undefined` and breaks wire dispatch, a new generator field that is
 * not in the ModelSpec vocabulary rides the `{...spec}` spread into runtime
 * models unnoticed, and a zeroed/negative limit poisons context budgeting.
 *
 * These are sweep guards, not samples: each assertion collects EVERY offender
 * across all bundled rows and fails with the full list, so a regen that breaks
 * N rows names all N.
 *
 * Deliberately NOT asserted: `maxTokens <= contextWindow`. 26 bundled rows
 * carry upstream models.dev data where the declared output cap exceeds the
 * declared context (e.g. `huggingface/Sao10K/L3-8B-Stheno-v3.2` 32000 > 8192,
 * `aimlapi/gpt-3.5-turbo-0613` 4096 > 4095). The generator copies upstream
 * limits faithfully, so whether to clamp is a product decision, not a bug this
 * suite can pin.
 */
import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { isEffort } from "../src/effort";
import MODELS from "../src/models.json" with { type: "json" };
import {
	type Api,
	KNOWN_APIS,
	MODEL_KINDS,
	type ModelSpec,
	modelKind,
	RUNNER_APIS,
	type WebSearchGrounding,
} from "../src/types";

/**
 * Runtime-only ModelSpec keys that the bundled catalog must never carry
 * (`accountAccess` is per-signed-in-account discovery data, stripped before
 * bundling in `generate-models.ts`).
 */
type RuntimeOnlySpecKey = "accountAccess";

/**
 * The bundled ModelSpec vocabulary (`types.ts`, the `ModelSpec` interface minus
 * runtime-only keys). Exhaustively typed against `ModelSpec` so adding a field
 * to `Model` / `ModelSpec` fails type-checking here until it is either admitted
 * or explicitly classified as runtime-only. The generator may only write these
 * keys: `buildModel` spreads the raw spec, so an unknown key would silently
 * become a runtime model field nothing reads.
 */
const SPEC_KEYS: Record<Exclude<keyof ModelSpec, RuntimeOnlySpecKey>, true> = {
	id: true,
	kind: true,
	webSearch: true,
	requestModelId: true,
	reasoningMode: true,
	name: true,
	api: true,
	provider: true,
	baseUrl: true,
	reasoning: true,
	input: true,
	imageInputDecoder: true,
	supportsTools: true,
	gitlabDuoWorkflowRootNamespaceId: true,
	cursorMaxMode: true,
	cost: true,
	pricing: true,
	longContextCost: true,
	premiumMultiplier: true,
	contextWindow: true,
	maxContextWindow: true,
	serviceTierCost: true,
	maxTokens: true,
	omitMaxOutputTokens: true,
	headers: true,
	transport: true,
	preferWebsockets: true,
	useResponsesLite: true,
	contextPromotionTarget: true,
	compactionModel: true,
	priority: true,
	thinking: true,
	reasoningOptions: true,
	compat: true,
	applyPatchToolType: true,
	isOAuth: true,
};
const SPEC_KEY_SET: ReadonlySet<string> = new Set(Object.keys(SPEC_KEYS));

const KNOWN_API_SET: ReadonlySet<string> = new Set(KNOWN_APIS);
const RUNNER_API_SET: ReadonlySet<string> = new Set(RUNNER_APIS);
const MODEL_KIND_SET: ReadonlySet<string> = new Set(MODEL_KINDS);

/** Exhaustive over `WebSearchGrounding` so adding a grounding transport updates validation. */
const WEB_SEARCH_GROUNDINGS: Record<WebSearchGrounding, true> = {
	gemini: true,
	anthropic: true,
	codex: true,
	xai: true,
	openrouter: true,
};
const WEB_SEARCH_GROUNDING_SET: ReadonlySet<string> = new Set(Object.keys(WEB_SEARCH_GROUNDINGS));

const COST_BUCKETS = ["cacheRead", "cacheWrite", "input", "output"];

interface Row {
	provider: string;
	key: string;
	row: Record<string, unknown>;
}

function allRows(): Row[] {
	const out: Row[] = [];
	for (const [provider, section] of Object.entries(
		MODELS as Record<string, Record<string, Record<string, unknown>>>,
	)) {
		for (const [key, row] of Object.entries(section)) {
			out.push({ provider, key, row });
		}
	}
	return out;
}

const label = (r: Row) => `${r.provider}/${r.key}`;

function unknownSpecKeys(rowLabel: string, row: Record<string, unknown>): string[] {
	return Object.keys(row)
		.filter(key => !SPEC_KEY_SET.has(key))
		.map(key => `${rowLabel}: unknown key "${key}"`);
}

function enumAndScalarProblems(rowLabel: string, row: Record<string, unknown>): string[] {
	const problems: string[] = [];
	if (row.kind !== undefined && (typeof row.kind !== "string" || !MODEL_KIND_SET.has(row.kind))) {
		problems.push(`${rowLabel}: kind=${String(row.kind)}`);
	}
	const isNonChatRunner = typeof row.kind === "string" && MODEL_KIND_SET.has(row.kind) && row.kind !== "chat";
	if (typeof row.api !== "string") {
		problems.push(`${rowLabel}: api=${String(row.api)}`);
	} else if (!KNOWN_API_SET.has(row.api)) {
		if (RUNNER_API_SET.has(row.api)) {
			if (!isNonChatRunner) {
				problems.push(`${rowLabel}: runner api=${row.api} requires a non-chat kind`);
			}
		} else {
			problems.push(`${rowLabel}: api=${row.api}`);
		}
	}
	if (
		row.webSearch !== undefined &&
		(typeof row.webSearch !== "string" || !WEB_SEARCH_GROUNDING_SET.has(row.webSearch))
	) {
		problems.push(`${rowLabel}: webSearch=${String(row.webSearch)}`);
	}
	if (typeof row.reasoning !== "boolean") problems.push(`${rowLabel}: reasoning=${String(row.reasoning)}`);
	if (typeof row.name !== "string" || row.name.length === 0) problems.push(`${rowLabel}: bad name`);
	return problems;
}

describe("every bundled row is filed under its own identity", () => {
	it("row.id matches the object key and row.provider matches the section key", () => {
		const offenders = allRows().flatMap(r => {
			const problems: string[] = [];
			if (r.row.id !== r.key) problems.push(`${label(r)}: id=${String(r.row.id)}`);
			if (r.row.provider !== r.provider) problems.push(`${label(r)}: provider=${String(r.row.provider)}`);
			return problems;
		});
		expect(offenders).toEqual([]);
	});
});

describe("every bundled row uses only the ModelSpec vocabulary", () => {
	it("carries no key the Model interface does not declare", () => {
		const offenders = allRows().flatMap(r => unknownSpecKeys(label(r), r.row));
		expect(offenders).toEqual([]);
	});
});

describe("every bundled row carries valid enum and scalar fields", () => {
	it("api is a KnownApi or non-chat RunnerApi, kind and webSearch are valid, reasoning is boolean, name is non-empty", () => {
		const offenders = allRows().flatMap(r => enumAndScalarProblems(label(r), r.row));
		expect(offenders).toEqual([]);
	});

	it("baseUrl is a string, empty only for azure whose deployment host resolves at runtime", () => {
		const offenders = allRows().flatMap(r => {
			if (typeof r.row.baseUrl !== "string") return [`${label(r)}: baseUrl=${String(r.row.baseUrl)}`];
			if (r.row.baseUrl.length === 0 && r.provider !== "azure") {
				return [`${label(r)}: empty baseUrl on a provider whose host is not runtime-resolved`];
			}
			return [];
		});
		expect(offenders).toEqual([]);
	});

	it("input is a non-empty array of text/image/video", () => {
		const offenders = allRows().flatMap(r => {
			const input = r.row.input;
			if (!Array.isArray(input) || input.length === 0) return [`${label(r)}: input=${JSON.stringify(input)}`];
			if (input.some(v => v !== "text" && v !== "image" && v !== "video")) {
				return [`${label(r)}: input=${JSON.stringify(input)}`];
			}
			return [];
		});
		expect(offenders).toEqual([]);
	});
});

describe("every bundled row carries structurally valid cost and limits", () => {
	it("cost is exactly the four buckets, each a finite non-negative number", () => {
		const offenders = allRows().flatMap(r => {
			const cost = r.row.cost as Record<string, unknown> | undefined;
			if (cost === undefined || cost === null || typeof cost !== "object" || Array.isArray(cost)) {
				return [`${label(r)}: cost=${JSON.stringify(cost)}`];
			}
			const keys = Object.keys(cost).sort();
			if (keys.length !== 4 || keys.some((k, i) => k !== COST_BUCKETS[i])) {
				return [`${label(r)}: cost keys=${keys.join(",")}`];
			}
			return Object.entries(cost).flatMap(([bucket, value]) =>
				typeof value !== "number" || !Number.isFinite(value) || value < 0
					? [`${label(r)}: cost.${bucket}=${String(value)}`]
					: [],
			);
		});
		expect(offenders).toEqual([]);
	});

	it("contextWindow and maxTokens are null or finite positive numbers", () => {
		const offenders = allRows().flatMap(r =>
			(["contextWindow", "maxTokens"] as const).flatMap(field => {
				const value = r.row[field];
				if (value === null) return [];
				if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
					return [`${label(r)}: ${field}=${String(value)}`];
				}
				return [];
			}),
		);
		expect(offenders).toEqual([]);
	});

	it("headers, when present, is a record of strings", () => {
		const offenders = allRows().flatMap(r => {
			const headers = r.row.headers as Record<string, unknown> | undefined;
			if (headers === undefined) return [];
			if (headers === null || typeof headers !== "object" || Array.isArray(headers)) {
				return [`${label(r)}: headers=${JSON.stringify(headers)}`];
			}
			return Object.values(headers).some(v => typeof v !== "string") ? [`${label(r)}: non-string header value`] : [];
		});
		expect(offenders).toEqual([]);
	});

	it("reasoningOptions, when present, declares only real effort levels", () => {
		const offenders = allRows().flatMap(r => {
			const ro = r.row.reasoningOptions as { efforts?: unknown; noEffortControl?: unknown } | undefined;
			if (ro === undefined) return [];
			if (ro === null || typeof ro !== "object" || Array.isArray(ro)) {
				return [`${label(r)}: reasoningOptions=${JSON.stringify(ro)}`];
			}
			const problems: string[] = [];
			if (ro.efforts !== undefined) {
				if (!Array.isArray(ro.efforts) || ro.efforts.some(e => !isEffort(e))) {
					problems.push(`${label(r)}: reasoningOptions.efforts=${JSON.stringify(ro.efforts)}`);
				}
			}
			if (ro.noEffortControl !== undefined && typeof ro.noEffortControl !== "boolean") {
				problems.push(`${label(r)}: reasoningOptions.noEffortControl=${String(ro.noEffortControl)}`);
			}
			return problems;
		});
		expect(offenders).toEqual([]);
	});
});

describe("every bundled row round-trips the one Model constructor", () => {
	it("buildModel accepts every row and preserves its declared facts", () => {
		const offenders = allRows().flatMap(r => {
			try {
				const built = buildModel(r.row as unknown as ModelSpec<Api>);
				const problems: string[] = [];
				if (built.id !== r.row.id || built.provider !== r.row.provider) {
					problems.push(`${label(r)}: builder drifted identity`);
				}
				if (built.contextWindow !== r.row.contextWindow || built.maxTokens !== r.row.maxTokens) {
					problems.push(`${label(r)}: builder rewrote declared limits`);
				}
				if (modelKind(built) !== modelKind(r.row as Pick<ModelSpec, "kind">)) {
					problems.push(`${label(r)}: builder drifted kind`);
				}
				if (r.row.webSearch !== undefined && built.webSearch !== r.row.webSearch) {
					problems.push(`${label(r)}: builder drifted webSearch`);
				}
				return problems;
			} catch (error) {
				return [`${label(r)}: buildModel threw: ${(error as Error).message}`];
			}
		});
		expect(offenders).toEqual([]);
	});
});

describe("schema predicates reject unknown keys, invalid grounding, and misclassified runner apis", () => {
	it("rejects unknown and runtime-only keys while accepting declared ModelSpec keys including webSearch", () => {
		expect(unknownSpecKeys("openrouter/probe", { id: "probe", webSearch: "openrouter" })).toEqual([]);
		expect(
			unknownSpecKeys("openai-codex/probe", {
				id: "probe",
				accountAccess: { acct: { listed: true } },
				unexpectedKey: true,
			}),
		).toEqual(['openai-codex/probe: unknown key "accountAccess"', 'openai-codex/probe: unknown key "unexpectedKey"']);
	});

	it("rejects unknown apis, runner apis on chat rows, and invalid kind or webSearch values", () => {
		expect(
			enumAndScalarProblems("local/kokoro", {
				api: "local-inference",
				kind: "tts",
				reasoning: false,
				name: "Kokoro",
			}),
		).toEqual([]);
		expect(
			enumAndScalarProblems("openrouter/probe", {
				api: "openrouter",
				webSearch: "openrouter",
				reasoning: true,
				name: "Probe",
			}),
		).toEqual([]);
		expect(
			enumAndScalarProblems("local/chat-leak", {
				api: "local-inference",
				reasoning: false,
				name: "Leak",
			}),
		).toEqual(["local/chat-leak: runner api=local-inference requires a non-chat kind"]);
		expect(
			enumAndScalarProblems("web/chat-leak", {
				api: "web-search",
				kind: "chat",
				reasoning: false,
				name: "Leak",
			}),
		).toEqual(["web/chat-leak: runner api=web-search requires a non-chat kind"]);
		expect(
			enumAndScalarProblems("acme/typo", {
				api: "openai-completins",
				kind: "bogus",
				webSearch: "bing",
				reasoning: false,
				name: "Typo",
			}),
		).toEqual(["acme/typo: kind=bogus", "acme/typo: api=openai-completins", "acme/typo: webSearch=bing"]);
	});
});
