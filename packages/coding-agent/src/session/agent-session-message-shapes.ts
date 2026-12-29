/**
 * Readers for the shapes a session message can take: the text, thinking,
 * tool-call and checkpoint values read back out of a stored entry. The
 * `customType` names the session writes are `./nudges`.
 */

import type { AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage, ImageContent, TextContent, VideoContent } from "@veyyon/ai";
import { getStringProperty, isRecord } from "@veyyon/utils";
import { contentText } from "@veyyon/utils/content-text";
import type { TitleConversationTurn } from "../tiny/message-preproc";

export function customMessageContentText(content: string | (TextContent | ImageContent | VideoContent)[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

export function stringProperty(value: object, key: string): string | undefined {
	const field = Object.getOwnPropertyDescriptor(value, key)?.value;
	return typeof field === "string" ? field : undefined;
}

export function reportFromRewindReportContent(content: string): string {
	const marker = "\nReport:\n";
	const index = content.lastIndexOf(marker);
	const report = index >= 0 ? content.slice(index + marker.length) : content;
	return report.trim();
}

export function sanitizeAssistantForReparentedHistory(message: AssistantMessage): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "redactedThinking") continue;
		if (block.type === "thinking") {
			content.push({ type: "thinking", thinking: block.thinking });
			continue;
		}
		content.push(block);
	}
	return { ...message, content, providerPayload: undefined };
}

const NON_WHITESPACE_RE = /\S/;

/**
 * Signed and redacted thinking carry provider state across normal stops.
 * A native image reply can arrive with no text and no tool call. Unsigned
 * thinking and the `fallback` routing marker are not output.
 * A toolUse stop still needs a tool call to anchor a later tool result.
 */
export function isEmptyAssistantStop(assistantMessage: AssistantMessage): boolean {
	const { stopReason } = assistantMessage;
	if (stopReason !== "stop" && stopReason !== "toolUse") return false;
	for (const content of assistantMessage.content) {
		if (content.type === "toolCall") return false;
		if (stopReason === "toolUse") continue;
		if (content.type === "image" && typeof content.data === "string" && content.data.trim().length > 0) return false;
		if (content.type === "text" && NON_WHITESPACE_RE.test(content.text)) return false;
		if (
			content.type === "thinking" &&
			typeof content.thinkingSignature === "string" &&
			content.thinkingSignature.trim().length > 0
		)
			return false;
		if (content.type === "redactedThinking" && typeof content.data === "string" && content.data.trim().length > 0) {
			return false;
		}
	}
	return true;
}

/** Whether two assistant messages are the same turn: one object, or one timestamp, route and stop. */
export function isSameAssistantMessage(left: AssistantMessage, right: AssistantMessage): boolean {
	return (
		left === right ||
		(left.timestamp === right.timestamp &&
			left.provider === right.provider &&
			left.model === right.model &&
			left.stopReason === right.stopReason)
	);
}

export function textFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return contentText(content, { separator: "\n\n", trimBlocks: true });
}

export function toolCallOpFromMessage(message: AgentMessage, toolCallId: string): string | undefined {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	for (const block of message.content) {
		if (!isRecord(block) || block.type !== "toolCall" || block.id !== toolCallId) continue;
		return isRecord(block.arguments) ? getStringProperty(block.arguments, "op") : undefined;
	}
	return undefined;
}

/** The visible text of a user or assistant turn, for title refresh. A provider rejects a request that hands
 *  one model's hidden reasoning to another, so the reasoning blocks never leave this turn. */
export function titleConversationTurnFromMessage(message: AgentMessage): TitleConversationTurn | undefined {
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	const text = textFromContent(message.content);
	return text ? { role: message.role, text } : undefined;
}

/** The last assistant message in `messages`, aborted ones included. */
export function findLastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant") return message;
	}
	return undefined;
}

/** The last assistant message worth copying: an aborted message with no content is skipped. */
export function lastCopyCandidateAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		if (message.stopReason === "aborted" && message.content.length === 0) continue;
		return message;
	}
	return undefined;
}
