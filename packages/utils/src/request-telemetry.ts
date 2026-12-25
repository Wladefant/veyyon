/**
 * Host-boundary OpenTelemetry tracing, W3C Trace Context propagation, and
 * single-shot wide `request.complete` events.
 *
 * Reuses `@veyyon/utils/logger` for structured wide events and loads
 * `@opentelemetry/api` lazily on first runtime use so CLI startup pays zero
 * module evaluation cost when no traced request runs.
 *
 * Privacy contract:
 * - Only safe, low-cardinality service/route metadata and explicitly attached
 *   authenticated business IDs cross into spans and wide events.
 * - Request/response bodies, raw URLs/queries, error messages/stacks, bearer
 *   tokens, and untrusted `baggage` headers are never emitted.
 * - Inbound `traceparent`/`tracestate` headers are validated strictly per W3C
 *   Trace Context and are never treated as authorization or identity.
 * - Tracer, exporter, and log-sink failures are isolated so telemetry can never
 *   fail a business operation.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type * as OpenTelemetry from "@opentelemetry/api";
import * as logger from "./logger";

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.+))?$/i;
const ALL_ZERO_TRACE_ID = "00000000000000000000000000000000";
const ALL_ZERO_SPAN_ID = "0000000000000000";
const MAX_TRACESTATE_LENGTH = 512;
const MAX_TRACESTATE_ENTRIES = 32;
const TRACESTATE_MEMBER_RE = /^[a-z0-9_*/@-]{1,256}=[\x20-\x2b\x2d-\x3c\x3e-\x7e]{1,256}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_ERROR_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SECRET_VALUE_RE =
	/^(?:bearer\s+|basic\s+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|xox[abp]-[a-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i;
const MAX_SAFE_ID_LENGTH = 128;

const SPAN_KIND_INTERNAL: OpenTelemetry.SpanKind.INTERNAL = 0;
const SPAN_KIND_SERVER: OpenTelemetry.SpanKind.SERVER = 1;
const SPAN_KIND_CLIENT: OpenTelemetry.SpanKind.CLIENT = 2;
const SPAN_STATUS_OK: OpenTelemetry.SpanStatusCode.OK = 1;
const SPAN_STATUS_ERROR: OpenTelemetry.SpanStatusCode.ERROR = 2;

export const DEFAULT_HOST_TRACER_NAME = "@veyyon/host";

let openTelemetry: typeof OpenTelemetry | undefined;

/**
 * Lazily load `@opentelemetry/api` on first runtime call so CLI startup never
 * evaluates the package at rest (matching `packages/agent/src/telemetry.ts`).
 */
function loadOpenTelemetry(): typeof OpenTelemetry | undefined {
	if (openTelemetry) return openTelemetry;
	try {
		openTelemetry = require("@opentelemetry/api") as typeof OpenTelemetry;
		return openTelemetry;
	} catch {
		return undefined;
	}
}

/** Validated W3C Trace Context fields. */
export interface TraceContext {
	readonly traceId: string;
	readonly spanId: string;
	readonly traceFlags: number;
	readonly traceState?: string;
	readonly isRemote?: boolean;
}

/** Canonical application outcome recorded on every `request.complete` event. */
export type RequestOutcome = "ok" | "client_error" | "server_error" | "cancelled" | "error";

/** Safe business and routing metadata explicitly attached by authenticated host handlers. */
export interface SafeBusinessContext {
	authenticated?: boolean;
	userId?: string;
	workspaceId?: string;
	sessionId?: string;
	businessId?: string;
	requestId?: string;
	routeKind?: string;
	provider?: string;
	model?: string;
	action?: string;
}

/** One wide structured event emitted exactly once per completed host request. */
export interface WideRequestCompleteEvent {
	readonly event: "request.complete";
	readonly service: string;
	readonly service_version: string;
	readonly environment: string;
	readonly trace_id: string;
	readonly span_id: string;
	readonly parent_span_id?: string;
	readonly http_method: string;
	readonly http_route: string;
	readonly http_status: number;
	readonly duration_ms: number;
	readonly app_outcome: RequestOutcome;
	readonly streaming: boolean;
	readonly authenticated?: boolean;
	readonly user_id?: string;
	readonly workspace_id?: string;
	readonly session_id?: string;
	readonly business_id?: string;
	readonly request_id?: string;
	readonly route_kind?: string;
	readonly provider?: string;
	readonly model?: string;
	readonly action?: string;
	readonly error_type?: string;
}

/** Optional host-level telemetry configuration accepted by server constructors. */
export interface HostTelemetryOptions {
	readonly service?: string;
	readonly serviceVersion?: string;
	readonly environment?: string;
	readonly tracerName?: string;
	readonly tracer?: OpenTelemetry.Tracer;
	readonly onRequestComplete?: (event: WideRequestCompleteEvent) => void;
}

/** Resolved route template for one HTTP request (never a raw URL or query string). */
export interface ResolvedHttpRoute {
	readonly route: string;
	readonly routeKind?: string;
}

/** Options for {@link traceHttpRequest}. */
export interface TraceHttpRequestOptions extends HostTelemetryOptions {
	readonly service: string;
	readonly resolveRoute: (req: Request, url: URL) => ResolvedHttpRoute | string;
}

/** Outcome returned by a traced non-HTTP host action handler. */
export interface HostActionOutcome {
	readonly status: number;
	readonly outcome?: RequestOutcome;
	readonly errorType?: string;
}

/** Options for {@link traceHostAction}. */
export interface TraceHostActionOptions extends HostTelemetryOptions {
	readonly service: string;
	readonly action: string;
	readonly requestId?: string;
	readonly traceparent?: string;
	readonly tracestate?: string;
	readonly routeKind?: string;
}

/** Options for {@link traceAsyncOperation}. */
export interface TraceAsyncOperationOptions<TArgs extends readonly unknown[]> {
	readonly kind?: "internal" | "client" | "server";
	readonly tracerName?: string;
	readonly tracer?: OpenTelemetry.Tracer;
	readonly attributes?: OpenTelemetry.Attributes | ((...args: TArgs) => OpenTelemetry.Attributes | undefined);
}

interface ActiveRequestScope {
	traceContext: TraceContext;
	business: SafeBusinessContext;
	requestSpan?: OpenTelemetry.Span;
}

const requestTraceStorage = new AsyncLocalStorage<ActiveRequestScope>();

function generateHexId(byteLength: number): string {
	const bytes = new Uint8Array(byteLength);
	for (;;) {
		globalThis.crypto.getRandomValues(bytes);
		let id = "";
		for (let i = 0; i < bytes.length; i += 1) {
			id += bytes[i].toString(16).padStart(2, "0");
		}
		if (id !== ALL_ZERO_TRACE_ID && id !== ALL_ZERO_SPAN_ID) return id;
	}
}

function isValidHexId(value: string | undefined, length: number, allZero: string): value is string {
	if (!value || value.length !== length || value === allZero) return false;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		const isHex = (code >= 48 && code <= 57) || (code >= 97 && code <= 102);
		if (!isHex) return false;
	}
	return true;
}

/**
 * Parse and validate a W3C `traceparent` header.
 *
 * Returns `undefined` for malformed headers, version `ff`, version `00` with
 * trailing fields, or all-zero `trace-id` / `parent-id`.
 */
export function parseTraceparent(header: string | null | undefined): TraceContext | undefined {
	if (typeof header !== "string") return undefined;
	const trimmed = header.trim();
	if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed)) return undefined;
	const match = TRACEPARENT_RE.exec(trimmed);
	if (!match) return undefined;
	const version = match[1].toLowerCase();
	if (version === "ff") return undefined;
	if (version === "00" && match[5] !== undefined) return undefined;
	const traceId = match[2].toLowerCase();
	const spanId = match[3].toLowerCase();
	if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) return undefined;
	const traceFlags = Number.parseInt(match[4], 16);
	return { traceId, spanId, traceFlags, isRemote: true };
}

/**
 * Sanitize a W3C `tracestate` header, rejecting control characters, header
 * injection, oversized strings, and malformed list members.
 */
export function sanitizeTracestate(header: string | null | undefined): string | undefined {
	if (typeof header !== "string") return undefined;
	const trimmed = header.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_TRACESTATE_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
		return undefined;
	}
	const members = trimmed
		.split(",")
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);
	if (members.length === 0 || members.length > MAX_TRACESTATE_ENTRIES) return undefined;
	for (const member of members) {
		if (!TRACESTATE_MEMBER_RE.test(member)) return undefined;
	}
	return members.join(",");
}

/** Format a valid W3C version-00 `traceparent` header value. */
export function formatTraceparent(ctx: Pick<TraceContext, "traceId" | "spanId" | "traceFlags">): string {
	const flags = (ctx.traceFlags & 0xff).toString(16).padStart(2, "0");
	return `00-${ctx.traceId}-${ctx.spanId}-${flags}`;
}

function readHeaderCaseInsensitive(
	headers: Headers | Readonly<Record<string, string | undefined>>,
	name: string,
): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && typeof value === "string") return value;
	}
	return undefined;
}

/**
 * Extract W3C `traceparent` (and `tracestate` only when `traceparent` is valid)
 * from inbound HTTP headers. Never reads `baggage` or authorization headers.
 */
export function extractTraceContextFromHeaders(
	headers: Headers | Readonly<Record<string, string | undefined>>,
): TraceContext | undefined {
	const parsed = parseTraceparent(readHeaderCaseInsensitive(headers, "traceparent"));
	if (!parsed) return undefined;
	const traceState = sanitizeTracestate(readHeaderCaseInsensitive(headers, "tracestate"));
	return traceState ? { ...parsed, traceState } : parsed;
}

/**
 * Return the active trace context from the active OpenTelemetry span (when an
 * SDK is registered) or the current host request scope.
 */
export function getActiveTraceContext(): TraceContext | undefined {
	const scope = requestTraceStorage.getStore();
	const otel = openTelemetry ?? (scope ? loadOpenTelemetry() : undefined);
	if (otel) {
		try {
			const activeSpan = otel.trace.getSpan(otel.context.active());
			const sc = activeSpan?.spanContext();
			if (sc && isValidHexId(sc.traceId, 32, ALL_ZERO_TRACE_ID) && isValidHexId(sc.spanId, 16, ALL_ZERO_SPAN_ID)) {
				const rawState = sc.traceState?.serialize();
				const traceState = sanitizeTracestate(rawState) ?? scope?.traceContext.traceState;
				return {
					traceId: sc.traceId,
					spanId: sc.spanId,
					traceFlags: sc.traceFlags,
					...(traceState ? { traceState } : {}),
				};
			}
		} catch {
			// Fall back to the request ALS context if the active OTEL API throws.
		}
	}
	return scope?.traceContext;
}

/**
 * Inject active W3C `traceparent` (and `tracestate` when present) into an
 * outgoing HTTP header map without mutating caller authorization headers.
 */
export function injectTraceHeaders(
	headers?: Headers | Readonly<Record<string, string>>,
	explicitContext?: TraceContext,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (headers instanceof Headers) {
		headers.forEach((value, key) => {
			out[key] = value;
		});
	} else if (headers) {
		Object.assign(out, headers);
	}
	const active = explicitContext ?? getActiveTraceContext();
	if (!active) return out;
	if (!isValidHexId(active.traceId, 32, ALL_ZERO_TRACE_ID) || !isValidHexId(active.spanId, 16, ALL_ZERO_SPAN_ID)) {
		return out;
	}
	for (const key of Object.keys(out)) {
		const lower = key.toLowerCase();
		if (lower === "traceparent" || lower === "tracestate") {
			delete out[key];
		}
	}
	out.traceparent = formatTraceparent(active);
	if (active.traceState) {
		const cleanState = sanitizeTracestate(active.traceState);
		if (cleanState) out.tracestate = cleanState;
	}
	return out;
}

/**
 * Strip query strings, fragments, and control characters so a route attribute
 * never carries raw query parameters or untrusted URL payloads.
 */
export function sanitizeRouteTemplate(route: string): string {
	const withoutQuery = route.split(/[?#]/, 1)[0] ?? "/";
	const cleaned = withoutQuery.replace(/[\x00-\x1f\x7f]/g, "").trim();
	return cleaned.length > 0 ? cleaned : "/";
}

function sanitizeSafeId(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed)) return undefined;
	if (SECRET_VALUE_RE.test(trimmed)) return undefined;
	return trimmed.length > MAX_SAFE_ID_LENGTH ? trimmed.slice(0, MAX_SAFE_ID_LENGTH) : trimmed;
}

function safeErrorType(error: unknown): string {
	if (error instanceof Error && SAFE_ERROR_NAME_RE.test(error.name)) return error.name;
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
	) {
		const code = (error as { code: string }).code;
		if (SAFE_ERROR_NAME_RE.test(code)) return code;
	}
	return "Error";
}

function resolveEnvironment(explicit: string | undefined): string {
	return (
		sanitizeSafeId(explicit) ??
		sanitizeSafeId(process.env.VEYYON_ENV) ??
		sanitizeSafeId(process.env.NODE_ENV) ??
		"development"
	);
}

function resolveServiceVersion(explicit: string | undefined): string {
	return sanitizeSafeId(explicit) ?? sanitizeSafeId(process.env.VEYYON_VERSION) ?? "unknown";
}

/**
 * Attach safe, authenticated business context to the currently executing
 * traced host request. No-op when called outside a traced request.
 */
export function recordRequestContext(patch: Partial<SafeBusinessContext>): void {
	const scope = requestTraceStorage.getStore();
	if (!scope) return;
	if (typeof patch.authenticated === "boolean") scope.business.authenticated = patch.authenticated;
	if (patch.userId !== undefined) scope.business.userId = sanitizeSafeId(patch.userId);
	if (patch.workspaceId !== undefined) scope.business.workspaceId = sanitizeSafeId(patch.workspaceId);
	if (patch.sessionId !== undefined) scope.business.sessionId = sanitizeSafeId(patch.sessionId);
	if (patch.businessId !== undefined) scope.business.businessId = sanitizeSafeId(patch.businessId);
	if (patch.requestId !== undefined) scope.business.requestId = sanitizeSafeId(patch.requestId);
	if (patch.routeKind !== undefined) scope.business.routeKind = sanitizeSafeId(patch.routeKind);
	if (patch.provider !== undefined) scope.business.provider = sanitizeSafeId(patch.provider);
	if (patch.model !== undefined) scope.business.model = sanitizeSafeId(patch.model);
	if (patch.action !== undefined) scope.business.action = sanitizeSafeId(patch.action);

	if (scope.requestSpan) {
		safeRun(() => {
			if (typeof scope.business.authenticated === "boolean") {
				scope.requestSpan?.setAttribute("app.authenticated", scope.business.authenticated);
			}
			if (scope.business.userId) scope.requestSpan?.setAttribute("enduser.id", scope.business.userId);
			if (scope.business.workspaceId)
				scope.requestSpan?.setAttribute("app.workspace.id", scope.business.workspaceId);
			if (scope.business.sessionId) scope.requestSpan?.setAttribute("app.session.id", scope.business.sessionId);
			if (scope.business.businessId) scope.requestSpan?.setAttribute("app.business.id", scope.business.businessId);
			if (scope.business.requestId) scope.requestSpan?.setAttribute("app.request.id", scope.business.requestId);
			if (scope.business.routeKind) scope.requestSpan?.setAttribute("app.route.kind", scope.business.routeKind);
			if (scope.business.provider) scope.requestSpan?.setAttribute("gen_ai.provider.name", scope.business.provider);
			if (scope.business.model) scope.requestSpan?.setAttribute("gen_ai.request.model", scope.business.model);
		});
	}
}

function safeRun(fn: () => void): void {
	try {
		fn();
	} catch {
		// Telemetry, exporter, and log-sink failures must never fail business work.
	}
}

function mapStatusToOutcome(status: number, aborted: boolean): RequestOutcome {
	if (status === 499 || aborted) return "cancelled";
	if (status >= 500) return "server_error";
	if (status >= 400) return "client_error";
	return "ok";
}

function isStreamingResponse(response: Response): boolean {
	if (!response.body) return false;
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	return contentType.includes("text/event-stream");
}

function startHostSpan(
	otel: typeof OpenTelemetry | undefined,
	options: HostTelemetryOptions,
	name: string,
	spanKind: OpenTelemetry.SpanKind,
	remoteParent: TraceContext | undefined,
	attributes: OpenTelemetry.Attributes,
): {
	span: OpenTelemetry.Span | undefined;
	activeOtelContext: OpenTelemetry.Context | undefined;
	traceContext: TraceContext;
} {
	let span: OpenTelemetry.Span | undefined;
	let activeOtelContext: OpenTelemetry.Context | undefined;
	if (otel) {
		safeRun(() => {
			let parentCtx = otel.context.active();
			if (remoteParent) {
				const remoteSpanContext: OpenTelemetry.SpanContext = {
					traceId: remoteParent.traceId,
					spanId: remoteParent.spanId,
					traceFlags: remoteParent.traceFlags,
					isRemote: true,
					...(remoteParent.traceState ? { traceState: otel.createTraceState(remoteParent.traceState) } : {}),
				};
				parentCtx = otel.trace.setSpanContext(parentCtx, remoteSpanContext);
			}
			const tracer = options.tracer ?? otel.trace.getTracer(options.tracerName ?? DEFAULT_HOST_TRACER_NAME);
			span = tracer.startSpan(name, { kind: spanKind, attributes }, parentCtx);
			activeOtelContext = otel.trace.setSpan(parentCtx, span);
		});
	}

	let traceContext: TraceContext | undefined;
	if (span) {
		safeRun(() => {
			const sc = span?.spanContext();
			if (sc && isValidHexId(sc.traceId, 32, ALL_ZERO_TRACE_ID) && isValidHexId(sc.spanId, 16, ALL_ZERO_SPAN_ID)) {
				const traceState = sanitizeTracestate(sc.traceState?.serialize()) ?? remoteParent?.traceState;
				traceContext = {
					traceId: sc.traceId,
					spanId: sc.spanId,
					traceFlags: sc.traceFlags,
					...(traceState ? { traceState } : {}),
				};
			}
		});
	}

	if (!traceContext) {
		traceContext = {
			traceId: remoteParent?.traceId ?? generateHexId(16),
			spanId: generateHexId(8),
			traceFlags: remoteParent?.traceFlags ?? 1,
			...(remoteParent?.traceState ? { traceState: remoteParent.traceState } : {}),
		};
	}

	return { span, activeOtelContext, traceContext };
}

function buildWideEvent(params: {
	service: string;
	serviceVersion: string;
	environment: string;
	traceContext: TraceContext;
	parentSpanId: string | undefined;
	method: string;
	route: string;
	status: number;
	durationMs: number;
	outcome: RequestOutcome;
	streaming: boolean;
	business: SafeBusinessContext;
	errorType?: string;
}): WideRequestCompleteEvent {
	const event: WideRequestCompleteEvent = {
		event: "request.complete",
		service: params.service,
		service_version: params.serviceVersion,
		environment: params.environment,
		trace_id: params.traceContext.traceId,
		span_id: params.traceContext.spanId,
		...(params.parentSpanId ? { parent_span_id: params.parentSpanId } : {}),
		http_method: params.method,
		http_route: params.route,
		http_status: params.status,
		duration_ms: Number(Math.max(0, params.durationMs).toFixed(3)),
		app_outcome: params.outcome,
		streaming: params.streaming,
		...(typeof params.business.authenticated === "boolean" ? { authenticated: params.business.authenticated } : {}),
		...(params.business.userId ? { user_id: params.business.userId } : {}),
		...(params.business.workspaceId ? { workspace_id: params.business.workspaceId } : {}),
		...(params.business.sessionId ? { session_id: params.business.sessionId } : {}),
		...(params.business.businessId ? { business_id: params.business.businessId } : {}),
		...(params.business.requestId ? { request_id: params.business.requestId } : {}),
		...(params.business.routeKind ? { route_kind: params.business.routeKind } : {}),
		...(params.business.provider ? { provider: params.business.provider } : {}),
		...(params.business.model ? { model: params.business.model } : {}),
		...(params.business.action ? { action: params.business.action } : {}),
		...(params.errorType ? { error_type: params.errorType } : {}),
	};
	return event;
}

function emitWideEvent(event: WideRequestCompleteEvent, options: HostTelemetryOptions): void {
	safeRun(() => {
		logger.info("request.complete", event as unknown as Record<string, unknown>);
	});
	if (options.onRequestComplete) {
		safeRun(() => {
			const maybePromise: unknown = options.onRequestComplete?.(event);
			if (
				typeof maybePromise === "object" &&
				maybePromise !== null &&
				"catch" in maybePromise &&
				typeof (maybePromise as { catch?: unknown }).catch === "function"
			) {
				(maybePromise as Promise<unknown>).catch(() => {});
			}
		});
	}
}

function finalizeSpan(
	span: OpenTelemetry.Span | undefined,
	status: number,
	outcome: RequestOutcome,
	streaming: boolean,
	errorType?: string,
): void {
	if (!span) return;
	safeRun(() => {
		span.setAttributes({
			"http.response.status_code": status,
			"app.outcome": outcome,
			"app.streaming": streaming,
			...(errorType ? { "error.type": errorType } : {}),
		});
		if (outcome === "server_error" || outcome === "error") {
			span.setStatus({ code: SPAN_STATUS_ERROR });
		} else if (outcome === "ok") {
			span.setStatus({ code: SPAN_STATUS_OK });
		}
		span.end();
	});
}

/**
 * Trace one HTTP request at the host server boundary:
 * - Consumes valid W3C `traceparent`/`tracestate` without treating it as auth.
 * - Activates an OpenTelemetry SERVER span + request scope across `await`s.
 * - Emits exactly one wide `request.complete` event per request (including
 *   streaming completion, client cancellation, and thrown errors).
 * - Isolates all tracer, exporter, and sink errors so business responses and
 *   thrown errors are preserved verbatim.
 */
export async function traceHttpRequest(
	options: TraceHttpRequestOptions,
	req: Request,
	handler: () => Promise<Response> | Response,
): Promise<Response> {
	const startedAt = performance.now();
	const method = req.method.toUpperCase();
	let url: URL;
	try {
		url = new URL(req.url);
	} catch {
		url = new URL("http://invalid.local/");
	}

	let route = "/";
	let routeKind: string | undefined;
	try {
		const resolved = options.resolveRoute(req, url);
		if (typeof resolved === "string") {
			route = sanitizeRouteTemplate(resolved);
		} else {
			route = sanitizeRouteTemplate(resolved.route);
			routeKind = sanitizeSafeId(resolved.routeKind);
		}
	} catch {
		route = "/";
	}

	const service = sanitizeSafeId(options.service) ?? "veyyon-host";
	const serviceVersion = resolveServiceVersion(options.serviceVersion);
	const environment = resolveEnvironment(options.environment);
	const remoteParent = extractTraceContextFromHeaders(req.headers);
	const otel = loadOpenTelemetry();

	const { span, activeOtelContext, traceContext } = startHostSpan(
		otel,
		options,
		`${method} ${route}`,
		SPAN_KIND_SERVER,
		remoteParent,
		{
			"service.name": service,
			"service.version": serviceVersion,
			"deployment.environment.name": environment,
			"http.request.method": method,
			"http.route": route,
			...(routeKind ? { "app.route.kind": routeKind } : {}),
		},
	);

	const scope: ActiveRequestScope = {
		traceContext,
		business: routeKind ? { routeKind } : {},
		requestSpan: span,
	};

	let completed = false;
	const finish = (status: number, outcome: RequestOutcome, streaming: boolean, errorType?: string): void => {
		if (completed) return;
		completed = true;
		const durationMs = performance.now() - startedAt;
		finalizeSpan(span, status, outcome, streaming, errorType);
		const event = buildWideEvent({
			service,
			serviceVersion,
			environment,
			traceContext: scope.traceContext,
			parentSpanId: remoteParent?.spanId,
			method,
			route,
			status,
			durationMs,
			outcome,
			streaming,
			business: scope.business,
			errorType,
		});
		emitWideEvent(event, options);
	};

	const execute = (): Promise<Response> | Response =>
		requestTraceStorage.run(scope, () => {
			if (otel && activeOtelContext) {
				return otel.context.with(activeOtelContext, handler);
			}
			return handler();
		});

	let response: Response;
	try {
		response = await execute();
	} catch (error) {
		const aborted = req.signal.aborted;
		finish(aborted ? 499 : 500, aborted ? "cancelled" : "error", false, aborted ? undefined : safeErrorType(error));
		throw error;
	}

	if (!isStreamingResponse(response)) {
		const outcome = mapStatusToOutcome(response.status, req.signal.aborted);
		finish(response.status, outcome, false);
		return response;
	}

	// Streaming response (SSE): keep the span open and emit `request.complete`
	// once when the stream ends, is cancelled, aborts, or errors.
	const sourceBody = response.body;
	if (!sourceBody) {
		finish(response.status, mapStatusToOutcome(response.status, req.signal.aborted), true);
		return response;
	}

	const reader = sourceBody.getReader();
	const onAbort = (): void => {
		finish(499, "cancelled", true);
		void reader.cancel(req.signal.reason).catch(() => {});
	};
	if (req.signal.aborted) {
		onAbort();
	} else {
		req.signal.addEventListener("abort", onAbort, { once: true });
	}

	const detachAbort = (): void => {
		req.signal.removeEventListener("abort", onAbort);
	};

	const observedBody = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { value, done } = await reader.read();
				if (done) {
					detachAbort();
					finish(response.status, mapStatusToOutcome(response.status, req.signal.aborted), true);
					controller.close();
					return;
				}
				controller.enqueue(value);
			} catch (error) {
				detachAbort();
				const aborted = req.signal.aborted;
				finish(
					aborted ? 499 : response.status >= 400 ? response.status : 500,
					aborted ? "cancelled" : "error",
					true,
					aborted ? undefined : safeErrorType(error),
				);
				controller.error(error);
			}
		},
		async cancel(reason) {
			detachAbort();
			finish(499, "cancelled", true);
			try {
				await reader.cancel(reason);
			} catch {
				// Upstream stream may already be closed/errored.
			}
		},
	});

	return new Response(observedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: new Headers(response.headers),
	});
}

/**
 * Trace one non-HTTP host request (such as a GUI host JSON-over-socket action)
 * with W3C traceparent consumption, active OTEL span context, and exactly one
 * wide `request.complete` event.
 */
export async function traceHostAction(
	options: TraceHostActionOptions,
	handler: () => Promise<HostActionOutcome> | HostActionOutcome,
): Promise<HostActionOutcome> {
	const startedAt = performance.now();
	const service = sanitizeSafeId(options.service) ?? "veyyon-host";
	const serviceVersion = resolveServiceVersion(options.serviceVersion);
	const environment = resolveEnvironment(options.environment);
	const action = sanitizeSafeId(options.action) ?? "unknown";
	const route = sanitizeRouteTemplate(`/action/${action}`);
	const routeKind = sanitizeSafeId(options.routeKind) ?? "action";
	const parsedParent = parseTraceparent(options.traceparent);
	const traceState = parsedParent ? sanitizeTracestate(options.tracestate) : undefined;
	const remoteParent = parsedParent ? (traceState ? { ...parsedParent, traceState } : parsedParent) : undefined;
	const otel = loadOpenTelemetry();

	const { span, activeOtelContext, traceContext } = startHostSpan(
		otel,
		options,
		`ACTION ${route}`,
		SPAN_KIND_SERVER,
		remoteParent,
		{
			"service.name": service,
			"service.version": serviceVersion,
			"deployment.environment.name": environment,
			"http.request.method": "ACTION",
			"http.route": route,
			"app.route.kind": routeKind,
			"app.action": action,
		},
	);

	const scope: ActiveRequestScope = {
		traceContext,
		business: {
			routeKind,
			action,
			...(options.requestId ? { requestId: sanitizeSafeId(options.requestId) } : {}),
		},
		requestSpan: span,
	};

	let completed = false;
	const finish = (status: number, outcome: RequestOutcome, errorType?: string): void => {
		if (completed) return;
		completed = true;
		const durationMs = performance.now() - startedAt;
		finalizeSpan(span, status, outcome, false, errorType);
		const event = buildWideEvent({
			service,
			serviceVersion,
			environment,
			traceContext: scope.traceContext,
			parentSpanId: remoteParent?.spanId,
			method: "ACTION",
			route,
			status,
			durationMs,
			outcome,
			streaming: false,
			business: scope.business,
			errorType,
		});
		emitWideEvent(event, options);
	};

	const execute = (): Promise<HostActionOutcome> | HostActionOutcome =>
		requestTraceStorage.run(scope, () => {
			if (otel && activeOtelContext) {
				return otel.context.with(activeOtelContext, handler);
			}
			return handler();
		});

	try {
		const result = await execute();
		const outcome = result.outcome ?? mapStatusToOutcome(result.status, false);
		finish(result.status, outcome, result.errorType ? sanitizeSafeId(result.errorType) : undefined);
		return result;
	} catch (error) {
		finish(500, "error", safeErrorType(error));
		throw error;
	}
}

/**
 * Wrap an async function or method at its definition in an OpenTelemetry child
 * span. Preserves `this` binding, parameter/return types, thrown errors, and
 * isolates tracer/exporter failures.
 */
export function traceAsyncOperation<TThis, TArgs extends readonly unknown[], TResult>(
	name: string,
	options: TraceAsyncOperationOptions<NoInfer<TArgs>>,
	fn: (this: TThis, ...args: TArgs) => Promise<TResult>,
): (this: TThis, ...args: TArgs) => Promise<TResult> {
	const spanKind =
		options.kind === "client" ? SPAN_KIND_CLIENT : options.kind === "server" ? SPAN_KIND_SERVER : SPAN_KIND_INTERNAL;

	return async function tracedAsyncOperation(this: TThis, ...args: TArgs): Promise<TResult> {
		const otel = loadOpenTelemetry();
		let span: OpenTelemetry.Span | undefined;
		let activeOtelContext: OpenTelemetry.Context | undefined;

		if (otel) {
			safeRun(() => {
				const attrs = typeof options.attributes === "function" ? options.attributes(...args) : options.attributes;
				const tracer = options.tracer ?? otel.trace.getTracer(options.tracerName ?? DEFAULT_HOST_TRACER_NAME);
				const parentCtx = otel.context.active();
				span = tracer.startSpan(name, { kind: spanKind, ...(attrs ? { attributes: attrs } : {}) }, parentCtx);
				activeOtelContext = otel.trace.setSpan(parentCtx, span);
			});
		}

		const parentScope = requestTraceStorage.getStore();
		let childScope: ActiveRequestScope | undefined;
		if (span) {
			safeRun(() => {
				const sc = span?.spanContext();
				if (
					sc &&
					isValidHexId(sc.traceId, 32, ALL_ZERO_TRACE_ID) &&
					isValidHexId(sc.spanId, 16, ALL_ZERO_SPAN_ID)
				) {
					const traceState =
						sanitizeTracestate(sc.traceState?.serialize()) ?? parentScope?.traceContext.traceState;
					childScope = {
						traceContext: {
							traceId: sc.traceId,
							spanId: sc.spanId,
							traceFlags: sc.traceFlags,
							...(traceState ? { traceState } : {}),
						},
						business: parentScope?.business ?? {},
						requestSpan: parentScope?.requestSpan,
					};
				}
			});
		}
		if (!childScope && parentScope) {
			childScope = {
				traceContext: {
					traceId: parentScope.traceContext.traceId,
					spanId: generateHexId(8),
					traceFlags: parentScope.traceContext.traceFlags,
					...(parentScope.traceContext.traceState ? { traceState: parentScope.traceContext.traceState } : {}),
				},
				business: parentScope.business,
				requestSpan: parentScope.requestSpan,
			};
		}

		const invoke = (): Promise<TResult> => {
			const run = (): Promise<TResult> => fn.call(this, ...args);
			if (otel && activeOtelContext) {
				return otel.context.with(activeOtelContext, run);
			}
			return run();
		};

		try {
			const result = await (childScope ? requestTraceStorage.run(childScope, invoke) : invoke());
			if (span) {
				safeRun(() => {
					span?.setStatus({ code: SPAN_STATUS_OK });
					span?.end();
				});
			}
			return result;
		} catch (error) {
			if (span) {
				safeRun(() => {
					span?.setAttribute("error.type", safeErrorType(error));
					span?.setStatus({ code: SPAN_STATUS_ERROR });
					span?.end();
				});
			}
			throw error;
		}
	};
}
