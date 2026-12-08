/**
 * Reads of `artifact://` URLs: bounded line or byte pages without loading the whole file.
 */

import * as fs from "node:fs/promises";
import type { AgentToolResult } from "@veyyon/agent-core";
import { truncateHeadBytes } from "@veyyon/utils/byte-truncate";
import { formatBytes, formatMoreLines } from "@veyyon/utils/format";
import { SNAPSHOT_MAX_BYTES } from "../../edit/file-snapshot-store";
import { type ResolvedArtifactFile, resolveArtifactFile } from "../../internal-urls/artifact-protocol";
import type { InternalUrl } from "../../internal-urls/types";
import { DEFAULT_MAX_BYTES, type TruncationResult, truncationSummary } from "../../session/streaming-output";
import { resolveFileDisplayMode } from "../../utils/file-display-mode";
import { inlineBudgetFor } from "../core/output-artifact";
import type { TruncationOptions } from "../core/output-meta";
import { isRawSelector, type ParsedSelector } from "../core/path-utils";
import { shortenPath } from "../core/render-utils";
import { ToolError, throwIfAborted } from "../core/tool-errors";
import { toolResult } from "../core/tool-result";
import type { ReadDisplayContent } from "./read-display";
import { isMultiRange, selToOffsetLimit } from "./read-in-memory";
import { formatTextWithMode } from "./read-lines";
import { readLocalFileMultiRange } from "./read-local-file";
import type { ReadContext, ReadToolDetails } from "./read-types";
import {
	computeRangeWindow,
	contextHidRequestedLine,
	formatContextPaddingNotice,
	formatOutOfBoundsMessage,
	type RangeWindow,
	streamLinesFromFile,
} from "./read-window";

const MAX_ARTIFACT_RAW_INLINE_BYTES = DEFAULT_MAX_BYTES;

function artifactByteUrl(url: InternalUrl, offset: number): string {
	const cursor = new URL(url.href);
	cursor.searchParams.set("byte", String(offset));
	return cursor.href;
}

async function readArtifactBytePage(
	ctx: ReadContext,
	url: InternalUrl,
	artifact: ResolvedArtifactFile,
	details: ReadToolDetails,
	offset: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<ReadToolDetails>> {
	if (offset > artifact.size)
		throw new ToolError(`Byte offset ${offset} is beyond the ${artifact.size}-byte artifact.`);
	const result = toolResult(details).sourcePath(artifact.path).sourceInternal(url.href);
	if (offset === artifact.size) return result.text("").done();

	const continuation = (next: number) => `[More artifact bytes. Continue with ${artifactByteUrl(url, next)}]`;
	const budget = Math.floor(Math.min(inlineBudgetFor(ctx.session), MAX_ARTIFACT_RAW_INLINE_BYTES));
	// Reserve room for the continuation and read one extra byte to detect a split UTF-8 character.
	const pageLimit = Math.min(artifact.size - offset, budget - Buffer.byteLength(continuation(artifact.size)) - 1);
	if (pageLimit < 4 && pageLimit < artifact.size - offset) {
		throw new ToolError("Inline output budget is too small to page this artifact.");
	}
	throwIfAborted(signal);
	const buffer = Buffer.allocUnsafe(Math.min(artifact.size - offset, pageLimit + 1));
	const handle = await fs.open(artifact.path, "r");
	let read = 0;
	try {
		while (read < buffer.length) {
			throwIfAborted(signal);
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read);
			if (bytesRead === 0) throw new ToolError("Artifact size changed during the byte read.");
			read += bytesRead;
		}
	} finally {
		await handle.close();
	}
	throwIfAborted(signal);
	if ((buffer[0] & 0xc0) === 0x80)
		throw new ToolError("Byte offset is inside a UTF-8 character; use the returned cursor.");

	const page = truncateHeadBytes(buffer, pageLimit);
	const next = offset + page.bytes;
	if (next === artifact.size) return result.text(page.text).done();
	return result
		.content([
			{ type: "text", text: page.text },
			{ type: "text", text: continuation(next) },
		])
		.done();
}

function formatArtifactWorkflowNotice(artifact: ResolvedArtifactFile, artifactUrl: string): string {
	const displayPath = shortenPath(artifact.path);
	return `Artifact storage: ${displayPath} (${formatBytes(artifact.size)}). Use ${artifactUrl}:N-M to page, ${artifactUrl}:raw:N-M for verbatim chunks, and the artifact file path for search/copy workflows.`;
}

function formatRawArtifactBlockedNotice(artifact: ResolvedArtifactFile, url: InternalUrl): string {
	const artifactUrl = url.href;
	const displayPath = shortenPath(artifact.path);
	return `Unbounded raw read blocked for ${artifactUrl} (${formatBytes(
		artifact.size,
	)}). Reading the whole artifact verbatim can exhaust memory. Use ${artifactUrl}:raw:1-3000 for bounded verbatim chunks, ${artifactUrl}:1-3000 for numbered exploration, ${artifactByteUrl(url, 0)} to page by byte, or the artifact file path for search/copy workflows: ${displayPath}`;
}

export async function readArtifactFile(
	ctx: ReadContext,
	url: InternalUrl,
	parsedSel: ParsedSelector,
	signal?: AbortSignal,
): Promise<AgentToolResult<ReadToolDetails>> {
	const byteOffsets = url.searchParams.getAll("byte");
	const byteOffset = byteOffsets.length === 0 ? undefined : Number(byteOffsets[0]);
	if (byteOffset !== undefined) {
		if (byteOffsets.length !== 1 || !/^\d+$/.test(byteOffsets[0]) || !Number.isSafeInteger(byteOffset)) {
			throw new ToolError("Artifact byte paging requires one non-negative integer byte offset.");
		}
		if (parsedSel.kind !== "none" || url.searchParams.has("view")) {
			throw new ToolError("Artifact byte paging cannot be combined with a selector or view.");
		}
	}
	const artifact = await resolveArtifactFile(url, {
		cwd: ctx.session.cwd,
		settings: ctx.session.settings,
		signal,
		localProtocolOptions: ctx.session.localProtocolOptions,
		skills: ctx.session.skills,
	});
	const artifactUrl = url.href;
	const details: ReadToolDetails = {
		resolvedPath: artifact.path,
		contentType: "text/plain",
	};
	if (byteOffset !== undefined) return readArtifactBytePage(ctx, url, artifact, details, byteOffset, signal);

	if (parsedSel.kind === "raw" && artifact.size > MAX_ARTIFACT_RAW_INLINE_BYTES) {
		return toolResult<ReadToolDetails>(details)
			.text(formatRawArtifactBlockedNotice(artifact, url))
			.sourcePath(artifact.path)
			.sourceInternal(url.href)
			.done();
	}

	const rawSelector = isRawSelector(parsedSel);
	const displayMode = resolveFileDisplayMode(ctx.session, {
		raw: rawSelector,
		immutable: true,
		ranged: parsedSel.kind === "lines",
	});
	if (isMultiRange(parsedSel) && parsedSel.kind === "lines") {
		const read = await readLocalFileMultiRange(
			ctx,
			artifact.path,
			parsedSel.ranges,
			artifact.size,
			parsedSel,
			displayMode,
			undefined,
			signal,
			false,
		);
		if (read.bridgeResult) return read.bridgeResult;
		if (read.displayContent) details.displayContent = read.displayContent;
		let text = read.outputText;
		if (!rawSelector && artifact.size > MAX_ARTIFACT_RAW_INLINE_BYTES) {
			text = text
				? `${text}\n\n[${formatArtifactWorkflowNotice(artifact, artifactUrl)}]`
				: formatArtifactWorkflowNotice(artifact, artifactUrl);
		}
		const resultBuilder = toolResult<ReadToolDetails>(details)
			.text(text)
			.sourcePath(artifact.path)
			.sourceInternal(url.href);
		if (read.columnTruncated > 0) resultBuilder.limits({ columnMax: read.columnTruncated, columnUnit: "chars" });
		return resultBuilder.done();
	}

	const { offset, limit } = selToOffsetLimit(parsedSel);
	const streamWindow = (window: RangeWindow) =>
		streamLinesFromFile(
			artifact.path,
			window.startLine,
			window.maxLinesToCollect,
			window.maxBytesForRead,
			window.selectedLineLimit,
			signal,
			artifact.size > SNAPSHOT_MAX_BYTES,
		);
	let window = computeRangeWindow(offset, limit, rawSelector, ctx.defaultLimit, ctx.session);
	let streamResult = await streamWindow(window);
	if (contextHidRequestedLine(window, streamResult.lines.length, streamResult.stoppedByByteLimit)) {
		window = computeRangeWindow(offset, limit, rawSelector, ctx.defaultLimit, ctx.session, false);
		streamResult = await streamWindow(window);
	}
	const { requestedStart, startLine, startLineDisplay, maxBytesForRead } = window;
	const {
		lines: collectedLines,
		totalFileLines,
		collectedBytes,
		stoppedByByteLimit,
		firstLinePreview,
		firstLineByteLength,
		reachedEof,
	} = streamResult;

	if (requestedStart >= totalFileLines) {
		return toolResult<ReadToolDetails>(details)
			.text(formatOutOfBoundsMessage(requestedStart, totalFileLines, "artifact", `${artifactUrl}:`))
			.sourcePath(artifact.path)
			.sourceInternal(url.href)
			.done();
	}

	const shouldAddLineNumbers = rawSelector ? false : displayMode.hashLines ? false : displayMode.lineNumbers;
	const selectedContent = collectedLines.join("\n");
	const totalSelectedLines = totalFileLines - startLine;
	const wasTruncated = collectedLines.length < totalSelectedLines || stoppedByByteLimit;
	const firstLineExceedsLimit = firstLineByteLength !== undefined && firstLineByteLength > maxBytesForRead;
	const truncation: TruncationResult = {
		content: selectedContent,
		truncated: wasTruncated,
		truncatedBy: stoppedByByteLimit ? "bytes" : wasTruncated ? "lines" : undefined,
		totalLines: totalSelectedLines,
		totalBytes: collectedBytes,
		outputLines: collectedLines.length,
		outputBytes: collectedBytes,
		lastLinePartial: false,
		firstLineExceedsLimit,
	};

	let displayContent: ReadDisplayContent | undefined;
	const formatText = (text: string, startNum: number): string => {
		displayContent = { text, startLine: startNum };
		return formatTextWithMode(text, startNum, false, shouldAddLineNumbers);
	};

	let outputText: string;
	let truncationInfo: { result: TruncationResult; options: TruncationOptions } | undefined;
	if (truncation.firstLineExceedsLimit) {
		const firstLineBytes = firstLineByteLength ?? 0;
		const snippet = firstLinePreview ?? { text: "", bytes: 0 };
		outputText =
			snippet.text.length > 0
				? formatText(snippet.text, startLineDisplay)
				: `[Line ${startLineDisplay} is ${formatBytes(
						firstLineBytes,
					)}, exceeds ${formatBytes(maxBytesForRead)} limit. Unable to display a valid UTF-8 snippet.]`;
		outputText += `\n\n[This line exceeds the output budget. Use ${artifactByteUrl(url, 0)} to page the artifact by byte.]`;
		truncationInfo = {
			result: truncation,
			options: {
				direction: "head",
				startLine: startLineDisplay,
				totalFileLines: reachedEof ? totalFileLines : undefined,
				totalLinesUnknown: !reachedEof,
				maxBytes: maxBytesForRead,
			},
		};
	} else {
		outputText = formatText(truncation.content, startLineDisplay);
		if (truncation.truncated) {
			truncationInfo = {
				result: truncation,
				options: {
					direction: "head",
					startLine: startLineDisplay,
					totalFileLines: reachedEof ? totalFileLines : undefined,
					totalLinesUnknown: !reachedEof,
					maxBytes: maxBytesForRead,
				},
			};
		} else if (startLine + collectedLines.length < totalFileLines || !reachedEof) {
			const nextOffset = startLine + collectedLines.length + 1;
			outputText += reachedEof
				? `\n\n[${formatMoreLines(totalFileLines - (startLine + collectedLines.length))} in artifact. Use ${artifactUrl}:${nextOffset} to continue]`
				: `\n\n[More lines in artifact (${formatBytes(artifact.size)} total; not scanned to EOF). Use ${artifactUrl}:${nextOffset} to continue]`;
		}
	}

	const paddingNotice = formatContextPaddingNotice({
		requestedFirstLine: requestedStart + 1,
		requestedLastLine: limit !== undefined ? requestedStart + limit : undefined,
		displayedFirstLine: startLineDisplay,
		displayedLastLine: startLineDisplay + Math.max(0, collectedLines.length - 1),
	});
	if (paddingNotice) outputText += `\n\n${paddingNotice}`;

	if (!rawSelector && artifact.size > MAX_ARTIFACT_RAW_INLINE_BYTES) {
		outputText += `\n\n[${formatArtifactWorkflowNotice(artifact, artifactUrl)}]`;
	}
	if (displayContent) details.displayContent = displayContent;
	if (truncationInfo) details.truncation = truncationSummary(truncationInfo.result);
	const resultBuilder = toolResult<ReadToolDetails>(details)
		.text(outputText)
		.sourcePath(artifact.path)
		.sourceInternal(url.href);
	if (truncationInfo) resultBuilder.truncation(truncationInfo.result, truncationInfo.options);
	return resultBuilder.done();
}
