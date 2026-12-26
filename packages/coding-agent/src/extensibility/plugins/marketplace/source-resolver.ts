/**
 * Source resolver for marketplace plugin entries.
 *
 * Resolves plugin sources to absolute local directory paths:
 *   - Relative string "./plugins/foo" → path within marketplace clone
 *   - { source: "url", url: "https://...git" } → git clone
 *   - { source: "github", repo: "owner/repo" } → git clone from GitHub
 *   - { source: "git-subdir", url: "...", path: "sub/dir" } → git clone + subdir
 *   - { source: "npm", ... } → not yet supported
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	MarketplaceCatalogMetadata,
	MarketplacePluginEntry,
	PluginSource,
} from "@veyyon/kernel/loader/plugins/marketplace/types";
import { hasUriScheme, isEnoent, pathIsWithin } from "@veyyon/utils";
import * as git from "../../../utils/git";

export interface ResolveContext {
	/** Absolute path to the cloned/local marketplace directory. Required for relative sources. */
	marketplaceClonePath?: string;
	/** Catalog metadata — used for `pluginRoot` prepend. */
	catalogMetadata?: MarketplaceCatalogMetadata;
	/** Scratch directory for sources that require cloning or extraction. */
	tmpDir: string;
}

/**
 * Resolve a plugin source to an absolute local directory path.
 *
 * The resolved path is verified to exist on disk.
 */
export async function resolvePluginSource(
	entry: MarketplacePluginEntry,
	context: ResolveContext,
): Promise<{ dir: string; tempCloneRoot?: string }> {
	if (typeof entry.source === "string") {
		return { dir: await resolveRelativeSourcePath(entry.source, context) };
	}
	return resolveObjectSource(validateObjectSource(entry.source), context);
}

type ValidationContext = Pick<ResolveContext, "marketplaceClonePath" | "catalogMetadata">;

/** Check everything available before a download, without allocating a scratch directory. */
export async function validatePluginSource(
	entry: MarketplacePluginEntry,
	context: ValidationContext,
): Promise<string | undefined> {
	const { source } = entry;
	if (typeof source === "string") return resolveRelativeSourcePath(source, context);
	validateObjectSource(source);
}

type RemoteSource = Exclude<PluginSource, string | { source: "npm" }>;

function validateObjectSource(source: Exclude<PluginSource, string>): RemoteSource {
	switch (source.source) {
		case "url":
		case "github":
			return source;
		case "git-subdir":
			if (path.win32.parse(source.path).root || source.path.split(/[\\/]/).includes("..")) {
				throw new Error(`git-subdir path "${source.path}" escapes the cloned repository`);
			}
			return source;
		case "npm":
			throw new Error("npm plugin sources are not yet supported. Use git-based sources instead.");
		default:
			throw new Error(`Unknown plugin source type: "${(source as { source: string }).source}"`);
	}
}

async function resolveRelativeSourcePath(source: string, context: ValidationContext): Promise<string> {
	const pluginRoot = context.catalogMetadata?.pluginRoot ?? "";
	const explicit = source.startsWith("./");
	if (
		!explicit &&
		(!pluginRoot?.trim() ||
			!source ||
			path.win32.parse(source).root ||
			hasUriScheme(source) ||
			source.split(/[\\/]/).includes(".."))
	) {
		throw new Error(`Relative plugin source paths must start with "./" — got: "${source}"`);
	}

	if (!context.marketplaceClonePath) {
		throw new Error(`Cannot resolve relative source "${source}": marketplaceClonePath is required`);
	}

	const root = context.marketplaceClonePath;
	const subpath = explicit ? source.slice(2) : source;
	const relativePath = path.posix.join(pluginRoot.replaceAll("\\", "/"), subpath.replaceAll("\\", "/"));
	const resolved = path.resolve(root, relativePath);
	// Check the catalog spelling before pathIsWithin follows existing symlinks.
	if (
		path.win32.parse(pluginRoot).root ||
		path.win32.parse(subpath).root ||
		relativePath === ".." ||
		relativePath.startsWith("../") ||
		!pathIsWithin(root, resolved)
	) {
		throw new Error(
			`Plugin source "${source}" resolves outside marketplace root ("${context.marketplaceClonePath}")`,
		);
	}

	await verifyDirExists(resolved, `Plugin source directory does not exist: "${resolved}"`);
	return resolved;
}

// ── Object source variants ──────────────────────────────────────────

async function resolveObjectSource(
	source: RemoteSource,
	context: ResolveContext,
): Promise<{ dir: string; tempCloneRoot?: string }> {
	switch (source.source) {
		case "url": {
			// { source: "url", url: "https://github.com/owner/repo.git" }
			// Despite the name, this is typically a git clone URL
			const targetDir = path.join(context.tmpDir, `plugin-${crypto.randomUUID()}`);
			await git.clone(source.url, targetDir, { ref: source.ref, sha: source.sha });
			return { dir: targetDir, tempCloneRoot: targetDir };
		}

		case "github": {
			// { source: "github", repo: "owner/repo" }
			const url = `https://github.com/${source.repo}.git`;
			const targetDir = path.join(context.tmpDir, `plugin-${crypto.randomUUID()}`);
			await git.clone(url, targetDir, { ref: source.ref, sha: source.sha });
			return { dir: targetDir, tempCloneRoot: targetDir };
		}

		case "git-subdir": {
			// { source: "git-subdir", url: "owner/repo" | "https://...", path: "plugins/foo" }
			const url =
				source.url.includes("://") || source.url.startsWith("git@")
					? source.url
					: `https://github.com/${source.url}.git`;
			const cloneDir = path.join(context.tmpDir, `plugin-repo-${crypto.randomUUID()}`);
			await git.clone(url, cloneDir, { ref: source.ref, sha: source.sha });

			const subdirPath = path.resolve(cloneDir, source.path);
			if (!pathIsWithin(cloneDir, subdirPath)) {
				await fs.rm(cloneDir, { recursive: true, force: true });
				throw new Error(`git-subdir path "${source.path}" escapes the cloned repository`);
			}
			try {
				await verifyDirExists(subdirPath, `git-subdir path "${source.path}" does not exist in cloned repository`);
			} catch (err) {
				await fs.rm(cloneDir, { recursive: true, force: true });
				throw err;
			}
			return { dir: subdirPath, tempCloneRoot: cloneDir };
		}
	}
}

// ── Helpers ─────────────────────────────────────────────────────────

async function verifyDirExists(dirPath: string, errorMessage: string): Promise<void> {
	try {
		const stat = await fs.stat(dirPath);
		if (!stat.isDirectory()) {
			throw new Error(errorMessage);
		}
	} catch (err) {
		if (isEnoent(err)) {
			throw new Error(errorMessage);
		}
		throw err;
	}
}
