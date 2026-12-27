import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type Agent,
	type AgentSideConnection,
	type AuthenticateRequest,
	type AuthenticateResponse,
	type AuthMethod,
	type AvailableCommand,
	type ClientCapabilities,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type CreateElicitationResponse,
	type ElicitationContentValue,
	type ElicitationPropertySchema,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type McpServer,
	type NewSessionRequest,
	type NewSessionResponse,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionConfigOption,
	type SessionInfo,
	type SessionModeState,
	type SessionNotification,
	type SessionUpdate,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SetSessionModeResponse,
	type Usage,
} from "@agentclientprotocol/sdk";
import type { AgentToolResult } from "@veyyon/agent-core";
import { BlobStore, blobsDirForSessionDir, resolveImageDataSync } from "@veyyon/kernel/session/blob-store";
import { readBranchMessagesForReplay } from "@veyyon/kernel/session/session-context";
import type { SessionEntry, UsageStatistics } from "@veyyon/kernel/session/session-entries";
import type { SessionInfo as StoredSessionInfo } from "@veyyon/kernel/session/session-listing";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	clampLow,
	errorMessage,
	getBlobsDir,
	isEnoent,
	logger,
	normalizePathForComparison,
	VERSION,
} from "@veyyon/utils";
import { formatModelString } from "../../config/model-resolver";
import { Settings } from "../../config/settings";
import { disableProvider, enableProvider, reset as resetCapabilities } from "../../discovery/capability";
import type { SourceMeta } from "../../discovery/capability/types";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import { loadAllExtensions } from "../../extensibility/extension-state/state-manager";
import {
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	getExtensionUISelectOptionLabel,
} from "../../extensibility/extensions";
import { sessionCommandActions, sessionExtensionActions } from "../../extensibility/extensions/session-actions";
import { buildSkillPromptMessage, parseSkillInvocation } from "../../extensibility/skills";
import { loadSlashCommands } from "../../extensibility/slash-commands";
// The owning module, not the `internal-urls` barrel: the barrel re-exports every protocol
// handler and reaches hundreds of modules.
import { listLocalPlanFileUrls } from "../../internal-urls/local-protocol";
import { type MCPLoadResult, MCPManager } from "../../mcp/manager";
import { mergeRuntimeMCPConfig, type RuntimeMCPConfig } from "../../mcp/runtime-config";
import type { McpConnectionStatusEvent } from "../../mcp/startup-events";
import { isMCPTimeoutEnabled, resolveMCPTimeoutMs } from "../../mcp/timeout";
import type { MCPServerConfig } from "../../mcp/types";
import { type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { DEFAULT_PLAN_FILE_URL } from "../../plan-mode/plan-file-url";
import { resolvePlanFilePath } from "../../plan-mode/plan-path";
import type { AgentSession } from "../../session/agent-session";
import { findLastAssistantMessage } from "../../session/agent-session-message-shapes";
import type { AgentSessionEvent } from "../../session/agent-session-types";
import {
	type BackgroundHandoff,
	BackgroundSessions,
	backgroundHandoff,
	type KeptSession,
} from "../../session/background-sessions";
import { isSilentAbort, SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../../session/messages";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands, toAcpAvailableCommands } from "../../slash-commands/available-commands";
import { DEFAULT_STT_MODEL_KEY, STT_MODEL_OPTIONS } from "../../speech/stt/models";
import {
	DEFAULT_TTS_LOCAL_MODEL_KEY,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_MODELS,
	TTS_LOCAL_VOICE_OPTIONS,
} from "../../speech/tts/models";
import { theme } from "../../theme/theme-binding";
import {
	configuredThinkingLevelsForModel,
	getConfiguredThinkingLevelMetadata,
	parseConfiguredThinkingLevel,
} from "../../thinking";
import { type ResolveParams, runResolveInvocation } from "../../tools/agent/resolve";
import { getLatestTodoPhasesSnapshotFromEntries, type TodoPhase } from "../../tools/agent/todo";
import {
	AUTONOMY_DESCRIPTION,
	AUTONOMY_LABEL,
	type AutonomyLevel,
	normalizeApprovalMode,
} from "../../tools/core/approval-modes";
import { ToolError } from "../../tools/core/tool-errors";
import { canonicalizeMessage } from "../../utils/thinking-display";
import { createAcpClientBridge } from "./acp-client-bridge";
import {
	buildTodoPlanUpdate,
	buildToolCallStartUpdate,
	extractAssistantMessageText,
	mapAgentSessionEventToAcpSessionUpdates,
	normalizeReplayToolArguments,
	toolEndNeedsStartArgs,
} from "./acp-event-mapper";
import { ACP_TERMINAL_AUTH_FLAG } from "./terminal-auth";

const ACP_DEFAULT_MODE_ID = "default";
const ACP_PLAN_MODE_ID = "plan";
const APPROVE_OPTION = "Approve and execute";
const REFINE_OPTION = "Refine plan";
const MODE_CONFIG_ID = "mode";
const APPROVAL_MODE_CONFIG_ID = "approval_mode";
const MODEL_CONFIG_ID = "model";
type AcpApprovalMode = Exclude<AutonomyLevel, "plan">;
const ACP_APPROVAL_MODES: readonly AcpApprovalMode[] = ["ask", "ask-command", "auto", "yolo"];
const ACP_APPROVAL_MODE_SET: ReadonlySet<string> = new Set(ACP_APPROVAL_MODES);
const ACP_MODEL_PROVIDER_PRIORITY: Readonly<Record<string, number>> = {
	"openai-codex": 0,
	anthropic: 1,
	"google-antigravity": 2,
	"opencode-go": 3,
	"opencode-zen": 3,
};
const THINKING_CONFIG_ID = "thinking";
const THINKING_OFF = "off";
const SESSION_PAGE_SIZE = 50;
const SPEECH_MODELS_LIST_METHOD = "speech.models.list";
/**
 * Delay between `session/new` (or `session/load` / `session/resume` /
 * `unstable_session/fork`) returning and the agent firing the first
 * notifications against the new session id. Mitigates Zed's
 * `Received session notification for unknown session` race — see
 * `#scheduleBootstrapUpdates`. Exported so the ACP test harness can
 * wait past this guard without hard-coding the literal.
 */
export const ACP_BOOTSTRAP_RACE_GUARD_MS = 50;
const ACP_CANCEL_CLEANUP_TIMEOUT_MS = 5_000;
const ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS = 250;
const ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES = 3;

type AgentImageContent = {
	type: "image";
	data: string;
	mimeType: string;
};

type PromptQueueState = {
	promise: Promise<void>;
	release: (() => void) | undefined;
};
type PromptLifecycleError = Error & { readonly code: "ACP_SESSION_CLOSED" };

type PromptTurnState = {
	cancelRequested: boolean;
	settled: boolean;
	/**
	 * Delivery of streamed assistant `error` chunks this turn (the mapper
	 * surfaces them as `agent_message_chunk`s). Resolves `true` once at least
	 * one error chunk reached the client — the `agent_end` error fallback in
	 * {@link AcpAgent##flushUnreportedTurnError} awaits it and stays silent on
	 * success, so a fallback racing an in-flight delivery can neither duplicate
	 * the error nor drop it when delivery fails.
	 */
	errorTextDelivery: Promise<boolean> | undefined;
	/**
	 * `abort()` is in-flight (or its bounded-timeout race). `undefined` while the turn is
	 * running normally and after cleanup completes. The turn occupies `record.promptTurn`
	 * for as long as either `!settled` or `cleanup` is set — that combined window is the
	 * "turn in flight" predicate (`isPromptTurnInFlight`) every consumer gates on.
	 */
	cleanup: Promise<void> | undefined;
	usageBaseline: UsageStatistics;
	unsubscribe: (() => void) | undefined;
	resolve: (value: PromptResponse) => void;
	reject: (reason?: unknown) => void;
	promise: Promise<PromptResponse>;
};

/**
 * A turn is "in flight" from the moment `prompt()` reserves the slot until `settled` is
 * true AND any cancel cleanup has completed. Fork/queue/event gating all depend on this
 * combined window — a settled-but-still-aborting turn is not safe to fork from, queue
 * onto, or forward late events for.
 */
function isPromptTurnInFlight(turn: PromptTurnState | undefined): turn is PromptTurnState {
	return turn !== undefined && (!turn.settled || turn.cleanup !== undefined);
}

type ManagedSessionRecord = {
	session: AgentSession;
	mcpManager: MCPManager | undefined;
	promptTurn: PromptTurnState | undefined;
	promptQueue: PromptQueueState;
	liveMessageId: string | undefined;
	/** Adopted external entries whose replay a client has not yet accepted, in branch order. */
	pendingExternalEntryIds: Set<string>;
	liveMessageProgress: { textEmitted: boolean; thoughtEmitted: boolean } | undefined;
	toolArgsById: Map<string, unknown>;
	extensionsConfigured: boolean;
	// Installed inside `#scheduleBootstrapUpdates` (post-race-guard); released
	// in `disposeSessionRecord`. Lives independent of any prompt turn.
	lifetimeUnsubscribe: (() => void) | undefined;
	closedError: PromptLifecycleError | undefined;
	promptEventHandlers: Set<Promise<void>>;
	extensionUserMessageTasks: Set<Promise<void>>;
	/**
	 * The handoff that moved this session to the background, while no client
	 * view shows it. Its turn keeps running and the pending `session/prompt`
	 * resolves when the turn ends, but no `session/update` is sent until a
	 * load or resume re-attaches it.
	 */
	background: KeptSession | undefined;
};

/** A session an ACP connection moved to the background. */
type BackgroundRecord = {
	record: ManagedSessionRecord;
	kept: KeptSession;
	/** Settles once the record is released after its turn ended; a reclaim leaves it nothing to release. */
	released: Promise<void>;
};

type ReplayableMessage = {
	role: string;
	content?: unknown;
	display?: boolean;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	details?: unknown;
	isError?: boolean;
};

type ReplayableToolItem = {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
	input?: unknown;
};

type MCPConfigMap = {
	[name: string]: MCPServerConfig;
};

type MCPSource = {
	provider: string;
	providerName: string;
	path: string;
	level: "project";
};

type MCPSourceMap = {
	[name: string]: MCPSource;
};

type CreateAcpSession = (cwd: string) => Promise<AgentSession>;

type AcpSpeechOption = {
	value: string;
	label: string;
	description?: string;
};

type AcpSpeechVoiceOption = {
	value: string;
	label: string;
};

type AcpSpeechTtsModelOption = AcpSpeechOption & {
	voices: AcpSpeechVoiceOption[];
};

function buildAcpSpeechModelsCatalog(): Record<string, unknown> {
	const voices = TTS_LOCAL_VOICE_OPTIONS.map(({ value, label }) => ({ value, label }));
	return {
		settings: {
			speechToTextModel: "stt.modelName",
			textToSpeechModel: "tts.localModel",
			textToSpeechVoice: "tts.localVoice",
			speechVoice: "speech.voice",
		},
		defaults: {
			speechToTextModel: DEFAULT_STT_MODEL_KEY,
			textToSpeechModel: DEFAULT_TTS_LOCAL_MODEL_KEY,
			voice: DEFAULT_TTS_VOICE,
		},
		speechToText: {
			setting: "stt.modelName",
			defaultValue: DEFAULT_STT_MODEL_KEY,
			models: STT_MODEL_OPTIONS.map(({ value, label, description }) => ({ value, label, description })),
		},
		textToSpeech: {
			modelSetting: "tts.localModel",
			voiceSetting: "tts.localVoice",
			speechVoiceSetting: "speech.voice",
			defaultModel: DEFAULT_TTS_LOCAL_MODEL_KEY,
			defaultVoice: DEFAULT_TTS_VOICE,
			models: TTS_LOCAL_MODELS.map(
				({ key, label, description, voices: modelVoices }): AcpSpeechTtsModelOption => ({
					value: key,
					label,
					description,
					voices: modelVoices.map(({ id, label: voiceLabel }) => ({ value: id, label: voiceLabel })),
				}),
			),
			voices,
		},
	};
}

function formatElicitationErrorReason(error: unknown): string {
	if (
		!(error instanceof Error) &&
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string" &&
		error.message.length > 0
	) {
		return error.message;
	}
	return errorMessage(error);
}

/**
 * Bridge a single ExtensionUIContext call to the ACP `unstable_createElicitation`
 * surface. Skills/extensions ask for one value at a time (a chosen option, a
 * confirmation, a piece of text), so every elicitation here uses a one-property
 * `value` schema; the caller narrows the resulting `ElicitationContentValue`
 * back to its concrete primitive type.
 *
 * `dialogOptions.signal` short-circuits the elicitation if it is already
 * aborted and races the in-flight request against the abort event. The SDK
 * exposes no `cancel_elicitation` surface for form-mode elicitations
 * (`unstable_completeElicitation` is URL-mode only), so the ACP request itself
 * keeps running on the client side until the user dismisses it — but
 * resolving the local promise unblocks the caller (matches the RPC mode
 * pattern in `requestRpcEditor`). The abort listener is removed once the
 * elicitation settles so that callers which reuse the same signal across many
 * elicitations (e.g. `ask` multi-select loops) don't accumulate listeners and
 * trip Node's `MaxListeners` warning.
 *
 * `dialogOptions.timeout` mirrors `RpcExtensionUIContext.#createDialogPromise`:
 * when the timer fires before the client responds, `onTimeout` is invoked and
 * the caller's promise resolves to the stub fallback. Late SDK responses that
 * arrive after abort/timeout — both rejections and successful `accept`s —
 * are dropped silently (no `logger.warn`) to keep operator logs clean.
 *
 * A client that rejects the request (JSON-RPC error, unrenderable schema,
 * closed transport) rejects the returned promise with that error as `cause`:
 * `undefined` means the user dismissed or cancelled the form (or abort/timeout
 * fired), and a failed request is not a user decision.
 */
async function elicitFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: "select" | "confirm" | "input",
	message: string,
	property: ElicitationPropertySchema,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<ElicitationContentValue | undefined> {
	const signal = dialogOptions?.signal;
	if (signal?.aborted) {
		return undefined;
	}
	const { promise, resolve, reject } = Promise.withResolvers<CreateElicitationResponse | undefined>();
	let settled = false;
	let timeoutId: NodeJS.Timeout | undefined;
	const settle = (done: () => void) => {
		if (settled) return;
		settled = true;
		if (timeoutId !== undefined) clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
		done();
	};
	const finish = (value: CreateElicitationResponse | undefined) => settle(() => resolve(value));
	const onAbort = () => finish(undefined);
	signal?.addEventListener("abort", onAbort, { once: true });
	if (dialogOptions?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			if (settled) return;
			try {
				dialogOptions.onTimeout?.();
			} catch (error) {
				// A throwing `onTimeout` must not leave the elicitation promise
				// pending — settle it via `finish` below regardless.
				logger.warn("ACP elicitation onTimeout threw", { sessionId, method, error });
			}
			finish(undefined);
		}, dialogOptions.timeout);
		// A long pending timeout alone shouldn't keep the event loop alive when
		// the rest of the agent has shut down — matches `job-manager.ts` /
		// `executor.ts` timer hygiene. Connection + session lifetimes keep the
		// loop alive on the happy path.
		timeoutId.unref();
	}
	connection
		.unstable_createElicitation({
			mode: "form",
			sessionId,
			message,
			requestedSchema: {
				type: "object",
				properties: { value: property },
				required: ["value"],
			},
		})
		.then(finish, error => {
			// Caller may already have moved on via abort/timeout; suppress noise.
			if (settled) return;
			logger.warn("ACP elicitation failed", { sessionId, method, error });
			const reason = formatElicitationErrorReason(error);
			settle(() => reject(new Error(`ACP client failed the ${method} elicitation: ${reason}`, { cause: error })));
		});
	const response = await promise;
	if (!isAcceptedElicitation(response) || !response.content) {
		return undefined;
	}
	return response.content.value;
}

/** Narrows a `CreateElicitationResponse` to the accepted-with-content branch; the SDK's `action: string` catch-all arm otherwise defeats literal narrowing on `action !== "accept"`. */
function isAcceptedElicitation(
	response: CreateElicitationResponse | undefined,
): response is Extract<CreateElicitationResponse, { action: "accept" }> {
	return response?.action === "accept";
}

/**
 * Build an {@link ExtensionUIContext} that translates skill/extension UI
 * requests into ACP elicitations against `connection` for the session
 * returned by `getSessionId()`. The id is read lazily at each elicitation
 * because `AgentSession.sessionId` is a getter over `sessionManager` state
 * that mutates when an extension command calls `ctx.newSession` /
 * `ctx.switchSession` — snapshotting it once at factory time would route
 * later elicitations to the pre-switch id. Live reads keep the bridge
 * symmetric with every other `sessionUpdate` call in this file
 * (`record.session.sessionId` is always evaluated at emit time).
 *
 * The non-elicitation surface (custom components, editor, theming,
 * terminal input) remains stubbed — ACP clients render those themselves
 * or not at all. Capability gating respects the client's `initialize`
 * advertisement.
 */
export function createAcpExtensionUiContext(
	connection: AgentSideConnection,
	getSessionId: () => string,
	clientCapabilities: ClientCapabilities | undefined,
): ExtensionUIContext {
	const supportsForm = clientCapabilities?.elicitation?.form != null;
	return {
		select: async (title, options, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"select",
				title,
				{ type: "string", enum: options.map(getExtensionUISelectOptionLabel) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		confirm: async (title, message, dialogOptions) => {
			if (!supportsForm) return false;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"confirm",
				message.trim().length > 0 ? `${title}\n\n${message}` : title,
				{ type: "boolean" },
				dialogOptions,
			);
			return typeof value === "boolean" ? value : false;
		},
		input: async (title, placeholder, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"input",
				title,
				// ACP's `StringPropertySchema` has no `placeholder` field, so we
				// surface the placeholder text as `description` — the closest
				// semantic field a client can render alongside the input.
				// Empty / whitespace-only placeholders are treated as absent.
				{ type: "string", ...(placeholder?.trim() ? { description: placeholder } : {}) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		notify: (message, type) => {
			logger.debug("ACP extension notification", { message, type });
		},
		onTerminalInput: () => () => {},
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setTitle: () => {},
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		get theme() {
			return theme;
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme changes are unavailable in ACP mode" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

export class AcpAgent implements Agent {
	#connection: AgentSideConnection;
	#initialSession: AgentSession | undefined;
	#createSession: CreateAcpSession;
	#runtimeMCPConfig: RuntimeMCPConfig | undefined;
	#sessions = new Map<string, ManagedSessionRecord>();
	/** Sessions this connection moved to the background, by ACP session id, until reclaimed or ended. */
	#backgrounded = new Map<string, BackgroundRecord>();
	/** Serializes per-session MCP tool refresh and commit transitions across concurrent load/resume calls. */
	#mcpCommitTail = new WeakMap<ManagedSessionRecord, Promise<void>>();
	#disposePromise: Promise<void> | undefined;
	#cleanupRegistered = false;
	#clientCapabilities: ClientCapabilities | undefined;
	#cancelCleanupTimeoutMs = ACP_CANCEL_CLEANUP_TIMEOUT_MS;
	#sessionDir: string | undefined;
	#blobs: BlobStore;

	constructor(
		connection: AgentSideConnection,
		createSession: CreateAcpSession,
		initialSession?: AgentSession,
		runtimeMCPConfig?: RuntimeMCPConfig,
		sessionDir?: string,
	) {
		this.#connection = connection;
		this.#initialSession = initialSession;
		this.#createSession = createSession;
		this.#runtimeMCPConfig = runtimeMCPConfig;
		this.#sessionDir = sessionDir ? path.resolve(sessionDir) : undefined;
		this.#blobs = new BlobStore(this.#sessionDir ? blobsDirForSessionDir(this.#sessionDir) : getBlobsDir());
	}

	setCancelCleanupTimeoutForTesting(timeoutMs: number): void {
		this.#cancelCleanupTimeoutMs = Math.max(1, timeoutMs);
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.#registerConnectionCleanup();
		this.#clientCapabilities = params.clientCapabilities;
		const authMethods: AuthMethod[] = [
			{
				id: "agent",
				name: "Use existing local credentials",
				description: "Authenticate via the provider keys/OAuth state already configured under ~/.veyyon.",
			},
		];
		if (params.clientCapabilities?.auth?.terminal === true) {
			authMethods.push({
				type: "terminal",
				id: "terminal",
				name: "Set up Veyyon in terminal",
				description: "Launch the veyyon TUI to add provider keys and select models.",
				args: [ACP_TERMINAL_AUTH_FLAG],
			});
		}
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: {
				name: "veyyon",
				title: "Veyyon",
				version: VERSION,
			},
			authMethods,
			agentCapabilities: {
				loadSession: true,
				mcpCapabilities: {
					http: true,
					sse: true,
				},
				promptCapabilities: {
					embeddedContext: true,
					image: true,
				},
				sessionCapabilities: {
					list: {},
					fork: {},
					resume: {},
					close: {},
				},
			},
		};
	}

	async authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse> {
		// ACP spec: `methodId` must be one of the methods advertised by `initialize`.
		// Reject anything else so malformed clients fail fast rather than appearing
		// authenticated and surfacing a downstream model failure later.
		const supportsTerminalAuth = this.#clientCapabilities?.auth?.terminal === true;
		const validMethods = supportsTerminalAuth ? ["agent", "terminal"] : ["agent"];
		if (!validMethods.includes(params.methodId)) {
			throw new Error(`Unknown ACP auth method: ${params.methodId}`);
		}
		return {};
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		assertAbsoluteCwd(params.cwd);
		const record = await this.#createNewSessionRecord(params.cwd, params.mcpServers);
		const response: NewSessionResponse = {
			sessionId: record.session.sessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.session.sessionId);
		return response;
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		assertAbsoluteCwd(params.cwd);
		const { record, openedFromDisk } = await this.#loadManagedSession(
			params.sessionId,
			params.cwd,
			params.mcpServers,
			true,
		);
		try {
			for (const id of await record.session.refreshExternalTurn()) record.pendingExternalEntryIds.add(id);
			await this.#replaySessionHistory(record);
		} catch (error) {
			if (openedFromDisk) {
				try {
					await this.#closeManagedSession(record.session.sessionId, record);
				} catch (cleanupError) {
					logger.warn("Failed to close freshly loaded ACP session after load error", {
						sessionId: record.session.sessionId,
						error: cleanupError,
					});
				}
			}
			throw error;
		}
		const response: LoadSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.session.sessionId);
		return response;
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		if (params.cwd) {
			assertAbsoluteCwd(params.cwd);
		}
		for (const record of this.#sessions.values()) {
			await record.session.sessionManager.flush();
		}
		const sessions = await listStoredSessions(params.cwd ?? undefined, this.#sessionDir);
		const offset = parseCursor(params.cursor ?? undefined);
		const paged = sessions.slice(offset, offset + SESSION_PAGE_SIZE);
		const nextOffset = offset + paged.length;
		return {
			sessions: paged.map(session => toSessionInfo(session)),
			nextCursor: nextOffset < sessions.length ? String(nextOffset) : undefined,
		};
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		assertAbsoluteCwd(params.cwd);
		const { record } = await this.#loadManagedSession(params.sessionId, params.cwd, params.mcpServers ?? []);
		const response: ResumeSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.session.sessionId, true);
		return response;
	}

	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		assertAbsoluteCwd(params.cwd);
		const record = await this.#forkManagedSession(params);
		const response: ForkSessionResponse = {
			sessionId: record.session.sessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.session.sessionId, true);
		return response;
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const record = this.#sessions.get(params.sessionId);
		if (!record) {
			return {};
		}
		await this.#closeManagedSession(params.sessionId, record);
		return {};
	}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		this.#applyModeChange(record.session, params.modeId);
		await this.#connection.sessionUpdate({
			sessionId: record.session.sessionId,
			update: this.#buildCurrentModeUpdate(record.session),
		});
		await this.#pushConfigOptionUpdate(record);
		return {};
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		const configId = params.configId;
		const value: unknown = params.value;
		if (typeof value === "boolean") {
			throw new Error(`Unsupported boolean ACP config option: ${configId}`);
		}
		if (typeof value !== "string") {
			throw new Error(`Invalid ACP config option value for ${configId}: expected string`);
		}

		switch (configId) {
			case MODE_CONFIG_ID:
				this.#applyModeChange(record.session, value);
				break;
			case APPROVAL_MODE_CONFIG_ID:
				setApprovalModeById(record.session, value);
				break;
			case MODEL_CONFIG_ID:
				await this.#setModelById(record.session, value);
				break;
			case THINKING_CONFIG_ID:
				setThinkingLevelById(record.session, value);
				break;
			default:
				throw new Error(`Unknown ACP config option: ${configId}`);
		}

		// When mode is changed via the generic config-option API, mirror the
		// `current_mode_update` notification that `setSessionMode` emits so
		// ACP clients tracking session-mode state see a consistent transition.
		if (configId === MODE_CONFIG_ID) {
			await this.#connection.sessionUpdate({
				sessionId: record.session.sessionId,
				update: this.#buildCurrentModeUpdate(record.session),
			});
		}

		// For `thinking` the lifetime subscription pushes post-bootstrap; only
		// push here when it's not yet installed so pre-bootstrap callers still
		// see the change without a post-bootstrap duplicate.
		const thinkingHandledBySubscription = configId === THINKING_CONFIG_ID && record.lifetimeUnsubscribe !== undefined;
		if (!thinkingHandledBySubscription) {
			await this.#pushConfigOptionUpdate(record);
		}
		return { configOptions: this.#buildConfigOptions(record.session) };
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		const activeTurn = record.promptTurn;
		if (activeTurn && !activeTurn.settled && record.session.isStreaming) {
			// New prompt arrived while the previous turn is still in-flight (e.g. the
			// client sent a message immediately after pressing stop, before or without
			// a preceding session/cancel notification). Implicitly cancel the running
			// turn so the new prompt can queue behind the abort cleanup — identical to
			// what cancel() does when called explicitly. #beginCancelCleanup is
			// idempotent, so a concurrent session/cancel notification is harmless.
			// Mirror cancel()'s timeout handling: if abort() hangs past the cleanup
			// timeout, close the managed session instead of leaving it registered
			// with a still-streaming AgentSession. The queued prompt below observes
			// the same cleanup rejection and fails accordingly.
			this.#beginCancelCleanup(record, activeTurn).catch(async (error: unknown) => {
				logger.warn("ACP cancel cleanup timed out; closing session", {
					sessionId: record.session.sessionId,
					error,
				});
				await this.#closeManagedSession(params.sessionId, record);
			});
		}
		const pendingPrompt = Promise.withResolvers<PromptResponse>();
		// A cancel response must not wait for preflight I/O. The queue still holds
		// the next prompt until that I/O and the cancelled turn have drained.
		this.#queuePrompt(record, async () => {
			const previousTurn = record.promptTurn;
			if (previousTurn) {
				// Wait for any prompt that's still settling or whose cancel cleanup is
				// still in flight. We deliberately swallow the prompt rejection (the
				// owning caller already received it) but let cleanup rejections
				// propagate — a timed-out cancel must fail this queued prompt instead
				// of letting it run on a session that is about to be closed.
				await previousTurn.promise.catch(() => undefined);
				await previousTurn.cleanup;
			}
			throwIfRecordClosed(record);

			const converted = convertPromptBlocks(params.prompt);
			record.promptTurn = {
				cancelRequested: false,
				settled: false,
				errorTextDelivery: undefined,
				cleanup: undefined,
				usageBaseline: cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
				unsubscribe: undefined,
				resolve: pendingPrompt.resolve,
				reject: pendingPrompt.reject,
				promise: pendingPrompt.promise,
			};
			const promptTurn = record.promptTurn;
			try {
				for (const id of await record.session.refreshExternalTurn()) record.pendingExternalEntryIds.add(id);
				// Adoption commits session usage before replay can yield to cancellation.
				promptTurn.usageBaseline = cloneUsageStatistics(record.session.sessionManager.getUsageStatistics());
				if (!promptTurn.settled) await this.#replayPendingExternalHistory(record);
				throwIfRecordClosed(record);
			} catch (error: unknown) {
				finishPrompt(record, undefined, error);
				return await pendingPrompt.promise;
			}
			// Cancellation also applies while the disk refresh is in flight.
			if (promptTurn.settled) return await pendingPrompt.promise;

			record.promptTurn.unsubscribe = record.session.subscribe(event => {
				this.#trackPromptEvent(record, event);
			});

			this.#runPromptOrCommand(record, converted.text, converted.images).catch((error: unknown) => {
				finishPrompt(record, undefined, error);
			});

			return await pendingPrompt.promise;
		}).catch(pendingPrompt.reject);
		return await pendingPrompt.promise;
	}

	async #queuePrompt(record: ManagedSessionRecord, run: () => Promise<PromptResponse>): Promise<PromptResponse> {
		const nextQueue = Promise.withResolvers<void>();
		const releaseQueue = nextQueue.resolve;
		const previousQueue = record.promptQueue;
		record.promptQueue = {
			promise: nextQueue.promise,
			release: releaseQueue,
		};
		try {
			await previousQueue.promise;
			throwIfRecordClosed(record);
			return await run();
		} finally {
			releaseQueue();
			if (record.promptQueue.release === releaseQueue) {
				record.promptQueue.release = undefined;
			}
		}
	}

	#trackPromptEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		const handling = this.#handlePromptEvent(record, event).catch((error: unknown) => {
			logger.warn("ACP prompt event handler failed", { error });
		});
		record.promptEventHandlers.add(handling);
		void handling.finally(() => {
			record.promptEventHandlers.delete(handling);
		});
	}

	async #runPromptOrCommand(record: ManagedSessionRecord, text: string, images: AgentImageContent[]): Promise<void> {
		const skillResult = await tryRunSkillCommand(record, text);
		if (skillResult) {
			return;
		}

		const builtinResult = await executeAcpBuiltinSlashCommand(text, {
			session: record.session,
			sessionManager: record.session.sessionManager,
			settings: record.session.settings,
			cwd: record.session.sessionManager.getCwd(),
			output: output => this.#emitCommandOutput(record, output),
			refreshCommands: () => this.#emitAvailableCommandsUpdate(record),
			reloadPlugins: () => this.#reloadPluginState(record),
			notifyTitleChanged: async () => {
				await this.#connection.sessionUpdate({
					sessionId: record.session.sessionId,
					update: {
						sessionUpdate: "session_info_update",
						title: record.session.sessionName,
						updatedAt: new Date().toISOString(),
					},
				});
			},
			notifyConfigChanged: async () => {
				await this.#pushConfigOptionUpdate(record);
			},
			notifyTodoChanged: phases => this.#emitTodoPlan(record.session.sessionId, phases),
		});
		if (builtinResult !== false) {
			if ("prompt" in builtinResult) {
				await record.session.prompt(builtinResult.prompt, { images });
				return;
			}
			const promptTurn = record.promptTurn;
			finishPrompt(record, {
				stopReason: "end_turn",
				usage: buildTurnUsage(
					promptTurn?.usageBaseline ?? cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
					record.session.sessionManager.getUsageStatistics(),
				),
			});
			return;
		}

		const extensionPromptBaseline = new Set(record.extensionUserMessageTasks);
		const agentInvoked = await record.session.prompt(text, { images });
		// Extension and custom-TS commands are handled locally inside session.prompt().
		// An ACP extension command can still call pi.sendUserMessage(), which starts
		// an async nested prompt through the extension runtime. Keep the ACP turn
		// subscribed until those scheduled prompts and their event handlers drain;
		// only then is `false` proof that the slash command was purely local.
		if (!agentInvoked) {
			await waitForExtensionUserMessages(record, extensionPromptBaseline);
			await waitForPromptEventHandlers(record);
			finishPrompt(record, { stopReason: "end_turn" });
		}
	}

	async cancel(params: { sessionId: string }): Promise<void> {
		const record = this.#getSessionRecord(params.sessionId);
		const promptTurn = record.promptTurn;
		if (!promptTurn || promptTurn.settled) {
			return;
		}
		const cleanup = this.#beginCancelCleanup(record, promptTurn);
		try {
			await cleanup;
		} catch (error: unknown) {
			logger.warn("ACP cancel cleanup timed out; closing session", { sessionId: record.session.sessionId, error });
			await this.#closeManagedSession(record.session.sessionId, record);
		}
	}

	/**
	 * Transition a still-running turn into cancellation: mark intent, drop the live-event
	 * subscription, start the bounded `abort()` race, and resolve the ACP prompt response
	 * with `stopReason: "cancelled"` so the client sees acceptance immediately. The
	 * returned promise is the cleanup barrier — it resolves when `abort()` completes and
	 * rejects when the timeout fires. Idempotent: a second call returns the same barrier.
	 */
	#beginCancelCleanup(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		if (promptTurn.cleanup) {
			return promptTurn.cleanup;
		}
		promptTurn.cancelRequested = true;
		promptTurn.unsubscribe?.();
		const cleanup = this.#runCancelCleanup(record, promptTurn);
		promptTurn.cleanup = cleanup;
		finishPrompt(record, {
			stopReason: "cancelled",
			usage: buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
		});
		return cleanup;
	}

	async #runCancelCleanup(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => timeout.reject(new Error("ACP cancel cleanup timed out")),
			this.#cancelCleanupTimeoutMs,
		);
		try {
			await Promise.race([record.session.abort({ reason: USER_INTERRUPT_LABEL }), timeout.promise]);
		} finally {
			clearTimeout(timer);
			// Order matters: clear `cleanup` before evicting the slot so the slot-eviction
			// branch matches what `finishPrompt` saw if it ran first.
			promptTurn.cleanup = undefined;
			if (promptTurn.settled && record.promptTurn === promptTurn) {
				record.promptTurn = undefined;
			}
		}
	}

	async extMethod(method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		// Canonical ext methods are `_veyyon/*`; `_omp/*` is accepted for ACP
		// clients wired up before the rebrand.
		const canonical = method.startsWith("_omp/") ? `_veyyon/${method.slice("_omp/".length)}` : method;
		switch (canonical) {
			case SPEECH_MODELS_LIST_METHOD:
				return buildAcpSpeechModelsCatalog();
			case "_veyyon/sessions/listAll": {
				const limit = typeof params.limit === "number" ? clampLow(params.limit as number, 1, 5000) : 1000;
				const sessions = await listStoredSessions(undefined, this.#sessionDir);
				const sorted = sessions.slice(0, limit);
				return {
					sessions: sorted.map(s => toSessionInfo(s)),
					total: sessions.length,
				};
			}
			case "_veyyon/projects/list": {
				const sessions = await listStoredSessions(undefined, this.#sessionDir);
				const buckets = new Map<
					string,
					{ cwd: string; sessionCount: number; lastActivityAt: number; lastTitle: string }
				>();
				for (const s of sessions) {
					if (!s.cwd) continue;
					const ts = s.modified.getTime();
					const existing = buckets.get(s.cwd);
					if (existing) {
						existing.sessionCount += 1;
						if (ts > existing.lastActivityAt) {
							existing.lastActivityAt = ts;
							existing.lastTitle = s.title ?? "";
						}
					} else {
						buckets.set(s.cwd, {
							cwd: s.cwd,
							sessionCount: 1,
							lastActivityAt: ts,
							lastTitle: s.title ?? "",
						});
					}
				}
				const projects = Array.from(buckets.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
				return { projects, totalSessions: sessions.length };
			}
			case "_veyyon/chats/byCwd": {
				const cwd = typeof params.cwd === "string" ? (params.cwd as string) : undefined;
				if (!cwd) throw new Error("cwd required");
				const limit = typeof params.limit === "number" ? clampLow(params.limit as number, 1, 500) : 100;
				const sessions = await listStoredSessions(cwd, this.#sessionDir);
				const sorted = sessions.slice(0, limit);
				return { sessions: sorted.map(s => toSessionInfo(s)) };
			}
			case "_veyyon/usage": {
				const [firstRecord] = this.#sessions.values();
				const target = firstRecord?.session ?? this.#initialSession;
				if (!target) {
					return { reports: [] };
				}
				const reports = await target.fetchUsageReports();
				return { reports: reports ?? [] };
			}
			case "_veyyon/extensions": {
				const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
				const sm = await Settings.init();
				const extensions = await loadAllExtensions(cwd, sm.get("disabledExtensions"));
				return { extensions };
			}
			case "_veyyon/extensions/toggle": {
				const providerId = params.providerId;
				if (typeof providerId !== "string") throw new Error("providerId required");
				if (params.enabled === false) {
					disableProvider(providerId);
					return { enabled: false };
				}
				enableProvider(providerId);
				return { enabled: true };
			}
			case "_veyyon/sessions/background": {
				const sessionId = params.sessionId;
				if (typeof sessionId !== "string") throw new Error("sessionId required");
				return { background: this.#moveToBackground(sessionId) ?? null };
			}
			case "_veyyon/sessions/background/list":
				return { sessions: BackgroundSessions.global().list() };
			case "_veyyon/sessions/background/cancel": {
				const sessionId = params.sessionId;
				if (typeof sessionId !== "string") throw new Error("sessionId required");
				if (!(await BackgroundSessions.global().cancel(sessionId, USER_INTERRUPT_LABEL))) {
					throw new Error(`No background conversation ${sessionId}`);
				}
				return { sessionId };
			}
			default:
				throw new Error(`Unknown ACP ext method: ${method}`);
		}
	}

	async extNotification(_method: string, _params: { [key: string]: unknown }): Promise<void> {}

	get signal(): AbortSignal {
		return this.#connection.signal;
	}

	get closed(): Promise<void> {
		return this.#connection.closed;
	}

	#registerConnectionCleanup(): void {
		if (this.#cleanupRegistered) {
			return;
		}
		this.#cleanupRegistered = true;
		this.#connection.signal.addEventListener(
			"abort",
			() => {
				void this.#disposeAllSessions();
			},
			{ once: true },
		);
	}

	async #createNewSessionRecord(cwd: string, mcpServers: McpServer[]): Promise<ManagedSessionRecord> {
		this.#resolveMcpServerConfigs(mcpServers);
		const session = await this.#createSession(path.resolve(cwd));
		session.sessionManager.enableWriterLease();
		return await this.#registerPreparedSession(session, mcpServers, { ensureOnDisk: true });
	}

	async #loadManagedSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[],
		searchAcrossCwds = false,
	): Promise<{ record: ManagedSessionRecord; openedFromDisk: boolean }> {
		const active = this.#sessions.get(sessionId);
		if (active) {
			assertMatchingCwd(active.session, cwd);
			await this.#configureMcpServers(active, mcpServers);
			return { record: active, openedFromDisk: false };
		}

		const backgroundEntry = this.#backgrounded.get(sessionId);
		if (backgroundEntry) {
			assertMatchingCwd(backgroundEntry.record.session, cwd);
			let reclaimed: ManagedSessionRecord | undefined;
			const configured = await this.#configureMcpServers(backgroundEntry.record, mcpServers, {
				canCommit: () =>
					this.#backgrounded.get(sessionId) === backgroundEntry &&
					backgroundEntry.record.closedError === undefined,
				onCommit: () => {
					reclaimed = this.#reclaimBackgroundEntry(sessionId, backgroundEntry);
					return reclaimed !== undefined;
				},
			});
			if (configured && reclaimed) {
				return { record: reclaimed, openedFromDisk: false };
			}
			// Another load may have already reclaimed the session while MCP setup was in flight.
			// Check `#sessions` before awaiting `backgroundEntry.released`, because the real
			// `AgentSession.waitForQuiescence()` cannot observe the reclaim abort while awaiting
			// `waitForIdle()` during an active turn.
			const claimedMeanwhile = this.#sessions.get(sessionId);
			if (claimedMeanwhile) {
				assertMatchingCwd(claimedMeanwhile.session, cwd);
				await this.#configureMcpServers(claimedMeanwhile, mcpServers);
				return { record: claimedMeanwhile, openedFromDisk: false };
			}
			// Its turn ended (or its release began) while MCP setup was in flight.
			await backgroundEntry.released;
			const claimedAfterRelease = this.#sessions.get(sessionId);
			if (claimedAfterRelease) {
				assertMatchingCwd(claimedAfterRelease.session, cwd);
				await this.#configureMcpServers(claimedAfterRelease, mcpServers);
				return { record: claimedAfterRelease, openedFromDisk: false };
			}
		} else {
			// Its turn ended while the claim was being made: wait until its record is
			// released and its transcript closed, then open it from disk like any stored session.
			await this.#backgrounded.get(sessionId)?.released;
		}

		const storedSession = await this.#findStoredSessionById(sessionId, searchAcrossCwds ? undefined : cwd);
		if (!storedSession) {
			throw new Error(`ACP session not found: ${sessionId}`);
		}
		return {
			record: await this.#openStoredSession(storedSession, cwd, mcpServers, sessionId),
			openedFromDisk: true,
		};
	}

	async #forkManagedSession(params: ForkSessionRequest): Promise<ManagedSessionRecord> {
		this.#throwIfConnectionAborted();
		const mcpServers = params.mcpServers ?? [];
		this.#resolveMcpServerConfigs(mcpServers);
		const sourcePath = await this.#resolveForkSourceSessionPath(params.sessionId);
		const resolvedCwd = path.resolve(params.cwd);
		const session = await this.#createSession(resolvedCwd);
		let forkedManager: SessionManager | undefined;
		let forkedPath: string | undefined;
		try {
			forkedManager = await SessionManager.forkFrom(
				sourcePath,
				resolvedCwd,
				session.sessionManager.getSessionDir(),
				undefined,
				{ suppressBreadcrumb: true, writerLease: true },
			);
			forkedPath = forkedManager.getSessionFile();
			if (!forkedPath) {
				throw new Error(`ACP session fork failed: ${params.sessionId}`);
			}
			await forkedManager.closeAndTransferWriterLeaseTo(session.sessionManager);
			forkedManager = undefined;
			const success = await session.switchSession(forkedPath, {
				reason: "fork",
				previousSessionFile: sourcePath,
			});
			if (!success) {
				throw new Error(`ACP session fork was cancelled: ${params.sessionId}`);
			}
		} catch (error) {
			if (forkedManager) {
				await forkedManager.close().catch(() => undefined);
			}
			if (forkedPath) {
				await session.sessionManager.dropSession(forkedPath).catch(() => undefined);
			}
			await disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, { dropSessionFileOnFailure: forkedPath });
	}

	#throwIfConnectionAborted(): void {
		if (this.#connection.signal.aborted) {
			throw this.#connection.signal.reason ?? new Error("ACP connection closed");
		}
	}

	async #openStoredSession(
		storedSession: StoredSessionInfo,
		cwd: string,
		mcpServers: McpServer[],
		sessionId: string,
	): Promise<ManagedSessionRecord> {
		this.#throwIfConnectionAborted();
		this.#resolveMcpServerConfigs(mcpServers);
		const initialCwd = await resolveStoredSessionInitialCwd(storedSession.cwd, cwd);
		const session = await this.#createSession(initialCwd);
		session.sessionManager.enableWriterLease();
		try {
			this.#throwIfConnectionAborted();
			const success = await session.switchSession(storedSession.path);
			if (!success) {
				throw new Error(`ACP session load was cancelled: ${sessionId}`);
			}
			this.#throwIfConnectionAborted();
		} catch (error) {
			await disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers);
	}

	async #registerPreparedSession(
		session: AgentSession,
		mcpServers: McpServer[],
		options?: { ensureOnDisk?: boolean; dropSessionFileOnFailure?: string },
	): Promise<ManagedSessionRecord> {
		const record = createManagedSessionRecord(session);
		session.setClientBridge(createAcpClientBridge(this.#connection, session.sessionId, this.#clientCapabilities));
		// `record.lifetimeUnsubscribe` is installed in `#scheduleBootstrapUpdates`
		// so it shares the bootstrap race guard — see that comment for why.
		let createdSessionFile = options?.dropSessionFileOnFailure;
		try {
			this.#throwIfConnectionAborted();
			// Validate, connect, and activate MCP servers before materializing a new
			// transcript on disk or running extension `session_start` hooks, so a
			// rejected setup leaves neither a ghost transcript nor irreversible
			// extension side effects.
			await this.#configureMcpServers(record, mcpServers);
			this.#throwIfConnectionAborted();
			if (options?.ensureOnDisk) {
				await session.sessionManager.ensureOnDisk();
				createdSessionFile = session.sessionManager.getSessionFile();
				this.#throwIfConnectionAborted();
			}
			await this.#configureExtensions(record);
			this.#throwIfConnectionAborted();
			this.#sessions.set(session.sessionId, record);
			return record;
		} catch (error) {
			if (createdSessionFile) {
				await session.sessionManager.dropSession(createdSessionFile).catch(dropError => {
					logger.warn("Failed to remove unacknowledged ACP session file", {
						sessionFile: createdSessionFile,
						error: dropError,
					});
				});
			}
			await disposeSessionRecord(record);
			throw error;
		}
	}

	async #handleLifetimeEvent(record: ManagedSessionRecord, event: AgentSessionEvent): Promise<void> {
		if (event.type === "thinking_level_changed") {
			try {
				await this.#pushConfigOptionUpdate(record);
			} catch (error) {
				logger.warn("Failed to push thinking-level config_option_update", {
					sessionId: record.session.sessionId,
					error,
				});
			}
			return;
		}
		if (event.type === "cwd_changed") {
			// Every working-directory change lands here: `/move`, `/cwd` and the agent's `set_cwd` tool.
			// The session re-scoped its settings and prompt; the destination's file commands and plugins,
			// and the config options its settings select, are this host's to reload and re-advertise.
			try {
				await this.#reloadPluginState(record);
				await this.#pushConfigOptionUpdate(record);
			} catch (error) {
				logger.warn("Failed to refresh ACP session state after a cwd change", {
					sessionId: record.session.sessionId,
					cwd: event.cwd,
					error,
				});
			}
		}
	}

	#getSessionRecord(sessionId: string): ManagedSessionRecord {
		const record = this.#sessions.get(sessionId);
		if (!record) {
			if (this.#backgrounded.has(sessionId)) {
				throw new Error(`ACP session ${sessionId} is running in the background; load or resume it first`);
			}
			throw new Error(`Unsupported ACP session: ${sessionId}`);
		}
		return record;
	}

	/**
	 * Stop showing `sessionId` to the client and let its running turn finish.
	 * Resolves `undefined`, moving nothing, when the session is not streaming.
	 */
	#moveToBackground(sessionId: string): BackgroundHandoff | undefined {
		const record = this.#getSessionRecord(sessionId);
		if (!record.session.isStreaming) return undefined;
		const limit = record.session.settings.get("session.backgroundLimit");
		// Registered before the record detaches: an invalid limit throws while the client still drives it.
		const kept = BackgroundSessions.global().keep(record.session, limit);
		this.#sessions.delete(sessionId);
		record.background = kept;
		record.lifetimeUnsubscribe?.();
		record.lifetimeUnsubscribe = undefined;
		this.#backgrounded.set(sessionId, {
			record,
			kept,
			released: kept.settled.then(() => this.#releaseBackgrounded(sessionId, kept)),
		});
		return backgroundHandoff(kept, limit);
	}

	/** Re-attach `entry` atomically once all pre-reclaim checks and MCP setup succeeded; `undefined` if it already ended. */
	#reclaimBackgroundEntry(sessionId: string, entry: BackgroundRecord): ManagedSessionRecord | undefined {
		if (this.#backgrounded.get(sessionId) !== entry) return undefined;
		if (!BackgroundSessions.global().reclaim(entry.kept)) return undefined;
		this.#backgrounded.delete(sessionId);
		entry.record.background = undefined;
		this.#sessions.set(sessionId, entry.record);
		return entry.record;
	}

	/** Release the record `kept` belongs to once its turn ended, unless a load reclaimed it first. */
	async #releaseBackgrounded(sessionId: string, kept: KeptSession): Promise<void> {
		const entry = this.#backgrounded.get(sessionId);
		if (entry?.kept !== kept) return;
		this.#backgrounded.delete(sessionId);
		const { record } = entry;
		record.closedError ??= createPromptLifecycleError("ACP session ended in the background");
		// The `agent_end` handler answers the pending prompt with the turn's stop
		// reason. A stop at disposal can end the turn without one: answer it here.
		await waitForPromptEventHandlers(record);
		finishPrompt(record, { stopReason: "cancelled" });
		await disposeSessionRecord(record);
	}

	async #resolveForkSourceSessionPath(sessionId: string): Promise<string> {
		const loaded = this.#sessions.get(sessionId);
		if (loaded) {
			if (isPromptTurnInFlight(loaded.promptTurn)) {
				throw new Error(`ACP session fork is unavailable while a prompt is in progress: ${sessionId}`);
			}
			await loaded.session.sessionManager.flush();
			const sessionPath = loaded.session.sessionManager.getSessionFile();
			if (!sessionPath) {
				throw new Error(`ACP session cannot be forked before it is persisted: ${sessionId}`);
			}
			return sessionPath;
		}

		const storedSession = await this.#findStoredSessionById(sessionId);
		if (!storedSession) {
			throw new Error(`ACP session not found: ${sessionId}`);
		}
		return storedSession.path;
	}

	async #handlePromptEvent(record: ManagedSessionRecord, event: AgentSessionEvent): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!promptTurn || promptTurn.settled || promptTurn.cancelRequested) {
			return;
		}

		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			record.toolArgsById.set(event.toolCallId, event.args);
		}

		prepareLiveAssistantMessage(record, event);
		const imageDataCache = new Map<string, string>();
		const resolveImageDataForAcp = (data: string, mimeType: string | undefined): string => {
			const key = `${mimeType ?? ""}\u0000${data}`;
			const cached = imageDataCache.get(key);
			if (cached !== undefined) return cached;
			const resolved = resolveImageDataSync(this.#blobs, data);
			imageDataCache.set(key, resolved);
			return resolved;
		};
		const streamedAssistantError =
			event.type === "message_update" &&
			event.message.role === "assistant" &&
			event.assistantMessageEvent.type === "error";
		// A session in the background has no client view: its turn state is kept
		// current, and delivery resumes from the next event once it is reclaimed.
		const notifications = record.background
			? []
			: mapAgentSessionEventToAcpSessionUpdates(event, record.session.sessionId, {
					getMessageId: message => getLiveMessageId(record, message),
					getMessageProgress: message => getLiveMessageProgress(record, message),
					getToolArgs: toolCallId => record.toolArgsById.get(toolCallId),
					cwd: record.session.sessionManager.getCwd(),
					resolveImageData: resolveImageDataForAcp,
				});
		clearLiveAssistantMessageAfterEvent(record, event);
		for (const notification of notifications) {
			const delivery = this.#connection.sessionUpdate(notification);
			if (streamedAssistantError) {
				// Resolves true only once the error chunk actually reached the
				// client — a failed delivery keeps the agent_end fallback armed.
				const outcome = delivery.then(
					() => true,
					() => false,
				);
				const prior = promptTurn.errorTextDelivery;
				promptTurn.errorTextDelivery = prior ? Promise.all([prior, outcome]).then(([a, b]) => a || b) : outcome;
			}
			await delivery;
		}
		if (event.type === "tool_execution_end") {
			record.toolArgsById.delete(event.toolCallId);
		}

		if (event.type === "agent_end") {
			if (!record.background) {
				await this.#flushMissedFinalAssistantText(record, event);
				await this.#flushUnreportedTurnError(record, event);
				await this.#emitEndOfTurnUpdates(record);
			}
			await waitForAcpPromptIdle(record);
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
			finishPrompt(record, {
				stopReason: resolveStopReason(event, promptTurn.cancelRequested),
				usage: buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
		}
	}

	/**
	 * Deliver the final visible answer when the assistant `message_end` never
	 * reached this prompt turn's subscription. Session event handlers are
	 * fire-and-forget (`Agent#emit` does not await async listeners), and
	 * `agent_end` is flushed through the session's `#endInFlight` path while the
	 * assistant `message_end` fan-out can still be parked on extension delivery —
	 * so `agent_end` can overtake `message_end`. Once the turn finishes,
	 * `finishPrompt` unsubscribes and the fallback text emission in
	 * `mapAssistantMessageEnd` is lost for good: a client that only received
	 * `agent_thought_chunk`s stays stuck on the thinking block (#4902). The live
	 * message progress records whether visible text ever reached the client; if
	 * it has not, emit the last assistant message's text before the prompt
	 * resolves. A `message_end` that lands during the end-of-turn waits still
	 * takes the normal mapper path and sees `textEmitted` already set, so the
	 * answer is delivered exactly once.
	 */
	async #flushMissedFinalAssistantText(
		record: ManagedSessionRecord,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): Promise<void> {
		const progress = record.liveMessageProgress;
		if (!progress || progress.textEmitted) {
			return;
		}
		const lastAssistant = findLastAssistantMessage(event.messages);
		if (!lastAssistant) {
			return;
		}
		const text = extractAssistantMessageText(lastAssistant);
		if (text.length === 0) {
			return;
		}
		progress.textEmitted = true;
		await this.#connection.sessionUpdate({
			sessionId: record.session.sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: record.liveMessageId,
			},
		});
	}

	/**
	 * Surface a turn-fatal provider error that never reached the client. A
	 * request that fails before streaming any assistant events — e.g. GitHub
	 * Copilot's `HTTP 400 model_not_supported` after retries — emits only
	 * `agent_end` with an empty assistant message carrying `errorMessage`
	 * (`Agent#runLoop`'s catch), so no `message_update`/`message_end` ever maps
	 * to a session update and the client sees the turn end silently. Errors
	 * that did stream are tracked via {@link PromptTurnState.errorTextDelivery};
	 * the fallback awaits that delivery and re-sends only when it failed.
	 */
	async #flushUnreportedTurnError(
		record: ManagedSessionRecord,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): Promise<void> {
		const streamedDelivery = record.promptTurn?.errorTextDelivery;
		if (streamedDelivery && (await streamedDelivery)) {
			return;
		}
		const lastAssistant = findLastAssistantMessage(event.messages);
		if (lastAssistant?.stopReason !== "error") {
			return;
		}
		const errorMessage = lastAssistant.errorMessage;
		if (!errorMessage || isSilentAbort(lastAssistant)) {
			return;
		}
		await this.#connection.sessionUpdate({
			sessionId: record.session.sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: errorMessage },
				messageId: record.liveMessageId ?? crypto.randomUUID(),
			},
		});
	}

	async #emitCommandOutput(record: ManagedSessionRecord, text: string): Promise<void> {
		if (!text) {
			return;
		}
		await this.#connection.sessionUpdate({
			sessionId: record.session.sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: crypto.randomUUID(),
			},
		});
	}

	async #pushConfigOptionUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#pushConfigOptionUpdateForSession(record.session);
	}

	async #pushConfigOptionUpdateForSession(session: AgentSession): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: this.#buildConfigOptions(session),
			},
		});
	}

	#buildConfigOptions(session: AgentSession): SessionConfigOption[] {
		const currentModeId = getCurrentModeId(session);
		const modeOptions = getAvailableModes(session).map(mode => ({
			value: mode.id,
			name: mode.name,
			description: mode.description,
		}));
		const configOptions: SessionConfigOption[] = [
			{
				id: MODE_CONFIG_ID,
				name: "Mode",
				category: "mode",
				type: "select",
				currentValue: currentModeId,
				options: modeOptions,
			},
			{
				id: APPROVAL_MODE_CONFIG_ID,
				name: "Approval mode",
				description: "Controls when tool calls require approval for this session",
				type: "select",
				currentValue: getCurrentApprovalModeValue(session),
				options: buildApprovalModeOptions(),
			},
		];

		const models = session
			.getAvailableModels()
			.toSorted(
				(left, right) =>
					(ACP_MODEL_PROVIDER_PRIORITY[left.provider] ?? 4) - (ACP_MODEL_PROVIDER_PRIORITY[right.provider] ?? 4),
			);
		const currentModel = session.model;
		if (models.length > 0) {
			configOptions.push({
				id: MODEL_CONFIG_ID,
				name: "Model",
				category: "model",
				type: "select",
				currentValue: currentModel ? formatModelString(currentModel) : formatModelString(models[0]),
				options: models.map(model => ({
					value: formatModelString(model),
					name: model.name,
					description: `${model.provider}/${model.id}`,
				})),
			});
		}

		const thinkingOptions = buildThinkingOptions(session);
		// A model with no controllable effort surface (non-reasoning, or effort
		// baked into the model id) gets no Thinking option at all: an empty
		// select would offer choices that all refuse.
		if (thinkingOptions.length > 0) {
			configOptions.push({
				id: THINKING_CONFIG_ID,
				name: "Thinking",
				category: "thought_level",
				type: "select",
				currentValue: toThinkingConfigValue(
					session.model?.reasoning ? getConfiguredThinkingLevel(session) : undefined,
				),
				options: thinkingOptions,
			});
		}
		return configOptions;
	}

	async #setModelById(session: AgentSession, modelId: string): Promise<void> {
		const model = session.getAvailableModels().find(candidate => formatModelString(candidate) === modelId);
		if (!model) {
			throw new Error(`Unknown ACP model: ${modelId}`);
		}
		await session.setModel(model);
	}

	#applyModeChange(session: AgentSession, modeId: string): void {
		const availableModes = getAvailableModes(session);
		if (!availableModes.some(mode => mode.id === modeId)) {
			throw new Error(`Unsupported ACP mode: ${modeId}`);
		}
		if (modeId === ACP_PLAN_MODE_ID) {
			const previous = session.getPlanModeState();
			session.setPlanModeState({
				enabled: true,
				planFilePath: previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL,
				workflow: previous?.workflow ?? "parallel",
				reentry: previous !== undefined,
			});
			// Mirror `PlanModeController.enter`: register the standing resolve
			// handler that consumes `resolve { action: "apply" }` from plan-mode.
			// Without this, the agent's resolve call falls through to the "No
			// pending action to resolve" error (issue #1869).
			session.setStandingResolveHandler?.(input => this.#runAcpPlanApprovalResolve(session, input));
		} else {
			session.setStandingResolveHandler?.(null);
			session.setPlanModeState(undefined);
		}
	}

	/**
	 * Standing resolve handler installed while ACP plan mode is active. The agent
	 * submits the finalized plan via `resolve { action: "apply", extra: { title } }`;
	 * this handler validates the plan file, normalizes the title, asks the ACP
	 * client to confirm (via `unstable_createElicitation` when supported), and on
	 * approval renames the plan to `local://<title>.md`, exits plan mode, and
	 * notifies the client of both mode surfaces so the agent regains full tools.
	 *
	 * Mirrors `PlanModeController.#runPlanApprovalResolve` for the parts the agent
	 * sees (same `PlanApprovalDetails` shape, same source tool name `plan_approval`).
	 * Clients without form-mode elicitation get an auto-approve so plan mode is
	 * never stranded — the agent always has a way out.
	 */
	#runAcpPlanApprovalResolve(session: AgentSession, input: unknown): Promise<AgentToolResult<unknown>> {
		return runResolveInvocation(input as ResolveParams, {
			sourceToolName: "plan_approval",
			label: "Plan ready for approval",
			apply: async (_reason, extra) => {
				const state = session.getPlanModeState();
				if (!state?.enabled) {
					throw new ToolError("Plan mode is not active.");
				}
				const { planFilePath, planContent, title } = await resolveApprovedPlan({
					suppliedTitle: extra?.title,
					statePlanFilePath: state.planFilePath,
					readPlan: url => this.#readAcpPlanFile(session, url),
					listPlanFiles: () => this.#listAcpLocalPlanFiles(session),
				});
				const approved = await this.#requestAcpPlanApprovalChoice(session.sessionId, title, planContent);
				const details: PlanApprovalDetails = {
					planFilePath,
					title,
					planExists: true,
				};
				if (!approved) {
					// User chose to refine: leave plan mode active so the agent
					// keeps the read-only toolset and can iterate on the plan file.
					return {
						content: [
							{
								type: "text" as const,
								text: 'Plan refinement requested. Update the plan file, then call `resolve { action: "apply" }` again when ready.',
							},
						],
						details,
					};
				}
				// Approved. Set the plan reference so the next turn injects the plan
				// content as context (the file keeps its agent-chosen name — no
				// rename), then exit plan mode so the agent regains full tools.
				session.setPlanReferencePath(planFilePath);
				session.setStandingResolveHandler?.(null);
				session.setPlanModeState(undefined);
				try {
					await this.#connection.sessionUpdate({
						sessionId: session.sessionId,
						update: this.#buildCurrentModeUpdate(session),
					});
					await this.#pushConfigOptionUpdateForSession(session);
				} catch (error) {
					logger.warn("Failed to emit mode updates after plan approval", {
						sessionId: session.sessionId,
						error,
					});
				}
				return {
					content: [
						{
							type: "text" as const,
							text: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
						},
					],
					details,
				};
			},
		});
	}

	async #readAcpPlanFile(session: AgentSession, planFilePath: string): Promise<string | null> {
		const resolvedPath = resolveAcpPlanFilePath(session, planFilePath);
		try {
			return await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				return null;
			}
			throw error;
		}
	}

	/** `local://` URLs of plan files in the session-local root, newest first —
	 *  the `resolveApprovedPlan` fallback for a dropped `extra.title`. */
	async #listAcpLocalPlanFiles(session: AgentSession): Promise<string[]> {
		return listLocalPlanFileUrls(resolveAcpPlanFilePath(session, "local://"));
	}

	/**
	 * Ask the ACP client to confirm plan approval. Returns `true` only on an
	 * explicit `APPROVE_OPTION` selection. Refine, dismissal (`undefined`), or
	 * any unrecognized value falls through to refine semantics — the caller
	 * keeps plan mode active and surfaces guidance text to the agent. JSON-RPC
	 * and transport failures propagate so the agent sees the client error
	 * (still keeping plan mode active) instead of a false refine decision.
	 * Clients without `elicitation.form` support auto-approve because there is
	 * no confirmation surface available; without that, plan mode would strand
	 * the agent (the bug this method exists to fix).
	 */
	async #requestAcpPlanApprovalChoice(sessionId: string, title: string, planContent: string): Promise<boolean> {
		const supportsForm = this.#clientCapabilities?.elicitation?.form != null;
		if (!supportsForm) return true;
		// Include a short preview of the plan so the user has context in the
		// dialog. Keep the body bounded — Zed renders elicitation messages
		// inline and a multi-thousand-line plan blows out the dialog.
		const previewLines = planContent.split("\n").slice(0, 12).join("\n");
		const ellipsis = planContent.split("\n").length > 12 ? "\n…" : "";
		const message = `Approve plan "${title}" and start implementation?\n\n${previewLines}${ellipsis}`;
		const value = await elicitFromAcpClient(
			this.#connection,
			sessionId,
			"select",
			message,
			{ type: "string", enum: [APPROVE_OPTION, REFINE_OPTION] },
			undefined,
		);
		// Approve ONLY on the explicit approve selection. Dismissal, cancel,
		// timeout, or any other non-approve response falls through to refine
		// semantics so closing the dialog can never grant write access.
		return value === APPROVE_OPTION;
	}

	#buildModeState(session: AgentSession): SessionModeState {
		return {
			availableModes: getAvailableModes(session),
			currentModeId: getCurrentModeId(session),
		};
	}

	#buildCurrentModeUpdate(session: AgentSession): SessionUpdate {
		return {
			sessionUpdate: "current_mode_update",
			currentModeId: getCurrentModeId(session),
		};
	}

	#scheduleBootstrapUpdates(sessionId: string, restoreTodoPlan = false): void {
		// Defer first notifications until the response has reached the client.
		// Zed's agent-client-protocol reader dispatches responses and
		// notifications to different async tasks; sending the first
		// `available_commands_update` from `setTimeout(0)` reliably loses the
		// race against the response handler and Zed logs `Received session
		// notification for unknown session` then drops the update — leaving
		// the slash-command palette empty (#1015 follow-up; see
		// zed-industries/zed#55965 for the same race biting other ACP agents).
		// `ACP_BOOTSTRAP_RACE_GUARD_MS` is invisible to the operator and large
		// enough that the response future has scheduled before our timer fires
		// on stdio-only transports.
		//
		// The session-lifetime subscription is installed inside the same timer
		// so it shares this guard — without it, an extension's `session_start`
		// handler (or any async work it schedules) calling `setThinkingLevel`
		// would push a `config_option_update` for a session id the client
		// hasn't been told about yet. The pre-bootstrap thinking level is
		// reported in the response's `configOptions`, so deferring the
		// notification loses no state.
		setTimeout(() => {
			if (this.#connection.signal.aborted) {
				return;
			}
			const record = this.#sessions.get(sessionId);
			if (!record) {
				return;
			}
			if (!record.lifetimeUnsubscribe) {
				record.lifetimeUnsubscribe = record.session.subscribe(event => {
					void this.#handleLifetimeEvent(record, event);
				});
			}
			void this.#emitBootstrapUpdates(sessionId, record, restoreTodoPlan);
		}, ACP_BOOTSTRAP_RACE_GUARD_MS);
	}

	async #emitBootstrapUpdates(
		sessionId: string,
		record: ManagedSessionRecord,
		restoreTodoPlan: boolean,
	): Promise<void> {
		if (this.#sessions.get(sessionId) !== record) {
			return;
		}
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await buildAvailableCommands(record.session),
			},
		});
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: record.session.sessionManager.getHeader()?.timestamp,
			},
		});
		if (restoreTodoPlan) await this.#emitRecordedTodoPlan(record);
	}

	#emitTodoPlan(sessionId: string, phases: TodoPhase[]): Promise<void> {
		return this.#connection.sessionUpdate({ sessionId, update: buildTodoPlanUpdate(phases) });
	}

	async #emitRecordedTodoPlan(
		record: ManagedSessionRecord,
		branch: SessionEntry[] = record.session.sessionManager.getBranch(),
	): Promise<void> {
		const snapshot = getLatestTodoPhasesSnapshotFromEntries(branch);
		if (snapshot.found) await this.#emitTodoPlan(record.session.sessionId, snapshot.phases);
	}

	async #emitAvailableCommandsUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: record.session.sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await buildAvailableCommands(record.session),
			},
		});
	}

	/**
	 * Reload plugin/registry state for an ACP session, after `/reload-plugins`,
	 * a plugin change, or any working-directory change: invalidates the
	 * plugin-roots cache, resets the capability cache, refreshes the session's
	 * slash-command state, then re-advertises commands so the client sees the
	 * plugins and commands now in effect.
	 */
	async #reloadPluginState(record: ManagedSessionRecord): Promise<void> {
		const cwd = record.session.sessionManager.getCwd();
		const projectPath = await resolveActiveProjectRegistryPath(cwd);
		clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
		resetCapabilities();
		const fileCommands = await loadSlashCommands({ cwd });
		record.session.setSlashCommands(fileCommands);
		await record.session.refreshSshTool({ activateIfAvailable: true });
		await this.#emitAvailableCommandsUpdate(record);
	}

	async #emitEndOfTurnUpdates(record: ManagedSessionRecord): Promise<void> {
		const sessionId = record.session.sessionId;

		const contextUsage = record.session.getContextUsage();
		if (contextUsage) {
			const usageStats = record.session.sessionManager.getUsageStatistics();
			await this.#connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					size: contextUsage.contextWindow,
					used: contextUsage.tokens ?? 0,
					cost: usageStats.cost > 0 ? { amount: usageStats.cost, currency: "USD" } : undefined,
				},
			});
		}

		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: new Date().toISOString(),
			},
		});
	}

	async #findStoredSessionById(sessionId: string, cwd?: string): Promise<StoredSessionInfo | undefined> {
		const sessions = await listStoredSessions(cwd, this.#sessionDir);
		let match: StoredSessionInfo | undefined;
		let canonicalPath: string | undefined;
		for (const session of sessions) {
			if (session.id !== sessionId) continue;
			if (!match) {
				match = session;
				continue;
			}
			let candidatePath: string;
			try {
				canonicalPath ??= await fs.realpath(match.path);
				candidatePath = await fs.realpath(session.path);
			} catch {
				// Neither transcript is safe to select if its identity could not be verified.
				throw new Error("ACP could not verify the stored session ID");
			}
			if (candidatePath !== canonicalPath) {
				throw new Error("ACP session ID is ambiguous");
			}
		}
		return match;
	}

	async #replaySessionHistory(record: ManagedSessionRecord): Promise<void> {
		const manager = record.session.sessionManager;
		const cwd = manager.getCwd();
		const branch = manager.getBranch();
		const toDisplayMessage = record.session.createDisplayMessageTransform();
		const replayedToolCallIds = new Set<string>();
		const replayedToolCallArgs = new Map<string, unknown>();
		const representedPendingIds: string[] = [];
		for (const { entryId, message } of readBranchMessagesForReplay(branch)) {
			this.#throwIfConnectionAborted();
			for (const notification of this.#messageToReplayNotifications(
				record.session.sessionId,
				toDisplayMessage(message) as ReplayableMessage,
				cwd,
				replayedToolCallIds,
				replayedToolCallArgs,
			)) {
				await this.#connection.sessionUpdate(notification);
			}
			if (record.pendingExternalEntryIds.has(entryId)) {
				representedPendingIds.push(entryId);
			}
		}
		this.#throwIfConnectionAborted();
		// Tool cards are historical, but ACP's plan replaces the client's current checklist.
		await this.#emitRecordedTodoPlan(record, branch);
		// Only acknowledge the snapshot represented by this successful full replay.
		for (const id of representedPendingIds) record.pendingExternalEntryIds.delete(id);
	}

	/**
	 * Deliver the adopted entries a client has not been sent. An entry leaves the
	 * pending set only after every notification for it was accepted, so a failed
	 * delivery or a cancelled prompt leaves it for the next prompt.
	 */
	async #replayPendingExternalHistory(record: ManagedSessionRecord): Promise<void> {
		const pending = record.pendingExternalEntryIds;
		if (pending.size === 0) return;
		const sessionId = record.session.sessionId;
		const cwd = record.session.sessionManager.getCwd();
		const branch = new Map(record.session.sessionManager.getBranch().map(entry => [entry.id, entry]));
		const replayedToolCallIds = new Set<string>();
		const replayedToolCallArgs = new Map<string, unknown>();
		const replayedEntries: SessionEntry[] = [];
		for (const id of [...pending]) {
			const entry = branch.get(id);
			if (!entry) continue;
			for (const message of record.session.buildDisplayMessagesForEntry(entry)) {
				for (const notification of this.#messageToReplayNotifications(
					sessionId,
					message as ReplayableMessage,
					cwd,
					replayedToolCallIds,
					replayedToolCallArgs,
				)) {
					await this.#connection.sessionUpdate(notification);
				}
			}
			replayedEntries.push(entry);
		}
		if (getLatestTodoPhasesSnapshotFromEntries(replayedEntries).found) {
			await this.#emitRecordedTodoPlan(record);
		}
		for (const entry of replayedEntries) pending.delete(entry.id);
	}

	#messageToReplayNotifications(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		if (message.role === "assistant") {
			return this.#replayAssistantMessage(sessionId, message, cwd, replayedToolCallIds, replayedToolCallArgs);
		}
		if (
			message.role === "user" ||
			message.role === "developer" ||
			(message.role === "custom" && message.display === true) ||
			message.role === "hookMessage"
		) {
			return wrapReplayContent(
				sessionId,
				extractReplayContent(message.content, undefined),
				"user_message_chunk",
				crypto.randomUUID(),
			);
		}
		if (
			message.role === "toolResult" &&
			typeof message.toolCallId === "string" &&
			typeof message.toolName === "string"
		) {
			const toolArgs = replayedToolCallArgs.get(message.toolCallId);
			replayedToolCallArgs.delete(message.toolCallId);
			return this.#replayToolResult(
				sessionId,
				cwd,
				{
					...message,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
				},
				{
					includeStart: !replayedToolCallIds.has(message.toolCallId),
					toolArgs,
				},
			);
		}
		if (message.role === "bashExecution" || message.role === "pythonExecution") {
			return wrapReplayContent(
				sessionId,
				extractReplayContent(message.content, undefined),
				"user_message_chunk",
				crypto.randomUUID(),
			);
		}
		return [];
	}

	#replayAssistantMessage(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		const notifications: SessionNotification[] = [];
		const messageId = crypto.randomUUID();
		if (Array.isArray(message.content)) {
			for (const item of message.content) {
				if (typeof item !== "object" || item === null || !("type" in item)) {
					continue;
				}
				if (item.type === "text" && "text" in item && typeof item.text === "string" && item.text.length > 0) {
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: item.text },
							messageId,
						},
					});
					continue;
				}
				if (item.type === "thinking" && "thinking" in item && typeof item.thinking === "string") {
					const thinking = canonicalizeMessage(item.thinking);
					if (thinking.length === 0) continue;
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_thought_chunk",
							content: { type: "text", text: thinking },
							messageId,
						},
					});
					continue;
				}
				const toolItem = item as ReplayableToolItem;
				if (
					(toolItem.type === "toolCall" || toolItem.type === "tool_use") &&
					typeof toolItem.id === "string" &&
					typeof toolItem.name === "string"
				) {
					const args = buildReplayAssistantToolArgs(toolItem);
					const update = buildToolCallStartUpdate({
						toolCallId: toolItem.id,
						toolName: toolItem.name,
						args,
						status: "completed",
						cwd,
					});
					notifications.push({ sessionId, update });
					replayedToolCallIds.add(toolItem.id);
					if (toolEndNeedsStartArgs(toolItem.name)) {
						replayedToolCallArgs.set(toolItem.id, args);
					}
				}
			}
		}
		if (notifications.length === 0 && message.errorMessage && !isSilentAbort(message)) {
			notifications.push({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: message.errorMessage },
					messageId,
				},
			});
		}
		return notifications;
	}

	#replayToolResult(
		sessionId: string,
		cwd: string,
		message: Required<Pick<ReplayableMessage, "toolCallId" | "toolName">> & ReplayableMessage,
		options: { includeStart?: boolean; toolArgs?: unknown } = {},
	): SessionNotification[] {
		const args = buildReplayToolArgs(message.details);
		const startEvent: AgentSessionEvent = {
			type: "tool_execution_start",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			args,
		};
		const endEvent: AgentSessionEvent = {
			type: "tool_execution_end",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError === true,
			// Replayed from persisted session state: the on-disk shape is the
			// tool-result content the session originally recorded, plus the legacy
			// `errorMessage` field the ACP mapper still coerces into readable text.
			result: {
				content: message.content,
				details: message.details,
				errorMessage: message.errorMessage,
			} as unknown as AgentToolResult<unknown>,
		};
		const notifications = mapAgentSessionEventToAcpSessionUpdates(endEvent, sessionId, {
			cwd,
			omitTodoPlan: true,
			getToolArgs: toolCallId => (toolCallId === message.toolCallId ? options.toolArgs : undefined),
			resolveImageData: (data, _mimeType) => resolveImageDataSync(this.#blobs, data),
		});
		if (options.includeStart === false) {
			return notifications;
		}
		return mapAgentSessionEventToAcpSessionUpdates(startEvent, sessionId, { cwd }).concat(notifications);
	}

	async #configureExtensions(record: ManagedSessionRecord): Promise<void> {
		if (record.extensionsConfigured) {
			return;
		}

		const extensionRunner = record.session.extensionRunner;
		if (!extensionRunner) {
			record.extensionsConfigured = true;
			return;
		}

		const session = record.session;
		const { actions, contextActions } = sessionExtensionActions(session, {
			sendMessage: (message, options) => {
				session.sendCustomMessage(message, options).catch((error: unknown) => {
					logger.warn("ACP extension sendMessage failed", { error });
				});
			},
			sendUserMessage: (content, options) => {
				trackExtensionUserMessage(record, session.sendUserMessage(content, options));
			},
			shutdown: () => {},
			abortSite: "acp-agent.session.abort",
		});
		extensionRunner.initialize(
			actions,
			contextActions,
			sessionCommandActions(session),
			// Per-session getter: `record.session.sessionId` reads through to
			// `sessionManager.getSessionId()` (it's a getter, not a field), so an
			// extension command that calls `ctx.newSession` / `ctx.switchSession`
			// — both exposed in the block just above — mutates the underlying id
			// mid-flight. Reading lazily on each elicitation matches every other
			// `sessionUpdate` call in this file. Hoisting the factory to an
			// `AcpAgent` field would still be wrong because it would also lose
			// the per-`record` binding.
			createAcpExtensionUiContext(this.#connection, () => record.session.sessionId, this.#clientCapabilities),
		);
		await extensionRunner.emit({ type: "session_start" });
		record.extensionsConfigured = true;
	}

	#resolveMcpServerConfigs(servers: McpServer[]): {
		configs: Record<string, MCPServerConfig>;
		sources: Record<string, SourceMeta>;
	} {
		const configs: MCPConfigMap = Object.create(null);
		const sources: MCPSourceMap = Object.create(null);
		for (const server of servers) {
			if (Object.hasOwn(configs, server.name)) throw new Error(`Duplicate ACP MCP server name: ${server.name}`);
			configs[server.name] = this.#toMcpConfig(server);
			sources[server.name] = {
				provider: "acp",
				providerName: "ACP Client",
				path: `acp://${server.name}`,
				level: "project",
			};
		}
		return mergeRuntimeMCPConfig(configs, sources, this.#runtimeMCPConfig);
	}

	async #awaitMcpStartupStatus(
		name: string,
		config: MCPServerConfig,
		statusPromise: Promise<McpConnectionStatusEvent>,
		cancelSignal: AbortSignal,
	): Promise<McpConnectionStatusEvent> {
		const connectionSignal = this.#connection.signal;
		if (connectionSignal.aborted) {
			throw new Error(`ACP connection closed while connecting MCP server "${name}"`);
		}
		if (cancelSignal.aborted) {
			throw new Error(`MCP server "${name}" startup aborted`);
		}
		const timeoutMs = resolveMCPTimeoutMs(config.timeout);
		const gate = Promise.withResolvers<McpConnectionStatusEvent>();
		const onConnectionAbort = (): void => {
			gate.reject(new Error(`ACP connection closed while connecting MCP server "${name}"`));
		};
		const onCancel = (): void => {
			gate.reject(new Error(`MCP server "${name}" startup aborted`));
		};
		connectionSignal.addEventListener("abort", onConnectionAbort, { once: true });
		cancelSignal.addEventListener("abort", onCancel, { once: true });
		let timer: NodeJS.Timeout | undefined;
		if (isMCPTimeoutEnabled(timeoutMs)) {
			timer = setTimeout(() => {
				gate.reject(new Error(`MCP server "${name}" connection timed out after ${timeoutMs}ms`));
			}, timeoutMs);
		}
		try {
			return await Promise.race([statusPromise, gate.promise]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			connectionSignal.removeEventListener("abort", onConnectionAbort);
			cancelSignal.removeEventListener("abort", onCancel);
		}
	}

	async #connectMcpServersWithAbort(
		manager: MCPManager,
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onStatus: (event: McpConnectionStatusEvent) => void,
		startupTimeoutMs: number | undefined,
	): Promise<MCPLoadResult> {
		const signal = this.#connection.signal;
		if (signal.aborted) {
			throw new Error("ACP connection closed while connecting MCP servers");
		}
		const gate = Promise.withResolvers<never>();
		const onAbort = (): void => {
			gate.reject(new Error("ACP connection closed while connecting MCP servers"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		const connectPromise = manager.connectServers(configs, sources, onStatus, startupTimeoutMs);
		void connectPromise.catch(() => {});
		try {
			return await Promise.race([connectPromise, gate.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async #withMcpCommitLock<T>(record: ManagedSessionRecord, run: () => Promise<T>): Promise<T> {
		const previous = this.#mcpCommitTail.get(record) ?? Promise.resolve();
		const gate = Promise.withResolvers<void>();
		const tail = previous.then(() => gate.promise);
		this.#mcpCommitTail.set(record, tail);
		await previous;
		try {
			return await run();
		} finally {
			gate.resolve();
			if (this.#mcpCommitTail.get(record) === tail) {
				this.#mcpCommitTail.delete(record);
			}
		}
	}

	async #configureMcpServers(
		record: ManagedSessionRecord,
		servers: McpServer[],
		commitHooks?: { canCommit: () => boolean; onCommit: () => boolean },
	): Promise<boolean> {
		const merged = this.#resolveMcpServerConfigs(servers);
		if (Object.keys(merged.configs).length === 0) {
			const outcome = await this.#withMcpCommitLock(record, async () => {
				if (commitHooks && !commitHooks.canCommit()) {
					return { committed: false as const, previousManager: undefined };
				}
				const previousManager = record.mcpManager;
				await record.session.refreshMCPTools([], { activateAll: true });
				if (commitHooks && !commitHooks.onCommit()) {
					if (previousManager && !record.session.isDisposed) {
						await record.session
							.refreshMCPTools(previousManager.getTools(), { activateAll: true })
							.catch(restoreError => {
								logger.warn("Failed to restore ACP MCP tools after aborted commit", {
									sessionId: record.session.sessionId,
									error: restoreError,
								});
							});
					}
					return { committed: false as const, previousManager: undefined };
				}
				record.mcpManager = undefined;
				return { committed: true as const, previousManager };
			});
			if (!outcome.committed) {
				return false;
			}
			if (outcome.previousManager) {
				try {
					await outcome.previousManager.disconnectAll();
				} catch (error) {
					logger.warn("Failed to disconnect replaced ACP MCP servers", { error });
				}
			}
			return true;
		}
		const manager = new MCPManager(record.session.sessionManager.getCwd());
		const authStorage = record.session.modelRegistry?.authStorage;
		if (authStorage) {
			manager.setAuthStorage(authStorage);
		}
		let adopted = false;
		const startupStatuses = new Map<
			string,
			{ promise: Promise<McpConnectionStatusEvent>; resolve: (event: McpConnectionStatusEvent) => void }
		>();
		for (const name of Object.keys(merged.configs)) {
			const status = Promise.withResolvers<McpConnectionStatusEvent>();
			startupStatuses.set(name, { promise: status.promise, resolve: status.resolve });
		}
		const resolveStatusEvent = (event: McpConnectionStatusEvent): void => {
			if (event.type === "connected" || event.type === "failed") {
				startupStatuses.get(event.serverName)?.resolve(event);
			}
		};
		const unsubscribeStatus = manager.addConnectionStatusListener(resolveStatusEvent);
		const startupAbort = new AbortController();
		try {
			const startupTimeoutMs = resolveMcpStartupWaitMs(
				merged.configs,
				record.session.settings.get("mcp.startupTimeoutMs"),
			);
			const result = await this.#connectMcpServersWithAbort(
				manager,
				merged.configs,
				merged.sources,
				resolveStatusEvent,
				startupTimeoutMs,
			);
			if (result.errors.size > 0) {
				throw new Error(
					Array.from(result.errors.entries())
						.map(([name, message]) => `${name}: ${message}`)
						.join("; "),
				);
			}
			const connectedServers = new Set(result.connectedServers);
			const pendingServers = Array.from(startupStatuses.entries()).filter(([name]) => !connectedServers.has(name));
			for (const [name, status] of pendingServers) {
				const readiness = manager.getStartupReadiness(name);
				if (readiness.status === "ready") {
					status.resolve({ type: "connected", serverName: name });
				} else if (readiness.status === "failed") {
					status.resolve({ type: "failed", serverName: name, error: readiness.error });
				}
			}
			await Promise.all(
				pendingServers.map(async ([name, status]) => {
					const event = await this.#awaitMcpStartupStatus(
						name,
						merged.configs[name],
						status.promise,
						startupAbort.signal,
					);
					if (event.type === "failed") {
						throw new Error(`${name}: ${event.error}`);
					}
				}),
			);
			const outcome = await this.#withMcpCommitLock(record, async () => {
				if (commitHooks && !commitHooks.canCommit()) {
					return { committed: false as const, previousManager: undefined };
				}
				const previousManager = record.mcpManager;
				await record.session.refreshMCPTools(manager.getTools(), { activateAll: true });
				if (commitHooks && !commitHooks.onCommit()) {
					if (!record.session.isDisposed) {
						await record.session
							.refreshMCPTools(previousManager ? previousManager.getTools() : [], { activateAll: true })
							.catch(restoreError => {
								logger.warn("Failed to restore ACP MCP tools after aborted commit", {
									sessionId: record.session.sessionId,
									error: restoreError,
								});
							});
					}
					return { committed: false as const, previousManager: undefined };
				}
				record.mcpManager = manager;
				adopted = true;
				return { committed: true as const, previousManager };
			});
			if (!outcome.committed) {
				await manager.disconnectAll();
				return false;
			}
			if (outcome.previousManager) {
				try {
					await outcome.previousManager.disconnectAll();
				} catch (error) {
					logger.warn("Failed to disconnect replaced ACP MCP servers", { error });
				}
			}
			return true;
		} catch (error) {
			startupAbort.abort();
			if (!adopted) {
				await manager.disconnectAll();
			}
			throw error;
		} finally {
			startupAbort.abort();
			unsubscribeStatus();
		}
	}

	#toMcpConfig(server: McpServer): MCPServerConfig {
		if ("command" in server) {
			return {
				type: "stdio",
				command: server.command,
				args: server.args,
				env: toNameValueMap(server.env),
			};
		}
		if (server.type === "http") {
			return {
				type: "http",
				url: server.url,
				headers: toNameValueMap(server.headers),
			};
		}
		if (server.type === "sse") {
			return {
				type: "sse",
				url: server.url,
				headers: toNameValueMap(server.headers),
			};
		}
		// The experimental ACP-channel transport (`type: "acp"`) is not advertised in
		// `mcpCapabilities`, so a spec-compliant client never sends it; reject defensively.
		throw new Error(`Unsupported MCP server transport: ${server.type}`);
	}

	async #closeManagedSession(sessionId: string, record: ManagedSessionRecord): Promise<void> {
		record.closedError ??= createPromptLifecycleError("ACP session closed before queued prompt could run");
		this.#sessions.delete(sessionId);
		await this.#cancelPromptForClose(record);
		await disposeSessionRecord(record);
	}

	async #cancelPromptForClose(record: ManagedSessionRecord): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!isPromptTurnInFlight(promptTurn)) {
			return;
		}
		const cleanup = promptTurn.cleanup ?? this.#beginCancelCleanup(record, promptTurn);
		try {
			await cleanup;
		} catch (error) {
			logger.warn("Failed to abort ACP prompt during session close", { error });
		}
	}

	async #disposeAllSessions(): Promise<void> {
		if (this.#disposePromise) {
			await this.#disposePromise;
			return;
		}

		this.#disposePromise = (async () => {
			const records = Array.from(this.#sessions.entries());
			this.#sessions.clear();
			await Promise.all(
				records.map(async ([sessionId, record]) => {
					try {
						record.closedError ??= createPromptLifecycleError(
							"ACP agent disposed before queued prompt could run",
						);
						await this.#cancelPromptForClose(record);
						await disposeSessionRecord(record);
					} catch (error) {
						logger.warn("Failed to clean up ACP session", { sessionId, error });
					}
				}),
			);
			// The client that could reclaim them is gone: stop the turns it moved to
			// the background and wait for each record to be released.
			await Promise.all(
				Array.from(this.#backgrounded.values(), async ({ kept, released }) => {
					await BackgroundSessions.global().cancel(kept.sessionId, USER_INTERRUPT_LABEL);
					await released;
				}),
			);

			const initialSession = this.#initialSession;
			this.#initialSession = undefined;
			if (initialSession) {
				await disposeStandaloneSession(initialSession);
			}
		})();

		await this.#disposePromise;
	}
}

function throwIfRecordClosed(record: ManagedSessionRecord): void {
	if (record.closedError) {
		throw record.closedError;
	}
}

function createPromptLifecycleError(message: string): PromptLifecycleError {
	return Object.assign(new Error(message), { code: "ACP_SESSION_CLOSED" as const });
}

async function waitForPromptEventHandlers(record: ManagedSessionRecord): Promise<void> {
	while (record.promptEventHandlers.size > 0) {
		await Promise.allSettled(Array.from(record.promptEventHandlers));
	}
}

function trackExtensionUserMessage(record: ManagedSessionRecord, task: Promise<void>): void {
	const tracked = task.catch((error: unknown) => {
		logger.warn("ACP extension sendUserMessage failed", { error });
	});
	record.extensionUserMessageTasks.add(tracked);
	void tracked.finally(() => {
		record.extensionUserMessageTasks.delete(tracked);
	});
}

async function waitForExtensionUserMessages(
	record: ManagedSessionRecord,
	baseline: ReadonlySet<Promise<void>>,
): Promise<void> {
	while (true) {
		const pending = Array.from(record.extensionUserMessageTasks).filter(task => !baseline.has(task));
		if (pending.length === 0) {
			return;
		}
		await Promise.allSettled(pending);
	}
}

async function tryRunSkillCommand(record: ManagedSessionRecord, text: string): Promise<boolean> {
	if (!record.session.skillsSettings?.enableSkillCommands) {
		return false;
	}
	const parsed = parseSkillInvocation(text);
	if (!parsed) {
		return false;
	}
	const skill = record.session.skills.find(candidate => candidate.name === parsed.name);
	if (!skill) {
		return false;
	}
	const built = await buildSkillPromptMessage(skill, parsed.args, "user");
	await record.session.promptCustomMessage(
		{
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: built.message,
			display: true,
			details: built.details,
			attribution: "user",
		},
		{ streamingBehavior: "steer" },
	);
	return true;
}

function createManagedSessionRecord(session: AgentSession): ManagedSessionRecord {
	return {
		session,
		mcpManager: undefined,
		promptTurn: undefined,
		promptQueue: { promise: Promise.resolve(), release: undefined },
		liveMessageId: undefined,
		pendingExternalEntryIds: new Set(),
		liveMessageProgress: undefined,
		toolArgsById: new Map(),
		extensionsConfigured: false,
		closedError: undefined,
		promptEventHandlers: new Set(),
		extensionUserMessageTasks: new Set(),
		lifetimeUnsubscribe: undefined,
		background: undefined,
	};
}

function assertMatchingCwd(session: AgentSession, cwd: string): void {
	const expected = path.resolve(cwd);
	const actual = path.resolve(session.sessionManager.getCwd());
	if (normalizePathForComparison(actual) !== normalizePathForComparison(expected)) {
		throw new Error(`ACP session ${session.sessionId} is already loaded for ${actual}, not ${expected}`);
	}
}

async function waitForAcpPromptIdle(record: ManagedSessionRecord): Promise<void> {
	for (let pass = 0; pass < ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES; pass++) {
		await record.session.waitForIdle();
		const delivered = await record.session.drainAsyncJobDeliveriesForAcp({
			timeoutMs: ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS,
		});
		if (!delivered) {
			return;
		}
	}

	await record.session.waitForIdle();
}

function prepareLiveAssistantMessage(record: ManagedSessionRecord, event: AgentSessionEvent): void {
	if (
		(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
		event.message.role === "assistant" &&
		(!record.liveMessageId || !record.liveMessageProgress)
	) {
		// Extension forwarding can delay message_start until after the first delta.
		// Keep that delta's identity; message_end clears it for the next message.
		record.liveMessageId = crypto.randomUUID();
		record.liveMessageProgress = { textEmitted: false, thoughtEmitted: false };
	}
}

/**
 * Reset live-message tracking after the assistant `message_end` has been
 * mapped, before notification delivery can yield to a later event. The
 * `agent_end` reset stays inside its branch, after
 * `#flushMissedFinalAssistantText`, so a `message_end` during end-of-turn
 * waits maps against real progress instead of resurrecting it and emitting
 * the final answer twice.
 */
function clearLiveAssistantMessageAfterEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
	if (event.type === "message_end" && event.message.role === "assistant") {
		record.liveMessageId = undefined;
		record.liveMessageProgress = undefined;
	}
}

function getLiveMessageId(record: ManagedSessionRecord, message: unknown): string | undefined {
	if (typeof message !== "object" || message === null) {
		return undefined;
	}
	record.liveMessageId ??= crypto.randomUUID();
	return record.liveMessageId;
}

function getLiveMessageProgress(
	record: ManagedSessionRecord,
	message: unknown,
): { textEmitted: boolean; thoughtEmitted: boolean } | undefined {
	if (typeof message !== "object" || message === null) {
		return undefined;
	}
	record.liveMessageProgress ??= { textEmitted: false, thoughtEmitted: false };
	return record.liveMessageProgress;
}

function finishPrompt(record: ManagedSessionRecord, response?: PromptResponse, error?: unknown): void {
	const promptTurn = record.promptTurn;
	if (!promptTurn || promptTurn.settled) {
		return;
	}
	promptTurn.settled = true;
	promptTurn.unsubscribe?.();
	// Keep the slot occupied until cancel cleanup finishes — `#runCancelCleanup`
	// evicts the slot in its finally block once both flags say it's safe.
	if (!promptTurn.cleanup && record.promptTurn === promptTurn) {
		record.promptTurn = undefined;
	}
	if (error !== undefined) {
		promptTurn.reject(error);
		return;
	}
	promptTurn.resolve(response ?? { stopReason: "end_turn" });
}

function resolveStopReason(
	event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	cancelRequested: boolean,
): PromptResponse["stopReason"] {
	if (cancelRequested) {
		return "cancelled";
	}
	const lastAssistant = findLastAssistantMessage(event.messages);
	const reason = lastAssistant?.stopReason;
	switch (reason) {
		case "aborted":
			return "cancelled";
		case "length":
			return "max_tokens";
		case "error": {
			const errorMessage = lastAssistant?.errorMessage ?? "";
			if (/content[_ ]?filter|refus(al|ed)/i.test(errorMessage)) {
				return "refusal";
			}
			return "end_turn";
		}
		default:
			return "end_turn";
	}
}

function assertAbsoluteCwd(cwd: string): void {
	if (!path.isAbsolute(cwd)) {
		throw new Error(`ACP cwd must be absolute: ${cwd}`);
	}
}

function convertPromptBlocks(blocks: PromptRequest["prompt"]): { text: string; images: AgentImageContent[] } {
	const textParts: string[] = [];
	const images: AgentImageContent[] = [];
	for (const block of blocks) {
		switch (block.type) {
			case "text":
				textParts.push(block.text);
				break;
			case "image":
				images.push({ type: "image", data: block.data, mimeType: block.mimeType });
				break;
			case "resource":
				if ("text" in block.resource) {
					textParts.push(block.resource.text);
				} else if (typeof block.resource.mimeType === "string" && block.resource.mimeType.startsWith("image/")) {
					// `embeddedContext: true` covers both text and blob resources, but
					// blobs aren't directly consumable by the LLM. Route image blobs
					// to the images array so the user's intent survives; everything
					// else falls back to the URI placeholder below.
					images.push({ type: "image", data: block.resource.blob, mimeType: block.resource.mimeType });
				} else {
					textParts.push(`[embedded resource: ${block.resource.uri}]`);
				}
				break;
			case "resource_link":
				textParts.push(block.title ?? block.name ?? block.uri);
				break;
			case "audio":
				textParts.push("[audio omitted]");
				break;
		}
	}
	return {
		text: textParts.join("\n\n").trim(),
		images,
	};
}

function buildApprovalModeOptions(): Array<{ value: AcpApprovalMode; name: string; description: string }> {
	return ACP_APPROVAL_MODES.map(value => ({
		value,
		name: AUTONOMY_LABEL[value],
		description: AUTONOMY_DESCRIPTION[value],
	}));
}

function getCurrentApprovalModeValue(session: AgentSession): AcpApprovalMode {
	if (session.isApprovalBypassed?.()) {
		return "yolo";
	}
	const effective = session.effectiveApprovalMode?.();
	if (effective !== undefined && normalizeApprovalMode(effective) === "yolo") {
		return "yolo";
	}
	const configured = normalizeApprovalMode(session.settings.get("tools.approvalMode"));
	return configured === "plan" ? "ask" : configured;
}

function isAcpApprovalMode(value: unknown): value is AcpApprovalMode {
	return typeof value === "string" && ACP_APPROVAL_MODE_SET.has(value);
}

function setApprovalModeById(session: AgentSession, value: string): void {
	if (!isAcpApprovalMode(value)) {
		throw new Error(`Unsupported ACP approval_mode: ${value}. Expected one of: ${ACP_APPROVAL_MODES.join(", ")}`);
	}
	if (value !== "yolo") {
		session.setApprovalBypass?.(false);
	}
	session.settings.override("tools.approvalMode", value);
}

function buildThinkingOptions(session: AgentSession): Array<{ value: string; name: string; description?: string }> {
	// The row's declared choices, in cycle order: off/auto only when the row
	// accepts them, levels exactly as declared. Never the fixed ladder.
	return configuredThinkingLevelsForModel(session.model).map(level => {
		const metadata = getConfiguredThinkingLevelMetadata(level);
		return { value: level, name: metadata.label, description: metadata.description };
	});
}

function getConfiguredThinkingLevel(session: AgentSession): string | undefined {
	const configuredThinkingLevel = (session as { configuredThinkingLevel?: () => string | undefined })
		.configuredThinkingLevel;
	return typeof configuredThinkingLevel === "function" ? configuredThinkingLevel.call(session) : session.thinkingLevel;
}

function toThinkingConfigValue(value: string | undefined): string {
	return value && value !== "inherit" ? value : THINKING_OFF;
}

function setThinkingLevelById(session: AgentSession, value: string): void {
	const thinkingLevel = parseConfiguredThinkingLevel(value);
	if (!thinkingLevel) {
		throw new Error(`Unknown ACP thinking level: ${value}`);
	}
	// A session with no resolved model has no row to narrow against, so the
	// level is stored and clamped when one arrives. The narrowing helper offers
	// nothing for a model it cannot read, so the skip is stated here.
	if (!session.model) {
		session.setThinkingLevel(thinkingLevel);
		return;
	}
	const choices = configuredThinkingLevelsForModel(session.model);
	if (!choices.includes(thinkingLevel)) {
		const accepted = choices.length > 0 ? choices.join(", ") : "none (this model exposes no effort control)";
		throw new Error(
			`${session.model?.provider}/${session.model?.id} does not accept thinking level ${value}. Accepted: ${accepted}`,
		);
	}
	session.setThinkingLevel(thinkingLevel);
}

function getAvailableModes(session: AgentSession): Array<{ id: string; name: string; description: string }> {
	const modes = [{ id: ACP_DEFAULT_MODE_ID, name: "Default", description: "Standard ACP headless mode" }];
	if (session.settings.get("plan.enabled")) {
		modes.push({
			id: ACP_PLAN_MODE_ID,
			name: "Plan",
			description: "Read-only planning mode that drafts a plan to a markdown file before any code changes",
		});
	}
	return modes;
}

function getCurrentModeId(session: AgentSession): string {
	return session.getPlanModeState()?.enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID;
}

function resolveAcpPlanFilePath(session: AgentSession, planFilePath: string): string {
	return resolvePlanFilePath(planFilePath, {
		localProtocol: {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		},
		cwd: session.sessionManager.getCwd(),
	});
}

async function buildAvailableCommands(session: AgentSession): Promise<AvailableCommand[]> {
	return toAcpAvailableCommands(await buildAvailableSlashCommands(session));
}

function toSessionInfo(session: StoredSessionInfo): SessionInfo {
	return {
		sessionId: session.id,
		cwd: session.cwd,
		title: session.title,
		updatedAt: session.modified.toISOString(),
		_meta: {
			messageCount: session.messageCount,
			size: session.size,
		},
	};
}

function cloneUsageStatistics(usage: UsageStatistics): UsageStatistics {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		orchestrationInput: usage.orchestrationInput,
		orchestrationOutput: usage.orchestrationOutput,
		orchestrationCacheRead: usage.orchestrationCacheRead,
		premiumRequests: usage.premiumRequests,
		cost: usage.cost,
	};
}

function buildTurnUsage(previous: UsageStatistics, current: UsageStatistics): Usage | undefined {
	const inputTokens = Math.max(0, current.input - previous.input);
	const outputTokens = Math.max(0, current.output - previous.output);
	const cachedReadTokens = Math.max(0, current.cacheRead - previous.cacheRead);
	const cachedWriteTokens = Math.max(0, current.cacheWrite - previous.cacheWrite);
	const totalTokens = Math.max(0, current.totalTokens - previous.totalTokens);

	if (totalTokens === 0) {
		return undefined;
	}

	const usage: Usage = {
		inputTokens,
		outputTokens,
		totalTokens,
	};
	if (cachedReadTokens > 0) {
		usage.cachedReadTokens = cachedReadTokens;
	}
	if (cachedWriteTokens > 0) {
		usage.cachedWriteTokens = cachedWriteTokens;
	}
	return usage;
}

async function listStoredSessions(cwd?: string, sessionDir?: string): Promise<StoredSessionInfo[]> {
	let sessions: StoredSessionInfo[];
	if (sessionDir) {
		sessions = await SessionManager.list(cwd ?? "", sessionDir);
		if (cwd) {
			const normalizedCwd = normalizePathForComparison(cwd);
			sessions = sessions.filter(
				session => session.cwd.length === 0 || normalizePathForComparison(session.cwd) === normalizedCwd,
			);
		}
	} else {
		sessions = cwd ? await SessionManager.list(cwd) : await SessionManager.listAll();
	}
	return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
}

async function resolveStoredSessionInitialCwd(storedCwd: string, fallbackCwd: string): Promise<string> {
	const resolvedFallback = path.resolve(fallbackCwd);
	if (!storedCwd || !path.isAbsolute(storedCwd)) {
		return resolvedFallback;
	}
	const resolvedStored = path.resolve(storedCwd);
	if (normalizePathForComparison(resolvedStored) === normalizePathForComparison(resolvedFallback)) {
		return resolvedFallback;
	}
	try {
		if ((await fs.stat(resolvedStored)).isDirectory()) {
			return resolvedStored;
		}
	} catch {
		// Unreachable recorded cwd: fall back to the client's requested cwd,
		// matching SessionManager.#switchToLoadedFile and SessionSwitch.
	}
	return resolvedFallback;
}

function parseCursor(cursor: string | undefined): number {
	if (!cursor) {
		return 0;
	}
	const parsed = Number.parseInt(cursor, 10);
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new Error(`Invalid ACP session cursor: ${cursor}`);
	}
	return parsed;
}

function buildReplayAssistantToolArgs(item: ReplayableToolItem): unknown {
	if ("arguments" in item) {
		return normalizeReplayToolArguments(item.arguments).args;
	}
	if (item.type === "tool_use" && "input" in item) {
		return item.input;
	}
	return {};
}

function buildReplayToolArgs(details: unknown): { path?: string } {
	if (typeof details !== "object" || details === null || !("path" in details)) {
		return {};
	}
	const value = (details as { path?: unknown }).path;
	return typeof value === "string" && value.length > 0 ? { path: value } : {};
}

function wrapReplayContent(
	sessionId: string,
	content: PromptRequest["prompt"],
	kind: "agent_message_chunk" | "user_message_chunk",
	messageId: string,
): SessionNotification[] {
	return content.map(block => ({
		sessionId,
		update: {
			sessionUpdate: kind,
			content: block,
			messageId,
		},
	}));
}

function extractReplayContent(content: unknown, errorMessage: string | undefined): PromptRequest["prompt"] {
	const replay: PromptRequest["prompt"] = [];
	// Raw session entries retain string user content; context replay uses blocks.
	if (typeof content === "string" && content.length > 0) {
		replay.push({ type: "text", text: content });
	}
	if (Array.isArray(content)) {
		for (const item of content) {
			if (typeof item !== "object" || item === null || !("type" in item)) {
				continue;
			}
			if (item.type === "text" && "text" in item && typeof item.text === "string" && item.text.length > 0) {
				replay.push({ type: "text", text: item.text });
				continue;
			}
			if (
				item.type === "image" &&
				"data" in item &&
				"mimeType" in item &&
				typeof item.data === "string" &&
				typeof item.mimeType === "string"
			) {
				replay.push({ type: "image", data: item.data, mimeType: item.mimeType });
			}
		}
	}
	if (replay.length === 0 && errorMessage) {
		replay.push({ type: "text", text: errorMessage });
	}
	return replay;
}

function resolveMcpStartupWaitMs(
	configs: Record<string, MCPServerConfig>,
	configuredMs: number | undefined,
): number | undefined {
	if (configuredMs === undefined || !Number.isFinite(configuredMs) || configuredMs < 0) {
		return undefined;
	}
	let effectiveMs = configuredMs;
	for (const config of Object.values(configs)) {
		const serverTimeoutMs = resolveMCPTimeoutMs(config.timeout);
		if (isMCPTimeoutEnabled(serverTimeoutMs) && serverTimeoutMs < effectiveMs) {
			effectiveMs = serverTimeoutMs;
		}
	}
	return effectiveMs;
}

function toNameValueMap(values: Array<{ name: string; value: string }>): { [name: string]: string } {
	const mapped: { [name: string]: string } = {};
	for (const value of values) {
		mapped[value.name] = value.value;
	}
	return mapped;
}

async function disposeSessionRecord(record: ManagedSessionRecord): Promise<void> {
	record.lifetimeUnsubscribe?.();
	if (record.mcpManager) {
		try {
			await record.mcpManager.disconnectAll();
		} catch (error) {
			logger.warn("Failed to disconnect ACP MCP servers", { error });
		}
		record.mcpManager = undefined;
	}
	try {
		await record.session.dispose();
	} catch (error) {
		logger.warn("Failed to dispose ACP session", { error });
	}
}

async function disposeStandaloneSession(session: AgentSession): Promise<void> {
	try {
		await session.dispose();
	} catch (error) {
		logger.warn("Failed to dispose ACP session", { error });
	}
}
