import type { ModelSpec } from "../types";
import { ZERO_MODEL_COST } from "../utils";

export const OMP_SIM_PROVIDER = "omp-sim";
export const OMP_SIM_MODEL_ID = "gemini-4-neon";

export const OMP_SIM_MODEL: ModelSpec<"google-generative-ai"> = {
	id: OMP_SIM_MODEL_ID,
	name: "Neon (Offline Simulator)",
	api: "google-generative-ai",
	provider: OMP_SIM_PROVIDER,
	baseUrl: "http://127.0.0.1",
	reasoning: false,
	input: ["text"],
	cost: ZERO_MODEL_COST,
	costKnown: true,
	contextWindow: 131072,
	maxTokens: 8192,
};
