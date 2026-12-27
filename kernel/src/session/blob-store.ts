import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
// Owners, not the `@veyyon/utils` barrel: 4 modules against 74.
import { getBlobsDir } from "@veyyon/utils/dirs";
import { isEnoent } from "@veyyon/utils/fs-error";
import * as logger from "@veyyon/utils/logger";
import { errorMessage } from "@veyyon/utils/type-guards";

const BLOB_PREFIX = "blob:sha256:";

/** Canonical blob hash shape: exactly 64 lowercase hex chars (a SHA-256 digest). */
export const BLOB_HASH_RE = /^[a-f0-9]{64}$/;
/**
 * Reference prefix for externalized UTF-8 text (large tool results, text blocks).
 * Distinct from {@link BLOB_PREFIX} so the load path knows to decode the bytes as
 * UTF-8 rather than base64. The two prefixes are disjoint: `"blobtext:…"` does not
 * start with `"blob:…"`, and vice versa.
 */
const TEXT_BLOB_PREFIX = "blobtext:sha256:";

/** Every prefix a blob reference starts with: {@link isBlobRef} and {@link isTextBlobRef}. */
export const BLOB_REF_PREFIXES: readonly string[] = [BLOB_PREFIX, TEXT_BLOB_PREFIX];

export interface BlobPutOptions {
	/** Optional file extension for a sidecar hardlink/copy that OS openers can type-detect. */
	extension?: string;
}

export interface BlobReadMetadata {
	/** Total byte size of the stored blob file on disk. */
	totalBytes: number;
	/** True when the stored blob exceeded `maxBytes` and only a UTF-8-safe prefix was returned. */
	truncated: boolean;
}

export interface BlobGetOptions {
	/** Caller's abort signal. */
	signal?: AbortSignal;
	/** Optional upper bound on bytes read from the blob file. */
	maxBytes?: number;
	/** Optional observer notified with the blob's size and truncation status when read. */
	onMetadata?: (meta: BlobReadMetadata) => void;
}

export interface ResolvedTextBlob {
	text: string;
	truncated: boolean;
	totalBytes?: number;
}

export interface BlobPutResult {
	hash: string;
	/** Canonical content-addressed path, always `<dir>/<sha256-hex>`. */
	path: string;
	/** Path with the requested extension when supplied, otherwise the canonical path. */
	displayPath: string;
	get ref(): string;
}

/**
 * Content-addressed blob store for externalizing large binary data (images) from session JSONL files.
 *
 * Files are stored canonically at `<dir>/<sha256-hex>`. Callers may also request
 * a typed sidecar path (`<dir>/<sha256-hex>.<ext>`) for `file://` links and OS
 * image viewers; blob refs and reads still address the extensionless hash path.
 * The SHA-256 hash is computed over the raw binary data (not base64).
 * Content-addressing makes writes idempotent and provides automatic deduplication
 * across sessions.
 */

const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/svg+xml": "svg",
};

function normalizeBlobExtension(extension: string | undefined): string | undefined {
	if (!extension) return undefined;
	const normalized = extension.startsWith(".") ? extension.slice(1) : extension;
	if (normalized.length === 0 || normalized.length > 32) return undefined;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(normalized)) return undefined;
	return normalized.toLowerCase();
}

async function ensureDisplayPath(blobPath: string, displayPath: string, data: Buffer): Promise<void> {
	if (displayPath === blobPath) return;
	try {
		await fsp.link(blobPath, displayPath);
		return;
	} catch (err) {
		if (typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST") return;
		logger.debug("Blob display hardlink failed; falling back to copy", {
			blobPath,
			displayPath,
			error: errorMessage(err),
		});
	}
	await Bun.write(displayPath, data);
}

function ensureDisplayPathSync(blobPath: string, displayPath: string, data: Buffer): void {
	if (displayPath === blobPath) return;
	try {
		fs.linkSync(blobPath, displayPath);
		return;
	} catch (err) {
		if (typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST") return;
		logger.debug("Blob display hardlink failed; falling back to copy", {
			blobPath,
			displayPath,
			error: errorMessage(err),
		});
	}
	fs.writeFileSync(displayPath, data);
}

export function blobExtensionForImageMimeType(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const lower = mimeType.toLowerCase();
	const known = IMAGE_EXTENSION_BY_MIME[lower];
	if (known) return known;
	if (!lower.startsWith("image/")) return undefined;
	const subtype = lower.slice("image/".length).split(";")[0]?.split("+")[0];
	return normalizeBlobExtension(subtype);
}

export class BlobStore {
	#writeFailureLogged = false;

	constructor(readonly dir: string) {}

	#preparePut(
		data: Buffer,
		options?: BlobPutOptions,
	): { blobPath: string; displayPath: string; result: BlobPutResult } {
		const hash = new Bun.SHA256().update(data).digest("hex");
		const blobPath = path.join(this.dir, hash);
		const extension = normalizeBlobExtension(options?.extension);
		const displayPath = extension ? `${blobPath}.${extension}` : blobPath;
		return {
			blobPath,
			displayPath,
			result: {
				hash,
				path: blobPath,
				displayPath,
				get ref() {
					return `${BLOB_PREFIX}${hash}`;
				},
			},
		};
	}

	/**
	 * Write binary data to the blob store.
	 * @returns SHA-256 hex hash of the data
	 */
	async put(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		const { blobPath, displayPath, result } = this.#preparePut(data, options);
		await Bun.write(blobPath, data);
		await ensureDisplayPath(blobPath, displayPath, data);
		return result;
	}

	/**
	 * Synchronous variant of {@link put}. Use on persistence hot paths where the caller
	 * cannot afford the microtask hops of the async version (e.g. OOM-safe session writes).
	 * Returns once the bytes are in the kernel page cache.
	 */
	putSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		const { blobPath, displayPath, result } = this.#preparePut(data, options);
		fs.mkdirSync(this.dir, { recursive: true });
		fs.writeFileSync(blobPath, data);
		ensureDisplayPathSync(blobPath, displayPath, data);
		return result;
	}

	/**
	 * Attempt a {@link putSync}, returning `undefined` when the blob store cannot be
	 * written (a full or read-only data directory, a `blobs` path occupied by
	 * something that is not a directory, a different filesystem than the session).
	 *
	 * Externalizing a large payload is a SIZE optimization: the session line gets
	 * smaller, and nothing about the conversation depends on the blob existing.
	 * A caller that treats a failed write as fatal turns that optimization into a
	 * correctness requirement, which is how one broken directory came to kill the
	 * turn recording an assistant message and leave the whole transcript empty.
	 * Callers that only wanted a smaller line use this and keep the content inline;
	 * `putSync` stays strict for callers that need the ref itself.
	 *
	 * Logged once per store, because one entry can carry many oversized payloads and
	 * the reason is the same for all of them.
	 */
	tryPutSync(data: Buffer, options?: BlobPutOptions): BlobPutResult | undefined {
		try {
			return this.putSync(data, options);
		} catch (err) {
			if (!this.#writeFailureLogged) {
				this.#writeFailureLogged = true;
				logger.warn("blob store write failed; keeping the payload inline in the session file", {
					dir: this.dir,
					bytes: data.byteLength,
					error: errorMessage(err),
				});
			}
			return undefined;
		}
	}

	/** Read blob by hash, returns Buffer or null if not found. */
	async get(hash: string, options?: BlobGetOptions): Promise<Buffer | null> {
		options?.signal?.throwIfAborted();
		const maxBytes = options?.maxBytes !== undefined ? validateMaxBytes(options.maxBytes) : undefined;
		const blobPath = path.join(this.dir, hash);
		try {
			if (maxBytes === undefined) {
				const data = await fsp.readFile(blobPath, { signal: options?.signal });
				options?.onMetadata?.({ totalBytes: data.byteLength, truncated: false });
				return data;
			}
			const fh = await fsp.open(blobPath, "r");
			try {
				options?.signal?.throwIfAborted();
				const stat = await fh.stat();
				options?.signal?.throwIfAborted();
				if (stat.size <= maxBytes) {
					const data = await fh.readFile({ signal: options?.signal });
					if (data.byteLength <= maxBytes) {
						options?.onMetadata?.({ totalBytes: data.byteLength, truncated: false });
						return data;
					}
					options?.onMetadata?.({ totalBytes: data.byteLength, truncated: true });
					return trimIncompleteUtf8Tail(data.subarray(0, maxBytes));
				}
				if (maxBytes === 0) {
					options?.onMetadata?.({ totalBytes: stat.size, truncated: true });
					return Buffer.alloc(0);
				}
				const buf = Buffer.allocUnsafe(maxBytes);
				let filled = 0;
				while (filled < maxBytes) {
					options?.signal?.throwIfAborted();
					const { bytesRead } = await fh.read(buf, filled, maxBytes - filled, filled);
					if (bytesRead === 0) break;
					filled += bytesRead;
				}
				options?.signal?.throwIfAborted();
				const truncated = filled < stat.size;
				options?.onMetadata?.({ totalBytes: stat.size, truncated });
				return truncated ? trimIncompleteUtf8Tail(buf.subarray(0, filled)) : buf.subarray(0, filled);
			} finally {
				await fh.close();
			}
		} catch (err) {
			options?.signal?.throwIfAborted();
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Synchronous variant of {@link get}. */
	getSync(hash: string): Buffer | null {
		const blobPath = path.join(this.dir, hash);
		try {
			return fs.readFileSync(blobPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/**
	 * Check if a blob exists.
	 *
	 * Any failure to reach it counts as absent, including a permission failure on a blob that is
	 * really there. That is safe here and only here: blobs are content-addressed, so the caller's
	 * response to "absent" is to write the same bytes under the same name, which is idempotent.
	 */
	async has(hash: string): Promise<boolean> {
		try {
			await fsp.access(path.join(this.dir, hash));
			return true;
		} catch {
			return false;
		}
	}
}

/**
 * The blob store a session file in `sessionDir` was written against: the `blobs`
 * directory beside the `sessions` root holding it. A session file opened from another
 * profile keeps reading and writing that profile's store, where its payloads are and
 * where that profile's garbage collection counts them as referenced. A directory
 * outside any `sessions` root, or one whose root has no `blobs` beside it, uses the
 * active profile's store.
 */
export function blobsDirForSessionDir(sessionDir: string): string {
	const active = getBlobsDir();
	if (sessionDir.length === 0) return active;
	let dir = path.resolve(sessionDir);
	for (;;) {
		if (path.basename(dir) === "sessions") {
			const sibling = path.join(path.dirname(dir), "blobs");
			if (sibling === active) return active;
			return fs.statSync(sibling, { throwIfNoEntry: false })?.isDirectory() ? sibling : active;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return active;
		dir = parent;
	}
}

/** Check if a data string is a blob reference. */
export function isBlobRef(data: string): boolean {
	return data.startsWith(BLOB_PREFIX);
}

/**
 * Extract the SHA-256 hash from a blob reference string.
 *
 * Returns null when the string is not a blob ref, or when the suffix is not a
 * canonical 64-char lowercase hex hash. Rejecting non-hash suffixes here is the
 * single choke point that keeps every resolution path confined to the blob dir:
 * `get`/`getSync` feed this value into `path.join(this.dir, hash)`, so an
 * unvalidated `../` suffix would otherwise escape the store and read arbitrary files.
 */
export function parseBlobRef(data: string): string | null {
	if (!data.startsWith(BLOB_PREFIX)) return null;
	const hash = data.slice(BLOB_PREFIX.length);
	if (!BLOB_HASH_RE.test(hash)) {
		logger.warn("Rejected malformed blob reference", { suffix: hash });
		return null;
	}
	return hash;
}

/** Identify provider transport image data URLs so persistence can externalize and restore them losslessly. */
export function isImageDataUrl(data: string): boolean {
	return data.startsWith("data:image/") && data.includes(";base64,");
}

/** True when a string is an externalized-text blob reference (`blobtext:sha256:…`). */
export function isTextBlobRef(data: string): boolean {
	return data.startsWith(TEXT_BLOB_PREFIX);
}

/**
 * Extract the SHA-256 hash from a text blob reference, or `null` for a non-ref.
 *
 * Rejects non-hash suffixes using the same {@link BLOB_HASH_RE} shape to keep
 * text-blob resolution confined to the blob dir.
 */
export function parseTextBlobRef(data: string): string | null {
	if (!data.startsWith(TEXT_BLOB_PREFIX)) return null;
	const hash = data.slice(TEXT_BLOB_PREFIX.length);
	if (!BLOB_HASH_RE.test(hash)) {
		logger.warn("Rejected malformed text blob reference", { suffix: hash });
		return null;
	}
	return hash;
}

/**
 * Externalize an oversized UTF-8 text string to the blob store, returning a
 * `blobtext:` reference. Session persistence uses this to keep very large tool
 * results and text blocks out of the JSONL line without losing a byte: the full
 * content is recoverable on load via {@link resolveTextBlobRef}. Content-addressed,
 * so identical large strings are stored once. Synchronous (`putSync`) so the bytes
 * are in the page cache before the referencing line is written, matching the
 * OOM-safe image path.
 *
 * A blob store that cannot be written returns the text unchanged, so the payload
 * persists inline (see {@link BlobStore.tryPutSync}). The line is large; the
 * conversation is intact.
 */
export function externalizeTextSync(blobStore: BlobStore, text: string): string {
	if (isTextBlobRef(text)) return text;
	const stored = blobStore.tryPutSync(Buffer.from(text, "utf8"));
	if (!stored) return text;
	return `${TEXT_BLOB_PREFIX}${stored.hash}`;
}

/**
 * Blob paths a resolve found missing in this process. A missing blob stays missing for every
 * reference to it, so it is logged the first time and not again: a session that references one
 * payload from many lines, opens twice, or reads a cold entry back on every pass otherwise logged
 * the same hash once per reference per read, tens of thousands of lines for one lost directory.
 * A blob restored later is still read, since only the report is remembered, not the miss.
 */
const reportedMissingBlobs = new Set<string>();

function reportMissingBlob(blobStore: BlobStore, hash: string, warningMessage: string): void {
	const blobPath = path.join(blobStore.dir, hash);
	if (reportedMissingBlobs.has(blobPath)) return;
	reportedMissingBlobs.add(blobPath);
	logger.warn(warningMessage, { hash, dir: blobStore.dir });
}

function validateMaxBytes(maxBytes: number): number {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new RangeError(`maxBytes must be a non-negative safe integer, got ${maxBytes}`);
	}
	return maxBytes;
}

/** Drop a trailing incomplete multibyte UTF-8 sequence after slicing a byte buffer. */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
	let end = buf.length;
	let continuations = 0;
	while (end > 0 && continuations < 3 && (buf[end - 1]! & 0xc0) === 0x80) {
		end--;
		continuations++;
	}
	if (end > 0) {
		const lead = buf[end - 1]!;
		const expected =
			(lead & 0x80) === 0
				? 1
				: (lead & 0xe0) === 0xc0
					? 2
					: (lead & 0xf0) === 0xe0
						? 3
						: (lead & 0xf8) === 0xf0
							? 4
							: 1;
		if (continuations + 1 < expected) {
			return buf.subarray(0, end - 1);
		}
	}
	return buf;
}

async function resolveBlobBuffer(
	blobStore: BlobStore,
	data: string,
	parser: (data: string) => string | null,
	warningMessage: string,
	options?: BlobGetOptions,
): Promise<Buffer | null> {
	const hash = parser(data);
	if (!hash) return null;
	const buffer = await blobStore.get(hash, options);
	options?.signal?.throwIfAborted();
	if (!buffer) reportMissingBlob(blobStore, hash, warningMessage);
	return buffer;
}

function resolveBlobBufferSync(
	blobStore: BlobStore,
	data: string,
	parser: (data: string) => string | null,
	warningMessage: string,
): Buffer | null {
	const hash = parser(data);
	if (!hash) return null;
	const buffer = blobStore.getSync(hash);
	if (!buffer) reportMissingBlob(blobStore, hash, warningMessage);
	return buffer;
}

/**
 * Resolve a `blobtext:` reference back to its UTF-8 string along with truncation
 * metadata when `options.maxBytes` clipped the stored blob. Non-refs and missing
 * blobs return `data` unchanged with `truncated: false`.
 */
export async function resolveTextBlobRefWithMeta(
	blobStore: BlobStore,
	data: string,
	options?: BlobGetOptions,
): Promise<ResolvedTextBlob> {
	let meta: BlobReadMetadata | undefined;
	const buffer = await resolveBlobBuffer(
		blobStore,
		data,
		parseTextBlobRef,
		"Blob not found for persisted text reference",
		{
			...options,
			onMetadata: readMeta => {
				meta = readMeta;
				options?.onMetadata?.(readMeta);
			},
		},
	);
	return {
		text: buffer ? buffer.toString("utf8") : data,
		truncated: meta?.truncated ?? false,
		totalBytes: meta?.totalBytes,
	};
}

/**
 * Resolve a `blobtext:` reference back to its original UTF-8 string. Non-refs pass
 * through unchanged. A missing blob logs a warning and returns the reference as-is
 * rather than crashing the load.
 */
export async function resolveTextBlobRef(
	blobStore: BlobStore,
	data: string,
	options?: BlobGetOptions,
): Promise<string> {
	return (await resolveTextBlobRefWithMeta(blobStore, data, options)).text;
}

/** Synchronous variant of {@link resolveTextBlobRef}. */
export function resolveTextBlobRefSync(blobStore: BlobStore, data: string): string {
	const buffer = resolveBlobBufferSync(
		blobStore,
		data,
		parseTextBlobRef,
		"Blob not found for persisted text reference",
	);
	return buffer ? buffer.toString("utf8") : data;
}

/**
 * Externalize a provider image data URL to the blob store, returning a blob reference.
 * The full data URL string is preserved so transport-native history can be reconstructed on resume.
 */
export async function externalizeImageDataUrl(blobStore: BlobStore, dataUrl: string): Promise<string> {
	if (isBlobRef(dataUrl)) return dataUrl;
	return (await blobStore.put(Buffer.from(dataUrl, "utf8"))).ref;
}

/**
 * Synchronous variant of {@link externalizeImageDataUrl}. A blob store that cannot
 * be written returns the data URL unchanged, keeping it inline.
 */
export function externalizeImageDataUrlSync(blobStore: BlobStore, dataUrl: string): string {
	if (isBlobRef(dataUrl)) return dataUrl;
	return blobStore.tryPutSync(Buffer.from(dataUrl, "utf8"))?.ref ?? dataUrl;
}

/**
 * Externalize an image's base64 data to the blob store, returning a blob reference.
 * If the data is already a blob reference, returns it unchanged.
 */
export async function externalizeImageData(
	blobStore: BlobStore,
	base64Data: string,
	mimeType?: string,
): Promise<string> {
	if (isBlobRef(base64Data)) return base64Data;
	return (
		await blobStore.put(Buffer.from(base64Data, "base64"), {
			extension: blobExtensionForImageMimeType(mimeType),
		})
	).ref;
}

/**
 * Synchronous variant of {@link externalizeImageData}. A blob store that cannot be
 * written returns the base64 data unchanged, keeping it inline.
 */
export function externalizeImageDataSync(blobStore: BlobStore, base64Data: string, mimeType?: string): string {
	if (isBlobRef(base64Data)) return base64Data;
	return (
		blobStore.tryPutSync(Buffer.from(base64Data, "base64"), {
			extension: blobExtensionForImageMimeType(mimeType),
		})?.ref ?? base64Data
	);
}

/**
 * Resolve an externalized provider image data URL back to its original string.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns the reference as-is.
 */
export async function resolveImageDataUrl(
	blobStore: BlobStore,
	data: string,
	options?: BlobGetOptions,
): Promise<string> {
	const buffer = await resolveBlobBuffer(
		blobStore,
		data,
		parseBlobRef,
		"Blob not found for persisted image data URL",
		options,
	);
	return buffer ? buffer.toString("utf8") : data;
}

/** Synchronous variant of {@link resolveImageDataUrl}. */
export function resolveImageDataUrlSync(blobStore: BlobStore, data: string): string {
	const buffer = resolveBlobBufferSync(blobStore, data, parseBlobRef, "Blob not found for persisted image data URL");
	return buffer ? buffer.toString("utf8") : data;
}

/**
 * Resolve a blob reference back to base64 data.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns a placeholder.
 */
export async function resolveImageData(blobStore: BlobStore, data: string, options?: BlobGetOptions): Promise<string> {
	const buffer = await resolveBlobBuffer(blobStore, data, parseBlobRef, "Blob not found for image reference", options);
	return buffer ? buffer.toString("base64") : data;
}

/** Synchronous variant of {@link resolveImageData}. */
export function resolveImageDataSync(blobStore: BlobStore, data: string): string {
	const buffer = resolveBlobBufferSync(blobStore, data, parseBlobRef, "Blob not found for image reference");
	return buffer ? buffer.toString("base64") : data;
}
