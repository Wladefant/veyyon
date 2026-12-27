/** Read session eligibility at the point of selection, without applying a switch or entering retry. */
import type { Model } from "@veyyon/ai";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { ModelRelayBrain, RelayContext, RelayDecision, RelayModel } from "./model-relay";

interface RelaySession {
	getAvailableModels(): readonly Model[];
	readonly modelRegistry: Pick<ModelRegistry, "isSelectorSuppressed">;
}

/** Preserve the live model (including upstream routing) outside the JSON-safe decision. */
export function selectSessionRelayModel(
	session: RelaySession,
	brain: ModelRelayBrain,
	request: RelayContext = {},
): { decision: RelayDecision; model: Model | null } {
	const available = session.getAvailableModels();
	const candidates = new Map<string, Model>();
	for (const { id, model } of brain.lanes) {
		const matches = (item: RelayModel) => item.provider === model.provider && item.id === model.id;
		if (request.availableModels !== undefined && !request.availableModels.some(matches)) continue;
		const match = available.find(
			item => matches(item) && !session.modelRegistry.isSelectorSuppressed(formatModelStringWithRouting(item)),
		);
		if (match) candidates.set(id, match);
	}
	const decision = brain.selectLane({ ...request, availableModels: [...candidates.values()] });
	if (decision.status === "exhausted") return { decision, model: null };
	const model = candidates.get(decision.toLane);
	if (!model) throw new Error("Relay selected a model outside session availability");
	return { decision, model };
}
