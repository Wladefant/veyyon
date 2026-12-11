import { readSseJson } from "@veyyon/utils/stream";
import { resolveApiKeyOnce } from "../auth-retry";
import * as AIError from "../error";
import {
	fetchNeonLoopback,
	NEON_API,
	NEON_APP,
	NEON_MODEL,
	NEON_PROVIDER,
	NEON_REGISTRATION_ENV,
	readNeonRegistration,
	resolveNeonGrant,
} from "../neon-registration";
import type { Api, Context, Model, SimpleStreamOptions } from "../types";
import { normalizeSystemPrompts } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	buildGoogleBaseGenerationConfig,
	consumeGoogleStream,
	convertMessages,
	convertTools,
	type GenerateContentResponse,
	googleDoneReason,
} from "./google-shared";
import { createInitialResponsesAssistantMessage } from "./initial-message";

export function streamNeonSynthetic(model: Model<Api>, context: Context, options: SimpleStreamOptions) {
	const stream = new AssistantMessageEventStream();
	const output = createInitialResponsesAssistantMessage(model.api, model.provider, model.id);
	void (async () => {
		const start = performance.now();
		try {
			const registration = readNeonRegistration();
			if (
				!registration ||
				model.api !== NEON_API ||
				model.provider !== NEON_PROVIDER ||
				model.id !== NEON_MODEL ||
				model.baseUrl !== registration.inferenceUrl
			) {
				throw new AIError.ConfigurationError(`Synthetic Neon model does not match ${NEON_REGISTRATION_ENV}.`);
			}
			const { apiKey, ...generationOptions } = options;
			const handle = await resolveApiKeyOnce(apiKey, options.signal);
			const bearer =
				readNeonRegistration()?.fingerprint === registration.fingerprint
					? resolveNeonGrant(handle, registration)
					: undefined;
			if (!bearer) throw new AIError.ConfigurationError("Sign in to Synthetic Neon for this registration first.");

			const neon = model as Model<typeof NEON_API>;
			const system = normalizeSystemPrompts(context.systemPrompt);
			const response = await fetchNeonLoopback(new URL(registration.inferenceUrl), {
				method: "POST",
				headers: {
					Authorization: `Bearer ${bearer}`,
					"Content-Type": "application/json",
					Accept: "text/event-stream",
				},
				body: JSON.stringify({
					model: NEON_MODEL,
					contents: convertMessages(neon, context),
					tools: context.tools ? convertTools(context.tools, neon) : undefined,
					systemInstruction: system.length > 0 ? { parts: system.map(text => ({ text })) } : undefined,
					generationConfig: buildGoogleBaseGenerationConfig(generationOptions),
				}),
				signal: options.signal,
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new AIError.ProviderHttpError(`Synthetic Neon request failed (HTTP ${response.status}).`, response.status);
			}
			if (
				response.headers.get("x-veyyon-app") !== NEON_APP ||
				response.headers.get("x-veyyon-account") !== registration.accountId ||
				response.headers.get("x-veyyon-model") !== NEON_MODEL ||
				response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream" ||
				!response.body
			) {
				await response.body?.cancel();
				throw new AIError.ConfigurationError("Synthetic Neon response does not match the registration or stream format.");
			}
			stream.push({ type: "start", partial: output });
			await consumeGoogleStream({
				googleStream: checkedChunks(response.body, options.signal),
				output,
				stream,
				model: neon,
				options,
				onFirstToken: () => {
					output.ttft = performance.now() - start;
				},
			});
			output.duration = performance.now() - start;
			stream.push({ type: "done", reason: googleDoneReason(output, NEON_PROVIDER), message: output });
		} catch (error) {
			AIError.applyFinalizeResult(output, await AIError.finalize(error, { api: model.api, signal: options.signal }));
			output.duration = performance.now() - start;
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			stream.end();
		}
	})();
	return stream;
}

async function* checkedChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
	for await (const chunk of readSseJson<GenerateContentResponse>(body, signal)) {
		if (chunk.modelVersion !== undefined && chunk.modelVersion !== NEON_MODEL) {
			throw new AIError.ConfigurationError("Synthetic Neon stream reported a different model.");
		}
		yield chunk;
	}
}
