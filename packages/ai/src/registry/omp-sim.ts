import { OMP_SIM_PROVIDER } from "@veyyon/catalog/provider-models/omp-sim";
import type { ProviderDefinition } from "./types";

export const ompSimProvider = {
	id: OMP_SIM_PROVIDER,
	name: "Veyyon Offline Simulator",
} as const satisfies ProviderDefinition;
