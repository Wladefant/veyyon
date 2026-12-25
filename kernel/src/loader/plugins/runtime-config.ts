import { atomicWriteJson } from "@veyyon/utils";
import { isRecord } from "@veyyon/utils/type-guards";
import type { PluginRuntimeConfig } from "./types";

/** Normalizes persisted plugin runtime config across legacy lockfile shapes. */
export function normalizePluginRuntimeConfig(config?: Partial<PluginRuntimeConfig> | null): PluginRuntimeConfig {
	if (!config || typeof config !== "object") {
		return { plugins: {}, settings: {} };
	}
	return {
		plugins: isRecord(config.plugins) ? (config.plugins as PluginRuntimeConfig["plugins"]) : {},
		settings: isRecord(config.settings) ? (config.settings as PluginRuntimeConfig["settings"]) : {},
	};
}

/**
 * Write a plugin runtime lockfile to a fresh owner-only (`0o600`) inode.
 *
 * The lockfile holds plugin settings, and a setting a plugin marks `secret` is
 * a credential the user asked to be masked. Staging in a fresh sibling and
 * renaming over the lockfile ensures the new bytes never land in an older,
 * wider-mode inode another local account may already hold open.
 */
export async function writePluginRuntimeConfig(lockPath: string, config: PluginRuntimeConfig): Promise<void> {
	await atomicWriteJson(lockPath, config, { mode: 0o600 });
}
