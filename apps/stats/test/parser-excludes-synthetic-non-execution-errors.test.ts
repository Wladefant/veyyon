import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { parseSessionFile } from "@veyyon/stats/parser";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("stats-tool-errors-");

it("counts errors only for tools that ran and preserves all result text lengths", async () => {
	const file = isolation.current()!.join("results.jsonl");
	const cases = [
		{ id: "synthetic", details: { __synthetic: true, executed: false }, isError: false },
		{ id: "skipped", details: { __skipped: true, entered: false }, isError: false },
		{ id: "implicit", details: { __skipped: true }, isError: false },
		{ id: "interrupted", details: { __skipped: true, entered: true }, isError: true },
		{ id: "ordinary", details: undefined, isError: true },
	];
	const lines = cases.map(({ id, details }) =>
		JSON.stringify({
			type: "message",
			id,
			message: {
				role: "toolResult",
				toolCallId: id,
				isError: true,
				details,
				content: [
					{ type: "text", text: "result " },
					{ type: "text", text: id },
				],
			},
		}),
	);
	await fs.writeFile(file, `${lines.join("\n")}\n`);

	const { toolResults } = await parseSessionFile(file);
	expect(toolResults).toEqual(
		cases.map(({ id, isError }) => ({
			sessionFile: file,
			toolCallId: id,
			isError,
			resultChars: "result ".length + id.length,
		})),
	);
});
