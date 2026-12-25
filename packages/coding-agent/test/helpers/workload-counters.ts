/**
 * Portable workload counters and OS-scope provenance for end-to-end task/reload measurements.
 *
 * WHY THIS EXISTS:
 * Issue #1431 asks for repeatable end-to-end measurements of task result delivery and reload with
 * running children without mixing OS baselines or fabricating unsupported counters. On Linux, the
 * runner reads cgroup v2 CPU/memory counters and POSIX `st_blocks * 512` allocation deltas; on
 * Windows or other platforms where those counters are absent, the missing fields are reported as
 * `null` and named in `missingCounters`.
 *
 * All I/O uses portable `node:*` APIs so this module runs identically under Bun and Node tooling.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type OsEvidenceScope = "linux-only" | "windows-only" | "darwin-only" | "other-os-only";

export type WorkloadKind = "task-delivery" | "reload-with-running-children";

export interface CgroupCounters {
	/** Cumulative cgroup v2 CPU time (`cpu.stat` `usage_usec`), or null when unsupported. */
	cpuUsec: number | null;
	/** Current cgroup v2 memory usage (`memory.current`), or null when unsupported. */
	memoryCurrentBytes: number | null;
	/** Peak cgroup v2 memory usage (`memory.peak`), or null when unsupported. */
	memoryPeakBytes: number | null;
	/** Resolved cgroup v2 directory inspected, or null when unavailable. */
	cgroupDir: string | null;
}

export interface NativeAddonStatus {
	platform: NodeJS.Platform;
	arch: string;
	available: boolean;
	filename: string | null;
	path: string | null;
	sha256: string | null;
}

export interface WorkloadMeasurement {
	schema: "veyyon.workload-measure.v1";
	workload: WorkloadKind;
	platform: NodeJS.Platform;
	arch: string;
	osEvidenceScope: OsEvidenceScope;
	/** Never compare measurements across OS families as a single baseline. */
	crossOsComparable: false;
	elapsedMs: number;
	/** CPU time for THIS process only (not descendants). */
	processCpuMs: number;
	/** Process-tree CPU delta from Linux cgroup v2 `cpu.stat`, or null when unavailable. */
	treeCpuMs: number | null;
	/** Process-tree memory current reading from Linux cgroup v2 `memory.current`, or null. */
	treeMemoryCurrentBytes: number | null;
	/** Process-tree memory peak reading from Linux cgroup v2 `memory.peak`, or null. */
	treeMemoryPeakBytes: number | null;
	/** RSS snapshot for THIS process only (not descendants). */
	processRssBytes: number;
	/** POSIX `st_blocks * 512` delta under the isolated profile root, or null when unsupported. */
	allocatedDeltaBytes: number | null;
	/** Raw filesystem write volume is not collected by this harness. */
	writeVolumeBytes: null;
	/** Network/IPC two-way traffic is unmeasured for offline fixtures. */
	twoWayTrafficBytes: null;
	nativeAddon: NativeAddonStatus;
	/** Every counter field that could not be measured on this host/workload. */
	missingCounters: string[];
	digest: string;
	correct: boolean;
}

export interface ReadCgroupOptions {
	platform?: NodeJS.Platform;
	cgroupRoot?: string;
	procSelfCgroupPath?: string;
}

export interface MeasureAllocatedOptions {
	platform?: NodeJS.Platform;
	excludeFileName?: (name: string) => boolean;
}

export interface InspectNativeAddonOptions {
	nativeDir?: string;
	platform?: NodeJS.Platform;
	arch?: string;
}

export interface BeginMeasurementOptions extends ReadCgroupOptions, MeasureAllocatedOptions, InspectNativeAddonOptions {
	workload: WorkloadKind;
	rootDir?: string;
}

export interface WorkloadMeasurementHandle {
	finish(result: { digest: string; correct: boolean }): WorkloadMeasurement;
}

export function osEvidenceScopeFor(platform: NodeJS.Platform = process.platform): OsEvidenceScope {
	switch (platform) {
		case "linux":
			return "linux-only";
		case "win32":
			return "windows-only";
		case "darwin":
			return "darwin-only";
		default:
			return "other-os-only";
	}
}

function parseNonNegativeSafeInt(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseCpuUsageUsec(raw: string): number | null {
	for (const line of raw.split(/\r?\n/)) {
		const match = /^usage_usec\s+(\d+)$/.exec(line.trim());
		if (!match) continue;
		const value = Number(match[1]);
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	}
	return null;
}

function readTextIfPresent(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

function resolveCgroupV2RelativePath(procSelfCgroupText: string): string | null {
	for (const line of procSelfCgroupText.split(/\r?\n/)) {
		const match = /^0::(.*)$/.exec(line.trim());
		if (!match) continue;
		const rawPath = match[1]?.trim() ?? "";
		const trimmed = rawPath.replace(/^\/+/, "");
		if (trimmed.length === 0) return "";
		const segments = trimmed.split("/");
		if (segments.some(segment => segment === ".." || segment.length === 0)) return null;
		return segments.join(path.sep);
	}
	return null;
}

/**
 * Read Linux cgroup v2 CPU and memory counters for the current process's cgroup hierarchy.
 * Returns nulls for every unsupported or unreadable counter instead of guessing.
 */
export function readCgroupCounters(options: ReadCgroupOptions = {}): CgroupCounters {
	const platform = options.platform ?? process.platform;
	const empty: CgroupCounters = {
		cpuUsec: null,
		memoryCurrentBytes: null,
		memoryPeakBytes: null,
		cgroupDir: null,
	};
	if (platform !== "linux") return empty;

	const cgroupRoot = path.resolve(options.cgroupRoot ?? "/sys/fs/cgroup");
	const procSelfPath = options.procSelfCgroupPath ?? "/proc/self/cgroup";
	const procText = readTextIfPresent(procSelfPath);
	if (procText === null) return empty;

	const relative = resolveCgroupV2RelativePath(procText);
	if (relative === null) return empty;

	const startDir = path.resolve(cgroupRoot, relative);
	const relFromRoot = path.relative(cgroupRoot, startDir);
	if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) return empty;

	let cpuUsec: number | null = null;
	let memoryCurrentBytes: number | null = null;
	let memoryPeakBytes: number | null = null;
	let current = startDir;
	while (true) {
		if (cpuUsec === null) {
			const cpuStat = readTextIfPresent(path.join(current, "cpu.stat"));
			if (cpuStat !== null) cpuUsec = parseCpuUsageUsec(cpuStat);
		}
		if (memoryCurrentBytes === null) {
			const memCur = readTextIfPresent(path.join(current, "memory.current"));
			if (memCur !== null) memoryCurrentBytes = parseNonNegativeSafeInt(memCur);
		}
		if (memoryPeakBytes === null) {
			const memPeak = readTextIfPresent(path.join(current, "memory.peak"));
			if (memPeak !== null) memoryPeakBytes = parseNonNegativeSafeInt(memPeak);
		}
		if (current === cgroupRoot) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return {
		cpuUsec,
		memoryCurrentBytes,
		memoryPeakBytes,
		cgroupDir: startDir,
	};
}

/**
 * Measure allocated storage under `rootDir` using POSIX `st_blocks * 512`, deduplicating
 * hardlinks by `(dev, ino)`. Returns `null` on Windows or when `blocks` is unavailable.
 */
export function measureAllocatedBytes(rootDir: string, options: MeasureAllocatedOptions = {}): number | null {
	const platform = options.platform ?? process.platform;
	if (platform === "win32") return null;

	const seen = new Set<string>();
	const stack = [rootDir];
	let total = 0;

	while (stack.length > 0) {
		const dir = stack.pop();
		if (!dir) continue;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return null;
		}
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			let stat: fs.Stats;
			try {
				stat = fs.lstatSync(fullPath);
			} catch {
				return null;
			}
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				stack.push(fullPath);
				continue;
			}
			if (!stat.isFile()) continue;
			if (options.excludeFileName?.(entry.name)) continue;
			const key = `${stat.dev}:${stat.ino}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if (typeof stat.blocks !== "number" || !Number.isFinite(stat.blocks) || stat.blocks < 0) return null;
			total += stat.blocks * 512;
		}
	}

	return total;
}

/**
 * Inspect whether a matching platform/arch `.node` companion binary exists locally without
 * forcing a build or failing offline tests when absent.
 */
export function inspectNativeAddon(options: InspectNativeAddonOptions = {}): NativeAddonStatus {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const currentDir = path.dirname(fileURLToPath(import.meta.url));
	const nativeDir = options.nativeDir ?? path.resolve(currentDir, "../../../../natives/bridge/bindings/native");
	const missing: NativeAddonStatus = {
		platform,
		arch,
		available: false,
		filename: null,
		path: null,
		sha256: null,
	};
	let entries: string[];
	try {
		entries = fs.readdirSync(nativeDir);
	} catch {
		return missing;
	}
	const prefix = `veyyon_natives.${platform}-${arch}`;
	const match = entries
		.filter(name => name.startsWith(prefix) && name.endsWith(".node"))
		.sort((a, b) => a.localeCompare(b))[0];
	if (!match) return missing;
	const fullPath = path.join(nativeDir, match);
	try {
		const bytes = fs.readFileSync(fullPath);
		const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
		return { platform, arch, available: true, filename: match, path: fullPath, sha256 };
	} catch {
		return missing;
	}
}

function collectMissingCounters(record: {
	treeCpuMs: number | null;
	treeMemoryCurrentBytes: number | null;
	treeMemoryPeakBytes: number | null;
	allocatedDeltaBytes: number | null;
	writeVolumeBytes: number | null;
	twoWayTrafficBytes: number | null;
}): string[] {
	const missing: string[] = [];
	if (record.treeCpuMs === null) missing.push("treeCpuMs");
	if (record.treeMemoryCurrentBytes === null) missing.push("treeMemoryCurrentBytes");
	if (record.treeMemoryPeakBytes === null) missing.push("treeMemoryPeakBytes");
	if (record.allocatedDeltaBytes === null) missing.push("allocatedDeltaBytes");
	if (record.writeVolumeBytes === null) missing.push("writeVolumeBytes");
	if (record.twoWayTrafficBytes === null) missing.push("twoWayTrafficBytes");
	return missing;
}

/**
 * Start a portable workload measurement window covering elapsed wall time, process CPU,
 * optional Linux cgroup v2 CPU/memory counters, optional POSIX `st_blocks` allocation delta,
 * and native companion addon provenance.
 */
export function beginWorkloadMeasurement(options: BeginMeasurementOptions): WorkloadMeasurementHandle {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const startTime = performance.now();
	const startProcessCpu = process.cpuUsage();
	const startCgroup = readCgroupCounters({
		platform,
		cgroupRoot: options.cgroupRoot,
		procSelfCgroupPath: options.procSelfCgroupPath,
	});
	const startAllocated = options.rootDir
		? measureAllocatedBytes(options.rootDir, {
				platform,
				excludeFileName: options.excludeFileName,
			})
		: null;
	const nativeAddon = inspectNativeAddon({
		nativeDir: options.nativeDir,
		platform,
		arch,
	});

	return {
		finish(result: { digest: string; correct: boolean }): WorkloadMeasurement {
			const elapsedMs = performance.now() - startTime;
			const cpuDelta = process.cpuUsage(startProcessCpu);
			const processCpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
			const endCgroup = readCgroupCounters({
				platform,
				cgroupRoot: options.cgroupRoot,
				procSelfCgroupPath: options.procSelfCgroupPath,
			});
			const endAllocated = options.rootDir
				? measureAllocatedBytes(options.rootDir, {
						platform,
						excludeFileName: options.excludeFileName,
					})
				: null;

			const treeCpuMs =
				startCgroup.cpuUsec !== null && endCgroup.cpuUsec !== null && endCgroup.cpuUsec >= startCgroup.cpuUsec
					? (endCgroup.cpuUsec - startCgroup.cpuUsec) / 1000
					: null;
			const allocatedDeltaBytes =
				startAllocated !== null && endAllocated !== null ? endAllocated - startAllocated : null;
			const treeMemoryCurrentBytes = endCgroup.memoryCurrentBytes;
			const treeMemoryPeakBytes = endCgroup.memoryPeakBytes;
			const writeVolumeBytes = null;
			const twoWayTrafficBytes = null;

			return {
				schema: "veyyon.workload-measure.v1",
				workload: options.workload,
				platform,
				arch,
				osEvidenceScope: osEvidenceScopeFor(platform),
				crossOsComparable: false,
				elapsedMs,
				processCpuMs,
				treeCpuMs,
				treeMemoryCurrentBytes,
				treeMemoryPeakBytes,
				processRssBytes: process.memoryUsage().rss,
				allocatedDeltaBytes,
				writeVolumeBytes,
				twoWayTrafficBytes,
				nativeAddon,
				missingCounters: collectMissingCounters({
					treeCpuMs,
					treeMemoryCurrentBytes,
					treeMemoryPeakBytes,
					allocatedDeltaBytes,
					writeVolumeBytes,
					twoWayTrafficBytes,
				}),
				digest: result.digest,
				correct: result.correct,
			};
		},
	};
}
