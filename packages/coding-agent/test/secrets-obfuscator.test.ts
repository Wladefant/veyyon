/**
 * Tests for secrets regex parsing, compilation, and obfuscation.
 */

import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage, Context, Message } from "@veyyon/ai";
import { emptyUsage } from "@veyyon/catalog/models";
import {
	deobfuscateAgentMessages,
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateProviderContext,
	SecretObfuscator,
} from "@veyyon/coding-agent/secrets/obfuscator";
import { advanceRegexAfterEmptyMatch, compileSecretRegex } from "@veyyon/coding-agent/secrets/regex";
import { type } from "arktype";

describe("compileSecretRegex", () => {
	it("adds global flag when not provided", () => {
		const regex = compileSecretRegex("api[_-]?key\\s*=\\s*\\w+", "i");
		expect(regex.source).toBe("api[_-]?key\\s*=\\s*\\w+");
		expect(regex.flags).toBe("gi");
	});

	it("defaults to global flag when no flags provided", () => {
		const regex = compileSecretRegex("api[_-]?key\\s*=\\s*\\w+");
		expect(regex.source).toBe("api[_-]?key\\s*=\\s*\\w+");
		expect(regex.flags).toBe("g");
	});

	it("rejects invalid regex pattern", () => {
		expect(() => compileSecretRegex("(")).toThrow();
	});
	it("rejects invalid regex flags", () => {
		expect(() => compileSecretRegex("x", "zz")).toThrow();
	});
});

describe("advanceRegexAfterEmptyMatch", () => {
	it("advances by full code point across astral emoji, BMP text, and end of string", () => {
		const text = "🔐a🚀é";
		const regex = /(?:)/gu;
		const positions: number[] = [];

		while (regex.lastIndex <= text.length) {
			positions.push(regex.lastIndex);
			advanceRegexAfterEmptyMatch(regex, text);
		}

		expect(positions).toEqual([0, 2, 3, 5, 6]);
		expect(regex.lastIndex).toBe(text.length + 1);
	});

	it("advances by one code unit across lone surrogates without skipping the next character", () => {
		const text = "\uD800a\uDC00b";
		const regex = /(?:)/g;
		const positions: number[] = [];

		while (regex.lastIndex <= text.length) {
			positions.push(regex.lastIndex);
			advanceRegexAfterEmptyMatch(regex, text);
		}

		expect(positions).toEqual([0, 1, 2, 3, 4]);
		expect(regex.lastIndex).toBe(text.length + 1);
	});

	it("keeps zero-width global scanning on code point boundaries alongside secrets", () => {
		const text = "🔐tok_alpha123🚀";
		const zeroWidth = /(?=)/gu;
		const visitedSlices: string[] = [];

		for (let match = zeroWidth.exec(text); match !== null; match = zeroWidth.exec(text)) {
			if (match[0].length === 0) {
				const codePoint = text.codePointAt(zeroWidth.lastIndex);
				if (codePoint !== undefined) visitedSlices.push(String.fromCodePoint(codePoint));
				advanceRegexAfterEmptyMatch(zeroWidth, text);
			}
		}

		expect(visitedSlices).toEqual([...text]);

		const combined = /(?:tok_[a-z0-9]+|(?=🔐))/gu;
		const matches: string[] = [];
		for (let match = combined.exec(text); match !== null; match = combined.exec(text)) {
			if (match[0].length === 0) {
				advanceRegexAfterEmptyMatch(combined, text);
				continue;
			}
			matches.push(match[0]);
		}

		expect(matches).toEqual(["tok_alpha123"]);
	});
});

describe("SecretObfuscator regex behavior", () => {
	it("obfuscates and restores secrets adjacent to astral emoji with Unicode regex flags", () => {
		const obfuscator = new SecretObfuscator([
			{ type: "regex", origin: "config", content: "tok_[a-z0-9]+", flags: "u" },
		]);
		const original = "🔐tok_alpha123🚀 and 🗝️tok_beta4567";
		const obfuscated = obfuscator.obfuscate(original);
		expect(obfuscated).not.toContain("tok_alpha123");
		expect(obfuscated).not.toContain("tok_beta4567");
		expect(obfuscated).toContain("🔐");
		expect(obfuscated).toContain("🚀");
		expect(obfuscated).toContain("🗝️");
		expect(obfuscator.deobfuscate(obfuscated)).toBe(original);
	});

	it("obfuscates and deobfuscates regex matches with flags", () => {
		const obfuscator = new SecretObfuscator([
			{ type: "regex", origin: "config", content: "api[_-]?key\\s*=\\s*\\w+", flags: "i" },
		]);
		const original = "API_KEY=abc and api-key=def";
		const obfuscated = obfuscator.obfuscate(original);
		expect(obfuscated).not.toEqual(original);
		expect(obfuscator.deobfuscate(obfuscated)).toEqual(original);
	});

	it("supports bare regex patterns without explicit flags", () => {
		const obfuscator = new SecretObfuscator([
			{ type: "regex", origin: "config", content: "api[_-]?key\\s*=\\s*\\w+" },
		]);
		const text = "api_key=abc and API_KEY=def";
		const obfuscated = obfuscator.obfuscate(text);
		expect(obfuscated).not.toEqual(text);
		expect(obfuscator.deobfuscate(obfuscated)).toEqual(text);
	});
	it("deobfuscates placeholders through tool-call arguments", () => {
		const obfuscator = new SecretObfuscator([
			{ type: "regex", origin: "config", content: "api[_-]?key\\s*=\\s*\\w+", flags: "i" },
		]);
		const original = { cmd: "API_KEY=abc and api-key=def", status: "ok", nested: { note: "API_KEY=zzz" } };
		const obfuscated = {
			cmd: obfuscator.obfuscate(original.cmd),
			status: original.status,
			nested: { note: obfuscator.obfuscate(original.nested.note) },
		};
		expect(JSON.stringify(obfuscated)).not.toContain("API_KEY=abc");
		expect(deobfuscateToolArguments(obfuscator, obfuscated)).toEqual(original);
	});

	/** System prompt and schema text are provider-controlled dynamically, so they share the redaction boundary. */
	it("obfuscates system prompts and serialized tool schemas", () => {
		const secret = "SUPER_SECRET_TOKEN_12345";
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);
		const parameters = type({
			note: "string",
		}).describe(`write ${secret}`);
		const context: Context = {
			systemPrompt: [`workspace contains ${secret}`],
			messages: [{ role: "user", content: `use ${secret}`, timestamp: 1 }],
			tools: [
				{
					name: "extension_tool",
					description: `preserve ${secret}`,
					parameters,
				},
			],
		};

		const obfuscated = obfuscateProviderContext(obfuscator, context);

		expect(JSON.stringify(obfuscated)).not.toContain(secret);
		expect(obfuscated.systemPrompt).not.toBe(context.systemPrompt);
		expect(obfuscated.tools?.[0]?.parameters).not.toBe(parameters);
		expect(context.systemPrompt?.[0]).toContain(secret);
		expect(context.tools?.[0]?.description).toContain(secret);
	});

	/** Every replayable message role is sanitized, including resumed assistant and agent-authored developer text. */
	it("redacts every provider-bound message role", () => {
		const secret = "SUPER_SECRET_TOKEN_12345";
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);
		const userMsg: Message = { role: "user", content: `user says ${secret}`, timestamp: 1 };
		const systemDeveloperMsg: Message = { role: "developer", content: `system reminder ${secret}`, timestamp: 1 };
		const fileMentionMsg: Message = {
			role: "developer",
			content: `<file>${secret}</file>`,
			attribution: "user",
			timestamp: 1,
		};
		const assistantMsg: Message = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_1",
					name: "handoff",
					arguments: { note: secret },
					intent: `handoff ${secret}`,
				},
			],
			api: "test",
			provider: "test",
			model: "test",
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 1,
		};
		const toolResultMsg: Message = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: `tool output ${secret}` }],
			isError: false,
			timestamp: 1,
		};

		const obfuscated = obfuscateMessages(obfuscator, [
			userMsg,
			systemDeveloperMsg,
			fileMentionMsg,
			assistantMsg,
			toolResultMsg,
		]);

		expect(JSON.stringify(obfuscated)).not.toContain(secret);
		for (let index = 0; index < obfuscated.length; index++) {
			expect(obfuscated[index]).not.toBe(
				[userMsg, systemDeveloperMsg, fileMentionMsg, assistantMsg, toolResultMsg][index],
			);
		}
	});

	it("never rewrites inline image bytes", () => {
		const secret = "SUPER_SECRET_TOKEN_12345";
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);
		// A base64 payload that literally contains the secret substring must survive byte-identical;
		// rewriting it would corrupt the data URL (the Codex "invalid base64" failure).
		const imageData = `iVBORw0KGgo${secret}AAAASUVORK5CYII=`;
		const message: Message = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [
				{ type: "text", text: `read ${secret}` },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 1,
		};

		const [obfuscated] = obfuscateMessages(obfuscator, [message]) as [typeof message];
		const blocks = obfuscated.content;
		const image = blocks[1];
		const text = blocks[0];
		// Image bytes untouched...
		expect(image.type === "image" && image.data).toBe(imageData);
		// ...while the adjacent text is redacted.
		expect(text.type === "text" && text.text.includes(secret)).toBe(false);
	});

	it("ignores configured plain secrets shorter than 8 characters", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: "esp" }]);
		expect(obfuscator.hasSecrets()).toBe(false);
		expect(obfuscator.obfuscate("the response despite whitespace")).toBe("the response despite whitespace");
	});

	it("ignores regex matches shorter than 8 characters", () => {
		const obfuscator = new SecretObfuscator([{ type: "regex", origin: "config", content: "esp" }]);
		expect(obfuscator.obfuscate("the response despite whitespace")).toBe("the response despite whitespace");
	});

	it("rejects escaped secrets containing quotes, backslashes, or newlines inside anthropicServerTool blocks", () => {
		const secret = 'secret"value\\with\nnewline';
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);

		const messageWithValueSecret: Message = {
			role: "assistant",
			content: [
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srvtoolu_1",
						name: "web_search",
						input: { query: `lookup ${secret}` },
					},
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-4-7",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 1,
		};

		expect(() => obfuscateMessages(obfuscator, [messageWithValueSecret])).toThrow(
			/Refusing to send provider context/,
		);

		const messageWithKeySecret: Message = {
			...messageWithValueSecret,
			content: [
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srvtoolu_2",
						name: "web_search",
						input: { [secret]: "weather" },
					},
				},
			],
		};

		expect(() => obfuscateMessages(obfuscator, [messageWithKeySecret])).toThrow(/Refusing to send provider context/);

		const cleanMessage: Message = {
			...messageWithValueSecret,
			content: [
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srvtoolu_3",
						name: "web_search",
						input: { query: "weather forecast" },
					},
				},
			],
		};

		const [obfuscated] = obfuscateMessages(obfuscator, [cleanMessage]);
		expect(obfuscated).toBe(cleanMessage);
	});
});

describe("SecretObfuscator cross-turn cache stability", () => {
	// The provider prompt cache is content-addressed: convertToLlm / transformProviderContext
	// re-run obfuscation over the WHOLE message array every turn, so a non-deterministic
	// placeholder for the same secret would rewrite already-sent prefix bytes and bust the
	// cache (cacheWrite @ $6.25/M vs cacheRead @ $0.50/M on opus). These tests pin the
	// determinism that makes obfuscation cache-safe so a future change cannot silently
	// reintroduce per-turn cache invalidation.
	it("produces byte-identical output when re-obfuscating the same content across turns", () => {
		const secret = "SUPER_SECRET_TOKEN_12345";
		const obfuscator = new SecretObfuscator([
			{ type: "plain", origin: "config", content: secret },
			{ type: "regex", origin: "config", content: "tok_[a-z0-9]+" },
		]);
		const messages: Message[] = [{ role: "user", content: `use ${secret} and tok_abc123`, timestamp: 1 }];

		const turn1 = JSON.stringify(obfuscateMessages(obfuscator, messages));
		const turn2 = JSON.stringify(obfuscateMessages(obfuscator, messages));

		expect(turn1).not.toContain(secret);
		expect(turn1).not.toContain("tok_abc123");
		// Identical bytes on the second pass → the cached prefix stays valid.
		expect(turn2).toEqual(turn1);
	});

	it("keeps earlier message placeholders stable when a later message reveals a new regex secret", () => {
		const obfuscator = new SecretObfuscator([{ type: "regex", origin: "config", content: "tok_[a-z0-9]+" }]);
		const early: Message[] = [{ role: "user", content: "first uses tok_aaaa", timestamp: 1 }];

		// Turn N: only the early message exists; tok_aaa mints a fresh placeholder.
		const earlyTurnN = JSON.stringify(obfuscateMessages(obfuscator, early));
		expect(earlyTurnN).not.toContain("tok_aaaa");

		// A later turn reveals a brand-new secret. Lazy regex discovery assigns it a fresh
		// index — this MUST NOT shift the placeholder already minted for tok_aaa.
		const later: Message[] = [{ role: "user", content: "later uses tok_bbbb", timestamp: 2 }];
		const laterOut = JSON.stringify(obfuscateMessages(obfuscator, later));
		expect(laterOut).not.toContain("tok_bbbb");

		// Re-obfuscate the early message after the new discovery: identical bytes → the
		// already-cached prefix for the early message stays valid.
		const earlyTurnNPlus1 = JSON.stringify(obfuscateMessages(obfuscator, early));
		expect(earlyTurnNPlus1).toEqual(earlyTurnN);
	});
});

describe("deobfuscateAgentMessages (display restore)", () => {
	it("restores assistant text and tool calls while leaving raw user text and thinking untouched", () => {
		const secret = "DISPLAY_SECRET_TOKEN_123";
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);
		const placeholder = obfuscator.obfuscate(secret);
		expect(placeholder).not.toBe(secret);

		const userMsg: AgentMessage = { role: "user", content: `literal ${placeholder} token`, timestamp: 1 };
		const assistantMsg: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: `answer ${placeholder}` },
				{ type: "thinking", thinking: `reason ${placeholder}` },
				{
					type: "toolCall",
					id: "call_1",
					name: "read",
					arguments: { path: `path ${placeholder}` },
					intent: `intent ${placeholder}`,
				},
			],
			api: "test",
			provider: "test",
			model: "test",
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 2,
		};
		const branchSummary: AgentMessage = {
			role: "branchSummary",
			summary: `branch ${placeholder}`,
			fromId: "x",
			timestamp: 3,
		};
		const compactionSummary: AgentMessage = {
			role: "compactionSummary",
			summary: `compact ${placeholder}`,
			shortSummary: `short ${placeholder}`,
			tokensBefore: 0,
			timestamp: 4,
		};

		const restored = deobfuscateAgentMessages(obfuscator, [userMsg, assistantMsg, branchSummary, compactionSummary]);

		// Assistant text and tool-call args/intent are restored to the real secret.
		const restoredAssistant = restored[1] as AssistantMessage;
		const assistantJson = JSON.stringify(restoredAssistant.content);
		expect(assistantJson).toContain(secret);
		expect(assistantJson).not.toContain(`answer ${placeholder}`);
		expect(assistantJson).not.toContain(`path ${placeholder}`);
		expect(assistantJson).not.toContain(`intent ${placeholder}`);
		// Opaque thinking is never walked: placeholder-shaped bytes survive unchanged.
		expect(assistantJson).toContain(`reason ${placeholder}`);
		expect(assistantJson).not.toContain(`reason ${secret}`);
		// Model-generated summaries are restored.
		expect((restored[2] as { summary: string }).summary).toBe(`branch ${secret}`);
		expect((restored[3] as { summary: string; shortSummary?: string }).summary).toBe(`compact ${secret}`);
		expect((restored[3] as { summary: string; shortSummary?: string }).shortSummary).toBe(`short ${secret}`);
		// The user message is persisted raw and never walked: a literal placeholder-shaped token
		// survives byte-identical (same reference) rather than being turned into the secret.
		expect(restored[0]).toBe(userMsg);
	});

	it("restores compactionSummary block text while leaving legacy image bytes intact", () => {
		const secret = "BLOCKS_SECRET_TOKEN_456";
		const obfuscator = new SecretObfuscator([{ type: "plain", origin: "config", content: secret }]);
		const placeholder = obfuscator.obfuscate(secret);
		const imageData = `frame${secret}bytes==`;
		const message: AgentMessage = {
			role: "compactionSummary",
			summary: `summary ${placeholder}`,
			tokensBefore: 0,
			blocks: [
				{ type: "text", text: `archived ${placeholder}` },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			timestamp: 1,
		};

		const [restored] = deobfuscateAgentMessages(obfuscator, [message]) as [typeof message];
		const blocks = restored.blocks ?? [];
		const text = blocks[0];
		const image = blocks[1];
		// Archived text is restored to the real secret...
		expect(text.type === "text" && text.text).toBe(`archived ${secret}`);
		// ...while the opaque image bytes pass through untouched.
		expect(image.type === "image" && image.data).toBe(imageData);
	});
});
