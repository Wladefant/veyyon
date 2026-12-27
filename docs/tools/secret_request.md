# secret_request

> Requests, inspects, cancels, or privately consumes an approved credential without exposing its value.

## Source
- Entry: `packages/coding-agent/src/tools/agent/secret-request.ts`
- Key collaborators:
  - `packages/coding-agent/src/secrets/intake-broker.ts`: `SecretIntakeBroker`, manages ephemeral key pairs, durable SQL metadata in `secret_intake_v1`, vault verification, and private operation execution.
  - `packages/coding-agent/src/secrets/intake-session.ts`: session-scoped WeakMap bindings (`hasSessionSecretIntakeFactory`, `getSessionSecretIntake`, `getSessionSecretIntakeContext`).

## Inputs

The input is a strict discriminated union on `action` with extra keys rejected by both the ArkType schema and `exactInput()`:

### `action: "create"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"create"` | Yes | Create a new pending credential intake request. |
| `purpose` | `string` | Yes | Purpose identifier; must match an entry in the broker's `allowedOperations` together with `approvedTool`. |
| `label` | `string` | Yes | Human-readable label shown to the operator for the requested credential. |
| `provider` | `string` | Yes | Provider identifier stored on the request metadata and vault identity. |
| `approvedTool` | `string` | Yes | Tool allowed to consume the resulting credential; must match an entry in `allowedOperations`. |

### `action: "get"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"get"` | Yes | Read the current metadata (and `secretRef` when `status === "saved"`) for a request. |
| `requestId` | `string` | Yes | Base64url request ID (43 characters). |

### `action: "cancel"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"cancel"` | Yes | Cancel a `pending` or `saved` request and clear its ephemeral key and `secretRef`. Refused while `saving` is in flight so status never disagrees with an in-flight vault write. |
| `requestId` | `string` | Yes | Base64url request ID (43 characters). |

### `action: "consume"`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"consume"` | Yes | Execute the approved private operation using the vaulted credential without returning its value. |
| `secretRef` | `string` | Yes | Opaque base64url reference (43 characters) returned after the operator saves the credential. |
| `tool` | `string` | Yes | Tool name to execute; must match the request's `approvedTool`. |
| `purpose` | `string` | Yes | Purpose to execute; must match the request's `purpose`. |

## Outputs
- Success returns JSON-serialized `{ request, secretRef? }` in `content[0].text` and the same object in `details`.
- `secretRef` is included only when the request status is `saved` and the active broker holds the in-memory reference.
- Secret values are never accepted as input or returned in tool output.
- Any refusal or error returns `{ content: [{ type: "text", text: "Secret request refused" }], isError: true }`.

## Flow
1. `SecretRequestTool.createIf(session)` registers the tool only when `hasSessionSecretIntakeFactory(session)` is true (and its `isCurrent` check has not turned false).
2. `execute()` validates the exact key set and string types with `exactInput(params)`.
3. It resolves the session-bound `SecretIntakeBroker` and frozen `SecretIntakeContext` via `getSessionSecretIntake()` and `getSessionSecretIntakeContext()`. If either is absent, it refuses.
4. It dispatches to `broker.create()`, `broker.get()`, `broker.cancel()`, or `broker.consume()`.
5. For `consume`, the broker checks the `ref_hash`, `approved_tool`, `purpose`, and `saved` status, performs a compare-and-swap transition to `consumed` while clearing `ref_hash`, verifies the vaulted value digest, registers the value with `protection.register()`, re-checks authorization and expiry, and invokes `protection.execute(value, operation)` in private execution memory.

## Modes / Variants
- `create`: opens a new `pending` request with an ephemeral key pair and nonce.
- `get`: fetches request status and metadata, expiring stale rows on read.
- `cancel`: terminates a `pending` or `saved` request and clears in-memory state (refused while `saving` is in flight until the vault write reconciles).
- `consume`: performs a one-shot private operation bound to the approved `tool` and `purpose`.

## Side Effects
- Session/SQLite state: writes metadata rows (never secret values) to the `secret_intake_v1` table opened by the host.
- Vault and protection hooks: on `consume`, reads and verifies the secret from `IntakeVault`, registers it for redaction/protection, and executes the approved private operation.
- In-memory state: manages per-request ephemeral keys, `secretRef` entries, and value hashes inside `SecretIntakeBroker`; `cancel`, `consume`, expiry, and `close()` clear them.
- Notifications: `create`, `submit` (`saving` and terminal outcome), `cancel`, `consume`, and expiry transitions publish updated metadata to broker subscribers.

## Limits & Caps
- Tool metadata: `strict = true`, `approval = "write"`, `loadMode = "essential"`.
- `requestId` and `secretRef` must match `/^[A-Za-z0-9_-]{43}$/` (32 random bytes base64url-encoded).
- Request TTL (`ttlMs`) defaults to `300_000` ms (5 minutes) and is clamped to `[1, 900_000]` ms (max 15 minutes).
- `consume` is single-use: the compare-and-swap clears `ref_hash` and transitions status to `consumed` before executing the operation; pre-execution vault verification or expiry failures record `failed` or `expired`, while post-dispatch execution errors record `failed`, always keeping `ref_hash` cleared.
- Derived child sessions do not inherit secret intake bindings or factories.

## Errors
- Every validation failure, missing broker/context, unauthorized scope, expired request, mismatched `tool`/`purpose`, or vault/operation error is caught and returned uniformly as `isError: true` with text `"Secret request refused"`.

## Notes
- The model never sees or passes a credential value; the operator submits the value out-of-band through the encrypted intake envelope (`openSecretSubmission`).
- `ownerSessionId`, `projectId`, and `actorId` always come from the host-installed `SecretIntakeContext`, never from tool arguments.
