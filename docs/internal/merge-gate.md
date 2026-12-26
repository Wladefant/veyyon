# Merge-gate subprocesses

The Veyyon SDK supplies a one-use handoff for a trusted host that launches an
installed merge helper directly. Ordinary Bash commands get no merge authority.
The Bash caller URL, bearer receipt, environment, session paths, and JSONL files
cannot establish who launched a helper.

## Trust and policy

Keep a dedicated Ed25519 signing key in the trusted host. Pin its public key in
the installed verifier through a separate protected installation channel. Never
accept either key or a grant from the command, environment, workspace, or ticket.
The host must control the executable, arguments, working directory and clean
environment, including interpreter startup and module search paths. A compromised
host, signing key, verifier or in-process extension is outside this boundary.

1. Import `createMergeGateGrant` from `@veyyon/coding-agent/session/merge-gate`.
   Give it the actual calling AgentSession, an operator-approved grant
   `{root, landingOwnerId, repository, matchHeadCommit}`, and the signing key.
   The root is the owned live AgentSession. The owner is the exact registered
   caller ID, including for a main session. Use the reviewed full lowercase
   commit SHA and canonical owner/repo from policy, independently of CLI input.
   No grant is implicit or inherited by siblings or children.
2. Launch the trusted helper directly with private stdin/stdout pipes and a
   bounded timeout. The helper generates a fresh 32-byte random challenge and
   sends its lowercase hex encoding on stdout. Pass the host's ChildProcess
   handle and challenge to `grant.issue(child, challenge)`. Send the returned
   JSON ticket on stdin. Abort on any error or missing ticket. Never expose a
   signing endpoint to shell processes or take a PID from the request.
3. In the helper, import `createMergeGateVerifier` from
   `@veyyon/coding-agent/session/merge-gate-ticket`. Pass the pinned public key
   and the actual `{repository, matchHeadCommit}` parsed from the merge command.
   Send `verifier.challenge` above, then call `verifier.verify(ticket)` once.
   Refuse unless it returns the signed caller-to-root lineage. Reject duplicate
   or absent command options. Forward the same repository and `--match-head-commit`
   to GitHub so a later push invalidates the merge.

For a non-JavaScript verifier, the envelope contains `payload` (a UTF-8 JSON
string) and `signature` (lowercase hex Ed25519 signature over those exact bytes).
Verify before parsing the payload. Require purpose `veyyon.merge.v1`, the local
challenge, own `pid`, direct parent `ppid`, exact `repository` and `matchHeadCommit`,
and `started <= issuedAt <= now` with `now - started < 30000` in Unix milliseconds.
Record `started` locally when the verifier creates the challenge. The first
`lineage` entry names the `landingOwnerId`, the last names the registered main.
Each entry carries `agentId` and `sessionId`.

The host rechecks every live registration and session at signing. A grant and
its verifier each permit one attempt within 30 seconds. Discard them on failure
or cancellation. A signed ticket is a short-lived snapshot, with no revocation
after signing. Key rotation requires updating the protected pin. The Superboard
helper and installer roll out separately under the merge-guard owner's control.
