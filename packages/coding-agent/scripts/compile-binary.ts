import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { promisify } from "node:util";
import { bundledCatalogDigest } from "@veyyon/catalog/models";
import { MIN_BUN_VERSION } from "@veyyon/utils/dirs";
import { compareSemver } from "@veyyon/utils/semver";
import { buildPayloadDefines } from "./generate-docs-index";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";
import { createPrecompiledPromptPlugin } from "./precompiled-prompts";

const execFileAsync = promisify(execFile);

/** Subprocess command and environment resolved to the active Bun executable. */
export interface ResolvedBunSubprocess {
	readonly command: string[];
	readonly env: NodeJS.ProcessEnv;
}

/** Options for {@link runBunSubprocess}. */
export interface RunBunSubprocessOptions {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly execPath?: string;
}

/**
 * Refuse to compile a standalone binary when the active Bun runtime is older
 * than the CLI's startup floor (`MIN_BUN_VERSION`). `Bun.build({ compile })`
 * embeds the running Bun version into the output executable, so building on an
 * older runtime succeeds only to produce a binary that exits 1 at launch.
 */
export function assertSupportedBunVersion(
	bunVersion: string = Bun.version,
	minVersion: string = MIN_BUN_VERSION,
): void {
	if (compareSemver(bunVersion, minVersion) < 0) {
		throw new Error(
			`Bun runtime must be >= ${minVersion} to build a startable veyyon binary (found v${bunVersion}). Upgrade or invoke Bun >= ${minVersion} before building.`,
		);
	}
}

/**
 * Resolve a build child command so `"bun"` runs the active `execPath` rather
 * than whatever `bun` appears first on `PATH`, and prepend `dirname(execPath)`
 * to the child `PATH` so nested `package.json` scripts resolve the same runtime.
 */
export function resolveBunSubprocess(
	command: readonly string[],
	baseEnv: NodeJS.ProcessEnv = process.env,
	execPath: string = process.execPath,
	platform: NodeJS.Platform = process.platform,
): ResolvedBunSubprocess {
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const execDir = pathApi.dirname(execPath);
	const resolvedCommand = command.length > 0 && command[0] === "bun" ? [execPath, ...command.slice(1)] : [...command];
	const env: NodeJS.ProcessEnv = { ...baseEnv };

	let pathKey: string | undefined;
	const existingValues: string[] = [];
	for (const key of Object.keys(env)) {
		const isPathKey = platform === "win32" ? key.toLowerCase() === "path" : key === "PATH";
		if (!isPathKey) continue;
		pathKey ??= key;
		const value = env[key];
		if (value) existingValues.push(value);
		delete env[key];
	}
	pathKey ??= "PATH";

	// On Windows, callers commonly construct `{ ...process.env, PATH: override }`,
	// placing an inherited `Path` before the explicit `PATH` override. Order later
	// keys ahead of earlier ones and deduplicate case-insensitively so explicit
	// overrides take precedence cleanly without repeating inherited segments.
	const orderedValues = platform === "win32" ? [...existingValues].reverse() : existingValues;
	const normalizeEntry = (entry: string): string => {
		const trimmed = entry.replace(/[\\/]+$/, "") || entry;
		return platform === "win32" ? trimmed.toLowerCase() : trimmed;
	};
	const seenEntries = new Set<string>();
	const entries: string[] = [];
	for (const value of orderedValues) {
		for (const rawEntry of value.split(pathApi.delimiter)) {
			if (!rawEntry) continue;
			const normalized = normalizeEntry(rawEntry);
			if (seenEntries.has(normalized)) continue;
			seenEntries.add(normalized);
			entries.push(rawEntry);
		}
	}
	const shouldPrependExecDir = pathApi.isAbsolute(execPath) && execDir.length > 0;
	const normalizedExecDir = normalizeEntry(execDir);
	const alreadyFirst = shouldPrependExecDir && entries.length > 0 && normalizeEntry(entries[0]!) === normalizedExecDir;
	const nextEntries =
		shouldPrependExecDir && !alreadyFirst
			? [execDir, ...entries.filter(entry => normalizeEntry(entry) !== normalizedExecDir)]
			: entries;
	if (nextEntries.length > 0 || existingValues.length > 0) {
		env[pathKey] = nextEntries.join(pathApi.delimiter);
	}

	return { command: resolvedCommand, env };
}

/** Spawn a build subprocess with `"bun"` pinned to the active Bun executable. */
export async function runBunSubprocess(
	command: readonly string[],
	options: RunBunSubprocessOptions = {},
): Promise<void> {
	const resolved = resolveBunSubprocess(command, options.env ?? process.env, options.execPath ?? process.execPath);
	const [executable, ...args] = resolved.command;
	if (!executable) {
		throw new Error("runBunSubprocess requires a non-empty command");
	}
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const child = spawn(executable, args, {
		cwd: options.cwd,
		env: resolved.env,
		stdio: "inherit",
	});
	child.once("error", reject);
	child.once("close", (code, signal) => {
		if (code === 0) {
			resolve();
			return;
		}
		const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
		reject(new Error(`Command failed with ${reason}: ${resolved.command.join(" ")}`));
	});
	await promise;
}

/** Native runtime dependencies always resolved from the on-demand install instead of embedded into compiled binaries. */
export const COMPILED_EXTERNAL_DEPENDENCIES: readonly string[] = Object.freeze(["fastembed", "onnxruntime-node"]);

/** Inputs shared by local and release coding-agent binary builds. */
export interface CodingAgentCompileOptions {
	/** Absolute repository root used for package resolution. */
	readonly repoRoot: string;
	/** Absolute CLI entrypoint. */
	readonly entrypoint: string;
	/** Absolute standalone executable output path. */
	readonly outfile: string;
	/** Concrete Transformers.js version baked into the tiny-model worker. */
	readonly transformersVersion: string;
	/** Optional cross-compilation runtime target. */
	readonly target?: Bun.Build.CompileTarget;
	/** Match release builds that minify identifiers while retaining names. */
	readonly minifyIdentifiers?: boolean;
	/** Disable Bun's built-in Darwin signing before the caller re-signs. */
	readonly skipBuiltinCodesign?: boolean;
	/**
	 * Precompile the bundle to Bun bytecode (default ON, opt out with
	 * `VEYYON_BUILD_BYTECODE=0`). Skips JS source parsing at every launch —
	 * measured `--version` ~650ms -> ~70ms. Tradeoff: binary grows ~158MB ->
	 * ~288MB. Requires the embedded mupdf runtime (gen:mupdf) because mupdf's
	 * top-level await cannot be bytecode-compiled, and the yargs
	 * `import.meta.resolve` patch plugin below (Bun crashes bytecode binaries
	 * containing `import.meta.resolve`/`env`, oven-sh/bun#21097).
	 */
	readonly bytecode?: boolean;
	/** Optional build metadata tag (e.g. "a19ab2a13-local"). Defaults to resolveBuildTag(). */
	readonly buildTag?: string;
	/** Optional full source commit SHA; defaults to resolveBuildSha(). */
	readonly buildSha?: string;
	/** Minimum Bun runtime version required for the compiled binary; defaults to MIN_BUN_VERSION. */
	readonly minBunVersion?: string;
}

/**
 * Binary builds never bundle the mupdf package: its top-level await is
 * incompatible with bytecode compilation, and the embedded-asset runtime
 * (scripts/embed-mupdf-wasm.ts --generate + markit pdf extract.ts) supersedes
 * it. The `import("mupdf")` fallback branch is unreachable in compiled
 * binaries, so it is replaced with a loud failure instead of dead weight.
 */
function createMupdfStubPlugin(): Bun.BunPlugin {
	return {
		name: "stub-bundled-mupdf",
		setup(build) {
			build.onResolve({ filter: /^mupdf$/ }, () => ({ path: "mupdf-unbundled", namespace: "mupdf-stub" }));
			build.onLoad({ filter: /.*/, namespace: "mupdf-stub" }, () => ({
				contents:
					'throw new Error("mupdf is not bundled in compiled binaries; the embedded mupdf runtime (mupdf-wasm-embed) must be generated at build time. Rebuild with scripts/build-binary.ts, which runs embed-mupdf-wasm --generate.");',
				loader: "js",
			}));
		},
	};
}

/**
 * `import.meta.resolve()` in any bundled module makes Bun 1.3.14 bytecode
 * binaries crash at startup ("Expected CommonJS module to have a function
 * wrapper", oven-sh/bun#21097 — same crash via `import.meta.env`; minimal
 * repro: a one-line `import.meta.resolve("x")` entry under
 * `bun build --compile --bytecode`). The bundle graph has exactly one such
 * call site: yargs' apply-extends.js, where it resolves a
 * `{extends: "<npm-module>"}` yargs config — a feature nothing in the binary
 * uses. This plugin rewrites that call to a loud throw; yargs' own
 * surrounding catch then returns the config unchanged, its documented
 * unresolvable-extends behavior. The build fails closed if a yargs upgrade
 * changes the expected source shape or introduces new `import.meta.resolve`
 * / `import.meta.env` call sites here.
 */
function createYargsImportMetaResolvePatchPlugin(): Bun.BunPlugin {
	return {
		name: "patch-yargs-import-meta-resolve",
		setup(build) {
			build.onLoad({ filter: /[\\/]yargs[\\/]build[\\/]lib[\\/]utils[\\/]apply-extends\.js$/ }, async args => {
				const source = await Bun.file(args.path).text();
				const call = "import.meta.resolve(config.extends)";
				if (!source.includes(call)) {
					throw new Error(
						`patch-yargs-import-meta-resolve: expected ${JSON.stringify(call)} in ${args.path}; the yargs upgrade changed apply-extends.js — re-verify bytecode compatibility and update this plugin.`,
					);
				}
				const patched = source.replace(
					call,
					'(() => { console.error("veyyon compiled binary: yargs `extends` by npm module name is unsupported (import-meta-resolve is incompatible with bytecode builds, oven-sh/bun#21097); the extends directive is ignored."); throw new Error("unsupported yargs extends-by-module-name"); })()',
				);
				if (/import\.meta\.(resolve|env)/.test(patched)) {
					throw new Error(
						`patch-yargs-import-meta-resolve: ${args.path} still contains import.meta.resolve/env after patching; bytecode builds would crash at startup (oven-sh/bun#21097).`,
					);
				}
				return { contents: patched, loader: "js" };
			});
		},
	};
}

/**
 * Resolve build metadata tag (e.g. "a19ab2a13-local").
 * Respects VEYYON_BUILD_TAG if set.
 * Returns undefined if VEYYON_OFFICIAL_RELEASE is "1".
 * Otherwise runs `git rev-parse --short HEAD` to derive a local build tag.
 */
export async function resolveBuildTag(repoRoot: string): Promise<string | undefined> {
	if (Bun.env.VEYYON_BUILD_TAG) return Bun.env.VEYYON_BUILD_TAG;
	if (Bun.env.VEYYON_OFFICIAL_RELEASE === "1") return undefined;
	try {
		const proc = Bun.spawn(["git", "rev-parse", "--short", "HEAD"], {
			cwd: repoRoot,
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = (await new Response(proc.stdout).text()).trim();
		const exitCode = await proc.exited;
		if (exitCode === 0 && out) {
			return `${out}-local`;
		}
	} catch {
		// git unavailable
	}
	return "local";
}

/** Resolve the full commit SHA embedded in a new executable, or undefined when Git cannot identify it. */
export async function resolveBuildSha(repoRoot: string): Promise<string | undefined> {
	const configured = process.env.VEYYON_BUILD_SHA;
	if (configured && /^[0-9a-f]{40}$/i.test(configured)) return configured.toLowerCase();
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 3_000,
			windowsHide: true,
			maxBuffer: 4096,
		});
		const out = stdout.trim();
		if (/^[0-9a-f]{40}$/i.test(out)) return out.toLowerCase();
	} catch {
		// git unavailable
	}
	return undefined;
}

/**
 * Compile the coding-agent executable with its legacy Pi compatibility module
 * graph supplied by an in-memory build plugin rather than generated files.
 */
export async function compileCodingAgent(options: CodingAgentCompileOptions): Promise<void> {
	assertSupportedBunVersion(Bun.version, options.minBunVersion ?? MIN_BUN_VERSION);
	// Compiled binaries can only serve the stats dashboard from the embedded
	// archive; an empty placeholder compiles fine and 500s at runtime, so fail
	// the build instead. Callers (build-binary.ts, ci-release-build-binaries.ts)
	// run `gen:stats` first and reset afterwards.
	const statsArchivePath = path.join(options.repoRoot, "apps", "stats", "src", "embedded-client.generated.txt");
	if ((await Bun.file(statsArchivePath).text()).trim().length === 0) {
		throw new Error(
			`Embedded stats client archive is empty (${statsArchivePath}). Run \`bun run gen:stats\` before compiling — a binary built without it serves HTTP 500 for every \`veyyon stats\` dashboard request.`,
		);
	}
	const previousCodesignSetting = Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
	if (options.skipBuiltinCodesign) {
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = "1";
	}
	const buildTag = options.buildTag ?? (await resolveBuildTag(options.repoRoot));
	const buildSha = options.buildSha ?? (await resolveBuildSha(options.repoRoot));
	try {
		const output = await Bun.build({
			entrypoints: [options.entrypoint],
			root: options.repoRoot,
			external: [...COMPILED_EXTERNAL_DEPENDENCIES],
			define: {
				"process.env.VEYYON_COMPILED": JSON.stringify("true"),
				"process.env.VEYYON_TINY_TRANSFORMERS_VERSION": JSON.stringify(options.transformersVersion),
				// Unique to this build: the tool wire-schema cache (`@veyyon/ai/utils/schema/tool-schema`)
				// serves a stored wire form only to the build that stored it.
				"process.env.VEYYON_BUILD_ID": JSON.stringify(randomUUID()),
				// The digest of the catalog this build embeds, so a launch does not read and hash it.
				"process.env.VEYYON_CATALOG_DIGEST": JSON.stringify(bundledCatalogDigest()),
				...(await buildPayloadDefines()),
				"process.env.VEYYON_BUILD_TAG": JSON.stringify(buildTag ?? ""),
				"process.env.VEYYON_BUILD_SHA": JSON.stringify(buildSha ?? ""),
				"process.env.VEYYON_BUILD_LOCAL": JSON.stringify(buildTag ? "true" : "false"),
			},
			// Whitespace and syntax minification are startup latency, not disk
			// hygiene. Bun's standalone loader links the whole bytecode blob
			// before the entry's first statement, so the blob's size is the time
			// the operator waits for the launch card: turning both on takes the
			// local binary from 303.9MB to 296.9MB and the window before the
			// entry's first statement from 82-88ms to 73.6ms, with the card
			// landing at 119-128ms instead of 124-138ms. `keepNames` stays on
			// either way, so a stack trace still names its functions, and
			// `--smoke-test`, `--version` and `--help` are unchanged.
			minify: {
				identifiers: options.minifyIdentifiers ?? false,
				whitespace: true,
				syntax: true,
				keepNames: true,
			},
			// One chunk per dynamic-import boundary instead of one chunk for the
			// product. Bun's standalone loader maps and links a chunk before the
			// first statement in it runs, so a single chunk makes the launch card
			// wait for the bytecode of every subcommand, every tool and the whole
			// agent runtime — none of which the card draws. Split, the entry
			// chunk carries the CLI entry and the prologue, and the rest is
			// linked at the `import()` that needs it.
			//
			// Measured on this machine, warm, on a pty with the kernel's own echo
			// disabled: the binary goes from 296.9MB to 231.7MB and the launch
			// card's first byte from 138-151ms to 67-74ms, with the first
			// keystroke echoing at 131ms instead of 188-207ms. A binary built
			// from a launch-path-only entry reaches its first byte in 47ms, which
			// is the floor this approach converges on as more of the runtime
			// moves behind an `import()`.
			//
			// `format: "esm"` is not a preference: Bun rejects `splitting` for any
			// other format. Bytecode still applies, per chunk.
			splitting: true,
			format: "esm",
			...((options.bytecode ?? Bun.env.VEYYON_BUILD_BYTECODE !== "0") ? { bytecode: true } : {}),
			plugins: [
				// mupdf is replaced by the stub below, so the export pass leaves it unbundled.
				await createLegacyPiVirtualModulePlugin([...COMPILED_EXTERNAL_DEPENDENCIES, "mupdf"]),
				createMupdfStubPlugin(),
				createYargsImportMetaResolvePatchPlugin(),
				createPrecompiledPromptPlugin(),
			],
			compile: {
				...(options.target ? { target: options.target } : {}),
				outfile: options.outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`Coding-agent binary bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
	} finally {
		if (previousCodesignSetting === undefined) {
			delete Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
		} else {
			Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = previousCodesignSetting;
		}
	}
}
