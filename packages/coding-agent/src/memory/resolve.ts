import type { Settings } from "../config/settings";
import { offBackend } from "./off-backend";
import type { MemoryBackend } from "./types";

/**
 * Pick the active memory backend for a Settings instance.
 *
 * Selection rules (single source of truth — every memory consumer routes
 * through this):
 *   - `memory.backend === "basic-memory"` → optional Basic Memory MCP backend
 *   - `memory.backend === "local"`        → local rollout summary pipeline
 *   - everything else                     → no-op
 *
 * `memories.enabled` remains accepted only as a legacy migration input. Once
 * a config is loaded, `memory.backend` is the sole runtime selector.
 *
 * Active backends load lazily behind this async boundary so callers that
 * resolve a backend or read a Basic Memory URL do not statically pull the
 * local consolidator or the MCP client into the file-read or boot graphs.
 */
export async function resolveMemoryBackend(settings: Settings): Promise<MemoryBackend> {
	const id = settings.get("memory.backend");
	if (id === "basic-memory") return (await import("./basic-memory")).basicMemoryBackend;
	if (id === "hindsight") return (await import("./hindsight/backend")).hindsightBackend;
	if (id === "mnemopi") return (await import("./mnemopi/backend")).mnemopiBackend;
	if (id === "local") return (await import("./local-backend")).localBackend;
	return offBackend;
}

/**
 * Lazily load the Basic Memory backend and read one note by identifier.
 *
 * Kept behind this existing dynamic-import boundary so `internal-urls/memory-protocol.ts`
 * (and `tools/fs/read.ts` above it) never statically imports `memory/basic-memory.ts`,
 * the MCP client, or the `@veyyon/utils` barrel.
 */
export async function readBasicMemoryNote(
	settings: Settings,
	cwd: string,
	identifier: string,
	signal?: AbortSignal,
): Promise<string> {
	const { readBasicMemory } = await import("./basic-memory");
	return readBasicMemory(settings, cwd, identifier, signal);
}
