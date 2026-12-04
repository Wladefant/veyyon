import { describe, expect, it } from "bun:test";
import {
	BLOCKED_OUTPUT_RECORD,
	OVERSIZED_OUTPUT_RECORD,
	ProducerOutputGuard,
	sanitizeProducerJson,
} from "../../src/secrets/producer-output";

const MAX_CHARS = 64 * 1024;
const FAKE_GITHUB_TOKEN = `ghs_${"E".repeat(36)}`;

function runList(count: number, indent?: number): string {
	const runs = Array.from({ length: count }, (_, index) => ({
		id: 1_000_000 + index,
		name: "OVH CI",
		status: "completed",
		conclusion: "success",
		title: "y".repeat(11_000),
	}));
	return JSON.stringify(runs, null, indent);
}

describe("harmless structured records above the record cap keep a bounded summary", () => {
	it("summarizes a live-sized harmless runs list instead of withholding it whole", () => {
		const record = runList(20);
		expect(record.length).toBeGreaterThan(MAX_CHARS);

		const out = new ProducerOutputGuard().sanitize(record);
		expect(out).not.toBe(OVERSIZED_OUTPUT_RECORD);
		expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
		expect(out.startsWith('[{"id":1000000,"name":"OVH CI"')).toBe(true);
		expect(out).toContain("not shown");
	});

	it("summarizes a complete GitHub CI record with a long body", () => {
		const record = JSON.stringify({ id: 713, body: "validation output ".repeat(3800) });
		const guard = new ProducerOutputGuard();
		const out = guard.sanitizeComplete(record);
		expect(out).toContain('"id":713');
		expect(out).toContain("not shown");
		expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
	});

	it("screens the complete record before emitting a chunked GitHub CI summary", () => {
		const record = runList(20);
		const guard = new ProducerOutputGuard();
		expect(guard.push(record.slice(0, 100_000))).toBe("");
		const out = guard.push(`${record.slice(100_000)}\n`) + guard.finish();
		expect(out).toContain('"id":1000000');
		expect(out).toContain("not shown");
		expect(out.trimEnd().length).toBeLessThanOrEqual(MAX_CHARS);
	});

	it("summarizes an oversized JSON array spread over short lines", () => {
		const record = runList(20, 2);
		const guard = new ProducerOutputGuard();
		const out = guard.push(`${record}\n`) + guard.finish();
		expect(out).toContain('"id":1000000');
		expect(out).toContain("not shown");
		expect(out.trimEnd().length).toBeLessThanOrEqual(MAX_CHARS);
	});

	it("withholds the complete record when screening cannot preserve distinct keys", () => {
		const guard = new ProducerOutputGuard(text => (text === "second" ? "first" : text));
		const record = JSON.stringify({ first: "one", second: "two", runs: JSON.parse(runList(20)) });
		expect(guard.sanitizeComplete(record)).toBe(BLOCKED_OUTPUT_RECORD);
	});

	it("summarizes a harmless oversized top-level JSON string", () => {
		const record = JSON.stringify("harmless validation output ".repeat(2600));
		const guard = new ProducerOutputGuard();
		const out = guard.sanitize(record);
		expect(out).toContain("harmless validation output");
		expect(out).toContain("not shown");
		expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
		expect(guard.sanitizeComplete(record)).toBe(out);
		expect(guard.push(record.slice(0, 32_000)) + guard.push(record.slice(32_000)) + guard.finish()).toBe(out);
	});

	it("withholds an oversized standalone JSON string that contains a credential", () => {
		const record = JSON.stringify(`token=${FAKE_GITHUB_TOKEN} ${"x".repeat(66_000)}`);
		const guard = new ProducerOutputGuard();
		const out = guard.sanitize(record);
		expect(out).toBe(OVERSIZED_OUTPUT_RECORD);
		expect(out).not.toContain(FAKE_GITHUB_TOKEN);

		expect(guard.push(record.slice(0, 32_000))).toBe("");
		expect(guard.push(record.slice(32_000))).toBe("");
		expect(guard.finish()).toBe(OVERSIZED_OUTPUT_RECORD);
	});

	it("withholds an oversized JSON line before emitting the next stream record", () => {
		const record = JSON.stringify({ log: `token=${FAKE_GITHUB_TOKEN} ${"x".repeat(66_000)}` });
		const guard = new ProducerOutputGuard();
		expect(guard.push(record.slice(0, 32_000))).toBe("");

		const out = guard.push(`${record.slice(32_000)}\nnext diagnostic\n`);
		expect(out).toBe(`${OVERSIZED_OUTPUT_RECORD}\nnext diagnostic\n`);
		expect(out).not.toContain(FAKE_GITHUB_TOKEN);
		expect(guard.finish()).toBe("");
	});

	it("withholds a chunked oversized record that contains a credential", () => {
		const record = JSON.stringify({ log: `${"x".repeat(66_000)} token=${FAKE_GITHUB_TOKEN}` });
		const guard = new ProducerOutputGuard();
		expect(guard.push(record.slice(0, 66_000))).toBe("");
		expect(guard.push(record.slice(66_000)) + guard.finish()).toBe(OVERSIZED_OUTPUT_RECORD);
		expect(guard.sanitizeComplete(record)).toBe(OVERSIZED_OUTPUT_RECORD);
	});

	it("summarizes a harmless single-line record whose only string is past the line cap", () => {
		const record = JSON.stringify({ result: "x".repeat(66_000) });
		const out = new ProducerOutputGuard().sanitize(record);
		expect(out).not.toBe(OVERSIZED_OUTPUT_RECORD);
		expect(out.startsWith('{"result":"xxx')).toBe(true);
		expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
	});

	it("keeps withholding an oversized record whose screening changed something", () => {
		const record = JSON.stringify({ log: `${"x".repeat(66_000)} token=${FAKE_GITHUB_TOKEN}` });
		const out = new ProducerOutputGuard().sanitize(record);
		expect(out).toBe(OVERSIZED_OUTPUT_RECORD);
		expect(out).not.toContain("ghs_");
	});

	it("keeps the data sanitizer's summary for aggregate harmless JSON", () => {
		const data = Array.from({ length: 1000 }, () => "x".repeat(70));
		const out = sanitizeProducerJson(data, new ProducerOutputGuard());
		expect(typeof out).toBe("string");
		expect(String(out).length).toBeLessThanOrEqual(MAX_CHARS);
		expect(String(out)).toContain("not shown");
	});
});
