# Changelog

> **Fork notice.** Veyyon is a source fork of oh-my-pi ([can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), MIT). Veyyon's own release line starts at **`1.0.0`**.

## [Unreleased]

### Added

- Add `AnthropicServerToolContent` to `AssistantMessage["content"]` for verbatim Anthropic server-tool blocks ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Add the optional Devin `temperatureFloor` compatibility setting for explicit sampling temperatures ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Add optional `encryptedReasoningFloor` flag on `OpenAIResponsesHistoryPayload` so recovered turns record the point before which stale encrypted reasoning blobs are omitted on later requests ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Add `GoogleCompat` and `ResolvedGoogleCompat` with opt-in `base64SkipThoughtSignature` for `google-generative-ai`, `google-gemini-cli`, and `google-vertex` models ([Refs #107](https://github.com/Wladefant/veyyon/issues/107), oh-my-pi 8a4a370cfc80).

## [1.12.5] - 2026-12-03

### Added

- Add optional terminal delivery provenance to `UserMessage` without changing the journal entry ID.

## [1.8.0] - 2026-11-05

### Added

- `ModelReasoningOptions.defaultLevel` and `ModelReasoningOptions.requiresEffort` state a model's default effort and that it has no off state; they become `thinking.defaultLevel` and `thinking.requiresEffort`.
- `Model.accountAccess` records, for every ChatGPT account model discovery listed, whether the account's listing includes the model and the cyber access programs (`standard`, `daybreak_blue`, `daybreak_red`) the account is offered for it.

## [1.7.0] - 2026-10-31

### Breaking Changes

- Replace single-account `Model.accessPrograms` with per-account `Model.accountAccess` in discovered models.

### Added

- Add declared default and mandatory reasoning metadata to `ModelReasoningOptions`.

## [1.6.0] - 2026-10-28

### Added

- Added `CacheRequestTtl`, `CacheRequestRecord`, and optional `Usage.cacheRequests` for per-request prompt-cache telemetry records ([Refs #711](https://github.com/Wladefant/veyyon/pull/711)).

### Changed

- Sync upstream changes from santhreal/veyyon.

## [1.5.6] - 2026-10-10

### Added

- Added the Responses `supportsConfigurationUpdate` compatibility capability ([Refs #107](https://github.com/Wladefant/veyyon/issues/107)).
- Added `image_end` to `AssistantMessageEvent` for streamed image completion events (Refs #107).
- Added `Model.maxContextWindow` and `Model.serviceTierCost` for Codex subscription models (Refs #107).
- Added specialist model-kind vocabulary (`MODEL_KINDS`, `ModelKind`, `RUNNER_APIS`, `WebSearchGrounding`, and `modelKind` helper) and `Model.kind`/`Model.webSearch` capability attributes (Refs #107).
- `Model.accessPrograms` lists the cyber access programs (`standard`, `daybreak_blue`, `daybreak_red`) model discovery offers the signed-in account for a model.

### Fixed

- Included native generated images in the assistant content contract used by Responses providers.

### Changed

- The `toolSchemaFlavor` documentation lists api.kimi.ai among the hosts that select `"moonshot-mfjs"` automatically; the type is unchanged.

## [1.5.0] - 2026-09-18

### Added

- `Model.longContextCost` declares the second rate card a model bills at once its prompt crosses `inputThreshold` tokens.
- `@veyyon/model` states the model and message vocabulary: the `Model` row with its thinking config and the `Effort` ladder, the `Message` envelope with its content blocks and the streamed `AssistantMessageEvent` union, the `ToolCallMetrics` and `AssistantTurnMetrics` study records, and the service-tier vocabulary. A provider implements a stream and a host reads a turn without importing the catalog that resolves the model or the client that drives it. The package has no dependencies.
- `KNOWN_APIS` is the runtime spelling of the `KnownApi` union, so a sweep over every api a row may carry reads the union instead of restating it.
