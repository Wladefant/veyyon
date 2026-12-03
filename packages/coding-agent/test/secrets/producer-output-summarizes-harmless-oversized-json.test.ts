import { describe, expect, it } from "bun:test";
import { OVERSIZED_OUTPUT_RECORD, ProducerOutputGuard, sanitizeProducerJson } from "../../src/secrets/producer-output";

const MAX_CHARS = 64 * 1024;
const FAKE_GITHUB_TOKEN = `ghs_${"E".repeat(36)}`;

function runList(count: number): string {
	const runs = Array.from({ length: count }, (_, index) => ({
		id: 1_000_000 + index,
		name: "OVH CI",
		status: "completed",
		conclusion: "success",
		title: "y".repeat(11_000),
	}));
	return JSON.stringify(runs);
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
