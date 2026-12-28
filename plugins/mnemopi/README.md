# @veyyon/mnemopi

Local SQLite memory engine for Veyyon agents.

Provides local memory storage with vector embeddings, full-text search, and SQLite persistence.

- `Mnemopi`, a small facade for remember/recall/stats/sleep workflows.
- `BeamMemory`, the lower-level working/episodic memory engine.
- MCP tool definitions and a dispatcher for host integrations.
- Optional local ONNX embeddings through `fastembed` and optional OpenAI-compatible embedding/LLM endpoints.

The package does not bundle or download a local GGUF LLM. LLM paths are host-backend or OpenAI-compatible remote only; when no LLM is configured, deterministic heuristic paths are used.

## Basic use

```ts
import { Mnemopi } from "@veyyon/mnemopi";

const memory = new Mnemopi({ dbPath: "./mnemopi.db", bank: "project" });
const id = memory.remember("The deployment target is stable-cluster.", {
	source: "notes",
	importance: 0.8,
	veracity: "true",
});

const results = await memory.recall("deployment target", 5);
console.log(id, results[0]?.content);

memory.close();
```

## Shared episodes and architectural truths

`memory.shared` is a library API on `Mnemopi`. Applications can share structured records through a bank's SQLite connection without an embedding service. The coding agent and MCP tools do not call this API. Ordinary `remember` and text `recall` keep their existing behavior.

```ts
import { Mnemopi } from "@veyyon/mnemopi";

const memory = new Mnemopi({ dbPath: "./team.db", noEmbeddings: true });
const createdAt = new Date().toISOString();
memory.shared.recordEpisode({
	id: "review-42", agentId: "reviewer", sessionId: "session-7", project: "editor",
	summary: "Reviewed the cache policy.", decisions: ["Keep the cache local."],
	files: ["src/cache.ts"], issueRefs: ["editor#42"], outcome: "accepted",
	confidence: 0.9, createdAt, tags: ["storage"],
});
memory.shared.recordTruth({
	id: "cache-1", project: "editor", subject: "cache", predicate: "scope", object: "local",
	provenance: [{ kind: "file", ref: "src/cache.ts" }, { kind: "issue", ref: "editor#42" }],
	status: "active", confidence: 0.9, createdAt, updatedAt: createdAt, tags: ["storage"],
});
const decisions = memory.shared.recallEpisodes({ project: "editor", tag: "storage", limit: 5 });
const facts = memory.shared.queryTruths({ subject: "cache", issueRef: "editor#42" });
const snapshot = memory.shared.exportJsonl();
memory.close();
```

- Supply stable IDs per record kind, UTC timestamps in `Date.toISOString()` format and confidence from 0 to 1. Each provenance item has a `kind` of `file`, `symbol`, `issue`, `pr` or `agent` and a nonblank `ref`. Omit a truth's project for a bank-wide fact. Use a project filter for project-only recall.
- You can edit a current local episode under the same ID while keeping its agent, session, project, creation time and predecessor. Once shared, revise it under a new ID with `supersedesId` pointing to the current episode in that project. An in-place edit conflicts with any peer that holds a different copy of that ID.
- At most one truth can be active per project, subject and predicate. Update its evidence or confidence under the same ID with a later `updatedAt`. Replace a conflicting fact with `recordTruth(newFact, { supersedesId: oldId })`, or withdraw it with `retractTruth(id, updatedAt)`. Each transition must be newer than its predecessor.
- Retrying a write is safe while its result still matches the stored record. A retraction retry must use the same timestamp. Retrying a replacement after its successor has itself been revised or retired can fail.
- Both queries accept `project`, `tag`, `issueRef`, inclusive `since` and `minConfidence`, and `limit`. Matches are exact. Results rank by descending confidence, newest timestamp (episode creation or truth update), then ascending ID. Set `includeHistory: true` to see earlier revisions and withdrawals.

### Snapshot format

Pass the string from `exportJsonl()` to another bank's `shared.importJsonl(snapshot)`. The first line is `{"format":"veyyon.shared-memory","version":1,"episodes":1,"truths":1}` with the actual record counts. Each following line contains `{"kind":"episode","record":...}` or `{"kind":"truth","record":...}`. Export includes all history, sorted by kind then ID, with LF line endings. Share only banks whose contents the recipient may read.

Imports accept either record order. Every link must have its target in the snapshot. Replaying the same snapshot makes no additional writes. For an active truth, a newer evidence update wins. Different updates at the same time conflict. Older active versions cannot revive a retired truth. If two banks independently retract the same truth and only the retraction times differ, both keep the later timestamp on import.

Malformed input, conflicting identities and forks reject the entire batch, including unrelated records. For example, two different successors, two retractions with different evidence, or an evidence update at or after a peer's retraction all conflict. The error identifies the conflicting record. The library has no API to merge divergent histories or edit a retired truth. Retrying the same full snapshot will keep failing until the banks agree on that history.

### Exchanging around a conflicted truth

A truth can fork permanently, for example when one bank adds evidence and then retracts it while another retracts the original. To exchange everything else, have the sender leave out the truth named in the error:

```ts
const { jsonl, excludedTruthIds } = sender.shared.exportJsonlExcluding(["cache-1"]);
receiver.shared.importJsonl(jsonl);
```

1. Call `exportJsonlExcluding` on the bank whose snapshot was rejected, with the truth ID from the error. An error that gives only a line number means the snapshot is malformed. Episode conflicts cannot be excluded.
2. Import the result. If it names another truth, add that ID to the same list and export again from the sender.
3. Repeat in the other direction. Each bank can only name truths it holds.
4. Record `excludedTruthIds`. It lists every omitted truth, including all earlier and later revisions linked to a named one.

Both banks keep their own copies of the omitted truths, and those copies stay different. The snapshot itself does not say that it is partial, and its header counts only the records it contains. Episodes are always exported in full. An unknown ID throws. `exportJsonl` and `importJsonl` are unchanged: a full snapshot with a conflict still imports nothing.

## Configuration

`Mnemopi` accepts LLM and embedding options directly. `MNEMOPI_*` environment variables remain fallbacks/defaults when the matching constructor option is omitted.

```ts
import { Mnemopi } from "@veyyon/mnemopi";
import type { Model } from "@veyyon/ai";

const ftsOnly = new Mnemopi({ noEmbeddings: true });

const remoteEmbeddings = new Mnemopi({
	embeddingModel: "text-embedding-3-small",
	embeddingApiUrl: "https://api.openai.com/v1",
	embeddingApiKey: process.env.OPENAI_API_KEY,
});

const remoteLlm = new Mnemopi({
	llm: {
		baseUrl: "https://api.openai.com/v1",
		apiKey: process.env.OPENAI_API_KEY,
		model: "gpt-4.1-mini",
	},
	// Equivalent aliases: llmBaseUrl, llmApiKey, llmModel.
});

declare const smolModel: Model;
const piAiLlm = new Mnemopi({ llm: smolModel });
const dynamicLlm = new Mnemopi({
	llm: async (prompt, opts) => {
		const token = await getFreshOauthToken();
		return await completeWithPiAi(prompt, {
			token,
			maxTokens: opts?.maxTokens,
			temperature: opts?.temperature,
		});
	},
});
```

### Banks and host scoping

`Mnemopi` itself exposes banks directly through constructor options such as `bank`; it does not hard-code coding-agent project scoping.

The coding agent configures `mnemopi.scoping` over constructor options:

- `global`: one shared bank
- `per-project`: isolated project memory
- `per-project-tagged`: project-local writes plus global recall visibility

In `per-project-tagged` mode, project-local retention is combined with global recall visibility.
Common environment fallbacks:

- `MNEMOPI_DATA_DIR` / `MNEMOPI_DB_PATH`: default storage location.
- `MNEMOPI_NO_EMBEDDINGS=1`: force FTS-only recall.
- `MNEMOPI_EMBEDDING_MODEL`: defaults to `BAAI/bge-small-en-v1.5`.
- `MNEMOPI_EMBEDDING_API_URL` and `MNEMOPI_EMBEDDING_API_KEY`: OpenAI-compatible embedding endpoint.
- `MNEMOPI_LLM_ENABLED=1`, `MNEMOPI_LLM_BASE_URL`, `MNEMOPI_LLM_API_KEY`, `MNEMOPI_LLM_MODEL`: OpenAI-compatible LLM endpoint.

Local embeddings use the `fastembed` npm package. Its default `BGESmallENV15` model is 384-dimensional and uses the package's CLS pooling plus vector normalization path. Local GGUF LLMs are not available in this package.

## Commands

```sh
mnemopi remember "Use stable-cluster for production deploys"
mnemopi recall "production deploy target"
mnemopi stats
mnemopi sleep
```

## Tests

```sh
bun --cwd plugins/mnemopi test
bun --cwd plugins/mnemopi run check
```
