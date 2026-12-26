import { afterEach, describe, expect, it } from "bun:test";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";

describe("global agent lifecycle", () => {
	afterEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("reuses the active manager", () => {
		const active = AgentLifecycleManager.global();
		expect(AgentLifecycleManager.global()).toBe(active);
	});

	it("recreates a working manager for the same registry after disposal", async () => {
		const registry = AgentRegistry.global();
		const previous = AgentLifecycleManager.global();
		await previous.dispose();

		const current = AgentLifecycleManager.global();
		expect(current).not.toBe(previous);
		const child = registry.register({
			id: "Orphan",
			displayName: "child",
			kind: "sub",
			parentId: "AbsentParent",
			session: null,
			status: "parked",
		});
		registry.recordTerminalOutcome(child.id, "stalled");
		expect(registry.get(child.id)).toBe(child);
		await current.cleanupParkedOrphans();
		expect(registry.get(child.id)).toBeUndefined();
	});

	it("preserves the replacement during and after repeated disposal", async () => {
		const previous = AgentLifecycleManager.global();
		const disposal = previous.dispose();
		const current = AgentLifecycleManager.global();
		expect(current).not.toBe(previous);
		await disposal;
		await previous.dispose();
		expect(AgentLifecycleManager.global()).toBe(current);
	});
});
