import type { ModelSpec, ResolvedGoogleCompat } from "../types";
import { applyCompatOverrides } from "./apply";

type GoogleApi = "google-generative-ai" | "google-gemini-cli" | "google-vertex";

/** Resolve Google API compat settings (`google-generative-ai`, `google-gemini-cli`, `google-vertex`). */
export function buildGoogleCompat(spec: ModelSpec<GoogleApi>): ResolvedGoogleCompat {
	const compat: ResolvedGoogleCompat = {
		base64SkipThoughtSignature: false,
	};
	applyCompatOverrides(compat, spec.compat);
	return compat;
}
