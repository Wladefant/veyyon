# Verified tool-failure corpus

This is corpus collection, not an eval result.

The version-1 PerfWatch index is a discovery source, not a verified case list.
`loadNewestToolFailureIndex(root)` selects the newest valid `YYYY-MM-DD` directory.
It reads `tool-errors.jsonl` and `digest.json` together. It does not fall back to an older day if the newest day is incomplete.
The reader returns accepted index rows and line-numbered rejections with named reasons.
Private index rows must not be copied into committed fixtures.

## Case format

`tool-failure-case.ts` owns the committed version-1 format.
Each case records:

1. A neutral unique ID and an incident-family key.
2. A category: failure recovery, wrong-tool success, guard, or ordinary work.
3. The decision-relevant tool set, neutral prior-message content, and the minimized call.
4. Required calls, forbidden tools, and the expected outcome.
5. Provenance: later success, a merged-fix URL, or an operator correction.
6. A neutral evidence key and a plain description of the observed proof.
7. The limits of the minimized case.

Keep transcript paths, session IDs, original prose, account names, and credentials in a private provenance map only.
Use neutral relative paths or neutral roots such as `C:/repo/` and `/repo/`. Preserve the recorded path dialect.
Never commit raw transcript extracts.
A later-success case includes the successful call and its minimized result.
An observed failure alone does not prove the expected outcome.
Several variants of the same incident keep the same family key.

The current collection uses generic neutral prior-message text. Its decision-specific context lives in the call and recovery shapes.
It is not a faithful reconstruction of the original prompts and must not be treated as a ready model evaluation.
Artifact identity and full recovery payloads were checked in the private provenance map. Committed payload shapes do not independently prove identity.
Argument values are neutral literals, not wildcard matchers. A future runner must define fixture bindings before exact-argument scoring.
`expected.requiredCalls` records the ordered recovery sequence. `provenance.successfulCall` records its final successful call.
Case IDs retain gaps for two excluded compacted-payload records. IDs are stable collection keys, not a contiguous count.
The format admits all three provenance kinds required by the collection contract. Current cases use later-success only.
The JSONL reader rejects a leading byte-order mark as `invalid-json`. It does not silently repair malformed input.

## Evaluation boundary

Do not freeze or score the corpus until exactly 100 unique verified cases exist across all four categories (`failure-recovery`, `wrong-tool-success`, `guard`, and `ordinary-work`).
Do not pad a short collection with invented incidents or variants.
`tool-failure-corpus.ts` owns committed case validation (`validateToolFailureCases`), collection-report consistency checks (`validateToolFailureCollectionReport`), canonical SHA-256 hashing (`computeToolFailureCorpusHash`), and the freeze gate (`freezeToolFailureCorpus`).
Validation rejects unknown extra keys on every validated case, input, prior message, call, expectation, provenance, and collection-report object; requires non-null prior-message content and non-null, non-error `later-success` results; rejects duplicate `id`, `provenance.evidenceKey`, and canonical substantive content fingerprints (so relabeled copies cannot pass validation or freeze); and enforces sanitization across case fields, nested argument keys and values, and report metadata (`status`, `splitSeed`, coverage reasons, limitations) while redacting sensitive key segments in error messages so rejected secrets or private paths are never echoed.
`freezeToolFailureCorpus(cases, seed)` rejects any collection with fewer or more than 100 unique cases or with zero cases in any required category, projects cases with `metadata.incidentFamily`, and delegates to `task-splits.ts` (`splitTasks` + `assertIncidentFamilyIsolation`) so whole incident families partition into exact 20/20/60 sets without leakage.
A family must never span partitions. If the family sizes cannot satisfy those counts, collection must continue.
The committed 34-case collection stays unpartitioned (`partitioned: false`, `splitSeed: null`) and runs no solver, model score, or tool-description revision.

The consumer at https://github.com/Wladefant/superboard/issues/1470 receives evaluator outcomes only, not private transcripts or discovery rows.

## What the suite does not catch

Reader tests check the index boundary, newest-day selection, missing newest-day files, and digest consistency.
Corpus contract tests check the committed 34 cases against `tool-failure-case.ts`, strict schema key enforcement, sanitization guardrails and redacted error paths, content-fingerprint uniqueness, `tool-failure-collection.json` count alignment, pinned canonical hashing, and the 100-case freeze boundary.
They do not prove trace authenticity, privacy completeness of uncommitted sources, tool availability, or causal fidelity after minimization.
They do not execute calls, exercise provider decoders, validate runtime tools, score model choices, or establish performance gains.
The collection report records the source coverage limits and each rejected-record reason.
