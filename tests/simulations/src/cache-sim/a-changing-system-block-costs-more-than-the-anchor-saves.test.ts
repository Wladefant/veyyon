/**
 * When a later system block changes every turn, the prefix the provider can
 * still read is the deepest one that ends before the change. How deep that is
 * depends on how many system markers sit before the change: a placement choice.
 *
 * WHY THIS FILE EXISTS. `applyPromptCaching` places up to three system markers:
 * the first system block, then walking back from the tail
 * (`cacheSystemPrefixBreakpoints` in `packages/ai/src/providers/anthropic.ts`).
 * Caching is positional: once block N changes, every prefix containing block N
 * is forfeited. With a volatile last block, the surviving prefix ends at the block
 * before it, so the placement decides how much of the prompt is re-read each turn.
 *
 * HISTORY. An earlier version of this file modelled production as marking block 0
 * and the last block only, and proposed a one-block-deeper anchor as the fix. The
 * shipped code already marks the block before the change, so that deeper anchor is
 * what production does on this shape. The rows below pin that.
 *
 * WHAT THIS DOES NOT CATCH.
 *   - Nothing here says which block is stable in production. A request cannot
 *     know that; the simulation is told.
 *   - The agent-sharing argument for anchoring block 0 is NOT modelled: one
 *     session runs here, so the harness prefix has no second reader. A deeper
 *     anchor keeps the shallow prefix cached too (a marker closes a prefix; it does
 *     not open one), but that is argued, not measured.
 *
 * MEASURED in CI run 45355283376 (job 138313317459, head 0bc2fbdf), six turns at
 * twenty-second gaps, in base-input-price equivalents. Volatile tail: production and
 * the simple placement each read 33245 tokens over turns 2-6. Production's turn-6
 * read is 6649 tokens, the project-block prefix, which the one-block-deeper anchor
 * matches; both cost 13889.5. These are CI figures from a run, not a local one.
 */
import { describe, expect, it } from "bun:test";
import {
	type Arm,
	armPayloads,
	conversationAfter,
	deepAnchor,
	growingSession,
	PRODUCTION,
	padding,
	prefixesOf,
	runArm,
	type SessionLedger,
	SIMPLE_PLACEMENT,
	type Step,
	systemPrompt,
} from "./harness";

const TURNS = 6;
const GAP_MS = 20_000;

/** The system prompt every arm sends, with a tail that changes on every turn. */
function volatileTailSession(): Step[] {
	const steps: Step[] = [];
	for (let turn = 1; turn <= TURNS; turn++) {
		steps.push({
			context: {
				// Argot's handle table is the shipped block that behaves this way: it
				// is last, and it changes as the session mints handles.
				systemPrompt: systemPrompt({ volatileSuffix: `handle table revision ${turn}` }),
				messages: conversationAfter(turn),
			},
			gapMs: turn === 1 ? 0 : GAP_MS,
		});
	}
	return steps;
}

const STABLE = growingSession({ turns: TURNS, gapMs: GAP_MS });

/** The deepest prefix an arm offers on its last turn, in estimated tokens. */
async function deepestPrefix(arm: Arm, steps: readonly Step[]): Promise<number> {
	const payloads = await armPayloads(arm, steps);
	return prefixesOf(payloads.at(-1) as (typeof payloads)[number]).at(-1)?.tokens ?? 0;
}

/** Tokens an arm read across every turn but the first, which can read nothing. */
function readAfterFirstTurn(ledger: SessionLedger): number {
	return ledger.turns.slice(1).reduce((sum, turn) => sum + turn.read, 0);
}

describe("a system block that changes every turn", () => {
	it("reads at least as much as the simpler placement on a volatile tail", async () => {
		const volatile = volatileTailSession();
		const production = await runArm(PRODUCTION, volatile);
		const simple = await runArm(SIMPLE_PLACEMENT, volatile);

		// The simpler rule marks system blocks 0 and 1, so it reaches the project block.
		// Production marks 0, 1 and 2, so it reaches the same block. Drop production's
		// middle marker and it reads only the harness, which this row would catch.
		expect(readAfterFirstTurn(production)).toBeGreaterThanOrEqual(readAfterFirstTurn(simple));
	});

	it("reaches the same prefix as a one-block-deeper anchor on every turn after the first", async () => {
		const volatile = volatileTailSession();
		const production = await runArm(PRODUCTION, volatile);
		const deeper = await runArm(deepAnchor(1), volatile);

		// Per-turn reads are flat on a volatile session: each turn falls back to its
		// deepest surviving marker, so the last turn's read is that marker's depth.
		expect(production.turns[TURNS - 1].read).toBe(deeper.turns[TURNS - 1].read);
	});

	/**
	 * A deeper anchor is not a fix on this shape, because production already marks the
	 * block before the change. It still has to cost nothing when the system prompt is
	 * stable, so the shipped placement is not traded for a different one.
	 */
	it("costs the same as a one-block-deeper anchor on a volatile tail, and no more when stable", async () => {
		const volatile = volatileTailSession();
		const productionVolatile = await runArm(PRODUCTION, volatile);
		const deeperVolatile = await runArm(deepAnchor(1), volatile);
		const productionStable = await runArm(PRODUCTION, STABLE);
		const deeperStable = await runArm(deepAnchor(1), STABLE);

		expect(deeperVolatile.cost).toBeCloseTo(productionVolatile.cost, 6);
		expect(deeperStable.cost).toBeLessThanOrEqual(productionStable.cost + 1e-6);
	});

	/**
	 * Moving the marker ONTO the changing block is the expensive mistake. It spends the
	 * stable marker on a prefix nothing can match again: on this fixture it reads
	 * nothing and costs more than double production. Any patch that moves a system
	 * marker has to know which block is stable.
	 */
	it("is made worse, not better, by anchoring the block that changes", async () => {
		const volatile = volatileTailSession();
		const production = await runArm(PRODUCTION, volatile);
		const ontoTheChange = await runArm(deepAnchor(2), volatile);

		expect(readAfterFirstTurn(ontoTheChange)).toBe(0);
		expect(ontoTheChange.cost).toBeGreaterThan(production.cost * 2);
	});

	/**
	 * And the reason the whole file is about the SYSTEM prompt: on a stable system
	 * prompt the shipped placement is already the best of the three, so this is not
	 * an argument for adopting the simpler rule.
	 */
	it("does not indict the shipped placement on a stable system prompt", async () => {
		const production = await runArm(PRODUCTION, STABLE);
		const simple = await runArm(SIMPLE_PLACEMENT, STABLE);

		expect(production.cost).toBeLessThanOrEqual(simple.cost);
	});

	/**
	 * A guard on the fixture rather than the product: if the volatile block ever
	 * stops being deep enough to matter, every row above would pass by measuring
	 * nothing.
	 */
	it("keeps the volatile block behind a prefix worth caching", async () => {
		const deepest = await deepestPrefix(PRODUCTION, volatileTailSession());

		expect(deepest).toBeGreaterThan(2048);
		expect(padding(1).length).toBe(4);
	});
});
