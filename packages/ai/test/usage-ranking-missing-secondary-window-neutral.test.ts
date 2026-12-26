import { expect, test } from "bun:test";
import {
	CredentialRanking,
	computeWindowRequiredDrain,
	normalizeUsageFraction,
} from "../src/auth-storage/usage-ranking";
import type { UsageLimit } from "../src/usage";

const provider = "anthropic";

function windowLimit(id: string, usedFraction: number): UsageLimit {
	return { id, label: id, scope: { provider }, amount: { unit: "percent", usedFraction } };
}

async function rank(...reports: UsageLimit[][]) {
	const ranking = new CredentialRanking(
		{
			getCredentialBlockedUntil: () => undefined,
			predictionProbeCredentialId: () => undefined,
			reconcilePrediction: () => {},
			markCredentialBlocked: () => {},
		},
		{
			requestTimeoutMs: 1000,
			reportFor: async (_, credential) => ({
				provider,
				fetchedAt: 0,
				limits: credential.type === "api_key" ? reports[Number(credential.key)] : [],
			}),
		},
	);
	const ordered = await ranking.rankApiKeySelections({
		provider,
		providerKey: provider,
		credentials: reports.map((_, index) => ({ index, credential: { type: "api_key", key: String(index) } })),
		order: reports.map((_, index) => index),
		rankingContext: {},
		strategy: {
			windowDefaults: { primaryMs: 18_000_000, secondaryMs: 604_800_000 },
			findWindowLimits: ({ limits }) => ({ primary: limits[0], secondary: limits[1] }),
		},
	});
	return ordered.map(candidate => candidate.selection.index);
}

test("a hot primary leaves a missing secondary at 50% usage and headroom", async () => {
	const primary = windowLimit("primary", 0.8);
	const hot = [primary, windowLimit("secondary", 0.8)];
	const neutral = [primary, windowLimit("secondary", 0.5)];
	expect(await rank(hot, [primary], neutral)).toEqual([1, 2, 0]);
	expect(await rank(neutral, [primary])).toEqual([0, 1]);
});

test("two missing windows score neutrally but yield to measured usage", async () => {
	expect(normalizeUsageFraction(undefined)).toBe(0.5);
	expect(computeWindowRequiredDrain(undefined, 0, 604_800_000)).toBe(0.5);
	const neutral = [windowLimit("primary", 0.5), windowLimit("secondary", 0.5)];
	expect(await rank([], neutral)).toEqual([1, 0]);
	expect(await rank(neutral, [])).toEqual([0, 1]);
});
