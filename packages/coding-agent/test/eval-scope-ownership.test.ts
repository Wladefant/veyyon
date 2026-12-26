import { expect, test } from "bun:test";
import { JsRuntime, type RuntimeHooks } from "../src/eval/js/shared/runtime";

const hooks: RuntimeHooks = {
	onText() {},
	onDisplay() {},
	async callTool() {
		throw new Error("Unexpected tool call");
	},
};

const globals = globalThis as Record<string, unknown>;

test("nested scopes restore the previous runtime and then the original process globals", () => {
	const original = {};
	globals.__scopePrior = original;
	const outer = new JsRuntime({ initialCwd: process.cwd(), sessionId: "outer" });
	try {
		outer.setRunScope({ __scopePrior: "outer", __scopeNew: 1 });
		const inner = new JsRuntime({ initialCwd: process.cwd(), sessionId: "inner" });
		try {
			inner.setRunScope({ __scopePrior: "inner", __scopeNew: 2 });
			expect(globals.__scopePrior).toBe("inner");
			expect(globals.__scopeNew).toBe(2);
		} finally {
			inner.dispose();
		}
		expect(globals.__scopePrior).toBe("outer");
		expect(globals.__scopeNew).toBe(1);
	} finally {
		outer.dispose();
		try {
			expect(globals.__scopePrior).toBe(original);
		} finally {
			delete globals.__scopePrior;
		}
	}
	expect(Object.hasOwn(globals, "__scopeNew")).toBe(false);
});

test("runs reactivate their latest scope even after another runtime throws", async () => {
	const first = new JsRuntime({ initialCwd: process.cwd(), sessionId: "first" });
	const second = new JsRuntime({ initialCwd: process.cwd(), sessionId: "second" });
	try {
		first.setRunScope({ __scopeValue: 1 });
		first.setRunScope({ __scopeValue: 2 });
		second.setRunScope({ __scopeValue: 3 });
		await expect(second.run('throw new Error("boom")', undefined, hooks)).rejects.toThrow("boom");
		expect(await first.run("globalThis.__scopeValue", undefined, hooks)).toBe(2);
		expect(await second.run("globalThis.__scopeValue", undefined, hooks)).toBe(3);
		first.dispose();
		expect(globals.__scopeValue).toBe(3);
	} finally {
		second.dispose();
		first.dispose();
	}
	expect(Object.hasOwn(globals, "__scopeValue")).toBe(false);
});
