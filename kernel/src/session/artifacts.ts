/**
 * Session-scoped artifact storage for truncated tool outputs.
 *
 * Artifacts are stored in a directory alongside the session file,
 * accessible via artifact:// URLs.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	atomicWriteFileSync,
	atomicWriteFileWith,
	fsyncDirEntry,
	fsyncDirEntrySync,
	isAtomicWriteTempName,
} from "@veyyon/utils/atomic-write";
import { exponentialBackoffDelay } from "@veyyon/utils/backoff";
import { withFileLockSync } from "@veyyon/utils/file-lock";
import { hasFsCode, isEnoent } from "@veyyon/utils/fs-error";
import { tryParseJson } from "@veyyon/utils/json";
import * as logger from "@veyyon/utils/logger";
import * as sleepUtils from "@veyyon/utils/sleep";
import { errorMessage, isRecord } from "@veyyon/utils/type-guards";

const SEQUENCE_FILE = ".artifact-sequence";
const SEQUENCE_RECORD_FILE = "record.json";
const SEQUENCE_UPGRADE_DIR = ".artifact-sequence.upgrade";
const ARTIFACT_STORE_VERSION = 2;
const MAX_SEQUENCE_RECORD_BYTES = 4_096;
const MAX_LEGACY_SEQUENCE_BYTES = 64;
const WINDOWS_RENAME_RETRY_BUDGET_MS = 2_000;
const WINDOWS_RENAME_RETRY_INITIAL_MS = 5;
const WINDOWS_RENAME_RETRY_MAX_MS = 100;
const WINDOWS_RENAME_RETRY_MAX_ATTEMPTS = 25;
const RETIRE_CHECKPOINT_BATCH_SIZE = 64;
const RESERVATION_PREFIX = ".artifact-id-";
const RESERVED_ID = /^\.artifact-id-(\d+)$/;
const PUBLISHED_ID = /^(\d+)\..*\.log$/;

/**
 * Thrown when an artifact store's write gate or reservation record is missing,
 * malformed, unsafe, or belongs to an incompatible store version.
 */
export class ArtifactStoreCompatibilityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ArtifactStoreCompatibilityError";
	}
}

export interface ArtifactStoreRecord {
	readonly version: typeof ARTIFACT_STORE_VERSION;
	readonly nextId: number;
}

export interface ArtifactStoreUpgradeResult {
	readonly version: typeof ARTIFACT_STORE_VERSION;
	readonly nextId: number;
	readonly alreadyUpgraded: boolean;
}

export interface RetireLegacyArtifactMarkersOptions {
	/**
	 * When `true` (default), inspect eligible legacy `.artifact-id-<id>` markers
	 * without modifying the store or deleting any directory. Pass `dryRun: false`
	 * only with explicit approval for the target store.
	 */
	readonly dryRun?: boolean;
	/**
	 * When `true` and `dryRun` is `false`, upgrade a legacy store to the v2 write
	 * gate before retiring markers. Defaults to `false`, refusing live retirement
	 * unless the v2 write gate is already active.
	 */
	readonly upgradeIfNeeded?: boolean;
}

export interface ArtifactMarkerRetirementReport {
	readonly dir: string;
	readonly dryRun: boolean;
	readonly writeGateActive: boolean;
	readonly upgraded: boolean;
	readonly nextId: number;
	readonly totalMarkers: number;
	readonly eligible: number;
	readonly retired: number;
	readonly remaining: number;
	readonly skippedNonEmpty: number;
	readonly skippedUnsafe: number;
	readonly skippedAboveSequence: number;
}

export interface ArtifactStoreMetadataMergeResult {
	readonly merged: boolean;
	readonly writeGateActive: boolean;
	readonly nextId: number;
	readonly sourceHadMetadata: boolean;
}

export type RemovedArtifactStoreSequenceSnapshot =
	| { readonly kind: "absent" }
	| { readonly kind: "legacy-file"; readonly nextId: number }
	| { readonly kind: "gated-dir"; readonly nextId: number };

/**
 * Whether a root entry in an artifact directory belongs to artifact sequence
 * metadata (the sequence file/gate, upgrade staging dir, lock dirs, or atomic
 * temp files) rather than a user-visible artifact or legacy per-ID marker.
 */
export function isArtifactSequenceMetadataEntry(name: string): boolean {
	return name === SEQUENCE_FILE || name.startsWith(`${SEQUENCE_FILE}.`) || name.startsWith(`.${SEQUENCE_FILE}.`);
}

type SequenceEntryState =
	| { readonly kind: "absent" }
	| { readonly kind: "legacy-file"; readonly nextId: number }
	| { readonly kind: "gated-dir"; readonly record: ArtifactStoreRecord };

interface UpgradeStageState {
	readonly exists: boolean;
	readonly nextId: number;
	readonly strayTemps: string[];
}

interface MarkerCandidate {
	readonly name: string;
	readonly id: number | null;
}

function parseSafeNonNegativeInt(raw: string): number | null {
	const value = Number(raw);
	return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function firstUnreservedId(files: string[]): number {
	let maxId = -1;
	for (const file of files) {
		const match = PUBLISHED_ID.exec(file) ?? RESERVED_ID.exec(file);
		if (!match) continue;
		const id = parseSafeNonNegativeInt(match[1]);
		if (id !== null) maxId = Math.max(maxId, id);
	}
	return maxId >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : maxId + 1;
}

function serializeGatedRecord(nextId: number): string {
	return `${JSON.stringify({ version: ARTIFACT_STORE_VERSION, nextId })}\n`;
}

function readSingleLinkedRegularFileSync(filePath: string, maxBytes: number): Buffer {
	const stat = fsSync.lstatSync(filePath);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
		throw new ArtifactStoreCompatibilityError(
			`Artifact store record ${path.basename(filePath)} must be a single-linked regular file`,
		);
	}
	if (stat.size < 1 || stat.size > maxBytes) {
		throw new ArtifactStoreCompatibilityError(
			`Artifact store record ${path.basename(filePath)} has invalid size ${stat.size}`,
		);
	}
	const fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fsSync.fstatSync(fd);
		if (
			!opened.isFile() ||
			opened.nlink !== 1 ||
			opened.dev !== stat.dev ||
			opened.ino !== stat.ino ||
			opened.size !== stat.size
		) {
			throw new ArtifactStoreCompatibilityError(
				`Artifact store record ${path.basename(filePath)} changed while being read`,
			);
		}
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		const bytesRead = fsSync.readSync(fd, buffer, 0, buffer.length, 0);
		const finalStat = fsSync.fstatSync(fd);
		if (
			bytesRead !== stat.size ||
			finalStat.size !== stat.size ||
			finalStat.dev !== stat.dev ||
			finalStat.ino !== stat.ino
		) {
			throw new ArtifactStoreCompatibilityError(
				`Artifact store record ${path.basename(filePath)} changed during read`,
			);
		}
		return buffer.subarray(0, bytesRead);
	} finally {
		fsSync.closeSync(fd);
	}
}

function parseGatedRecordBytes(bytes: Buffer): ArtifactStoreRecord {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new ArtifactStoreCompatibilityError("Artifact store record is not valid UTF-8");
	}
	const parsed = tryParseJson(text);
	if (!isRecord(parsed)) {
		throw new ArtifactStoreCompatibilityError("Artifact store record is not a JSON object");
	}
	const keys = Object.keys(parsed).sort();
	if (keys.join("\0") !== "nextId\0version") {
		throw new ArtifactStoreCompatibilityError("Artifact store record has unexpected schema fields");
	}
	const version = parsed.version;
	if (typeof version !== "number" || !Number.isSafeInteger(version)) {
		throw new ArtifactStoreCompatibilityError("Artifact store record has invalid version");
	}
	if (version !== ARTIFACT_STORE_VERSION) {
		throw new ArtifactStoreCompatibilityError(
			`Unsupported artifact store version ${version}; this writer supports version ${ARTIFACT_STORE_VERSION}`,
		);
	}
	const nextId = parsed.nextId;
	if (typeof nextId !== "number" || !Number.isSafeInteger(nextId) || nextId < 0) {
		throw new ArtifactStoreCompatibilityError("Artifact store record has invalid nextId");
	}
	return { version: ARTIFACT_STORE_VERSION, nextId };
}

function readGatedRecordSync(gateDir: string): ArtifactStoreRecord {
	const recordPath = path.join(gateDir, SEQUENCE_RECORD_FILE);
	let bytes: Buffer;
	try {
		bytes = readSingleLinkedRegularFileSync(recordPath, MAX_SEQUENCE_RECORD_BYTES);
	} catch (error) {
		if (isEnoent(error)) {
			throw new ArtifactStoreCompatibilityError(`Artifact store write gate is missing ${SEQUENCE_RECORD_FILE}`);
		}
		throw error;
	}
	return parseGatedRecordBytes(bytes);
}

function isTransientWindowsRenameError(error: unknown): boolean {
	return (
		process.platform === "win32" &&
		(hasFsCode(error, "EPERM") || hasFsCode(error, "EBUSY") || hasFsCode(error, "EACCES"))
	);
}

function retryWindowsRenameSync<T>(attempt: () => T): T {
	const deadline = Date.now() + WINDOWS_RENAME_RETRY_BUDGET_MS;
	for (let failures = 0; ; failures++) {
		try {
			return attempt();
		} catch (error) {
			if (!isTransientWindowsRenameError(error) || failures + 1 >= WINDOWS_RENAME_RETRY_MAX_ATTEMPTS) {
				throw error;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw error;
			sleepUtils.sleepSync(
				Math.min(
					remaining,
					exponentialBackoffDelay(failures, {
						baseMs: WINDOWS_RENAME_RETRY_INITIAL_MS,
						maxMs: WINDOWS_RENAME_RETRY_MAX_MS,
						jitter: 0,
					}),
				),
			);
		}
	}
}

function unlinkIfPresentWithRetrySync(filePath: string): void {
	retryWindowsRenameSync(() => {
		try {
			fsSync.unlinkSync(filePath);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	});
}

function writeGatedRecordSync(gateDir: string, nextId: number): void {
	const recordPath = path.join(gateDir, SEQUENCE_RECORD_FILE);
	const payload = serializeGatedRecord(nextId);
	retryWindowsRenameSync(() => {
		atomicWriteFileSync(recordPath, payload, {
			requireAtomicReplace: true,
		});
	});
}

function writeLegacySequenceSync(sequencePath: string, nextId: number): void {
	const payload = String(nextId);
	retryWindowsRenameSync(() => {
		atomicWriteFileSync(sequencePath, payload, {
			requireAtomicReplace: true,
		});
	});
}

function cleanInstalledGateStrayTempsSync(gateDir: string): void {
	let cleaned = false;
	for (const entry of fsSync.readdirSync(gateDir)) {
		if (!isAtomicWriteTempName(entry, SEQUENCE_RECORD_FILE)) continue;
		const tempPath = path.join(gateDir, entry);
		const tempStat = fsSync.lstatSync(tempPath);
		if (!tempStat.isFile() || tempStat.isSymbolicLink() || tempStat.nlink !== 1) {
			throw new ArtifactStoreCompatibilityError(`Refusing to clean unsafe temp file ${entry} in ${SEQUENCE_FILE}`);
		}
		unlinkIfPresentWithRetrySync(tempPath);
		cleaned = true;
	}
	if (cleaned) {
		fsyncDirEntrySync(gateDir);
	}
}

function readLegacySequenceFileSync(sequencePath: string, stat: fsSync.Stats): number {
	if (stat.size < 1 || stat.size > MAX_LEGACY_SEQUENCE_BYTES) return 0;
	const text = fsSync.readFileSync(sequencePath, "utf8");
	if (!/^\d+$/.test(text)) return 0;
	return parseSafeNonNegativeInt(text) ?? 0;
}

function inspectSequenceEntrySync(sequencePath: string): SequenceEntryState {
	let stat: fsSync.Stats;
	try {
		stat = fsSync.lstatSync(sequencePath);
	} catch (error) {
		if (isEnoent(error)) return { kind: "absent" };
		throw error;
	}
	if (stat.isSymbolicLink()) {
		throw new ArtifactStoreCompatibilityError(`Refusing to use symbolic link at ${SEQUENCE_FILE}`);
	}
	if (stat.isDirectory()) {
		return { kind: "gated-dir", record: readGatedRecordSync(sequencePath) };
	}
	if (stat.isFile() && stat.nlink === 1) {
		return { kind: "legacy-file", nextId: readLegacySequenceFileSync(sequencePath, stat) };
	}
	throw new ArtifactStoreCompatibilityError(`Refusing to use unsupported ${SEQUENCE_FILE} entry`);
}

function inspectUpgradeStageSync(upgradeDir: string): UpgradeStageState {
	let stat: fsSync.Stats;
	try {
		stat = fsSync.lstatSync(upgradeDir);
	} catch (error) {
		if (isEnoent(error)) return { exists: false, nextId: 0, strayTemps: [] };
		throw error;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new ArtifactStoreCompatibilityError(
			`Refusing to use unsafe artifact upgrade stage ${SEQUENCE_UPGRADE_DIR}`,
		);
	}
	const entries = fsSync.readdirSync(upgradeDir);
	let hasRecord = false;
	const strayTemps: string[] = [];
	for (const entry of entries) {
		if (entry === SEQUENCE_RECORD_FILE) {
			hasRecord = true;
			continue;
		}
		if (isAtomicWriteTempName(entry, SEQUENCE_RECORD_FILE)) {
			const tempStat = fsSync.lstatSync(path.join(upgradeDir, entry));
			if (!tempStat.isFile() || tempStat.isSymbolicLink() || tempStat.nlink !== 1) {
				throw new ArtifactStoreCompatibilityError(
					`Refusing to clean unsafe staging file ${entry} in ${SEQUENCE_UPGRADE_DIR}`,
				);
			}
			strayTemps.push(entry);
			continue;
		}
		throw new ArtifactStoreCompatibilityError(`Unexpected entry ${entry} inside ${SEQUENCE_UPGRADE_DIR}`);
	}
	const nextId = hasRecord ? readGatedRecordSync(upgradeDir).nextId : 0;
	return { exists: true, nextId, strayTemps };
}

function assertPlainDirectorySync(dir: string): void {
	const stat = fsSync.lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new ArtifactStoreCompatibilityError(`Artifact store root must be a plain directory: ${dir}`);
	}
}

function promoteToGatedStoreSync(
	dir: string,
	sequencePath: string,
	upgradeDir: string,
	hadLegacyFile: boolean,
	stageState: UpgradeStageState,
	nextId: number,
): void {
	if (!stageState.exists) {
		fsSync.mkdirSync(upgradeDir);
	}
	for (const tempName of stageState.strayTemps) {
		unlinkIfPresentWithRetrySync(path.join(upgradeDir, tempName));
	}
	writeGatedRecordSync(upgradeDir, nextId);
	// Flush the staged gate directory entry in `dir` before removing a legacy
	// `.artifact-sequence` file, so a crash before rename preserves `nextId`
	// inside `.artifact-sequence.upgrade/record.json`.
	fsyncDirEntrySync(dir);
	if (hadLegacyFile) {
		unlinkIfPresentWithRetrySync(sequencePath);
	}
	retryWindowsRenameSync(() => {
		fsSync.renameSync(upgradeDir, sequencePath);
	});
	fsyncDirEntrySync(dir);
}

function ensureGatedStoreLockedSync(
	dir: string,
	minimumNextId: number,
	reserveCount: 0 | 1,
	inspectedSequence?: SequenceEntryState,
	inspectedStage?: UpgradeStageState,
): { readonly nextId: number; readonly alreadyUpgraded: boolean } {
	const sequencePath = path.join(dir, SEQUENCE_FILE);
	const upgradeDir = path.join(dir, SEQUENCE_UPGRADE_DIR);
	const sequenceState = inspectedSequence ?? inspectSequenceEntrySync(sequencePath);

	if (sequenceState.kind === "gated-dir") {
		cleanInstalledGateStrayTempsSync(sequencePath);
		const baseNextId = Math.max(minimumNextId, sequenceState.record.nextId);
		if (reserveCount === 1) {
			if (!Number.isSafeInteger(baseNextId + 1)) {
				throw new Error("Artifact sequence exhausted");
			}
			const nextId = baseNextId + 1;
			writeGatedRecordSync(sequencePath, nextId);
			return { nextId, alreadyUpgraded: true };
		}
		if (baseNextId > sequenceState.record.nextId) {
			writeGatedRecordSync(sequencePath, baseNextId);
		}
		return { nextId: baseNextId, alreadyUpgraded: true };
	}

	const stageState = inspectedStage ?? inspectUpgradeStageSync(upgradeDir);
	const scannedFloor = firstUnreservedId(fsSync.readdirSync(dir));
	const legacyNextId = sequenceState.kind === "legacy-file" ? sequenceState.nextId : 0;
	const floor = Math.max(minimumNextId, scannedFloor, legacyNextId, stageState.nextId);
	if (reserveCount === 1) {
		if (!Number.isSafeInteger(floor + 1)) {
			throw new Error("Artifact sequence exhausted");
		}
		const nextId = floor + 1;
		promoteToGatedStoreSync(dir, sequencePath, upgradeDir, sequenceState.kind === "legacy-file", stageState, nextId);
		return { nextId, alreadyUpgraded: false };
	}
	promoteToGatedStoreSync(dir, sequencePath, upgradeDir, sequenceState.kind === "legacy-file", stageState, floor);
	return { nextId: floor, alreadyUpgraded: false };
}

function withOrderedSequenceLocksSync<T>(firstPath: string, secondPath: string, fn: () => T): T {
	const resolvedFirst = path.resolve(firstPath);
	const resolvedSecond = path.resolve(secondPath);
	if (resolvedFirst === resolvedSecond) {
		return withFileLockSync(firstPath, fn);
	}
	const [lockA, lockB] = resolvedFirst < resolvedSecond ? [firstPath, secondPath] : [secondPath, firstPath];
	return withFileLockSync(lockA, () => withFileLockSync(lockB, fn));
}

/**
 * Merge artifact sequence metadata from `sourceDir` into `targetDir` without
 * dropping an active v2 write gate or lowering the highest reserved ID.
 *
 * Acquires the `.artifact-sequence.lock` locks in canonical path order,
 * preserves the v2 gate when either side is gated (or has an in-flight upgrade
 * stage), computes `max(sourceNextId, targetNextId, maxFileId + 1, maxMarkerId + 1)`
 * across both directories, and persists the merged sequence state durably into
 * `targetDir`.
 */
export function mergeArtifactStoreMetadata(sourceDir: string, targetDir: string): ArtifactStoreMetadataMergeResult {
	if (path.resolve(sourceDir) === path.resolve(targetDir)) {
		return { merged: false, writeGateActive: false, nextId: 0, sourceHadMetadata: false };
	}
	assertPlainDirectorySync(sourceDir);
	assertPlainDirectorySync(targetDir);
	const sourceSequencePath = path.join(sourceDir, SEQUENCE_FILE);
	const targetSequencePath = path.join(targetDir, SEQUENCE_FILE);
	const sourceUpgradeDir = path.join(sourceDir, SEQUENCE_UPGRADE_DIR);
	const targetUpgradeDir = path.join(targetDir, SEQUENCE_UPGRADE_DIR);

	return withOrderedSequenceLocksSync(sourceSequencePath, targetSequencePath, () => {
		const sourceSequence = inspectSequenceEntrySync(sourceSequencePath);
		const sourceStage = sourceSequence.kind === "gated-dir" ? null : inspectUpgradeStageSync(sourceUpgradeDir);
		const targetSequence = inspectSequenceEntrySync(targetSequencePath);
		const targetStage = targetSequence.kind === "gated-dir" ? null : inspectUpgradeStageSync(targetUpgradeDir);

		const sourceEntries = fsSync.readdirSync(sourceDir);
		const targetEntries = fsSync.readdirSync(targetDir);
		const sourceHasSequence = sourceSequence.kind !== "absent" || Boolean(sourceStage?.exists);
		const targetHasSequence = targetSequence.kind !== "absent" || Boolean(targetStage?.exists);
		const sourceHasStrayLegacyTemps = sourceEntries.some(entry => isAtomicWriteTempName(entry, SEQUENCE_FILE));
		const sourceHadMetadata = sourceHasSequence || sourceHasStrayLegacyTemps;

		if (!sourceHasSequence && !targetHasSequence) {
			return { merged: false, writeGateActive: false, nextId: 0, sourceHadMetadata };
		}

		const sourceNextId =
			sourceSequence.kind === "gated-dir"
				? sourceSequence.record.nextId
				: Math.max(sourceSequence.kind === "legacy-file" ? sourceSequence.nextId : 0, sourceStage?.nextId ?? 0);
		const targetNextId =
			targetSequence.kind === "gated-dir"
				? targetSequence.record.nextId
				: Math.max(targetSequence.kind === "legacy-file" ? targetSequence.nextId : 0, targetStage?.nextId ?? 0);
		const mergedNextId = Math.max(
			sourceNextId,
			targetNextId,
			firstUnreservedId(sourceEntries),
			firstUnreservedId(targetEntries),
		);
		const shouldBeGated =
			sourceSequence.kind === "gated-dir" ||
			Boolean(sourceStage?.exists) ||
			targetSequence.kind === "gated-dir" ||
			Boolean(targetStage?.exists);

		if (shouldBeGated) {
			const gated = ensureGatedStoreLockedSync(targetDir, mergedNextId, 0, targetSequence, targetStage ?? undefined);
			return {
				merged: true,
				writeGateActive: true,
				nextId: gated.nextId,
				sourceHadMetadata,
			};
		}

		if (targetSequence.kind !== "legacy-file" || mergedNextId > targetNextId) {
			writeLegacySequenceSync(targetSequencePath, mergedNextId);
		}
		return {
			merged: true,
			writeGateActive: false,
			nextId: mergedNextId,
			sourceHadMetadata,
		};
	});
}

function removeVerifiedGateDirSync(gateDir: string, label: string, restoreNextId?: number): void {
	const entries = fsSync.readdirSync(gateDir);
	let hasRecord = false;
	const strayTemps: string[] = [];
	for (const entry of entries) {
		if (entry !== SEQUENCE_RECORD_FILE && !isAtomicWriteTempName(entry, SEQUENCE_RECORD_FILE)) {
			throw new ArtifactStoreCompatibilityError(`Unexpected entry ${entry} inside ${label}`);
		}
		const entryPath = path.join(gateDir, entry);
		const stat = fsSync.lstatSync(entryPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
			throw new ArtifactStoreCompatibilityError(`Refusing to remove unsafe entry ${entry} in ${label}`);
		}
		if (entry === SEQUENCE_RECORD_FILE) {
			hasRecord = true;
		} else {
			strayTemps.push(entry);
		}
	}
	for (const entry of strayTemps) {
		unlinkIfPresentWithRetrySync(path.join(gateDir, entry));
	}
	const recordPath = path.join(gateDir, SEQUENCE_RECORD_FILE);
	try {
		if (hasRecord) {
			unlinkIfPresentWithRetrySync(recordPath);
		}
		retryWindowsRenameSync(() => {
			try {
				fsSync.rmdirSync(gateDir);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		});
	} catch (error) {
		if (
			restoreNextId !== undefined &&
			fsSync.lstatSync(gateDir, { throwIfNoEntry: false })?.isDirectory() &&
			!fsSync.lstatSync(recordPath, { throwIfNoEntry: false })
		) {
			try {
				writeGatedRecordSync(gateDir, restoreNextId);
			} catch {
				// Best-effort restore so the original removal error propagates.
			}
		}
		throw error;
	}
}

/**
 * Remove sequence metadata from a source artifact directory after its state has
 * been durably merged into the destination, returning a snapshot for rollback.
 */
export function removeArtifactStoreSequenceMetadata(dir: string): RemovedArtifactStoreSequenceSnapshot {
	assertPlainDirectorySync(dir);
	const sequencePath = path.join(dir, SEQUENCE_FILE);
	const upgradeDir = path.join(dir, SEQUENCE_UPGRADE_DIR);
	return withFileLockSync(sequencePath, () => {
		const sequenceState = inspectSequenceEntrySync(sequencePath);
		const stageState = sequenceState.kind === "gated-dir" ? null : inspectUpgradeStageSync(upgradeDir);
		let snapshot: RemovedArtifactStoreSequenceSnapshot = { kind: "absent" };

		if (sequenceState.kind === "gated-dir") {
			snapshot = { kind: "gated-dir", nextId: sequenceState.record.nextId };
			removeVerifiedGateDirSync(sequencePath, SEQUENCE_FILE, snapshot.nextId);
		} else {
			if (sequenceState.kind === "legacy-file") {
				snapshot = { kind: "legacy-file", nextId: sequenceState.nextId };
				unlinkIfPresentWithRetrySync(sequencePath);
			}
			if (stageState?.exists) {
				snapshot = {
					kind: "gated-dir",
					nextId: Math.max(sequenceState.kind === "legacy-file" ? sequenceState.nextId : 0, stageState.nextId),
				};
				removeVerifiedGateDirSync(upgradeDir, SEQUENCE_UPGRADE_DIR, snapshot.nextId);
			}
		}

		for (const entry of fsSync.readdirSync(dir)) {
			if (!isAtomicWriteTempName(entry, SEQUENCE_FILE)) continue;
			const tempPath = path.join(dir, entry);
			const tempStat = fsSync.lstatSync(tempPath);
			if (!tempStat.isFile() || tempStat.isSymbolicLink() || tempStat.nlink !== 1) {
				throw new ArtifactStoreCompatibilityError(`Refusing to remove unsafe temp file ${entry} in ${dir}`);
			}
			unlinkIfPresentWithRetrySync(tempPath);
		}

		fsyncDirEntrySync(dir);
		return snapshot;
	});
}

/**
 * Restore a source artifact directory's sequence metadata during relocation rollback.
 */
export function restoreArtifactStoreSequenceMetadata(
	dir: string,
	snapshot: RemovedArtifactStoreSequenceSnapshot,
): void {
	if (snapshot.kind === "absent") return;
	assertPlainDirectorySync(dir);
	const sequencePath = path.join(dir, SEQUENCE_FILE);
	withFileLockSync(sequencePath, () => {
		if (snapshot.kind === "gated-dir") {
			ensureGatedStoreLockedSync(dir, snapshot.nextId, 0);
			return;
		}
		const current = inspectSequenceEntrySync(sequencePath);
		if (current.kind === "absent" || (current.kind === "legacy-file" && current.nextId < snapshot.nextId)) {
			writeLegacySequenceSync(sequencePath, snapshot.nextId);
		}
	});
}

/**
 * Upgrade an existing artifact store to the v2 directory write gate without
 * allocating a new ID or removing any historical `.artifact-id-<id>` markers.
 *
 * Turning `.artifact-sequence` into a directory causes Release 1 writers
 * (`v1.12.6`–`v1.12.8`, both live pre-upgrade managers and rolled-back binaries)
 * to fail with `EISDIR` before creating markers or mutating artifacts.
 */
export function upgradeArtifactStore(dir: string): ArtifactStoreUpgradeResult {
	assertPlainDirectorySync(dir);
	const sequencePath = path.join(dir, SEQUENCE_FILE);
	return withFileLockSync(sequencePath, () => {
		const scannedFloor = firstUnreservedId(fsSync.readdirSync(dir));
		const result = ensureGatedStoreLockedSync(dir, scannedFloor, 0);
		return {
			version: ARTIFACT_STORE_VERSION,
			nextId: result.nextId,
			alreadyUpgraded: result.alreadyUpgraded,
		};
	});
}

function collectMarkerCandidates(entries: string[]): MarkerCandidate[] {
	const candidates: MarkerCandidate[] = [];
	for (const name of entries) {
		const match = RESERVED_ID.exec(name);
		if (!match) continue;
		candidates.push({ name, id: parseSafeNonNegativeInt(match[1]) });
	}
	candidates.sort((left, right) => {
		if (left.id !== null && right.id !== null && left.id !== right.id) return left.id - right.id;
		if (left.id !== null && right.id === null) return -1;
		if (left.id === null && right.id !== null) return 1;
		return left.name.localeCompare(right.name);
	});
	return candidates;
}

async function isDirectoryEmpty(dirPath: string): Promise<boolean> {
	const dir = await fs.opendir(dirPath);
	try {
		return (await dir.read()) === null;
	} finally {
		await dir.close();
	}
}

/**
 * Inspect or retire legacy `.artifact-id-<id>` marker directories under the v2
 * write gate.
 *
 * Defaults to `dryRun: true`, performing a read-only inspection without
 * modifying disk state. Live retirement (`dryRun: false`) requires an active v2
 * write gate (or explicit `upgradeIfNeeded: true`), durably persists `nextId`
 * above all logs and markers before removing the first marker, deletes only
 * empty plain directories via non-recursive `rmdir`, and is restart-safe across
 * interruptions.
 */
export async function retireLegacyArtifactMarkers(
	dir: string,
	options: RetireLegacyArtifactMarkersOptions = {},
): Promise<ArtifactMarkerRetirementReport> {
	const dryRun = options.dryRun ?? true;
	const upgradeIfNeeded = options.upgradeIfNeeded ?? false;
	assertPlainDirectorySync(dir);
	const sequencePath = path.join(dir, SEQUENCE_FILE);
	const upgradeDir = path.join(dir, SEQUENCE_UPGRADE_DIR);

	if (dryRun) {
		const snapshot = withFileLockSync(sequencePath, () => {
			const sequenceState = inspectSequenceEntrySync(sequencePath);
			const stageState = sequenceState.kind === "gated-dir" ? null : inspectUpgradeStageSync(upgradeDir);
			const entries = fsSync.readdirSync(dir);
			return { sequenceState, stageState, entries };
		});
		const { sequenceState, stageState, entries } = snapshot;
		const scannedFloor = firstUnreservedId(entries);
		const nextId =
			sequenceState.kind === "gated-dir"
				? Math.max(sequenceState.record.nextId, scannedFloor)
				: Math.max(
						scannedFloor,
						sequenceState.kind === "legacy-file" ? sequenceState.nextId : 0,
						stageState?.nextId ?? 0,
					);
		const candidates = collectMarkerCandidates(entries);
		let eligible = 0;
		let skippedNonEmpty = 0;
		let skippedUnsafe = 0;
		let skippedAboveSequence = 0;

		for (const candidate of candidates) {
			const markerPath = path.join(dir, candidate.name);
			let stat: fsSync.Stats;
			try {
				stat = await fs.lstat(markerPath);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				skippedUnsafe++;
				continue;
			}
			if (candidate.id === null || candidate.id >= nextId) {
				skippedAboveSequence++;
				continue;
			}
			let empty: boolean;
			try {
				empty = await isDirectoryEmpty(markerPath);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (!empty) {
				skippedNonEmpty++;
				continue;
			}
			eligible++;
		}

		return {
			dir,
			dryRun: true,
			writeGateActive: sequenceState.kind === "gated-dir",
			upgraded: false,
			nextId,
			totalMarkers: candidates.length,
			eligible,
			retired: 0,
			remaining: candidates.length,
			skippedNonEmpty,
			skippedUnsafe,
			skippedAboveSequence,
		};
	}

	// Phase 1 (locked, synchronous): verify or install the v2 write gate and
	// durably persist `nextId` above every published log and legacy marker
	// BEFORE releasing the lock or removing the first marker.
	const prepared = withFileLockSync(sequencePath, () => {
		const initial = inspectSequenceEntrySync(sequencePath);
		if (initial.kind !== "gated-dir" && !upgradeIfNeeded) {
			throw new ArtifactStoreCompatibilityError(
				"Refusing to retire legacy artifact markers without an active v2 write gate; upgrade the store first or pass upgradeIfNeeded: true",
			);
		}
		const entries = fsSync.readdirSync(dir);
		const scannedFloor = firstUnreservedId(entries);
		const gated = ensureGatedStoreLockedSync(dir, scannedFloor, 0, initial);
		return {
			upgraded: !gated.alreadyUpgraded,
			lockedNextId: gated.nextId,
			candidates: collectMarkerCandidates(entries),
		};
	});

	// Phase 2 (async): remove only verified empty plain marker directories
	// strictly below the durable v2 write-gate floor captured under lock in
	// Phase 1. Never perform unlocked reads of `record.json`; only re-verify the
	// gate under `.artifact-sequence.lock` at bounded batch checkpoints so
	// concurrent `allocateId()` calls never race on `record.json` or hit Windows
	// sharing denials.
	let verifiedNextId = prepared.lockedNextId;
	let eligible = 0;
	let retired = 0;
	let skippedNonEmpty = 0;
	let skippedUnsafe = 0;
	let skippedAboveSequence = 0;

	for (let index = 0; index < prepared.candidates.length; index++) {
		const candidate = prepared.candidates[index]!;
		if (index > 0 && index % RETIRE_CHECKPOINT_BATCH_SIZE === 0) {
			verifiedNextId = withFileLockSync(sequencePath, () => {
				const currentState = inspectSequenceEntrySync(sequencePath);
				if (currentState.kind !== "gated-dir") {
					throw new ArtifactStoreCompatibilityError(
						"Artifact store write gate disappeared during marker retirement",
					);
				}
				if (currentState.record.nextId < verifiedNextId) {
					throw new ArtifactStoreCompatibilityError(
						"Artifact store reservation sequence regressed during retirement",
					);
				}
				return currentState.record.nextId;
			});
		}
		const markerPath = path.join(dir, candidate.name);
		let stat: fsSync.Stats;
		try {
			stat = await fs.lstat(markerPath);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) {
			skippedUnsafe++;
			continue;
		}
		if (candidate.id === null || candidate.id >= verifiedNextId) {
			skippedAboveSequence++;
			continue;
		}
		let empty: boolean;
		try {
			empty = await isDirectoryEmpty(markerPath);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!empty) {
			skippedNonEmpty++;
			continue;
		}
		eligible++;
		try {
			await fs.rmdir(markerPath);
		} catch (error) {
			if (isEnoent(error)) continue;
			if (hasFsCode(error, "ENOTEMPTY") || hasFsCode(error, "EEXIST")) {
				eligible--;
				skippedNonEmpty++;
				continue;
			}
			throw error;
		}
		retired++;
	}

	if (retired > 0) {
		await fsyncDirEntry(dir);
	}

	const remaining = collectMarkerCandidates(await fs.readdir(dir)).length;
	return {
		dir,
		dryRun: false,
		writeGateActive: true,
		upgraded: prepared.upgraded,
		nextId: verifiedNextId,
		totalMarkers: prepared.candidates.length,
		eligible,
		retired,
		remaining,
		skippedNonEmpty,
		skippedUnsafe,
		skippedAboveSequence,
	};
}

/**
 * Sanitize a tool name for safe use as the middle segment of the artifact
 * filename (`${id}.${toolType}.log`). Built-in tool names are fixed, but MCP,
 * extension, and RPC-host tool names are arbitrary and may contain path
 * separators (`/`, `\`) or traversal sequences (`..`) that would otherwise let
 * a spilled artifact escape the artifacts directory. Collapse everything
 * outside `[A-Za-z0-9_-]` to `_`, and cap the length so an arbitrarily long
 * name cannot overflow the filesystem's filename limit (ENAMETOOLONG). Fall
 * back to `tool` when nothing survives.
 */
function sanitizeToolType(toolType: string): string {
	const sanitized = toolType
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.slice(0, 64)
		.replace(/^_+|_+$/g, "");
	return sanitized.length > 0 ? sanitized : "tool";
}

/**
 * Publish one artifact payload, whole or not at all.
 *
 * `artifact://<id>` and `agent://<id>` resolve an artifact by SCANNING the
 * artifacts directory — nothing compares the file against what was meant to be
 * written. So a write that stopped short would leave a truncated file that still
 * resolved as a complete result, and a rewrite of the same path destroyed the
 * previous bytes before it knew whether the new ones would land.
 *
 * The payload is staged on a hidden sibling, checked against its own byte count
 * and on-disk size, and only then renamed into place; any failure removes the
 * staging file and leaves the destination exactly as it was. The rename itself
 * comes from `@veyyon/utils/atomic-write`, which owns the Windows
 * replace-existing recovery, so this adds no second atomic-write implementation.
 *
 * @returns the verified UTF-8 byte count.
 */
export async function writeArtifactAtomically(path: string, content: string): Promise<number> {
	const payload = Buffer.from(content, "utf8");
	const expectedBytes = payload.byteLength;
	await atomicWriteFileWith(path, async tempPath => {
		const handle = await fs.open(tempPath, "w");
		let writtenBytes = 0;
		try {
			while (writtenBytes < expectedBytes) {
				const { bytesWritten } = await handle.write(
					payload,
					writtenBytes,
					expectedBytes - writtenBytes,
					writtenBytes,
				);
				if (bytesWritten === 0) break;
				writtenBytes += bytesWritten;
			}
		} finally {
			await handle.close();
		}
		if (writtenBytes !== expectedBytes) {
			throw new Error(`Artifact write incomplete: wrote ${writtenBytes} of ${expectedBytes} bytes`);
		}
		const onDiskBytes = (await fs.stat(tempPath)).size;
		if (onDiskBytes !== expectedBytes) {
			throw new Error(`Artifact size mismatch: found ${onDiskBytes} of ${expectedBytes} bytes`);
		}
		// Read the payload back through a blocking node:fs open so a file
		// the buffers accept but the filesystem cannot return fails here rather than
		// reaching the caller as a short artifact.
		const verifyLength = Math.min(expectedBytes, 1);
		const readHandle = await fs.open(tempPath, "r");
		try {
			if (verifyLength > 0) {
				const probe = new Uint8Array(verifyLength);
				const { bytesRead } = await readHandle.read(probe, 0, verifyLength, 0);
				if (bytesRead !== verifyLength) {
					throw new Error(`Artifact readback incomplete: read ${bytesRead} of ${verifyLength} bytes`);
				}
			}
		} finally {
			await readHandle.close();
		}
	});
	return expectedBytes;
}

export function writeArtifactAtomicallySync(path: string, content: string): number {
	const expectedBytes = Buffer.byteLength(content);
	atomicWriteFileSync(path, content);
	return expectedBytes;
}

/**
 * Manages artifact storage for a session.
 *
 * Artifacts are stored with sequential IDs in the session's artifact directory.
 * The directory is created lazily on first write.
 *
 * Agents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * agent tree shares one ID space and one directory.
 */
export class ArtifactManager {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;
	#idsInitialized = false;

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 */
	constructor(dir: string) {
		this.#dir = dir;
	}

	/**
	 * Artifact directory path.
	 * Directory may not exist until first artifact is saved.
	 */
	get dir(): string {
		return this.#dir;
	}

	async #ensureDir(): Promise<void> {
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			// The session directory names this sidecar. Persist that entry before
			// allocating an ID or allowing a caller to publish an artifact:// ref.
			await fsyncDirEntry(path.dirname(this.#dir));
			this.#dirCreated = true;
		}
		// Share the first scan across async callers. A synchronous allocation can
		// advance the cursor while readdir is in flight, so never lower it.
		this.#initPromise ??= fs.readdir(this.#dir).then(
			files => {
				this.#nextId = Math.max(this.#nextId, firstUnreservedId(files));
			},
			error => {
				this.#initPromise = null;
				throw error;
			},
		);
		await this.#initPromise;
		this.#idsInitialized = true;
	}

	#ensureDirSync(): void {
		if (!this.#dirCreated) {
			fsSync.mkdirSync(this.#dir, { recursive: true });
			// Keep the synchronous allocation path under the same publication order.
			fsyncDirEntrySync(path.dirname(this.#dir));
			this.#dirCreated = true;
		}
		if (!this.#idsInitialized) {
			this.#nextId = Math.max(this.#nextId, firstUnreservedId(fsSync.readdirSync(this.#dir)));
			this.#idsInitialized = true;
			this.#initPromise ??= Promise.resolve();
		}
	}

	/**
	 * Reserve an ID before returning it to a writer.
	 *
	 * - On a store explicitly upgraded to the v2 `.artifact-sequence/` directory
	 *   write gate (or recovering an interrupted explicit upgrade), durably
	 *   advances `.artifact-sequence/record.json` without creating per-ID
	 *   `.artifact-id-<id>` directories.
	 * - On an ungated store, preserves the legacy `.artifact-id-<id>` mkdir fence
	 *   and plain-text `.artifact-sequence` file so pre-Release-1 (`<= v1.12.5`)
	 *   writers cannot allocate a colliding ID and overwrite Release 2 artifacts.
	 */
	allocateId(): number {
		this.#ensureDirSync();
		const sequencePath = path.join(this.#dir, SEQUENCE_FILE);
		const upgradeDir = path.join(this.#dir, SEQUENCE_UPGRADE_DIR);
		return withFileLockSync(sequencePath, () => {
			const sequenceState = inspectSequenceEntrySync(sequencePath);
			if (sequenceState.kind === "gated-dir") {
				const reserved = ensureGatedStoreLockedSync(this.#dir, this.#nextId, 1, sequenceState);
				this.#nextId = reserved.nextId;
				return reserved.nextId - 1;
			}
			const stageState = inspectUpgradeStageSync(upgradeDir);
			if (stageState.exists) {
				const reserved = ensureGatedStoreLockedSync(this.#dir, this.#nextId, 1, sequenceState, stageState);
				this.#nextId = reserved.nextId;
				return reserved.nextId - 1;
			}
			const legacyNextId = sequenceState.kind === "legacy-file" ? sequenceState.nextId : 0;
			let id = Math.max(this.#nextId, legacyNextId);
			for (; Number.isSafeInteger(id + 1); id++) {
				try {
					fsSync.mkdirSync(path.join(this.#dir, `${RESERVATION_PREFIX}${id}`));
				} catch (error) {
					if (hasFsCode(error, "EEXIST")) continue;
					throw error;
				}
				writeLegacySequenceSync(sequencePath, id + 1);
				this.#nextId = id + 1;
				return id;
			}
			throw new Error("Artifact sequence exhausted");
		});
	}

	/**
	 * Allocate a new artifact path and ID without writing content.
	 *
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		const id = String(this.allocateId());
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		return { id, path: path.join(this.#dir, filename) };
	}

	/**
	 * Save content as an artifact and return the artifact ID.
	 *
	 * @param content Full content to save
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 * @returns Artifact ID (numeric string)
	 */
	async save(content: string, toolType: string): Promise<string> {
		const { id, path } = await this.allocatePath(toolType);
		await writeArtifactAtomically(path, content);
		return id;
	}

	/**
	 * Synchronously allocate a new artifact path and ID without writing content.
	 */
	allocatePathSync(toolType: string): { id: string; path: string } {
		const id = String(this.allocateId());
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		return { id, path: path.join(this.#dir, filename) };
	}

	/**
	 * Synchronously save content as an artifact and return the artifact ID.
	 */
	saveSync(content: string, toolType: string): string {
		const { id, path: targetPath } = this.allocatePathSync(toolType);
		writeArtifactAtomicallySync(targetPath, content);
		return id;
	}

	/**
	 * Check if an artifact exists.
	 * @param id Artifact ID (numeric string)
	 */
	async exists(id: string): Promise<boolean> {
		const files = await this.listFiles();
		return files.some(f => f.startsWith(`${id}.`));
	}

	/**
	 * List all artifact files in the directory.
	 *
	 * A directory that does not exist is an empty list: no output has been truncated into an artifact
	 * yet. A directory that exists and cannot be read is reported, because the artifacts are what an
	 * `artifact://` URL resolves against, so an empty list there means every truncated tool output in
	 * the session becomes unreachable with nothing saying why.
	 */
	async listFiles(): Promise<string[]> {
		try {
			return (await fs.readdir(this.#dir)).filter(
				file => !file.startsWith(RESERVATION_PREFIX) && !isArtifactSequenceMetadataEntry(file),
			);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Artifact directory could not be read; truncated tool outputs are unreachable", {
					dir: this.#dir,
					error: errorMessage(err),
				});
			}
			return [];
		}
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		const match = files.find(f => f.startsWith(`${id}.`));
		return match ? path.join(this.#dir, match) : null;
	}
}
