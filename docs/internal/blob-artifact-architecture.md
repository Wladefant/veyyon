# Blob and artifact storage architecture

This document describes how coding-agent stores large payloads outside session JSONL — images and oversized text externalized losslessly to content-addressed blobs, and spilled tool output written to session artifact files — and how internal URLs (`artifact://`, `agent://`) resolve back to stored data.

## Why two storage systems exist

The runtime uses two different persistence mechanisms for different data shapes:

- **Content-addressed blobs** (`blob:sha256:<hash>` for images, `blobtext:sha256:<hash>` for text): profile-level storage used to externalize large payloads out of persisted session entries — image base64 and provider image data URLs (`blob:`), and any oversized string field such as a large tool result (`blobtext:`). The two namespaces are disjoint (`blobtext:` does not start with `blob:`) but share one on-disk store, so both are protected together by GC. Externalization is lossless: the full bytes live in the blob file and the JSONL line keeps only the short ref, restored exactly on load.
- **Session-scoped artifacts** (files under `<sessionFile-without-.jsonl>/`): per-session text files used for full tool outputs and agent outputs.

They are intentionally separate:

- blob storage optimizes deduplication and stable references by content hash,
- artifact storage optimizes append-only session tooling and human/tool retrieval by local IDs.

## Storage boundaries and on-disk layout

### Blob store boundary (global)

`SessionManager` selects its `BlobStore` from the session file's location (`blobsDirForSessionDir`): the `blobs` directory beside the `sessions` root that holds the file. A file outside any `sessions` root, or under a root with no `blobs` directory beside it, uses the active profile's store (`getBlobsDir()`). A session file opened from another profile therefore reads and writes that profile's store, where that profile's garbage collection counts its payloads as referenced. Blob files live in that shared directory, not in a session folder.

Blob file naming:

- file path: `<blobsDir>/<sha256-hex>`
- canonical file has no extension; when an extension is supplied (image MIME type), a typed sidecar `<sha256-hex>.<ext>` is hardlinked (or copied) next to it so OS openers can type-detect
- reference string stored in entries: `blob:sha256:<sha256-hex>`

Implications:

- same binary content across sessions that share a store resolves to the same hash/path,
- writes are idempotent at the content level,
- blobs can outlive any individual session file.

## Artifact boundary (session-local)

`ArtifactManager` derives artifact directory from session file path:

- session file: `.../<timestamp>_<sessionId>.jsonl`
- artifacts directory: `.../<timestamp>_<sessionId>/` (strip `.jsonl`)

Artifact types share this directory:

- truncated tool output files: `<numericId>.<toolType>.log` (for `artifact://`)
- agent output files: `<outputId>.md` (for `agent://`)
- agent session JSONL sidecars: `<outputId>.jsonl` when task execution receives an artifacts directory

Agents can adopt the parent `ArtifactManager`; in that case parent and agent tree share one artifact directory and numeric artifact ID space.

### First-use artifact durability

On first use, `ArtifactManager` creates the session sidecar directory and flushes the parent session directory before reserving an artifact ID or returning a file-backed reference. Each artifact write then flushes its file and the sidecar directory through the shared atomic writer. A supported parent-directory flush failure refuses allocation/publication; unsupported directory handles retain the shared helper's platform behavior. In particular, Windows directory-entry durability is not claimed to be POSIX-equivalent.


A live `SessionManager.fork()` refuses before publishing when the effective (possibly adopted) artifact directory is different from the current JSONL file's own sidecar. A child JSONL nested in its parent's artifact tree must not copy a stale, same-numbered child sidecar as though it were the parent's evidence, or recursively copy the parent's tree into its own descendant. This is a conservative **unsupported-adopted-fork** boundary, not a promise to import shared-parent artifacts. Historical `forkFrom()` has only the persisted source filename, not the running `ArtifactManager` ownership; resolving that separate provenance contract requires explicit mapping and qualification rather than guessing a parent directory.

**Required fork-copy durability contract:** A live fork must not publish its child JSONL until the copied artifact sidecar is durable. A successful `fs.promises.cp`, a byte-for-byte hash comparison, or a later fsync of the child JSONL does not flush the copied artifact files. Before publication, flush every copied regular file, then copied directories deepest-first, the sidecar root, and its parent session directory. If a supported flush fails, abort before child-JSONL publication and leave the original session and source artifact tree unchanged. Directory-entry flush is platform-dependent; unsupported Windows directory-fsync behavior must remain an explicit limitation and separate host qualification, not be reported as POSIX-equivalent durability.

**Current implementation:** After copying, inventorying, and byte-comparing the sidecar, the fork flushes every copied regular file before flushing copied directories deepest-first, the sidecar root, and the parent session directory. A file or supported directory flush failure aborts before child-JSONL publication. These checks narrow substitution windows; they do not provide an interprocess lock or eliminate a peer mutation after the final verification. On Windows, copied files are flushed through a write-only handle (so a read-only copy fails closed), but this portable path does not attempt directory-entry fsync; Windows namespace durability remains a separate host/API qualification and is not claimed as POSIX-equivalent. See [Node.js `FileHandle.sync()`](https://nodejs.org/api/fs.html#filehandlesync) and [Microsoft `FlushFileBuffers`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers) for the platform flush contracts.

## ID and name allocation schemes

### Blob IDs: content hash

`BlobStore.put()` / `putSync()` computes SHA-256 over the bytes it is given and returns:

- `hash`: hex digest,
- `path`: `<blobsDir>/<hash>`,
- `displayPath`: `<blobsDir>/<hash>.<ext>` when an extension was supplied, otherwise the canonical path,
- `ref`: `blob:sha256:<hash>`.

No session-local counter is used.

### Artifact IDs: session-local monotonic integer

`ArtifactManager` scans published numeric logs and any remaining legacy reservation directories on first allocation. It starts above both and any next ID recorded in `.artifact-sequence`. A missing, invalid, or older legacy sequence does not lower this starting point.

Allocation behavior:

- file format: `{id}.{toolType}.log`
- IDs are sequential strings (`"0"`, `"1"`, ...)
- a supported directory flush must succeed before the allocator returns an ID
- a missing or failed payload write does not release its ID
- the directory is created lazily on first save/allocation

Upgrading a store to the v2 markerless write gate is an **explicit per-store step** via `upgradeArtifactStore(dir)` or `retireLegacyArtifactMarkers(dir, { dryRun: false, upgradeIfNeeded: true })`.

- On an **ungated** store (no `.artifact-sequence/record.json` v2 gate directory yet, and no interrupted `.artifact-sequence.upgrade` stage), ordinary `ArtifactManager` allocation preserves the Release 1 protocol: it reserves each ID with a `.artifact-id-<id>` directory and updates the plain-text `.artifact-sequence` file under `.artifact-sequence.lock`. Pre-Release-1 (`<= v1.12.5`) writers that only call `mkdir(".artifact-id-<id>")` therefore cannot allocate a colliding ID or overwrite Release 2 artifacts on an ungated store.
- Once a store is **explicitly upgraded**, `.artifact-sequence/` becomes a directory write gate holding one durable reservation record (`.artifact-sequence/record.json`, `{ "version": 2, "nextId": <n> }`). Under the shared `.artifact-sequence.lock`:
  - Release 1 (`v1.12.6`–`v1.12.8`) writers — both live processes started before upgrade and rolled-back binaries — open `.artifact-sequence` as a regular file and fail immediately with `EISDIR` before creating any `.artifact-id-<id>` directory or mutating any artifact.
  - Release 2 writers validate `.artifact-sequence/record.json` strictly and fail closed (`ArtifactStoreCompatibilityError`) on unknown store versions, missing or malformed records, symlinks, or hard-linked records, and clean up stray `.record.json.*.tmp` files left by crashed writes.
  - New reservations on an upgraded store atomically advance `.artifact-sequence/record.json` (with bounded synchronous Windows `EPERM`/`EBUSY`/`EACCES` rename retries) without creating per-ID `.artifact-id-<id>` directories, including when a subsequent payload write fails or no payload is written.
  - Upgrading from a legacy store stages `.artifact-sequence.upgrade/record.json` and flushes it before removing a legacy `.artifact-sequence` file and renaming the gate directory into place, so a crash mid-upgrade completes safely on restart and preserves the highest reserved ID.
- When relocating/merging occupied artifact directories (`FileSessionStorage.moveSessionWithArtifacts`), sequence metadata is merged under `.artifact-sequence.lock` rather than overwritten or dropped: an active v2 gate on either side is preserved, and `nextId` is raised to `max(sourceNextId, destNextId, maxFileId + 1, maxMarkerId + 1)`. During `/fork` (`AgentSession.fork` -> `SessionManager.fork`), the source artifact tree (including any active `.artifact-sequence/` v2 gate) is copied into a fresh, empty destination directory before publication so the fork inherits the gate and sequence floor without overwriting an existing store.

Ordinary allocation never deletes pre-existing historical `.artifact-id-<id>` markers. Explicit retirement runs through `retireLegacyArtifactMarkers(dir, options)`, which defaults to `dryRun: true` (read-only inspection under `.artifact-sequence.lock`). Live retirement (`dryRun: false`) requires an active v2 write gate (unless `upgradeIfNeeded: true`), durably persists `record.json` above all published logs and markers under lock before removing the first marker, never performs unlocked reads of `record.json` during marker removal (re-verifying the gate under lock only at bounded batch checkpoints so concurrent `allocateId()` calls never race), deletes only empty plain directories via non-recursive `rmdir`, skips symlinks and non-empty directories, and is restart-safe across interruptions. Do not upgrade an existing store to markerless writes or remove historical markers from any operator store while pre-Release-1 (`<= v1.12.5`) processes or rollback binaries can still open it, and never retire historical markers from an operator store without explicit approval for that store ([cutover issue #1384](https://github.com/Wladefant/veyyon/issues/1384)).

Non-persistent sessions without an adopted manager can store `saveArtifact(...)` content in memory under numeric IDs, but `artifact://` resolution is file-backed through registered artifact directories.

### Agent output IDs (`agent://`)

`AgentOutputManager` allocates IDs for agent outputs from the requested name, used verbatim the first time and suffixed (`-2`, `-3`, …) only when the same name repeats (e.g. `Anna`, `Anna-2`). Nested outputs are grouped under the parent prefix (e.g. `Parent.Child`). It scans existing `.md` files on initialization so a resumed session never reuses a name that would clobber a prior output.

## Persistence dataflow

### 1) Session entry persistence rewrite path

Before a session entry is written, incremental append (`#appendToSessionFile`) or a full-file rewrite (`#rewriteSynchronously` / `#rewriteAtomically`), `SessionManager` serializes it through `#lineFor()`, which runs `prepareEntryForPersistence()` over the persistence pipeline. An atomic rewrite that names the entries it changed keeps the published lines before the earliest of them byte for byte (`#tailRewritePlan`, `SessionStorage.rewriteTailAtomic`), so only the entries from that one on pass through `#lineFor()` again.

Key behaviors:

1. **Reasoning-signature dedup** (`stripReplayedReasoningSignatures`): assistant thinking blocks whose `thinkingSignature` reasoning item is already carried verbatim in the OpenAI Responses `providerPayload.items` drop the duplicate signature from the serialized line (matched on `encrypted_content`, else item `id`); the in-memory entry is untouched.
2. **Large string externalization**: strings over `MAX_PERSIST_CHARS` (500k) are written to the blob store as `blobtext:sha256:<hash>` and the JSONL line keeps that short ref — never truncated. The session file is the durable study record, so a huge tool result round-trips losslessly: `resolveBlobRefsInEntries` restores the exact original string on load. Signed blocks are exempt and persist **verbatim** (neither truncated nor externalized): a `thinking`/`text`/`toolCall` block with a non-empty `thinkingSignature`/`textSignature`/`thoughtSignature`, a `redactedThinking` block, or a Responses `reasoning` item with `encrypted_content` is returned untouched (externalizing would break the exact-bytes binding the API validates on replay and 400 it). A signature key reached outside those shapes is preserved, never cleared, truncated, or externalized. When an object carries both `content` and `lineCount`, `lineCount` is recomputed from inline content but left as-is when `content` is a `blobtext:` ref (the ref is one line; the real count must survive).
3. **Transient field stripping**: `jsonlEvents` (raw subprocess streaming events, already saved to artifact files) is removed from persisted entries.
4. **Image externalization to blobs**:
   - image blocks in `content` arrays are externalized when `data` is not already a blob ref and base64 length is at least threshold (`BLOB_EXTERNALIZE_THRESHOLD = 1024`),
   - provider-style `image_url` data URLs are externalized when they start with `data:image/` and contain `;base64,`,
   - image block `data` is stored as decoded binary bytes,
   - provider data URLs are stored as the original UTF-8 data URL string,
   - persisted values are replaced with `blob:sha256:<hash>`.
5. **Cycles**: a value that loops back to one of its own ancestors is written as `CIRCULAR_MARKER` (`"[Circular]"`, from `@veyyon/utils/json`, the marker `stringifyJsonSafe` also writes), because a JSON line cannot hold a cycle. The walk tracks the ancestor chain from the entry down, so an object reached twice without a loop persists whole both times.

This keeps session JSONL compact while preserving recoverability.

### 2) Session load rehydration path

When a session is opened (`setSessionFile`, and `SessionManager.open`, which parses the file once and hands the entries over), after migrations, `SessionManager` runs `resolveBlobRefsInEntries()` against the store beside the file's `sessions` root.

For message/custom-message image blocks with `blob:sha256:<hash>` and for persisted provider `image_url` fields with blob refs:

- reads blob bytes from blob store,
- converts image-block bytes back to base64,
- converts provider `image_url` blobs back to the original string,
- mutates in-memory entry fields for runtime consumers.

For any string field whose value is a `blobtext:sha256:<hash>` ref (large tool results and other oversized text externalized in step 2), the same pass reads the blob and restores the exact original string in place. A string ref is resolved at its parent slot (an array index or object key), because a child call receives the string by value and cannot rewrite the slot it lives in.

The same walk points every repeated string, and every restored payload, at one shared copy of its text, so a text the file writes in several places is held once in memory. A string of 64 characters or more (`MIN_POOLED_LENGTH`) is pooled across the whole load. A shorter one is pooled with the values of the same key until that key holds `MAX_SHORT_VALUES_PER_KEY` (256) distinct values, so `role`, `api` or a tool name repeat as one string while ids and timestamps stop being pooled; a one-character string is not pooled. A result codec's rebuilt fields run after the walk and are not shared. The pass empties its pool and its list of blob sites before it returns, so a finished load holds no reference to the entries it restored.

If a blob is missing:

- the image block, provider `image_url` or `blobtext:` field keeps its original ref string in memory, so restoring the blobs directory restores the content (a session copied without its blob dir still opens),
- the blob store logs each missing blob the first time the process finds it missing,
- the load logs one `Session payloads missing from the blob store` warning with the count and, when the caller passes `operatorNotices`, posts an operator notice stating how many payloads are missing,
- a request built from those entries carries a sentence in place of each unresolved ref (`replaceLostBlobPayloads`),
- load continues.

### 3) Tool output spill/truncation path

`OutputSink` powers streaming output in bash/python/ssh and related executors.

Behavior:

1. Every chunk is sanitized with `sanitizeWithOptionalSixelPassthrough(..., sanitizeText)` and appended to in-memory accounting.
2. Optional live `onChunk` receives sanitized pre-column-cap chunks, throttled if configured.
3. A per-line column cap can drop bytes from long lines in the LLM-facing buffer; when this happens, artifact mirroring starts so the on-disk file keeps the full sanitized stream.
4. When the in-memory tail buffer would exceed spill threshold (50KB by default, set by `tools.artifactSpillThreshold`), sink marks output truncated and starts artifact mirroring if an artifact path is available.
5. If a file sink is opened, it first writes the current buffer, then all queued/subsequent sanitized chunks.
6. In-memory buffer is trimmed to a tail window, or to head + elision marker + tail when head retention is configured.
7. `dump()` returns summary including `artifactId` only when file sink creation succeeded.

Practical effect:

- UI/tool return shows bounded output,
- full sanitized output is preserved in artifact file and referenced as `artifact://<id>` when file-backed artifact mirroring succeeded,
- the artifact file defaults to a 16 MiB cap (`ARTIFACT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024`, configured by `tools.artifactMaxBytes`, where `0` means unlimited); when capped (`artifactMaxBytes > 0`), the sink keeps a head window (`ARTIFACT_DEFAULT_HEAD_BYTES`, 3 MiB by default) and a rolling tail on disk, separated by one `[ARTIFACT TRUNCATED: …]` line.

If file sink creation fails (I/O error, missing path, etc.), sink falls back to in-memory truncation only; full output is not persisted.

## URL access model

### `blob:` references

`blob:sha256:<hash>` is a persistence reference inside session entry payloads, not an internal URL scheme handled by the router. Resolution is done by `SessionManager` during session load.

### `artifact://<id>`

Handled by `ArtifactProtocolHandler` (`resolveArtifactFile`) over session artifact directories:

- requires a numeric ID,
- supports optional `?session=<executionSessionId>` (to target one explicit execution session's store) and `?view=metadata` (returns JSON availability and size metadata without reading artifact bytes),
- when `?session=` is omitted and the caller supplies a pinned artifacts directory (`getArtifactsDir()`), scans only that calling session's own directory rather than falling back to other sessions; only a legacy caller without owner context scans all registered artifact directories for filename prefix `<id>.`,
- returns raw text (`text/plain`) from the matched file; a path-only caller (search, bash URL expansion) receives the path and size without the bytes,
- rejects full resolution of a file over 8 MiB (`MAX_INLINE_ARTIFACT_BYTES`) with an error that names line selectors (`artifact://<id>:1-3000`, `artifact://<id>:raw:1-3000`) and the file path.

Failure behavior:

- if no artifact directories are registered: throws `No session - artifacts unavailable`,
- if an explicit `?session=<id>` is not active or maps to multiple stores: throws `The source execution session is unavailable; resume its owner to read this artifact` or `The source execution session maps to multiple artifact stores`,
- if registered directories exist but none are present on disk: throws `No artifacts directory found`,
- if ID is not numeric: throws `artifact:// ID must be numeric, got: <id>`,
- if more than one file matches the selected owner set: throws `Artifact <id> is ambiguous: <N> files match the selected owner set. ...` directing the caller to `artifact://<id>?session=<execution-session-id>` without exposing candidate filesystem paths,
- if the ID is not found: throws `Artifact <id> not found in the selected owner. Available: …` with the existing IDs, newest first.

### `agent://<id>`

Handled by `AgentProtocolHandler` over `<artifactsDir>/<id>.md` in every registered active session artifact directory:

- requires a single portable filename component (rejects path separators, `.`/`..`, Windows reserved device names including superscript digits, forbidden characters, or length over 240 with `Invalid agent output ID: expected one portable filename component`),
- plain form returns markdown text,
- `/path` or `?q=` forms perform JSON extraction and return `application/json`,
- path and query extraction cannot be combined,
- if extraction requested, file content must parse as JSON.

Failure behavior:

- if no artifact directories are registered: throws `No session - agent outputs unavailable`,
- if registered directories exist but none are present on disk: throws `No artifacts directory found`,
- if the output ID exists in more than one registered directory: throws `Ambiguous agent output: <id>` with the candidate paths,
- missing output throws `Not found: <id>` with available `.md` output IDs when directory listing succeeds.

Read tool integration:

- `read` supports offset/limit pagination for non-extraction internal URL reads,
- rejects offset/limit when `agent://` extraction is used.

## Resume, fork, and move semantics

### Resume

- `ArtifactManager` scans existing `{id}.*.log` files on first allocation and continues numbering.
- `AgentOutputManager` scans existing `.md` output IDs and continues numbering.
- `SessionManager` rehydrates `blob:` refs to base64/data URLs and `blobtext:` refs to the original text on load.

### Fork

`AgentSession.fork()` flushes the original session first. `SessionManager.fork()` then preflights the inherited `artifact://N` references and copies the original session's artifact directory into a fresh, non-overwriting destination **before** changing the active session ID, writing the new file or emitting a successful session switch.

- Every inherited **local** referenced artifact (`artifact://N` or an explicit `?session=` equal to the source execution session ID) must exist unambiguously in the source directory; the copied directory must contain the original filenames and byte-identical contents (full-tree relative-path/type equality, regular-file/length checks and a streaming SHA-256 comparison of every copied regular file, including unreferenced nested evidence) before switching. A same-size but altered copy refuses publication; an unreferenced foreign-session link is not imported or examined. Original bytes remain in place.
- Full-tree content verification reads copied evidence again with bounded memory, increasing read I/O in proportion to copied artifact size. File and ancestor-directory identities are captured during inventory; detected intermediate-directory replacements are refused during descriptor-pinned hashing, and even empty directories are rechecked before publication. This is **not** an atomic snapshot against arbitrary noncooperating writers, and Windows reparse-point races remain separately unqualified.
- The **entire** copied artifact tree is fail-closed against symbolic links, multiply-linked regular files (hard links), and other non-regular filesystem entries, including unreferenced and nested paths; valid single-link regular evidence files and ordinary reservation directories remain eligible for copying. The source tree is screened before copying, every copy input is checked, and the destination tree is checked before the new JSONL is published. This limits unsafe entry propagation by forks; the existing artifact reader's separate no-follow/confinement behavior is not modified here.
- A valid explicit `?session=<other-execution-session-id>` reference is retained verbatim without looking up or copying its numeric ID from the current session. Its future availability depends on the foreign owner; a fork does not promise that another execution session is online.
- Missing old artifact directories are tolerated **only when no inherited local references exist**. A missing local referenced artifact, an inaccessible or non-directory source, an incomplete copy or a non-ENOENT copy error rejects the fork without switching the original session.
- A failed preflight can leave an orphaned *new* destination directory; it never deletes the original and never reports an exact-evidence fork as successful. Cleanup of orphaned data needs separate owned verification, not an automatic destructive fallback.
- On success, the new session's `ArtifactManager` rescans the copied `{id}.*.log` files and starts new output IDs after the highest inherited ID, preventing old `artifact://N` links from resolving to unrelated new output.

`SessionManager.forkFrom(sourcePath, ...)` uses the same source-owned artifact preflight and non-overwriting copy before it publishes a new JSONL. An inherited local `artifact://N` keeps its original bytes and reserves its ID against later unrelated output. A missing local reference refuses publication without changing the source; explicit foreign-session links remain unchanged and do not require copying another session's files. An explicitly supplied destination equal to the source path is rejected. An explicitly pinned fork destination nested inside the source artifact directory is refused **before** a new sidecar can be reserved there, so a failed recursive copy does not mutate the source evidence tree. The pre-reservation containment check rejects both lexical nesting and a destination parent already aliased into an existing source artifact directory through a symlink or Windows junction, using their resolved filesystem paths before any sidecar mkdir. It does not close concurrent symlink substitutions or other Windows reparse-point races. A terminal breadcrumb for the new fork is written only after its JSONL publishes successfully, so a refused preflight retains the previous live breadcrumb.

`SessionManager.fork()` follows the same **publish-before-breadcrumb** rule as `forkFrom()`: it writes the new terminal recovery pointer only after the new session's awaited JSONL publication succeeds. A failed final write after evidence preflight must not replace the last valid recovery pointer with a nonexistent fork file. This preserves recovery-pointer identity, not an automatic in-memory rollback or cleanup of an unreferenced destination. As with `fork()`, a failed copy may leave an unreferenced new destination that requires separately authorized cleanup.

`SessionManager.fork()` still records the previous session as `parentSession`. Global content-addressed blobs remain shared and require no per-session copy.

Blob implications after fork:

- the new file sits in the same session directory, so it uses the same blob store and no blob copy is required.

### Synchronous session branching (`/branch` and `/btw`)

Unlike the awaited `fork()` and `forkFrom()` paths above, `SessionManager.createBranchedSession(leafId)` is synchronous and cannot perform an evidence copy with asynchronous preflight and digest verification. For a persisted branch whose retained history contains a **locally owned** numeric `artifact://N` reference (including an encoded numeric ID or an explicit source-session ID), it **refuses before ending the original lifecycle or changing session identity** rather than publishing a new JSONL whose local evidence cannot be resolved. This is a fail-closed interim limitation, not support for branching a transcript with local recovery evidence. A valid explicit `?session=<other-session-id>` reference remains foreign and does not trigger a local copy or refusal.

For an otherwise eligible branch with no retained local references, the existing synchronous branch still succeeds; on identity switch it discards any previously adopted parent `ArtifactManager`, so subsequent artifact output belongs only to the new session sidecar. The original parent evidence remains untouched. A full retained-local-evidence branch requires a separately owned asynchronous contract and caller migration; no automatic link reparenting, source pruning, or destructive recovery is performed here.

### Move to new cwd

`SessionManager.moveTo()` relocates both session file and artifact directory with rollback logic if a later step fails, but the destination depends on how storage was chosen: an explicit `targetSessionDir` wins; a session created with an explicit `sessionDir` stays pinned in place; a managed cwd-encoded directory is re-derived for the new cwd under the same sessions root; anything else re-roots into the default session directory for the new cwd. This preserves artifact identity while relocating session scope. Blob files are not moved: the store is selected from the file's location, so a move that stays under one `sessions` root keeps the same store.

## Failure handling and fallback paths

| Case                                                        | Behavior                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------- |
| Blob file missing during image-block rehydration            | Keep `blob:sha256:` ref string in memory; counted as lost            |
| Blob file missing during provider `image_url` rehydration   | Keep `blob:sha256:` ref string in memory; counted as lost            |
| Blob file missing during `blobtext:` text rehydration       | Keep `blobtext:sha256:` ref string in memory; counted as lost        |
| Lost payloads after a load                                  | One warning with the count, plus an operator notice                  |
| Blob read ENOENT via `BlobStore.get`                        | Returns `null`                                                       |
| Blob store write fails during persistence                   | Keeps the payload inline in the JSONL line                           |
| Persisted value loops back to an ancestor                   | Writes `[Circular]` at the loop; the entry persists                  |
| Artifact directory missing (`ArtifactManager.listFiles`)    | Returns empty list (allocation can start fresh)                      |
| Artifact directory unreadable (`ArtifactManager.listFiles`) | Logs a warning and returns empty list                                |
| No registered artifact dirs (`artifact://`)                 | Throws `No session - artifacts unavailable`                          |
| No registered artifact dirs (`agent://`)                    | Throws `No session - agent outputs unavailable`                      |
| Registered artifact dirs missing on disk                    | Throws explicit `No artifacts directory found`                       |
| Artifact ID not found                                       | Throws with available IDs listing, newest first                      |
| Artifact ID matches several files in selected owner set     | Throws an ambiguity error naming `?session=<execution-session-id>` without listing candidate paths |
| Agent output ID in several registered dirs                  | Throws `Ambiguous agent output: <id>` listing the candidate paths    |
| Artifact over 8 MiB resolved in full                        | Throws; names line selectors and the file path                       |
| OutputSink artifact writer init fails                       | Continues with bounded in-memory output only                         |
| Non-persistent `saveArtifact`                               | Stores text in `SessionManager` memory map; not file-backed URL data |

## Binary blob externalization vs text-output artifacts

- **Blob externalization** is for image payloads (`blob:`) and oversized text fields (`blobtext:`) inside persisted session entry content and provider image data URLs; it replaces inline payload strings in JSONL with stable content refs. Garbage collection scans every session root (active, archived, backup, compressed) for both ref kinds through one regex (`\bblob(?:text)?:sha256:([a-f0-9]{64})\b`), so a blob referenced by any on-disk session — including a large tool result kept as `blobtext:` — is never collected while referenced.
- **Artifacts** are plain text files for execution output and agent output; file-backed artifacts are addressable by session-local IDs through internal URLs.

The two systems intersect only indirectly: both reduce session JSONL bloat, but they have different identity, lifetime, and retrieval paths.

## Implementation files

- [`kernel/src/session/blob-store.ts`](../../kernel/src/session/blob-store.ts): blob reference format, hashing, put/get, store selection (`blobsDirForSessionDir`), externalize/resolve helpers.
- [`kernel/src/session/artifacts.ts`](../../kernel/src/session/artifacts.ts): session artifact directory model and numeric artifact ID/path allocation.
- [`src/session/streaming-output.ts`](../../packages/coding-agent/src/session/streaming-output.ts): `OutputSink` truncation/spill-to-file behavior and summary metadata.
- [`kernel/src/session/session-manager.ts`](../../kernel/src/session/session-manager.ts): `BlobStore`/`ArtifactManager` construction, persistence-transform and blob-rehydration call sites, session fork/move interactions.
- [`kernel/src/session/session-persistence.ts`](../../kernel/src/session/session-persistence.ts): `prepareEntryForPersistence()`: large-string externalization to `blobtext:` refs, transient-field stripping, synchronous image-blob externalization, and the cycle marker.
- [`kernel/src/session/session-loader.ts`](../../kernel/src/session/session-loader.ts): `resolveBlobRefsInEntries()`: blob-ref rehydration to base64 / data URLs on load.
- [`src/session/agent-session.ts`](../../packages/coding-agent/src/session/agent-session.ts): interactive fork coordination and session switch; artifact preservation is performed in the kernel.
- [`src/internal-urls/artifact-protocol.ts`](../../packages/coding-agent/src/internal-urls/artifact-protocol.ts): `artifact://` resolver.
- [`src/internal-urls/agent-protocol.ts`](../../packages/coding-agent/src/internal-urls/agent-protocol.ts): `agent://` resolver + JSON extraction.
- [`src/internal-urls/router.ts`](../../packages/coding-agent/src/internal-urls/router.ts): internal URL router wiring.
- [`src/task/output-manager.ts`](../../packages/coding-agent/src/task/output-manager.ts): session-scoped agent output ID allocation for `agent://`.
- [`src/task/executor.ts`](../../packages/coding-agent/src/task/executor.ts): agent output artifact writes (`<id>.md`) and session JSONL sidecars.

*Verified against `e8092012db0ecd7c805b487c3069fdc39b583356` on 2026-12-27.*
