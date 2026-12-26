import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

function runSignal(signal: "SIGTERM" | "SIGHUP", setup: string): string {
	const result = spawnSync(
		process.execPath,
		[
			"-e",
			`import { register, registerRecoveryHint } from "./src/postmortem.ts";
			${setup}
			process.emit("${signal}");`,
		],
		{ cwd: `${import.meta.dirname}/..`, encoding: "utf8", timeout: 5000 },
	);
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(signal === "SIGTERM" ? 143 : 129);
	return result.stderr.trim();
}

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
	test(`${signal} evaluates providers in order after async cleanup`, () => {
		const output = runSignal(
			signal,
			`
			let saved = false;
			const unregister = registerRecoveryHint("session", () => saved ? "resume saved" : "too early");
			registerRecoveryHint("dropped", () => saved ? null : "resume dropped");
			registerRecoveryHint("next", () => "second");
			register("save", async () => {
				unregister();
				await Promise.resolve();
				saved = true;
			});
		`,
		);
		expect(output).toBe(`[Stopped by ${signal}]\nresume saved\nsecond`);
	});
}

test("unregister is idempotent and leaves a replacement intact", () => {
	const output = runSignal(
		"SIGTERM",
		`
		const remove = registerRecoveryHint("old", () => "removed");
		remove();
		remove();
		const provider = () => "replacement";
		const stale = registerRecoveryHint("session", provider);
		registerRecoveryHint("session", provider);
		stale();
	`,
	);
	expect(output).toBe("[Stopped by SIGTERM]\nreplacement");
});

test("a throwing provider does not suppress later hints", () => {
	const output = runSignal(
		"SIGHUP",
		`
		registerRecoveryHint("broken", () => { throw new Error("broken"); });
		registerRecoveryHint("next", () => "resume");
	`,
	);
	expect(output).toBe("[Stopped by SIGHUP]\nresume");
});

test("blank hints stay silent and duplicate lines print once", () => {
	const blank = `
		registerRecoveryHint("empty", () => "");
		registerRecoveryHint("space", () => "  ");
		registerRecoveryHint("missing", () => undefined);
	`;
	expect(runSignal("SIGTERM", blank)).toBe("");
	expect(
		runSignal(
			"SIGTERM",
			blank +
				`
		registerRecoveryHint("first", () => "  resume  \\n  \\nnext");
		registerRecoveryHint("second", () => "resume");
	`,
		),
	).toBe("[Stopped by SIGTERM]\nresume\nnext");
});
