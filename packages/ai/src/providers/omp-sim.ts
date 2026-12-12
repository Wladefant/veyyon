import { OMP_SIM_MODEL_ID } from "@veyyon/catalog/provider-models/omp-sim";
import { ConfigurationError } from "../error";
import { ompSimLiveRequested, ompSimLoopbackOrigin } from "../omp-sim-config";
import type { StreamFunction } from "../types";
import { buildGoogleGenerateContentParams, streamGoogleGenAI } from "./google-shared";

export const streamOmpSim: StreamFunction<"google-generative-ai"> = (model, context, options) =>
	streamGoogleGenAI({
		model,
		options,
		api: "google-generative-ai",
		prepare: () => {
			if (ompSimLiveRequested()) {
				throw new ConfigurationError(
					"Live Neon is unavailable. It requires a Google-approved Veyyon-owned client registration; omp-sim is offline only.",
				);
			}
			if (model.api !== "google-generative-ai" || model.id !== OMP_SIM_MODEL_ID) {
				throw new ConfigurationError("omp-sim only serves its bundled Neon simulator model.");
			}
			const origin = ompSimLoopbackOrigin();
			if (!origin) {
				throw new ConfigurationError("Set VEYYON_OMP_SIM_URL to http://127.0.0.1:<port> for the offline fixture.");
			}
			return {
				params: buildGoogleGenerateContentParams(model, context, options ?? {}),
				url: `${origin}/v1beta/models/${OMP_SIM_MODEL_ID}:streamGenerateContent?alt=sse`,
				headers: {},
				// Bypass provider proxies, credential headers and caller-supplied transports.
				fetch: (input, init) => {
					const direct: RequestInit = { ...init, redirect: "error" };
					// Bun 1.4 accepts false to bypass HTTP_PROXY. Its RequestInit declaration
					// only lists proxy URLs. An empty URL still uses the environment proxy.
					Object.assign(direct, { proxy: false });
					return fetch(input, direct);
				},
			};
		},
	});
