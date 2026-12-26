import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { parseSessionFile } from "@veyyon/stats/parser";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("stats-attribution-");

it("counts frustration only for explicit or unattributed non-synthetic user messages", async () => {
	const file = isolation.current()!.join("messages.jsonl");
	const cases = [
		{ id: "agent", attribution: "agent" },
		{ id: "explicit", attribution: "user" },
		{ id: "unattributed" },
		{ id: "synthetic", synthetic: true },
	];
	const lines = cases.map(({ id, ...flags }) =>
		JSON.stringify({
			type: "message",
			id,
			timestamp: "2026-07-12T00:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "STOP DOING THIS!!" }], ...flags },
		}),
	);
	await fs.writeFile(file, `${lines.join("\n")}\n`);

	const { userStats } = await parseSessionFile(file);
	expect(userStats.map(({ entryId, yelling }) => ({ entryId, yelling }))).toEqual([
		{ entryId: "explicit", yelling: 1 },
		{ entryId: "unattributed", yelling: 1 },
	]);
});
