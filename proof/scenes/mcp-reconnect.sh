#!/usr/bin/env bash
# proof/record.sh --pair proof/scenes/mcp-reconnect.sh
# The command prints “Reconnecting” in both arms. Only the location line
# distinguishes them, and a healthy server has no MCP badge at all.
set -euo pipefail

check_location() {
	local phase="$1" line
	line="$(row_with 'demo')" || abandon_take "$phase" 'missing demo location line'
	[[ "$line" == *main* ]] || abandon_take "$phase" "missing seeded branch: $line"
	if [[ "$phase" == pending && "${SCENE_ARM:-after}" == after ]]; then
		[[ "$line" == *'mcp 0/1'* ]] || abandon_take "$phase" "missing reconnect progress: $line"
	else
		[[ "$line" != *'mcp '* ]] || abandon_take "$phase" "unexpected MCP status: $line"
	fi
}

settle 12
slash "/mcp list"
expect_screen "Configured MCP Servers" 15
visible_text | grep -E 'orchard [^ ]+ connected \[stdio\]' >/dev/null ||
	abandon_take connected 'orchard was not connected at startup'
[[ ! -d /sandbox/home/orchard-second ]] || abandon_take connected 'unexpected startup retry'
check_location connected
shot connected

slash "/mcp reconnect orchard"
# needle-source: Reconnecting to "orchard" -- /mcp reconnect names the configured server
expect_screen 'Reconnecting to "orchard"' 10
for _ in {1..50}; do
	[[ -d /sandbox/home/orchard-second ]] && break
	sleep 0.1
done
[[ -d /sandbox/home/orchard-second ]] || abandon_take pending 'replacement server never started'
pause 0.5
check_location pending
shot pending
visible_text | grep -F 'Reconnected to "orchard"' >/dev/null &&
	abandon_take pending 'the handshake finished before the pending capture'

# needle-source: Reconnected to "orchard" -- /mcp reconnect reports success after refreshing tools
expect_screen 'Reconnected to "orchard"' 15
check_location recovered
shot recovered
