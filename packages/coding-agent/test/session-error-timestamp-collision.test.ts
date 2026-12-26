import { expect, test } from "bun:test";
import type { AssistantMessage } from "@veyyon/ai";
import { emptyUsage } from "@veyyon/catalog/models";
import { MessagePersistence } from "@veyyon/coding-agent/session/runtime/message-persistence";
import { SessionManager } from "@veyyon/kernel/session/session-manager";

function retryError(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		timestamp: 1_700_000_000_000,
		content: [],
		usage: emptyUsage(),
		stopReason: "error",
		errorMessage,
	};
}

function persistenceFor(store: SessionManager): MessagePersistence {
	return new MessagePersistence({
		sessionStore: store,
		instrumentationLevel: () => "off",
		pendingContextSnapshot: () => undefined,
		nonMessageTokens: () => 0,
		consumeRewoundResult: () => false,
		onTtsrInjectionPersisted: () => {},
	});
}

test("a terminal empty error remains missing after a different retry error at the same timestamp", () => {
	const persistence = persistenceFor(SessionManager.inMemory());
	const retry = retryError("Service unavailable");
	const terminal = retryError("Retry budget exhausted");
	persistence.append(retry);
	expect(persistence.alreadyPersisted(terminal)).toBe(false);
	persistence.append(terminal);
	expect(persistence.alreadyPersisted({ ...terminal })).toBe(true);
	expect(persistence.alreadyPersisted({ ...retry })).toBe(true);
	expect(persistence.alreadyPersisted({ ...terminal, stopReason: "aborted" })).toBe(false);
});

test("identical partial output preserves distinct errors and deduplicates replay", () => {
	const store = SessionManager.inMemory();
	const persistence = persistenceFor(store);
	const content: AssistantMessage["content"] = [{ type: "text", text: "Partial response" }];
	const first = { ...retryError("Connection lost"), content };
	const last = { ...retryError("Request timed out"), content };
	persistence.persistIfMissing(first);
	persistence.persistIfMissing(last);
	persistence.persistIfMissing({ ...last });
	expect(
		store
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant" ? [entry.message.errorMessage] : [],
			),
	).toEqual([first.errorMessage, last.errorMessage]);
});
