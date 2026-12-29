import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage, completeSimple, ImageContent, Model, TextContent } from "@veyyon/ai";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { IMAGE_ATTACHMENT_DESCRIPTION_TYPE } from "@veyyon/coding-agent/session/agent-session-queue";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE } from "@veyyon/coding-agent/session/messages";
import {
	type CustomMessageFields,
	CustomMessages,
	type CustomMessagesHost,
} from "@veyyon/coding-agent/session/runtime/custom-messages";
import { ImageAttachments } from "@veyyon/coding-agent/session/runtime/image-attachments";
import type { VisionFallbackRegistry } from "@veyyon/coding-agent/utils/image-vision-fallback";
import { removeWithRetries } from "@veyyon/utils";

/** 1x1 red PNG, valid image bytes for normalization and vision fallback persistence. */
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const VISION_MODEL: Model<"openai-responses"> = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128000,
	maxTokens: 4096,
});

const TEXT_ONLY_MODEL: Model<"openai-responses"> = {
	...VISION_MODEL,
	id: "gpt-4.1-mini",
	name: "GPT-4.1 Mini",
	input: ["text"],
};

type Delivery =
	| { route: "steer" | "followUp"; message: AgentMessage }
	| { route: "next-turn"; message: CustomMessage; startTurn: boolean }
	| { route: "turn"; message: CustomMessage }
	| { route: "context"; message: AgentMessage }
	| { route: "prompt"; message: AgentMessage; text: string; prepend: AgentMessage[] | undefined };

interface HarnessOptions {
	artifactsDir: string;
	activeModel: Model<"openai-responses">;
	streaming?: boolean;
	descriptionText?: string;
	onVisionCall?: (info: { modelId: string; signal: AbortSignal | undefined }) => Promise<void> | void;
	onPromptAgentInitiated?: (message: CustomMessage) => Promise<void> | void;
}

class RecordingSessionHost implements CustomMessagesHost {
	streaming: boolean;
	abortController = new AbortController();
	drains = 0;
	readonly deliveries: Delivery[] = [];
	readonly sessionEntries: Array<{ customType: string | undefined }> = [];
	readonly visionCalls: Array<{ modelId: string; signal: AbortSignal | undefined }> = [];
	readonly normalizedMessages = new Set<AgentMessage>();
	readonly images: Pick<ImageAttachments, "normalizeMessage" | "describeImages">;
	readonly #onPromptAgentInitiated?: (message: CustomMessage) => Promise<void> | void;

	readonly nextTurn = {
		queue: (message: CustomMessage, startTurn: boolean): void => {
			this.deliveries.push({ route: "next-turn", message, startTurn });
		},
	};
	readonly queue = {
		enqueue: (message: AgentMessage, mode: "steer" | "followUp"): void => {
			this.deliveries.push({ route: mode, message });
		},
		scheduleDrain: (): void => {
			this.drains++;
		},
	};
	readonly agent = {
		appendMessage: (message: AgentMessage): void => {
			this.deliveries.push({ route: "context", message });
		},
	};
	readonly sessionStore = {
		appendCustomMessageEntry: (customType: string | undefined): string => {
			this.sessionEntries.push({ customType });
			return `entry-${this.sessionEntries.length}`;
		},
	};

	constructor(options: HarnessOptions) {
		this.streaming = options.streaming ?? false;
		this.#onPromptAgentInitiated = options.onPromptAgentInitiated;
		const descriptionText = options.descriptionText ?? "A solid red square.";
		const completeImpl: typeof completeSimple = async (model, _context, streamOptions): Promise<AssistantMessage> => {
			const call = { modelId: model.id, signal: streamOptions?.signal };
			this.visionCalls.push(call);
			if (options.onVisionCall) {
				await options.onVisionCall(call);
			}
			if (streamOptions?.signal?.aborted) {
				return {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...emptyUsage(), input: 0, output: 0, totalTokens: 0 },
					stopReason: "aborted",
					timestamp: Date.now(),
					content: [],
				};
			}
			return {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...emptyUsage(), input: 1, output: 1, totalTokens: 2 },
				stopReason: "stop",
				timestamp: Date.now(),
				content: [{ type: "text", text: descriptionText }],
			};
		};
		const modelRegistry: VisionFallbackRegistry = {
			getAvailable: () => [TEXT_ONLY_MODEL, VISION_MODEL],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		};
		const attachments = new ImageAttachments({
			model: () => options.activeModel,
			messages: () => [],
			settings: Settings.isolated(),
			modelRegistry,
			localProtocol: {
				getArtifactsDir: () => options.artifactsDir,
				getSessionId: () => "skill-image-session",
			},
			telemetry: () => undefined,
			sessionId: () => "skill-image-session",
			completeImpl,
		});
		this.images = {
			normalizeMessage: async <T extends AgentMessage>(message: T): Promise<T> => {
				const normalized = await attachments.normalizeMessage(message);
				this.normalizedMessages.add(normalized);
				return normalized;
			},
			describeImages: (images, signal) => attachments.describeImages(images, signal),
		};
	}

	startupHydration(): Promise<void> {
		return Promise.resolve();
	}
	isStreaming(): boolean {
		return this.streaming;
	}
	defersAgentInitiatedTurns(): boolean {
		return false;
	}
	abortSignal(): AbortSignal {
		return this.abortController.signal;
	}
	async promptAgentInitiated(message: CustomMessage): Promise<void> {
		if (this.#onPromptAgentInitiated) {
			await this.#onPromptAgentInitiated(message);
		}
		this.deliveries.push({ route: "turn", message });
	}
	async promptWithMessage(
		message: AgentMessage,
		text: string,
		options: { prependMessages?: AgentMessage[] },
	): Promise<void> {
		this.deliveries.push({ route: "prompt", message, text, prepend: options.prependMessages });
	}
	keywordNotices(text: string): CustomMessage[] {
		if (!text.includes("ultrathink")) return [];
		return [
			{
				role: "custom",
				customType: "ultrathink-notice",
				content: "Think carefully.",
				display: false,
				attribution: "user",
				timestamp: 0,
			},
		];
	}
}

function makeSkillPrompt(
	overrides?: Partial<CustomMessageFields<{ name: string; args: string }>>,
): CustomMessageFields<{ name: string; args: string }> {
	const image: ImageContent = {
		type: "image",
		data: RED_1X1_PNG_BASE64,
		mimeType: "image/png",
	};
	return {
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: [{ type: "text", text: "Expanded skill. Describe the pasted image." }, image],
		display: true,
		attribution: "user",
		details: { name: "review", args: "describe" },
		...overrides,
	};
}

function descriptionBlocksText(message: AgentMessage): string {
	if (message.role !== "custom" || !Array.isArray(message.content)) return "";
	return message.content
		.filter((part): part is TextContent => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

function expectHiddenImageDescription(message: AgentMessage, expectedSnippet: string): void {
	expect(message.role).toBe("custom");
	if (message.role !== "custom") throw new Error("expected custom message");
	expect(message.customType).toBe(IMAGE_ATTACHMENT_DESCRIPTION_TYPE);
	expect(message.display).toBe(false);
	expect(message.attribution).toBe("user");
	const text = descriptionBlocksText(message);
	expect(text).toContain('path="local://');
	expect(text).toContain(expectedSnippet);
}

function expectEmbeddedImageDescription(message: AgentMessage, expectedSnippet: string): void {
	expect(message.role).toBe("custom");
	if (message.role !== "custom" || !Array.isArray(message.content)) {
		throw new Error("expected custom message with array content");
	}
	expect(message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
	const images = message.content.filter((part): part is ImageContent => part.type === "image");
	expect(images).toHaveLength(1);
	const textParts = message.content.filter((part): part is TextContent => part.type === "text");
	expect(textParts[0]?.text).toBe("Expanded skill. Describe the pasted image.");
	const combinedText = textParts.map(part => part.text).join("\n");
	expect(combinedText).toContain('path="local://');
	expect(combinedText).toContain(expectedSnippet);
}

describe("CustomMessages skill image description", () => {
	let artifactsDir: string;

	beforeEach(async () => {
		artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-image-desc-"));
	});

	afterEach(async () => {
		await removeWithRetries(artifactsDir);
	});

	it("normalizes pasted image and prepends hidden description notice on idle user-invoked skill prompt for text-only model", async () => {
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			descriptionText: "A red square icon.",
		});
		const customMessages = new CustomMessages(host);

		await customMessages.prompt(makeSkillPrompt({ details: { name: "review", args: "ultrathink inspect" } }));

		expect(host.visionCalls.map(c => c.modelId)).toEqual([VISION_MODEL.id]);
		expect(host.deliveries).toHaveLength(1);
		const delivery = host.deliveries[0];
		expect(delivery.route).toBe("prompt");
		if (delivery.route !== "prompt") throw new Error("expected prompt route");

		expect(host.normalizedMessages.has(delivery.message)).toBe(true);
		expect(delivery.message.role).toBe("custom");
		if (delivery.message.role === "custom" && Array.isArray(delivery.message.content)) {
			const images = delivery.message.content.filter((part): part is ImageContent => part.type === "image");
			expect(images).toHaveLength(1);
		} else {
			throw new Error("expected custom message with array content");
		}

		expect(delivery.prepend).toHaveLength(2);
		expect(delivery.prepend?.[0]).toMatchObject({ customType: "ultrathink-notice" });
		expectHiddenImageDescription(delivery.prepend![1]!, "A red square icon.");
	});

	it("embeds vision description into a single queued skill entry for queueOnly delivery so one-at-a-time queues never split it", async () => {
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			descriptionText: "Queued screenshot.",
		});
		const customMessages = new CustomMessages(host);

		await customMessages.prompt(makeSkillPrompt({ details: { name: "review", args: "ultrathink queue" } }), {
			queueOnly: true,
			streamingBehavior: "followUp",
			queueChipText: "/review queue",
		});

		expect(host.visionCalls.map(c => c.modelId)).toEqual([VISION_MODEL.id]);
		expect(host.deliveries.map(d => d.route)).toEqual(["followUp", "followUp"]);

		const [keywordNotice, skillMessage] = host.deliveries;
		expect(keywordNotice.message).toMatchObject({ customType: "ultrathink-notice" });
		expect(skillMessage.message).toMatchObject({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			details: { name: "review", args: "ultrathink queue", __queueChipText: "/review queue" },
		});
		expectEmbeddedImageDescription(skillMessage.message, "Queued screenshot.");
		expect(
			host.deliveries.some(
				d => d.message.role === "custom" && d.message.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
			),
		).toBe(false);
	});

	it.each(["steer", "followUp"] as const)(
		"embeds vision description into a single queued skill entry when streaming as %s so one-at-a-time never delivers a bare description",
		async behavior => {
			const host = new RecordingSessionHost({
				artifactsDir,
				activeModel: TEXT_ONLY_MODEL,
				streaming: true,
				descriptionText: `Streaming ${behavior} image.`,
			});
			const customMessages = new CustomMessages(host);

			await customMessages.prompt(makeSkillPrompt(), {
				streamingBehavior: behavior,
				queueChipText: `/review ${behavior}`,
			});

			expect(host.visionCalls.map(c => c.modelId)).toEqual([VISION_MODEL.id]);
			expect(host.deliveries.map(d => d.route)).toEqual([behavior]);
			expect(host.drains).toBe(1);

			const [skillMessage] = host.deliveries;
			expect(skillMessage.message).toMatchObject({
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				details: { name: "review", args: "describe", __queueChipText: `/review ${behavior}` },
			});
			expectEmbeddedImageDescription(skillMessage.message, `Streaming ${behavior} image.`);
		},
	);

	it("starts an idle turn when a streaming session becomes idle while vision description is pending", async () => {
		const visionStarted = Promise.withResolvers<void>();
		const allowVisionFinish = Promise.withResolvers<void>();
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			streaming: true,
			descriptionText: "Finished while streaming ended.",
			onVisionCall: async () => {
				visionStarted.resolve();
				await allowVisionFinish.promise;
			},
		});
		const customMessages = new CustomMessages(host);

		const pendingPrompt = customMessages.prompt(
			makeSkillPrompt({ details: { name: "review", args: "ultrathink go" } }),
			{
				streamingBehavior: "followUp",
				queueChipText: "/review go",
			},
		);

		await visionStarted.promise;
		// Active turn finishes before vision completion resolves.
		host.streaming = false;
		allowVisionFinish.resolve();
		await pendingPrompt;

		expect(host.visionCalls.map(c => c.modelId)).toEqual([VISION_MODEL.id]);
		expect(host.deliveries).toHaveLength(1);
		const delivery = host.deliveries[0];
		expect(delivery.route).toBe("prompt");
		if (delivery.route !== "prompt") throw new Error("expected idle prompt route");
		expect(host.normalizedMessages.has(delivery.message)).toBe(true);
		expect(delivery.message).toMatchObject({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			details: { name: "review", args: "ultrathink go" },
		});
		expect(delivery.prepend).toHaveLength(2);
		expect(delivery.prepend?.[0]).toMatchObject({ customType: "ultrathink-notice" });
		expectHiddenImageDescription(delivery.prepend![1]!, "Finished while streaming ended.");
	});

	it("cancels pending vision completion and starts no turn when aborted during idle prompt()", async () => {
		const visionStarted = Promise.withResolvers<void>();
		const visionReleased = Promise.withResolvers<void>();
		let observedSignal: AbortSignal | undefined;
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			streaming: false,
			onVisionCall: async ({ signal }) => {
				observedSignal = signal;
				visionStarted.resolve();
				if (signal && !signal.aborted) {
					signal.addEventListener("abort", () => visionReleased.resolve(), { once: true });
				} else {
					visionReleased.resolve();
				}
				await visionReleased.promise;
			},
		});
		const customMessages = new CustomMessages(host);

		const pendingPrompt = customMessages.prompt(makeSkillPrompt());
		await visionStarted.promise;

		// Abort the session and rotate the controller as AgentSession.abort() does.
		host.abortController.abort("user interrupt");
		host.abortController = new AbortController();

		await pendingPrompt;

		expect(observedSignal).toBeDefined();
		expect(observedSignal?.aborted).toBe(true);
		expect(host.deliveries).toEqual([]);
	});

	it("cancels pending vision completion and delivers nothing when aborted during streaming prompt()", async () => {
		const visionStarted = Promise.withResolvers<void>();
		const visionReleased = Promise.withResolvers<void>();
		let observedSignal: AbortSignal | undefined;
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			streaming: true,
			onVisionCall: async ({ signal }) => {
				observedSignal = signal;
				visionStarted.resolve();
				if (signal && !signal.aborted) {
					signal.addEventListener("abort", () => visionReleased.resolve(), { once: true });
				} else {
					visionReleased.resolve();
				}
				await visionReleased.promise;
			},
		});
		const customMessages = new CustomMessages(host);

		const pendingPrompt = customMessages.prompt(makeSkillPrompt(), {
			streamingBehavior: "steer",
			queueChipText: "/review aborted",
		});
		await visionStarted.promise;

		host.abortController.abort("user interrupt");
		host.streaming = false;
		host.abortController = new AbortController();

		await pendingPrompt;

		expect(observedSignal?.aborted).toBe(true);
		expect(host.deliveries).toEqual([]);
	});

	it("handles direct image-bearing send() across streaming queue, idle turn, and idle append", async () => {
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
			streaming: true,
			descriptionText: "Direct send screenshot.",
		});
		const customMessages = new CustomMessages(host);

		// Streaming steer: embedded in a single queued entry.
		expect(await customMessages.send(makeSkillPrompt(), { deliverAs: "steer", queueChipText: "/review steer" })).toBe(
			false,
		);
		expect(host.deliveries.map(d => d.route)).toEqual(["steer"]);
		expectEmbeddedImageDescription(host.deliveries[0].message, "Direct send screenshot.");

		// Idle with triggerTurn: description embedded atomically into the single turn message (no separate context append).
		host.deliveries.length = 0;
		host.sessionEntries.length = 0;
		host.streaming = false;
		expect(await customMessages.send(makeSkillPrompt(), { triggerTurn: true })).toBe(true);
		expect(host.deliveries.map(d => d.route)).toEqual(["turn"]);
		expect(host.sessionEntries).toEqual([]);
		expectEmbeddedImageDescription(host.deliveries[0].message, "Direct send screenshot.");

		// Idle with deliverAs: "nextTurn" and triggerTurn: same atomic single turn message.
		host.deliveries.length = 0;
		host.sessionEntries.length = 0;
		expect(await customMessages.send(makeSkillPrompt(), { deliverAs: "nextTurn", triggerTurn: true })).toBe(true);
		expect(host.deliveries.map(d => d.route)).toEqual(["turn"]);
		expect(host.sessionEntries).toEqual([]);
		expectEmbeddedImageDescription(host.deliveries[0].message, "Direct send screenshot.");

		// Idle without triggerTurn: hidden description + skill message appended to context.
		host.deliveries.length = 0;
		host.sessionEntries.length = 0;
		expect(await customMessages.send(makeSkillPrompt())).toBe(false);
		expect(host.deliveries.map(d => d.route)).toEqual(["context", "context"]);
		expectHiddenImageDescription(host.deliveries[0].message, "Direct send screenshot.");
		expect(host.normalizedMessages.has(host.deliveries[1].message)).toBe(true);
	});

	it.each([undefined, "nextTurn"] as const)(
		"leaves no orphan description in history when idle send(deliverAs=%s, triggerTurn=true) aborts during turn setup",
		async deliverAs => {
			const host = new RecordingSessionHost({
				artifactsDir,
				activeModel: TEXT_ONLY_MODEL,
				streaming: false,
				descriptionText: "Should not persist on aborted turn setup.",
				onPromptAgentInitiated: async () => {
					throw new DOMException("Aborted during turn setup", "AbortError");
				},
			});
			const customMessages = new CustomMessages(host);

			await expect(customMessages.send(makeSkillPrompt(), { deliverAs, triggerTurn: true })).rejects.toThrow(
				"Aborted during turn setup",
			);

			expect(host.visionCalls.map(c => c.modelId)).toEqual([VISION_MODEL.id]);
			expect(host.deliveries).toEqual([]);
			expect(host.sessionEntries).toEqual([]);
		},
	);

	it("emits no companion notice for non-skill custom messages or agent-attributed skill messages", async () => {
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: TEXT_ONLY_MODEL,
		});
		const customMessages = new CustomMessages(host);

		await customMessages.prompt(makeSkillPrompt({ customType: "extension-note", attribution: "user" }));
		await customMessages.prompt(makeSkillPrompt({ attribution: "agent" }));
		await customMessages.prompt(makeSkillPrompt({ customType: "extension-note", attribution: "user" }), {
			queueOnly: true,
			streamingBehavior: "followUp",
		});

		expect(host.visionCalls).toEqual([]);
		expect(host.deliveries.map(d => d.route)).toEqual(["prompt", "prompt", "followUp"]);
		for (const delivery of host.deliveries) {
			if (delivery.route === "prompt") {
				expect(delivery.prepend).toBeUndefined();
			} else {
				expect(delivery.message).not.toMatchObject({ customType: IMAGE_ATTACHMENT_DESCRIPTION_TYPE });
			}
		}
	});

	it("emits no companion notice for vision-capable models on idle or queued skill prompts", async () => {
		const host = new RecordingSessionHost({
			artifactsDir,
			activeModel: VISION_MODEL,
		});
		const customMessages = new CustomMessages(host);

		await customMessages.prompt(makeSkillPrompt());
		await customMessages.prompt(makeSkillPrompt(), {
			queueOnly: true,
			streamingBehavior: "steer",
		});

		expect(host.visionCalls).toEqual([]);
		expect(host.deliveries.map(d => d.route)).toEqual(["prompt", "steer"]);
		const [idleDelivery, queuedDelivery] = host.deliveries;
		if (idleDelivery.route !== "prompt") throw new Error("expected prompt route");
		expect(idleDelivery.prepend).toBeUndefined();
		expect(host.normalizedMessages.has(idleDelivery.message)).toBe(true);
		expect(host.normalizedMessages.has(queuedDelivery.message)).toBe(true);
		expect(queuedDelivery.message).toMatchObject({ customType: SKILL_PROMPT_MESSAGE_TYPE });
	});
});
