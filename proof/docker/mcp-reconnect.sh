#!/usr/bin/env bash
set -euo pipefail

# Each recorder arm gets a fresh tmpfs home. A third spawn means the replacement
# failed and retried; it must not turn a failed handshake into a passing take.
fixture=/repo/packages/coding-agent/test/fixtures/many-tools-mcp.ts
if mkdir /sandbox/home/orchard-first 2>/dev/null; then
	exec bun "$fixture"
fi
mkdir /sandbox/home/orchard-second
exec bun "$fixture" --delay 6000
