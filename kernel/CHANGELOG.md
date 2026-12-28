# Changelog

> **Fork notice.** Veyyon is a source fork of oh-my-pi ([can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), MIT). Veyyon's own release line starts at **`1.0.0`**.

## [Unreleased]

### Added

- Add `writePluginRuntimeConfig` to write plugin runtime lockfiles atomically to a fresh owner-only (`0600`) inode via sibling rename ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).

### Changed

- Import `stringifyJson` from `@veyyon/utils/json` instead of the `@veyyon/utils` barrel in `@veyyon/kernel/session/session-launch-grants` ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Compute synchronous Windows rename retry delays in `@veyyon/kernel/session/artifacts` through `exponentialBackoffDelay` from `@veyyon/utils/backoff` ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Match stray artifact-sequence staging files through `isAtomicWriteTempName` from `@veyyon/utils/atomic-write` instead of duplicating temp-filename regexes ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).

### Fixed

- Replace `fs.cp` with a recursive `copyPluginTree` helper in `cachePlugin` so marketplace plugin caching avoids ancestor stat walks under restricted outer parent ACLs on Windows ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Open staged artifact writes and verification readbacks in `writeArtifactAtomically` through blocking `node:fs/promises` handles instead of `Bun.write`/`Bun.file` so leased files wait instead of failing with `EAGAIN` ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Construct synthetic tool results in `SessionManager.forkFrom` (`repairInterruptedTail`) via a typed `SyntheticToolResultDetails` helper with fork-specific text instead of reusing the agent loop's reserved abort headline ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Canonicalize Windows drive-letter casing and strip `\\?\` extended-length prefixes in `SessionManager` cwd resolution (`#cwd`, `setCwd`, `moveTo`, header adoption, `createEmptySessionFile`, and `continueRecent`), and match encoded session directory names case-insensitively on Windows in `session-paths.ts` (`resolveManagedSessionRoot` and legacy session dir migration) so `moveTo` keeps lowercase-drive sessions inside custom `agentDir` roots ([Refs #1041](https://github.com/Wladefant/veyyon/issues/1041)).
- Verify a full-prefix published body version proof before appending, syncing, rewriting, or relocating a session journal on the same inode so in-place truncation or body alteration fails closed with `SessionJournalIntegrityError` instead of appending to or overwriting peer-modified history ([Refs #774](https://github.com/Wladefant/veyyon/issues/774)).
- Terminal ownership failure diagnostics omit the obsolete shell ACL command deadline when verification runs natively ([Refs #932](https://github.com/Wladefant/veyyon/issues/932)).
- Run tool result codec slimming before snapshotting accessors during session persistence so lazy read displays stay unmaterialized and keep identity-keyed cleanup intact while still preserving entries with throwing getters ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Buffer sequential small cold-entry reads in `FilePinnedSessionReader` with safe window invalidation on read errors and relocation scans, and keep cold exit-diagnostic and GitHub Copilot replay-metadata entries cold during load ([Refs #1019](https://github.com/Wladefant/veyyon/issues/1019)).
- Report truncation metadata and validate non-negative safe-integer `maxBytes` in `BlobStore.get`, add field-classified cumulative and preview text-blob budgets plus `skipImages` support to read-only history restoration, and preserve original text refs across changing `prepareMessage` options ([Refs #1121](https://github.com/Wladefant/veyyon/issues/1121)).
- Honour cancellation while staging a session rewrite and keep the original journal available for subsequent appends ([Refs #1225](https://github.com/Wladefant/veyyon/issues/1225)).
- Gate artifact marker retirement behind an explicit per-store v2 `.artifact-sequence/` directory write gate and durable reservation record, preserving legacy `.artifact-id-*` markers on ungated stores, stopping per-ID marker creation on upgraded stores, merging sequence metadata safely across session moves, and providing lock-safe dry-run-by-default legacy marker retirement ([Refs #1384](https://github.com/Wladefant/veyyon/issues/1384)).
- Enforce a cross-host exclusive session-lifetime writer lease before journal mutation with crash and PID-reuse recovery while leaving read-only access unaffected ([Refs #1197](https://github.com/Wladefant/veyyon/issues/1197)).
- Git plugin URLs preserve fragment refs on custom hosts, accept trailing slashes on GitLab, and reject empty project names ending in `.git` ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Draft cleanup preserves unreadable or malformed session journals and journals containing non-draft entries ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Custom sessions and nested artifacts move across filesystems without leaving partial copies after a copy failure ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Session forks can record aborted results for unanswered tool calls from a live parent with `repairInterruptedTail` ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Failed queued session writes and appends restore the previous index entry unless a newer write superseded it ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Session rebuilds retain tool results paired with calls replayed by remote compaction ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Session moves merge occupied artifact directories without overwriting existing files or following destination symlinks ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Keep conversations visible in recent sessions after compaction removes the first user prompt ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Preserve session entries when a property getter throws ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Preserve the session title and its source when branching ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Show only the replacement divider when a legacy snapcompact frame rescue rewrote the same span ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Remove all matching sibling `.bak` files when deleting a session and its artifacts ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Reject stale session rewrites with `SessionWriteConflictError` when the journal byte length changes before publication, preserving concurrent durable turns ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Stream branch transcript replay one entry at a time without warming cold compaction or custom-message entries ([Refs #1019](https://github.com/Wladefant/veyyon/issues/1019)).
- Treat a missing session journal as empty with no malformed launch receipts, matching the other session readers.

## [1.12.8] - 2026-12-05

### Fixed

- Let existing sessions resume with byte-identical copies of launch grant receipts while still refusing conflicting receipts ([Refs #1389](https://github.com/Wladefant/veyyon/issues/1389)).

## [1.12.7] - 2026-12-04

### Fixed

- Stop reporting a disk error when an IRC message arrives while the recipient's first journal write is waiting for its lock ([Refs #1173](https://github.com/Wladefant/veyyon/issues/1173)).
- Save session entries that arrive while a subagent launch grant is syncing before acknowledging the grant ([Refs #1402](https://github.com/Wladefant/veyyon/issues/1402)).
- Avoid rewriting the session journal twice when an append queues recovery before `ensureOnDisk()` ([Refs #1397](https://github.com/Wladefant/veyyon/issues/1397)).

## [1.12.6] - 2026-12-03

### Fixed

- Keep each subagent launch grant receipt in the root journal only once when a staged rewrite retains entries written before the grant ([Refs #1232](https://github.com/Wladefant/veyyon/issues/1232)).
- Track the highest reserved artifact ID in a sequence file while keeping per-ID markers for compatibility with older writers ([Refs #1057](https://github.com/Wladefant/veyyon/issues/1057)).

## [1.12.5] - 2026-12-03

### Fixed

- Retry transient Windows sharing denials before moving a session journal aside during an asynchronous rewrite ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Keep compacted assistant and tool result payloads cold during ACP transcript replay ([Refs #1019](https://github.com/Wladefant/veyyon/issues/1019)).

## [1.12.4] - 2026-11-28

### Added

- Preserve structured subagent launch grants in the issuing root journal without copying them to forks or branches.

### Fixed

- Preserve a draft session when reloading its planned transcript path before the first write ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Drain queued appends before locking a rewrite, then scan a fixed journal snapshot and replay later appends without rereading the full file ([#1225](https://github.com/Wladefant/veyyon/issues/1225)).
- Publish queued sibling launch grants in one durable root journal replacement instead of copying the transcript for each child ([#1232](https://github.com/Wladefant/veyyon/issues/1232)).
- Let sibling native transcripts open while another transcript's owner record is still syncing ([#1183](https://github.com/Wladefant/veyyon/issues/1183)).
- Use the shared session filename rule when publishing a staged journal ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).
- Keep compacted tool results on disk when their codec has no migration to run ([Refs #1244](https://github.com/Wladefant/veyyon/issues/1244)).

## [1.12.1] - 2026-11-20

### Fixed

- Share one file lock across a synchronous burst of session journal appends without delaying their visibility ([#1194](https://github.com/Wladefant/veyyon/issues/1194)).
- Wait for the session's own queued journal append before rejecting an operator answer as stale ([#1211](https://github.com/Wladefant/veyyon/pull/1211)).
- Allow native agent sessions to reserve their transcript until close, so a second process cannot open the same transcript for a concurrent turn.
- Refuse to move session artifacts while a native child owns its transcript. Retry the move after the child closes.

## [1.10.11] - 2026-11-17

### Fixed

- Restore session deletion methods to the storage type contract and clear completed rewrite fences with the declared empty state ([#774](https://github.com/Wladefant/veyyon/issues/774)).

## [1.10.8] - 2026-11-16

### Fixed

- Serialize ordinary session rewrites, async/sync journal-lock contention, queue cleanup, and source-path locking during session relocation ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Flush copied fork artifact files before child-session publication and flush POSIX directory entries deepest-first ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Refuse first append to a newly opened empty session journal if a peer already wrote foreign contents to its pinned inode before this writer's own header ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Refuse a fork when the source artifact tree changes during the pre-switch copy, rather than silently omitting unreferenced evidence ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- File append writers reject an in-place unrelated session-header overwrite on the same pinned inode before appending, without claiming cross-process publication serialization ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- File session append writers reject a substituted same-inode symlink before their regular-file fast path; this is not an interprocess publication lock ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Append writers refuse rebinding to a replaced same-session journal after earlier appends, even after fsync, when the replacement has not proven that history retained ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- File session writers now refuse a durable `sync()` acknowledgement if a peer has replaced the journal pathname after the writer appended. This detects a displaced descriptor but is not cross-process append/rename coordination ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Append-writer rebinding refuses an unrelated regular journal unless its session header ID matches the pinned writer; this is not an interprocess append/rename transaction ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- File-backed append writers rebind to the current regular journal after atomic replacement, without recreating a missing path; uncoordinated cross-process rename races remain ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Strict failed-fork repair checks the original journal's POSIX change time against timestamp-preserving equal-length peer edits; separate cross-process rename and held-descriptor races remain ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Synchronous strict failed-fork repair rechecks the original journal version at publication and refuses an append after its reread; separate cross-process append-at-rename and held-descriptor races remain ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Strict failed-fork recovery refuses foreign journal messages interleaved with published owned entries instead of relocating them after existing history ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Strict failed-fork recovery refuses foreign JSONL records inserted before the original session header instead of silently relocating them after owned history ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Strict failed-fork repair retains the published owned-entry ID proof even when a previously published journal includes foreign tail entries, refusing resurrection of independently removed owned messages without enabling unsafe tail-rewrite offsets ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Strict failed-fork repair refuses a missing previously published owned message instead of resurrecting it from in-memory history; not-yet-published entries are not required on disk ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Failed-fork repair refuses backends without byte-strict journal readers instead of overwriting independent raw history through lossy text fallbacks ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Failed-fork journal recovery refuses malformed UTF-8 or unexpected byte-order marks rather than silently changing original journal bytes during strict repair ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Failed-fork repair removes only the exact aborted lifecycle marker it wrote; a peer's different same-ID record instead stops replacement ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed-fork repair refuses independently revised owned message bytes or a changed original same-ID header rather than replacing those edits with older in-memory history ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A synchronous session rewrite retains the original journal if Windows-style EPERM replacement fails, rather than truncating history in place ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork refuses a different in-place title-slot update while removing an aborted fork marker, keeping an independently written title intact ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Failed-fork recovery refuses a missing previously published title slot instead of recreating stale title metadata over a peer's edited journal; title-slot-free legacy sessions retain their layout allowance ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork refuses an independently appended JSONL entry that repeats an existing ID rather than dropping its different history during recovery ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork rejects a second mutable title slot appended to the original journal during aborted-switch recovery, instead of discarding the independent bytes ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork also refuses an unexpected or duplicate source header while repairing the original JSONL, rather than silently omitting independent header bytes ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork refuses to rewrite incomplete, blank-line, or malformed independent JSONL history during aborted-switch recovery, preserving original bytes for explicit repair ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork refuses a detected foreign append between rereading the original journal and publishing its rollback, leaving the source available for a safe retry ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A failed session fork repairs its own aborted `session_switched` marker on the original JSONL before the rejected fork returns, so reopening without a later caller flush cannot mistake the source for a completed switch; keep genuine foreign-writer tails and original history intact ([#774](https://github.com/Wladefant/veyyon/issues/774)).

## [1.10.7] - 2026-11-16

### Fixed

- `FileSessionStorage.readText` reads via `fs.promises.readFile` so concurrent appends on Windows do not produce torn trailing JSONL lines.

## [1.10.3] - 2026-11-16

### Fixed

- Preserved storage directory spelling in `recoverOrphanedBackups` when resolving primary session keys ([Refs #107](https://github.com/Wladefant/veyyon/issues/107), oh-my-pi c8c67af69cf9fe31223fb97db0da3f9c7674880c).

## [1.8.23] - 2026-11-10

### Added

- `loadSessionMessagesReadOnly` and read-only session loading interfaces accept an optional `AbortSignal` for cooperative transcript loading cancellation ([Refs #978](https://github.com/Wladefant/veyyon/issues/978)).
- `BlobStore.get` and session blob reference resolution accept an optional `AbortSignal` for abortable history blob reads ([Refs #978](https://github.com/Wladefant/veyyon/issues/978)).
- Bounded history reads cap nested tool arguments, preserve accurate block line counts, and prioritize cancellation over a missing fallback ([Refs #978](https://github.com/Wladefant/veyyon/issues/978)).

## [1.8.20] - 2026-11-09

### Fixed

- First-use session artifact storage flushes the parent session directory before reserving IDs or returning file-backed artifact references, refusing supported flush failures ([#774](https://github.com/Wladefant/veyyon/issues/774)).

## [1.8.0] - 2026-11-05

### Breaking Changes

- `ColdEntryPayloads.rebase(identity, open, shift)` drops its `entries` parameter and moves every cold entry read through the current handle onto the new object at once.

### Added

- `ColdEntryPayloads.warmed` counts the cold entries read back into memory.

### Changed

- The agent storage retry loop and owned-resource disposal coerce a thrown value with `toError` from `@veyyon/utils/type-guards` instead of inline copies; no user-facing change.
- `emptyUsageStatistics()` is defined in `session/session-entries.ts` beside `UsageStatistics` instead of in `session/session-entry-index.ts`, so a caller reads it without evaluating the session context; no user-facing change.
- The `SideCompleteImpl` documentation names `ProviderTransport.sideComplete` as the transport the session's own side requests run on ([#892](https://github.com/santhreal/veyyon/issues/892)); no user-facing change.
- Doc comments left stranded above another declaration's doc comment moved onto the declaration they describe, and the stale duplicates beside a rewritten doc were deleted; no user-facing change.
- The machine budget and the settings store import the config-root and global-config helpers from the `@veyyon/utils` modules split out of `@veyyon/utils/dirs`; no user-facing change.
- `session/history-storage` exports `historyQueryTokens`, the tokenizer prompt history search matches with; no user-facing change.
- A compaction's republish moves every cold entry onto the new session file at once, closes the replaced file off the event loop, and skips the second walk over history when nothing changed since the first, so on a 200,000-entry, 419 MiB session a compaction holds the event loop for at most 14-15 ms instead of 86-90 ms and finishes in 120-124 ms instead of 159-165 ms.
- A staged session rewrite is flushed to disk before it replaces the file, so a power cut during a rewrite leaves the previous file or the new one, and on ext4 the rename no longer blocks the event loop for 38-92 ms.
- A settings file that does not parse is quarantined with the parser's reason, which for a YAML syntax error states its line and column.

### Fixed

- Terminal ownership diagnostics no longer report a shell command deadline when Windows ACL verification runs natively ([#932](https://github.com/Wladefant/veyyon/issues/932)).
- Synchronous transcript branches now refuse retained local artifact references before switching sessions and rebind later artifact writes away from a previously adopted parent owner; foreign-session-only branches still work ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Historical session forks refuse an explicitly named destination reached through a symlinked or junctioned parent inside the original artifact tree, before reserving any copied evidence ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Named session forks refuse destinations nested inside their source artifact directory before reserving a copied sidecar, preserving the original evidence tree ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session forks refuse detected parent-directory identity substitutions during artifact verification, including same-content symlinked nested evidence, before publishing a fork ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session forks pin a verified file descriptor for artifact hashing, using no-follow/nonblocking opens where supported and refusing substituted or nonregular evidence before publishing a fork ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session forks verify every copied artifact's bytes and complete nested tree structure before publication, refusing corruption of unreferenced recovery evidence ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session forks refuse multiply-linked artifact files in the source or copied tree before publication, preventing unrelated hard-linked bytes from being inherited ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Named session forks atomically reserve their destination artifact directory before copying or publishing, refusing concurrent forks targeting the same session path ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A named session fork refuses pre-existing destination JSONL or artifact sidecar paths before publication, protecting unrelated history and evidence from replacement or adoption ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session fork rollback removes its abandoned terminal marker after source-close or publication failure while preserving foreign history ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Fork artifact copying now refuses symbolic links and other unsafe entries anywhere in the source or copied tree before a new session is published ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- Session forks reject referenced local artifact copies whose contents differ from their source, including same-byte-length corruption, before publishing a new session ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- `SessionManager.fork()` and `forkFrom()` verify inherited local recovery artifacts and copy them before publishing a new session, refuse missing or nonregular evidence, keep later artifact IDs distinct, and preserve explicit foreign-session links without local lookup ([#774](https://github.com/Wladefant/veyyon/issues/774)).
- A session entry holding a value that loops back to one of its own ancestors, such as a tool result from a JS eval cell that displayed a cyclic object, reaches the session file with `"[Circular]"` at the loop instead of throwing `RangeError: Maximum call stack size exceeded` and leaving the entry out of the resumed session; the persistence pass over 400 entries takes 79 µs instead of 68 µs for the check.
- A context rebuilt from a session log drops a never-ran placeholder tool result whose call is on no turn of the branch, so a resume of a log written before the fix no longer replays a refused turn's refusal text to the model on every request; a result whose tool ran is kept.
- A session file that ends inside a line, left by a write that was cut off, is rewritten whole on its first write after a resume instead of appended to, so the next entry no longer merges into the cut line and is no longer lost on the following resume.

## [1.7.10] - 2026-11-04

### Fixed

- Terminal ownership scans reuse one bounded PowerShell process while checking every parent and record ACL in the original read order. Each command uses the configured Windows ACL deadline. No ACL decision is cached, and uncertain failures remain fail-closed ([#833](https://github.com/Wladefant/veyyon/issues/833), [#849](https://github.com/Wladefant/veyyon/issues/849)).
- Authoritative journal checks refuse unreadable disk state without changing ordinary best-effort session persistence ([#705](https://github.com/Wladefant/veyyon/issues/705)).

## [1.7.9] - 2026-11-04

### Fixed

- Terminal ownership checks can ignore unreadable or malformed publisher records. The filename PID must be dead, or its derived endpoint must be absent. Live or uncertain claims still fail closed ([#849](https://github.com/Wladefant/veyyon/issues/849)).

## [1.7.8] - 2026-11-03

### Fixed

- Warm session managers adopt completed external turns into the active branch before the next prompt ([Refs #903](https://github.com/Wladefant/veyyon/issues/903)).
- External-turn reconciliation preserves the selected branch and accepts only completed descendant runs with settled tool calls ([Refs #926](https://github.com/Wladefant/veyyon/pull/926)).
- Warm session refresh reports unfinished external message extensions instead of admitting a conflicting local turn ([Refs #903](https://github.com/Wladefant/veyyon/issues/903)).

## [1.7.5] - 2026-11-02

### Changed

- Terminal ownership failures name the record, verification step, original error code and message, elapsed time, and Windows ACL command deadline. Ownership checks still fail closed without retries ([#849](https://github.com/Wladefant/veyyon/issues/849)).

## [1.6.0] - 2026-10-28

### Added

- `SessionManager.sync()` fsyncs file-backed session writes before callers acknowledge durable receipts, and `YieldQueue` retains notices when prompt injection fails ([#592](https://github.com/Wladefant/veyyon/issues/592)).
- `SessionManagerStateSnapshot`, the type `SessionManager.captureState()` returns and `restoreState()` takes, is exported from `@veyyon/kernel/session/session-manager`.

### Changed

- Sync upstream changes from santhreal/veyyon.
- `prepareEntryForPersistence` copies an array or object only from its first changed child on, cutting the persistence pass over a 400-entry session with nothing to externalize from 0.33 ms to 0.10 ms (median of 200 alternating rounds, three runs).

### Fixed

- Terminal ownership checks now refuse a terminal record other local users can read or write, failing closed instead of parsing it.
- A persisted session entry keeps the `lineCount` its producer wrote beside a `content` string instead of recounting it from that string when another field of the same object is dropped or externalized, which recorded the shown head's line count for a mentioned file as the file's.

## [1.5.6] - 2026-10-10

### Breaking Changes

- `SessionStorage.rewriteTailAtomic(path, headBytes, keepBytes, head, tail, options)` takes `headBytes`, the length of the file's first bytes `head` replaces, so a head of another length moves the kept bytes; it fails when `headBytes` exceeds `keepBytes`.
- `SessionEntryIndex.entriesById()` is removed; `walkBranchPath`, `resolveContextLeaf` and `buildSessionContext` take any `SessionEntryLookup`, which `SessionEntryIndex` and a `Map<string, SessionEntry>` both satisfy.

### Removed

- Removed the plugin-id helpers and installed-registry re-exports from `@veyyon/kernel/loader/plugins/marketplace/types` and `marketplace/registry`; import them from `@veyyon/kernel/loader/plugins/plugin-id` and `installed-registry`.

### Changed

- `SessionManager.setCwd` and `moveTo` rewrite only the title slot and the header and keep every entry line on disk, and every tail rewrite writes the header again instead of falling back to a whole-file write when it changed, so a cwd change on a 321 MB session takes 117–147 ms instead of 1.9–2.2 s and holds 230–244 MB resident instead of 1.3–1.8 GB.
- Restoring a loaded session's payloads scans its entries in 8 ms slices that let input and rendering run between them, so resuming a 148 MB session blocks the event loop for at most 34-41 ms instead of 58-61 ms.
- A streamed load reads the projection of a compacted entry under 1 KiB instead of parsing its whole line, so opening a 148 MB session takes 227 ms instead of 277 ms and holds 40.7 MB of JavaScript heap instead of 43.1 MB, and resuming it settles at 171 MB resident instead of 178 MB.
- A compaction that a later compaction summarized moves its summary out of memory, live and on load, so a resumed 148 MB session with 162 compactions peaks at 261 MB resident instead of 292 MB.
- Compacted history moves out of memory whatever the length of each entry's line, where entries under 1 KiB used to stay, so a resumed 148 MB session settles at 205 MB resident instead of 215 MB and peaks at 302 MB instead of 318 MB.
- An enum setting whose configured value is not one of its members reads as the declaration's `invalid` member when one is declared, and as its default otherwise; `getInvalidValue` returns that member.
- A setting whose configured value is not of its declared kind (a string for a boolean, `null` for an array, a non-finite number) reads as its default and is reported once; `hasDeclaredKind` states the rule.
- `declareSettings` rejects a table in which one setting path is the parent of another, since one config key holds a value or a group of settings, not both.
- `invalidValues` lists mismatched values from `--config` overlay files as well as the profile file, and each entry's `replaced` marks a value a read serves the default or fallback in place of.
- Opening a session reads each distinct blob once instead of once per reference, and a missing blob logs one warning per open instead of one per reference.
- A cold message entry keeps its message's `usage` in memory and records how many `toolCall` blocks its moved content held, which `coldToolCallCount` returns, so a spend tally over compacted history reads no assistant line back.
- A streamed load that moves compacted history to disk parses the native skim of each line instead of the line and re-reads from the file only the entries that stay in memory, so a 146 MB session resumes to an editable prompt in 490 ms instead of 710 ms and peaks at 421 MB instead of 472 MB, and a 284 MB session opens in 440 ms instead of 720 ms.
- A session moves the server-side window of every compaction a newer compaction summarized out of memory, live and on load, and keeps the compaction's other fields in memory, so a 146 MB session with 126 windows resumes to an editable prompt in 596 ms instead of 714 ms with a peak resident set of 394 MB instead of 431 MB, and a 393 MB session with 305 windows loads in 424 ms instead of 645 ms.
- `readColdMessage(message)` returns a cold message stand-in's full message read back from the session file without keeping it in memory, and returns any other message as it is.
- `session-cold-payloads` imports the logger from `@veyyon/utils/logger` instead of the `@veyyon/utils` barrel, so the read tool's module graph again loads no module through the barrel; no user-visible change.
- The settings store calls `isRecord` from `@veyyon/utils` for the reload namespace check and the routing-key expansion instead of hand-writing the same three-term predicate ([#64](https://github.com/Wladefant/veyyon/issues/64)).
- `SessionManager.open` parses the session file once instead of twice, cutting resume time and peak RSS.
- Eval display migration uses the registered result codec. Read-only history and resume loads do not write artifacts; writable flush stores complete recovery values before publishing the migrated session version ([#451](https://github.com/Wladefant/veyyon/pull/451)).
- Bump `CURRENT_SESSION_VERSION` from 3 to 4, migrating legacy v3 session transcripts with oversized eval `jsonOutputs` to versioned bounded previews while persisting full payloads to durable artifacts without data loss ([#451](https://github.com/Wladefant/veyyon/pull/451)).
- Restore blob-backed display values before migration, publish the new session version only after all saves succeed, and reserve artifact IDs across independent writers and synchronous allocations. The registered eval-result codec owns display migration; read-only loads retain full values without writing, and writable flush saves recovery artifacts ([#451](https://github.com/Wladefant/veyyon/pull/451)).
- `getRecentSessions` and `findMostRecentSession` scan session files newest first by mtime and stop once they hold the requested rows, instead of listing the whole directory through `.session-list-index.json` and rewriting it, cutting the welcome shortlist over 1,495 sessions from 37.8 ms to 17.1 ms in a fresh process and from 19.9 ms and 6.3 MiB of heap to 4.0 ms and 0.6 MiB warm (medians of 11 and 8 alternating runs).
- 13 class members that read no instance state are module functions and constants instead of `#private` members, which shrinks the compiled bytecode of their classes; behavior is unchanged.
- The session loader reads a session file 1 MiB at a time and splits lines synchronously instead of decoding each line through an async iterator, cutting the load phase of an 85 MB, 27,600-entry session from 210.0 ms to 149.9 ms (median of 7 alternating runs).
- Session storage and the session retry policy take their exponential delay from `exponentialBackoffDelay` in `@veyyon/utils`; each loop's base, ceiling and jitter are unchanged.
- `buildSessionContextFromPath` reads a branch's settings, emits its messages and strips dangling tool calls in single-purpose steps instead of one 374-line function, and drops content-less dangling turns in one pass instead of splicing each out, cutting a context build that drops 10,000 such turns from 10.4 ms to 0.7 ms with identical contexts across 200,000 generated branches.
- `SessionManager` checks whether an entry id belongs to the session against its id index instead of a second set holding every id, and `getChildren` filters the entry list instead of a parent-to-children map built for every entry, which cut the heap of an opened 390 MiB, 107,917-entry session from 91 MiB to 75 MiB and its open time from 1,002 ms to 961 ms (median of 5 alternating runs).
- The resume warning flattens each command or path onto one line through the shared `collapseWhitespace` helper; no user-visible change.
- A `tool_execution_start` session entry writes no `startedAt`, since the entry's own timestamp holds the start time, and writes its argument summary only when no preceding assistant message records the call, which cut the start markers in local sessions from 581.83 MB to 403.91 MB; a marker that wrote `startedAt` still reads back that time.
- The `ToolResultCodec` contract permits a codec to rebuild a dropped field from the details the written line keeps as well as from the result's content; no behavior change.
- Opening a session points every loaded string of 64 characters or more at one shared copy of its text, whether parsed from the file or read back from the blob store, and keeps no pooled string once the load returns, which cut the heap of a loaded 372.7 MiB session from 608.7 MiB to 401.7 MiB for 136 ms more load time.
- Rebuilding a session context locates the applied compaction by searching from the end of the branch, which takes about 7ms off each rebuild of a 238,084-entry branch.
- `SessionManager.rewriteEntries` takes the entries a caller changed in place and rewrites the session file from the earliest of them on, keeping the bytes before it without parsing or serializing them, which cut the rewrite after a one-entry prune on a 376 MiB, 109,360-entry session from 1.2 s to 135 ms.
- The session listing matches a `--resume` argument against a transcript filename through `sessionFileMatchesResumeArgument` from `@veyyon/utils/session-file`, the matcher the startup profile lookup uses; no user-visible change.
- The first rewrite after resuming a session keeps the file's bytes before the earliest updated entry and reads nothing back when the loaded file holds one clean record per line, which cut the first-turn prune rewrite of a resumed 39 MB, 13,470-entry session from one whole-file write plus a 39 MB read to a partial write with no read.
- `SessionInfo.messageCount` documents that it counts the messages in the scanned prefix and is a lower bound for a longer session; no behavior change.
- `SessionManager` keeps the payloads of entries its live context cannot reach in the session file and reads each back through a handle on the file object it loaded, which cut a resumed 402 MiB, 135,650-entry session from 501 MiB heap plus 369 MiB external memory to 117 MiB plus 46 MiB and its RSS from 1,072 MiB to 602 MiB, for about 400 ms more open time; Windows keeps every entry in memory.
- A context build reads the default model of a session without `model_change` entries from the newest assistant turn on the branch instead of from every assistant turn in order; the model it selects is unchanged.
- `SessionManager` keeps the payloads of `session_init`, `settings_snapshot` and `subagent_spawn` entries in the session file on the live branch as well, reading each back on first use, so a spawned agent's recorded system prompt no longer stays in memory.
- `SessionManager` moves a `session_init`, `settings_snapshot` or `subagent_spawn` entry out of memory as soon as the append that wrote it completes, instead of at the next whole-file publish, which cut the heap after 40 live subagents from 102.4 MiB to 96.9 MiB (median of 3 runs).
- A forwarding tool wrapper reads each forwarded property through one accessor shared by every wrapper instead of a getter and setter pair built per wrapper and per key, which cut the live objects after 40 live subagents from 756,648 to 729,618 and the heap from 95.4 MiB to 94.3 MiB (median of 3 runs).
- A listed session holds at most 4,096 characters of first-message and message text, copied out of the scanned window, and the session list index moves to version 2 so rows an earlier build indexed without the bound are rescanned, which cut the rows of a 125-session directory from 21.39 MiB to 1.97 MiB and its list index from 5.45 MiB to 557 KiB.
- The error a cold entry's failed read-back raises formats its cause with `errorMessage` from `@veyyon/utils`; no user-visible change.
- A listed session copies its bounded texts through `detachedString` from `@veyyon/utils`; no user-visible change.
- `getEffectiveSnapshot` resolves every declared setting without memoizing it, so a store keeps cached values only for paths its session reads, which cut the heap a live spawned session retains from 315.4 KiB to 277.0 KiB (median of 3 runs over 20 sessions).
- `SessionManager.getCwd` returns the absolute cwd the session holds instead of resolving a new copy on every read, so the transcript rows of a resumed 600-turn session share one path string instead of holding 1,599 copies, which cut its heap and extra memory from 123,876 KiB to 123,672 KiB and its live strings from 135,858 to 134,281 (median of five); every returned value is unchanged.
- The resume warning for tool calls left without a result scans the branch from the keep boundary of its newest compaction, so it no longer lists a call before that boundary or reads a compacted entry back from the session file to check it.
- A cold message entry keeps a message object holding the message's `role`, `toolName`, `toolCallId`, `isError`, `stopReason`, `provider` and `model` and reads only its large fields back on access, so the checkpoint and todo scans of a resume read no entry back; with the bounded resume warning this cut the entries a resumed 390 MiB, 44,454-cold-entry session reads back from 43,027 to 0, its heap from 529.7 MiB plus 418.8 MiB external to 109.9 MiB plus 40.8 MiB, its peak RSS from 2,231 MiB to 1,204 MiB and its time to the startup banner from 2.27 s to 1.46 s (median of 3 alternating runs).
- A cold entry and its message stand-in hold the record of where their line is in a private field instead of a `WeakMap` entry, which cut a resumed 153.8 MB, 53,817-entry synthetic session from 40.8 MiB heap plus 13.7 MiB external memory to 37.1 MiB plus 9.7 MiB (median of 5 alternating runs) at the same open time.
- Opening a session shares each repeated string shorter than 64 characters with the equal strings under the same key, such as the `role`, `api`, `provider` and `model` of every message, until a key holds 256 distinct ones, which cut a resumed 153.8 MB, 53,817-entry synthetic session from 37.1 MiB heap plus 9.7 MiB external memory to 34.2 MiB plus 8.4 MiB and its live objects from 603,120 to 501,979 (median of 7 alternating runs), for 6.6 ms more in the load's string walk (65.7 ms to 72.3 ms).
- Opening a session file of 8 MiB or more moves the history each compaction summarized out of memory as the load reads that compaction instead of once the whole file is loaded, and counts the session's usage as it reads, which cut opening a 153.8 MB, 53,817-entry synthetic session from a 325.8 MiB to a 190.0 MiB peak RSS and from a 149.1 MiB to a 52.6 MiB peak heap sampled every 5 ms, with an open time of 358 ms against 371 ms (median of 13 alternating runs each).
- A session file's header line no longer holds a copy of the title the title slot holds, and a title change records where its entry landed instead of discarding the file's line offsets, so the first history rewrite after a rename or after resuming a renamed session writes the lines from its earliest update instead of the whole file, which cut that rewrite on a 45 MB, 20,000-entry session from 44.9 MB serialized in 90.8 ms to 20.8 KB in 14.1 ms (median of 3 runs).
- Opening a session file of 8 MiB or more parses each record after the header from the line's bytes instead of decoding the line to a string first, which cut opening a 312 MB, 108,163-entry synthetic session from a 318 MiB to a 256 MiB peak RSS and from 667 ms to 598 ms (median of 5 runs each).
- `SessionEntryIndex` keys entries by id in a null-prototype object instead of a `Map`, which cut the settled heap of an opened 312 MB, 108,163-entry synthetic session from 58.9 MiB to 56.1 MiB and its settled RSS from 162 MiB to 159 MiB (median of 5 alternating runs).
- `SessionManager` records where its entry lines sit in the published file against the entry list itself instead of a copy of it, which cut the settled heap of an opened 312 MB, 108,163-entry synthetic session from 56.1 MiB to 55.3 MiB (3 runs each, identical).
- A session load looks a record's parent up by id only when the parent is not the record in front of it, so the orphan check and the streamed load's compaction walk build no index of every id for a session appended turn by turn, which cut opening a 312 MB, 108,163-entry synthetic session from 595 ms to 570 ms and from a 249 MiB to a 241 MiB peak RSS (median of 7 alternating runs).
- Cooling an entry finds its shared list of moved fields by walking a trie of field names over the entry's own keys instead of copying the keys into arrays and joining them into a lookup string, which cut cooling the 71,909 large entries of a 312 MB, 108,163-entry synthetic session from 34.3 ms to 22.0 ms and opening it from 546 ms to 527 ms (median of 4 alternating runs of 9 opens each).
- A cold entry holds where its line is and which fields moved in private fields on the entry itself instead of in a separate record object, and its message stand-in names the entry instead of that record, which cut the settled heap of an opened 312 MB, 108,163-entry synthetic session from 55.3 MiB to 52.1 MiB and its settled RSS from 155 MiB to 151 MiB (2 runs each) at the same open time.
- `SessionEntryIndex` extends the active branch while it indexes a loaded session that never branched instead of walking the branch afterward by parent id, which cut the median open of a 312 MB, 108,163-entry synthetic session from 526 ms to 508 ms (7 interleaved runs each).
- A session load's string-pooling walk writes a string back only when an earlier equal string replaces it and skips a cold entry's moved fields by one cursor over its key order, which cut the walk over a 108,163-entry synthetic session with two thirds of it cooled from 89 ms to 80 ms (median of 7 rounds, 2 runs each) and its median open from 500 ms to 494 ms (6 interleaved runs).
- The pass that moves unreachable entries out of memory after a resume, a publish or a compaction matches entries to a never-branched session's active branch by file position instead of building a set of the live entries, which cut that pass over a 312 MB, 108,163-entry synthetic session from 2.86 ms to 2.51 ms (median of 5 interleaved runs of 31 passes each).
- `AgentStorage` builds its credential store on the first credential or cache call instead of when it opens, and leaves a current schema version row unwritten, which cut the memory of a launch's held `agent.db` connection from 384 KiB to 209 KiB and its open plus model-usage read from 827 µs to 606 µs (median of 7 alternating runs of 60 opens).

### Fixed

- A session no longer moves compacted history out of memory after another window appended to its file, which read entries back from shifted offsets and failed compaction with "could not be read back from bytes".
- A compacted entry whose recorded offset no longer holds its line is read back from where one scan of the session file finds its line, and is checked to be the same entry, instead of failing every later compaction for the life of the process.
- A missing blob is logged once per process instead of once per reference on every open and every read-back of an entry, which logged one lost blob store as tens of thousands of warnings.
- An append made while a write fault lasts no longer rewrites the whole session file on the caller's stack: the retry publishes on the disk chain and entries that arrive before it runs share it, so on a 146 MB session an append takes 0.1 ms instead of 570 ms and the longest event-loop stall falls from 1.3 s to 100 ms.
- A write fault that lands while a recovery publish waits its turn no longer cancels that publish, which left every later entry in memory only and never written to a healthy disk.
- Reading a session file back for another window's lines no longer parses the lines this session wrote, cutting the read from 304 ms to 107 ms on a 146 MB file.
- `compactedHistoryEnd` and `contextCompaction` return the boundary the session context is built from, the newest compaction the branch's default model can read, so history a context sends after a resume onto another model is no longer moved out of memory and read back from disk on every build.
- Config reload snapshots changed routing objects before activation so live listeners receive their model changes ([Refs](https://github.com/Wladefant/veyyon/issues/519)).
- Flush persists stale OpenAI Responses replay cleanup while deferring legacy structural migrations until writable activity ([PR 451](https://github.com/Wladefant/veyyon/pull/451)).
- Fence fresh terminal breadcrumbs to an explicit session directory and require positive directory inode evidence before re-rooting moved projects (oh-my-pi 13fc0b6c33c536481221a1b23d16ef993f01d7b0, oh-my-pi cd46dd0ca51641560e53d3cd14e164cd4f241e9d, [Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Session discovery recovers hashed-layout transcripts without changing active directory names or deleting conflicting stale copies ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Fixed terminal breadcrumbs being rewritten when unchanged, skipping redundant disk writes when re-recording identical session pointers (oh-my-pi aa4136eb4a9e8cbe99e9f17435e7fd2b207ba655, [Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Validate `Type.Unsafe` against the draft-2020-12 upgraded schema so raw JSON Schema draft-07 documents validate consistently with wire validation ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Config source stamps use WebCrypto SHA-256 without loading `node:crypto` on the launch-card path; digest bytes are unchanged ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Fixed `SettingsStore.forkWithRuntimeOverrides` dropping `#configPath` on forked in-memory instances, so subagents and runtime forks can compute `configSourceStamp()` and detect on-disk config changes.
- Fixed blob reference resolution passing unvalidated `blob:sha256:` and `blobtext:sha256:` suffixes into `path.join`, allowing a crafted ref (e.g. `blob:sha256:../../../etc/passwd`) in a persisted or shared session to escape the blob directory and read arbitrary files into image history; `parseBlobRef` and `parseTextBlobRef` now reject any suffix that is not a canonical 64-char lowercase hex hash ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Artifacts are staged on a hidden sibling and verified against their own byte count before the rename publishes them, so a write that stops short can no longer leave a truncated artifact that `artifact://` resolves as a complete result, and a failed rewrite leaves the previous bytes in place ([Refs Wladefant/veyyon#107](https://github.com/Wladefant/veyyon/issues/107)).
- Bounded synchronous SQLite busy_timeout to 1s in headless hosts for session storage databases, so lock contention fails fast rather than freezing protocol loops for 5s ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Fixed a first-use race in `ArtifactManager` where two concurrent `save` or `allocatePath` callers on a fresh instance both scanned the directory and allocated duplicate artifact IDs ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- A terminal ownership claim whose PID is alive but whose endpoint answers nothing no longer blocks every launch in the project; the check now confirms the owner is serving, since Windows recycles PIDs and a claim file outliving its CLI used to match an unrelated process ([#196](https://github.com/Wladefant/veyyon/issues/196)).
- Session activation rejects a transcript owned by a registered live terminal before opening a second writer ([#88](https://github.com/Wladefant/veyyon/issues/88)).
- Assert terminal writer ownership cleanly when switching session files and remove unused title slot parsing in session manager ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Outbound tool ID canonicalization preserves native Responses call/result pairs instead of shortening only the visible blocks, so ChatGPT-Web host-tool continuations receive the actual result rather than an orphan-result note ([#22](https://github.com/Wladefant/veyyon/issues/22)).
- The session loader no longer instantiates the `@veyyon/utils` barrel through its cold-entry store, which cut the modules it loads from 141 to 88 and the modules the `read` tool loads from 360 to 333.
- A title change made while a session file rewrite is queued or in progress is written to the file once instead of twice, and a change that lands after the rewrite read its body is published by a second pass instead of being lost with its title.
- An enum setting whose configured value is outside its declared values reads as the declared default and logs one warning per setting.
- An unquoted YAML scalar that spells an enum member, such as `advisor.syncBacklog: 3`, reads as that member and is no longer reported as invalid at load.
- `resolveResumableSession` returns a session another profile wrote as `scope: "profile"` with the owning profile's name instead of as a `global` match, and `foreignSessionFileProfile` returns the profile other than the active one that holds a transcript path.
- `SessionManager.continueRecent` ignores a terminal breadcrumb naming another profile's transcript instead of continuing that session, or relocating it into the active profile when its recorded directory is gone.
- With sessions stored under `$XDG_DATA_HOME/veyyon`, the all-projects session listing, `resolveResumableSession`'s other-profile lookup and `foreignSessionFileProfile` read the sessions directory each profile writes to instead of `<agentDir>/sessions`, which held none of them.
- `listAllSessions` and `SessionManager.listAll` list top-level sessions only, leaving out spawned-agent transcripts in a session's artifacts directory and orphaned `orphan-task-*` transcripts; `resolveResumableSession` still resolves an agent transcript by id.
- The resume warning for tool calls left without a result lists at most three calls, each command or path cut to 80 characters on one line, followed by "and N more", and no longer counts a `<id>_2` repeat of a call its original id already answered.
- A tool call recorded in an OpenAI Responses or Codex native history payload keeps its provider id through outbound canonicalization, so its result is sent as that call's output instead of a stale-output note after a "No tool output was recorded" placeholder on every turn.
- A session file under 8 MiB opened for a partial rewrite no longer keeps its whole text alive through the header line the loaded layout holds, which held a second copy of the file for as long as the session stayed open.
- `isSamplingKnob` answers `false` for a name inherited from `Object.prototype`, such as `toString` or `constructor`, instead of `true`.

### Added

- `SettingsStore.configSourceStamp()` returns a digest of every config file a reload reads, so a caller can skip a reload when nothing on disk changed ([#110](https://github.com/Wladefant/veyyon/issues/110)).
- Exported SessionManagerStateSnapshot in SessionManager for atomic session migration and state restoration ([#107](https://github.com/Wladefant/veyyon/issues/107)).
- Added the `tools.artifactMaxBytes` setting (default 16 MiB, `0` unbounded, negative rejected) capping saved tool-output artifacts ([Refs #107](https://github.com/Wladefant/veyyon/issues/107), oh-my-pi ac896ded0bd499cbc1c480b500c2a43b3abc2027).
- A tool domain manifest can list `resultCodecs`, each a `ToolResultCodec` whose `slim` drops a result `details` field the result's content rebuilds when the session writes the entry and whose `restore` rebuilds it when the session loads.
- `SessionStorage` has an optional `rewriteTailAtomic` that replaces a file atomically with its first `keepBytes` bytes, a new head written over their start, and a new tail; `FileSessionStorage` implements it, and a backend without it receives whole-file writes.
- `SessionManager.getMCPToolSelection()` returns the tool names the newest `mcp_tool_selection` entry on the context branch records, or `undefined` when the branch records none, without rebuilding the branch's messages; `resolveContextLeaf` is the rule `buildSessionContext` and that read share for which entry a context is built up to.
- `SessionStorage` has an optional `openPinnedReaderSync` that opens a read handle whose reads keep answering from the file object a path named when it was opened; `FileSessionStorage` implements it outside Windows.
- `SessionLoadOptions.coolCompactedHistory` makes a streamed load move compacted history to disk as it reads and return the store and the session's usage totals as `cold`, and `SessionEntryIndex.rebuild` takes those totals instead of counting every entry.
- `readColdEntry` returns an entry whose payloads are held in the session file as its line reads back, and leaves the entry's payloads in the file.
- A `ToolResultCodec` can define `settle`, which a persisting `SessionManager` calls on a tool result it records, before writing it, to replace in place each `details` field `slim` drops with the form `restore` builds.

## [1.5.5] - 2026-09-25

### Changed

- `SessionManager.open` parses the session file once instead of twice, cutting a 700 MB resume from 2.83 s to 1.62 s and peak RSS from 3.4 GB to 1.95 GB.

## [1.5.4] - 2026-09-24

### Fixed

- A session rebuilt on a provider that cannot replay its newest server-side compaction starts from the newest compaction that provider can use (`getEffectiveCompactionEntry`) instead of re-expanding the branch from its first entry.
- Deleting a session removes its artifacts directory at the path `sessionFileStem` resolves, the same path the session created it at, instead of cutting a fixed six characters off the file name.
- A session file whose append failed on disk is rewritten in full on the next write instead of being treated as current, and `ensureOnDisk` retries after a disk failure instead of returning without writing.
- Resuming a long session walks its active branch once instead of once per startup reader: `SessionManager` keeps the root-to-leaf path and extends it on append, which cut a 214,000-entry resume from 3.5 s to 3.0 s.
- A session file opened from another profile reads and writes the blob store beside that profile's `sessions` directory instead of the active profile's, so its stored payloads load and new ones stay where that profile's `gc --blobs` counts them as referenced.

## [1.5.0] - 2026-09-18

### Added

- `SettingsStore.reloadSelectedConfig` validates a fresh profile and overlays atomically, applies only the product-selected paths, preserves runtime overrides, and serializes against settings saves without activating unrelated external edits.
- `@veyyon/kernel` is a workspace member: the loader, the contribution registry and the session spine, moved out of `@veyyon/coding-agent` unchanged. It names no tool, no host and no mode, and `scripts/the-kernel-names-no-tool-and-no-host.test.ts` fails on the first edge that does.
- `@veyyon/kernel/session/*` publishes the session spine: entries, storage backends, persistence, migrations, listing, paths, retry policy, compaction policy, machine budget and the turn's owned resources.
- `@veyyon/kernel/loader/*` publishes plugin discovery, manifest parsing, the installed registry, the marketplace client and load-failure reporting.
- `@veyyon/kernel/registry/*` publishes generic contribution interfaces, tool proxying, widget and host-view declarations, and TypeBox schema conversion.
- `@veyyon/kernel/registry/tool-domain` declares `ToolDomainManifest`, the name and lazy-factory table a tool domain contributes, so a host reads a domain's tools without depending on the coding agent.
- `SubagentSpawnEntry` and `SubagentSpawnRecord` in `@veyyon/kernel/session/session-entries` are `AgentSpawnEntry` and `AgentSpawnRecord`; the persisted `subagent_spawn` entry type is unchanged.
- `@veyyon/kernel/registry/message-kind` declares `AgentMessageKind`, a transcript role a tool domain records with its conversion to provider messages and to text, and `ToolDomainManifest.messageKinds` carries a domain's kinds; `@veyyon/kernel/session/message-kinds` is the role-keyed table the session spine converts them through, which throws on a role no domain declared and on a second kind for one role.
- `@veyyon/kernel/session/session-manager`, `session-context`, `session-loader` and `agent-storage` publish the session manager, its context builder, its file loader and the credential store, moved from `@veyyon/coding-agent/session/*` unchanged; `session/custom-message-payload` publishes the custom-message payload normaliser and the rehydration sanitiser they call.
- `@veyyon/kernel/settings/schema` publishes the settings schema registry: `declareSettings` registers a package's table and rejects a path declared twice, `DeclaredSettings` merges each table's type so `SettingPath` and `SettingValue` span every registered table, and `getDefault`, `getType`, `getUi`, `hasUi`, `getPathsForTab`, `retiredBy`, `isSettingPath`, `getEnumValues`, `isUnsetNumberPath` and `describeSettingTypeMismatch` answer from the registry; a query before any table has registered, or for a path no table declares, throws naming the cause. `@veyyon/kernel/settings/optional-number` publishes the unset-number owner, moved from `@veyyon/coding-agent/config/optional-number` unchanged.
- `@veyyon/kernel/settings/store` publishes `SettingsStore`, the layered settings store moved out of `@veyyon/coding-agent/config/settings`: the profile, overlay and runtime layers and their merge, `get`, `set`, `unset`, `override`, `getSource`, `isConfigured`, `layerValue`, the YAML load with quarantine and type-mismatch collection, the debounced locked text-preserving save with its failure report, `forkWithRuntimeOverrides`, `cloneForCwd`, `reloadForCwd` and the one-shot migration stamp (`stripLegacyUnsetSentinels`, `stampOwnedConfigMigrations`, `SETTINGS_MIGRATION_VERSION`), with `RawSettings`, `SettingsOptions`, `SettingSource`, `SettingsSaveFailure`, `InvalidSettingValue`, `QuarantinedSettingsFile`, `getByPath`, `setByPath`, `deleteByPath` and `deepMergeSettings`. The store takes a `SettingsStoreHooks` at construction (`globalBinding`, `migrate`, `loadLegacySources`, `afterOwnedConfigLoaded`, `resolveForCwd`, `applyHook`, `applyAllHooks`, `notifyEffectiveChange`, `mergedViewRebuilt`) and names no setting. `@veyyon/kernel/settings/signal` publishes `SettingSignal`, `clearSettingSignals` and `settingSignalListenerCounts`, moved unchanged.

### Changed

- A custom message payload and a stored session entry carry `VideoContent` beside text and images, so a video attachment survives `pi.sendMessage`, persistence and rehydration.
- Session listing reuses a per-directory index for files whose size and mtime are unchanged instead of rescanning every file, cutting a 4,825-session `/resume` list from 6.8 s to 185 ms when a session changed and 88 ms when none did.
- Resolving a session id that no directory in the active profile holds reads the other profiles through the same per-directory index, cutting that lookup from 2.5 s to 126 ms.
- Settings mutations and session storage writers share implementations without changing persistence, hook ordering or error behavior.
- Installed plugin registry readers share JSON validation while preserving numeric-version handling and malformed-file behavior.
- Plugin runtime configuration uses the shared record validator; behavior is unchanged.
- Edit-specific event normalization remains in `@veyyon/coding-agent/extensibility/tool-event-input`; event payloads are unchanged.
- Settings lookups reuse immutable registry key snapshots and build derived indexes in one pass after registrations or resets.
- Settings stores share layer copying and override application while retaining profile values, per-directory resolution and isolated save-failure reports.
- Session title overlays avoid encoding and copying the full transcript when the first line occupies the fixed 256-byte slot.
- The TypeBox `unknown` converter is the `any` converter, which had the same body; emitted schemas are unchanged.
- Session entry validation shares non-empty string checks, and branch labels avoid temporary identifier arrays.
- `@veyyon/kernel/settings/store` exports `groupSettingPaths`, memoizing prefix-grouped schema paths on the schema index with automatic invalidation on schema resets.
- Array copies that allocated with a spread now use `.slice()`, `.concat()` or `Array.from()`. No user-visible behavior changes.
- `@veyyon/kernel/session/session-entries` reads the shared entry vocabulary from `@veyyon/session` and registers its own entry kinds there; every name it exported is still exported and no file format changes.
- The plugin manifest vocabulary (`PluginManifest`, `PluginFeature`, `PluginSettingSchema` and its setting kinds, `PluginSettingType`) moved from `@veyyon/kernel/loader/plugins/types` to `@veyyon/plugin`; `InstalledPlugin`, the lock-file state, the project overrides and the doctor and install option types stay.
- SQL session storage consolidates parameterized queries across PostgreSQL, MySQL, and SQLite dialects.

### Fixed

- Selective config reload reports per-key applicability, preserves product-declared startup-bound leaves within mixed maps, and identifies unsupported edited keys without activating them ([#39](https://github.com/Wladefant/veyyon/issues/39)).
- Order concurrent reloads monotonically so a stale read cannot overwrite a later successful reload, including ABA and no-op reloads ([#26](https://github.com/Wladefant/veyyon/issues/26)).
- Restored selective config reload in the shared settings store, preserving runtime overrides and existing worker snapshots, rejecting invalid or racing reloads, and keeping restart-only disk edits inactive during later saves ([#26](https://github.com/Wladefant/veyyon/issues/26)).
- Order concurrent reloads by their start generation so a stale read cannot overwrite or invalidate a newer request, including pending, ABA and no-op reloads ([#26](https://github.com/Wladefant/veyyon/issues/26)).
- Settings queries ignore inherited object properties.
- `Type.Pick` emits the keys it was asked for in the order they were asked for, and keeps a picked key that is own-but-non-enumerable on the validated value.
- A session whose recorded leaf id no longer names an entry reopens on its last entry instead of on an empty conversation.
- `MemorySessionStorage.deleteSessionWithArtifacts` deletes the session entry and its artifact files from memory instead of returning early as a no-op.
- `walkBranchPath` terminates when traversing cyclic parent entry chains.
- `StringEnum` options in the legacy plugin shim avoid `any`.
- `listSessionsReadOnly` writes no session list index, so it makes no write to a directory it states it does not mutate; it still reads an existing index, which is not a mutation.

### Removed

- `@veyyon/kernel/session/content-text` is gone: the session spine calls the `contentText` owner in `@veyyon/utils`, which carries the separator, image, `trimBlocks` and `trimString` options that copy held.
