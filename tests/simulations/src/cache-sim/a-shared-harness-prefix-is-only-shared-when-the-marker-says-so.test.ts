/**
 * The shipped anchor on the first system block is there so an agent can read
 * the harness its parent already cached. Two sessions sharing one modelled cache
 * are what price that, and the first thing they show is that the sharing does not
 * happen: an entry is keyed by session unless the marker asks otherwise, and
 * nothing in this product asks.
 *
 * WHY THIS FILE EXISTS. The placement scenario beside this one measures how deep
 * `applyPromptCaching` reaches on a volatile system tail — `cacheSystemPrefixBreakpoints`
 * marks up to three system blocks (`system[0]`, `system[1]` and `system[2]`), so
 * keeping the shallow harness anchor on `system[0]` does not forfeit `system[1]`
 * on a three-block prompt. That single-session scenario cannot see cross-session
 * sharing. This file is the multi-session half: it prices keeping `system[0]`
 * anchored both as the product ships today (`scope` unset) and once `scope: "global"`
 * is set on that shallowest marker.
 *
 * HISTORY. An earlier version of this file modelled production as marking block 0
 * and the last block only, so keeping block 0 anchored penalized every session on
 * block 1 and only broke even at nine simultaneously sharing agents once
 * `scope: "global"` was set. Because shipped `cacheSystemPrefixBreakpoints` marks
 * block 1 as well, keeping block 0 anchored has zero single-session penalty on
 * this three-block prompt: unshared it ties `deepAnchor(1)` at every fan-out, and
 * with `scope: "global"` on the anchor it pays off from the very first sharing
 * agent.
 *
 * `scope: "global"` is the prompt-caching-scope beta; this repo sends the beta
 * header on both Anthropic layouts and the field is first-class on the wire type,
 * but no code path assigns it. So today every breakpoint is session-scoped, an
 * agent reads nothing its parent wrote, and the shallow anchor buys zero sharing
 * until the field is set.
 *
 * WHAT THIS DOES NOT CATCH.
 *   - Whether the provider is session-scoped by default at all. That is modelled
 *     from this repo's own wire documentation ("shares the breakpoint across
 *     sessions"), not derived from traffic: a provider that shared everything by
 *     default would make the session-keyed rows here pessimistic, and nothing in
 *     the file would notice.
 *   - Real agent fan-out or prompts with more than three system blocks, where a
 *     three-marker system budget can still trade anchor depth against middle blocks.
 *   - The write the parent pays to publish a shared prefix is modelled as the same
 *     write it pays anyway, because it marks that prefix either way. A provider
 *     charging a premium for a globally scoped write is priced separately in the
 *     pessimistic sensitivity row.
 *
 * RED PROOFS, observed rather than predicted.
 *   - the global-scope decorator made a no-op (marker returned unchanged): the
 *     sharing row and the fan-out saving row both red, which is what says those
 *     rows are about the field and not about identical harness bytes.
 *   - the agent's project block made identical to the parent's: the fan-out
 *     saving row reds, since `deepAnchor(1)` then shares the deeper project prefix
 *     and beats the shallow anchor.
 *   - the modelled cache made to ignore which session owns an entry: both the
 *     session-scoped row and the unshared tie row red, so those rows are about
 *     the session key and not about interleaving.
 *   - production's middle system marker dropped (reverting to two system markers):
 *     both the unshared tie row and the N=0 zero-penalty check red.
 *   - the shared-write premium made a no-op (the multiplier ignored): the
 *     pessimistic row reds on its own sensitivity check, so that row cannot pass by
 *     pricing two identical arms.
 *   - the anchor-only scoping widened to every system marker: the trap row reds,
 *     and it reds the way it was found — the premium turned the switch into a loss
 *     before the decorator was narrowed to the anchor.
 *
 * MEASURED, one six-turn parent with a changing system tail plus N three-turn
 * agents that share its 4811-token harness block and differ from block 1 on, in
 * base-input-price equivalents. Session-scoped, as the product ships: production
 * and `deepAnchor(1)` tie at every fan-out (13891.75 at N=0, 24225.70 at N=1,
 * 75895.45 at N=6, delta 0), because both cache through block 1 and neither
 * shares across sessions. With `scope: "global"` on the shallowest system marker,
 * both still tie at N=0 (13891.75) and from N=1 onward each sharing agent reads
 * the 4811-token harness prefix its parent wrote thirty seconds earlier, saving
 * 5532.65 per agent (18693.05 vs 24225.70 at N=1, 42699.55 vs 75895.45 at N=6).
 *
 * The switch itself, at N=1: 24225.70 unshared, 18693.05 shared, and 22301.30
 * shared under the pessimistic assumption that a shared write costs what the
 * dearest write in the table costs — still cheaper than not sharing. Scoping
 * every system marker instead of the anchor costs 25162.55 under the same
 * assumption, which is worse than not sharing at all, because the deepest system
 * marker sits on a block that changes every turn.
 */
import { describe, expect, it } from "bun:test";
import {
	type Arm,
	armPayloads,
	conversationAfter,
	deepAnchor,
	PRICE,
	PRODUCTION,
	prefixesOf,
	runFleet,
	type Step,
	sharedGlobally,
	systemPrompt,
} from "./harness";

const PARENT_TURNS = 6;
const AGENT_TURNS = 3;
const GAP_MS = 20_000;
/** The parent is already running when an agent starts; that is what sharing means. */
const AGENT_START_MS = 30_000;

/** A system prompt sharing the harness block and differing from block 1 onward. */
function systemFor(project: string, volatileSuffix: string): string[] {
	const blocks = systemPrompt({ volatileSuffix });
	blocks[1] = `PROJECT ${project}\n${"repository conventions that change when the project changes. ".repeat(120)}`;
	return blocks;
}

/** The parent: a long session whose trailing system block changes every turn. */
function parentSession(): Step[] {
	const steps: Step[] = [];
	for (let turn = 1; turn <= PARENT_TURNS; turn++) {
		steps.push({
			context: {
				systemPrompt: systemFor("parent", `handle table revision ${turn}`),
				messages: conversationAfter(turn),
			},
			gapMs: turn === 1 ? 0 : GAP_MS,
		});
	}
	return steps;
}

/** An agent: its own project block, its own short history, starting mid-parent. */
function agentSession(id: number): Step[] {
	const steps: Step[] = [];
	for (let turn = 1; turn <= AGENT_TURNS; turn++) {
		steps.push({
			context: {
				systemPrompt: systemFor(`agent-${id}`, `handle table revision ${turn}`),
				messages: conversationAfter(turn),
			},
			gapMs: turn === 1 ? AGENT_START_MS : GAP_MS,
		});
	}
	return steps;
}

/** A fleet of one parent and `fanOut` agents. */
function fleetOf(fanOut: number): Record<string, Step[]> {
	const fleet: Record<string, Step[]> = { parent: parentSession() };
	for (let id = 1; id <= fanOut; id++) fleet[`agent-${id}`] = agentSession(id);
	return fleet;
}

/** What an arm costs across the whole fleet at one fan-out. */
async function fleetCost(arm: Arm, fanOut: number): Promise<number> {
	return (await runFleet(arm, fleetOf(fanOut))).cost;
}

/** Fan-out range swept to verify per-agent scaling stays linear across fleet sizes. */
const MAX_FAN_OUT = 14;

/**
 * How much more the shipped anchor costs than a one-block-deeper one, at each
 * fan-out from zero. Positive means the shipped anchor is the expensive one.
 */
async function deltasAcrossFanOut(shipped: Arm, deeper: Arm): Promise<number[]> {
	const deltas: number[] = [];
	for (let fanOut = 0; fanOut <= MAX_FAN_OUT; fanOut++) {
		deltas.push((await fleetCost(shipped, fanOut)) - (await fleetCost(deeper, fanOut)));
	}
	return deltas;
}

describe("a harness prefix shared between a parent and its agents", () => {
	it("is not shared at all while the marker leaves the scope unset", async () => {
		const sessionScoped = await runFleet(PRODUCTION, fleetOf(1));
		const globallyScoped = await runFleet(sharedGlobally(PRODUCTION), fleetOf(1));

		// The agent's first request carries a harness prefix the parent cached
		// thirty seconds earlier, byte for byte. Session-keyed, it reads none of it.
		expect(sessionScoped.sessions["agent-1"].turns[0].read).toBe(0);
		expect(globallyScoped.sessions["agent-1"].turns[0].read).toBeGreaterThan(0);
		// And what it reads is the harness prefix, not something deeper: the parent's
		// project block differs, so nothing past block 0 can match.
		const harness = await harnessPrefixTokens();
		expect(globallyScoped.sessions["agent-1"].turns[0].read).toBe(harness);
		expect(globallyScoped.cost).toBeLessThan(sessionScoped.cost);
	});

	it("ties a one-block-deeper anchor at every fan-out while the marker leaves the scope unset", async () => {
		const deltas = await deltasAcrossFanOut(PRODUCTION, deepAnchor(1));

		// Shipped cacheSystemPrefixBreakpoints marks system[0], system[1] and
		// system[2], so keeping the shallow anchor does not forfeit block 1 — and
		// with scope unset it earns no cross-session reads either. Dropping block 1
		// pushes deltas positive; accidental cross-session sharing pushes them
		// negative from N=1 onward.
		for (const delta of deltas) {
			expect(delta).toBeCloseTo(0, 6);
		}
	});

	it("pays for its shallow anchor from the first sharing agent once the scope is set", async () => {
		const deltas = await deltasAcrossFanOut(sharedGlobally(PRODUCTION), sharedGlobally(deepAnchor(1)));
		const harness = await harnessPrefixTokens();
		const savingPerAgent = harness * (PRICE.write5m - PRICE.read);

		// At N=0 there are no sharing agents and both arms cache through block 1,
		// so the shallow anchor carries zero parent penalty.
		expect(deltas[0]).toBeCloseTo(0, 6);
		// From N=1 onward, production's shallowest marker sits on the shared harness
		// (system[0]) while deepAnchor(1) scopes the project-specific block 1 that
		// no agent matches. Every added agent therefore saves one harness write
		// minus one harness read on its opening turn.
		const narrowing = deltas.slice(1).every((delta, index) => delta < deltas[index]);
		expect(narrowing).toBe(true);
		expect(deltas[1]).toBeLessThan(0);
		for (let fanOut = 1; fanOut <= MAX_FAN_OUT; fanOut++) {
			expect(deltas[fanOut - 1] - deltas[fanOut]).toBeCloseTo(savingPerAgent, 6);
		}
	});

	/**
	 * Setting the field is the cheap candidate this file produces, so it is worth
	 * knowing what would have to be true for it to be wrong. No published number
	 * says what a shared write costs; the pessimistic case is that it costs what the
	 * dearest write in the price table costs, and even then the switch has to pay
	 * for itself from the first sharing session or it is not a switch worth making.
	 */
	it("still pays for itself if a shared write turns out to cost the dearest write in the table", async () => {
		const pessimistic = PRICE.write1h / PRICE.write5m;
		const withoutSharing = await fleetCost(PRODUCTION, 1);
		const free = (await runFleet(sharedGlobally(PRODUCTION), fleetOf(1))).cost;
		const dear = (await runFleet(sharedGlobally(PRODUCTION), fleetOf(1), { globalWritePremium: pessimistic })).cost;

		expect(pessimistic).toBeGreaterThan(1);
		// The premium is real money, so the pessimistic arm must cost more than the
		// free one, or the sensitivity is not being applied at all.
		expect(dear).toBeGreaterThan(free);
		// And it still beats not sharing, from one agent: the parent publishes the
		// prefix once per lifetime and each agent skips a whole write of it.
		expect(dear).toBeLessThan(withoutSharing);
	});

	/**
	 * And the mistake the row above nearly shipped as its recommendation: scope
	 * every system marker rather than the anchor. The deepest one sits on the block
	 * that changes every turn, so it publishes a shared entry per turn that no
	 * session can ever match, and any premium at all turns the switch into a loss.
	 */
	it("is turned into a loss by scoping the marker on the block that changes", async () => {
		const pessimistic = PRICE.write1h / PRICE.write5m;
		const withoutSharing = await fleetCost(PRODUCTION, 1);
		const anchorOnly = (await runFleet(sharedGlobally(PRODUCTION), fleetOf(1), { globalWritePremium: pessimistic }))
			.cost;
		const everywhere = (
			await runFleet(sharedGlobally(PRODUCTION, { everySystemMarker: true }), fleetOf(1), {
				globalWritePremium: pessimistic,
			})
		).cost;

		expect(everywhere).toBeGreaterThan(anchorOnly);
		expect(everywhere).toBeGreaterThan(withoutSharing);
	});

	/**
	 * A guard on the fixture: the two sessions must actually share the harness
	 * block and actually differ after it, or every row above passes by measuring
	 * two unrelated prompts.
	 */
	it("keeps the parent and the agent sharing the harness and nothing past it", async () => {
		const [parent] = await armPayloads(PRODUCTION, [parentSession()[0]]);
		const [child] = await armPayloads(PRODUCTION, [agentSession(1)[0]]);

		const parentBlocks = (parent.system ?? []).map(block => block.text);
		const childBlocks = (child.system ?? []).map(block => block.text);
		expect(childBlocks[0]).toBe(parentBlocks[0]);
		expect(childBlocks[1]).not.toBe(parentBlocks[1]);
		expect(await harnessPrefixTokens()).toBeGreaterThan(2048);
	});
});

/** The size of the prefix the shipped anchor closes: block 0 and nothing else. */
async function harnessPrefixTokens(): Promise<number> {
	const [first] = await armPayloads(PRODUCTION, [parentSession()[0]]);
	return prefixesOf(first)[0]?.tokens ?? 0;
}
