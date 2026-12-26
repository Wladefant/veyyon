import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { StdinBuffer } from "@veyyon/tui/stdin-buffer";
import { PASTE_END, PASTE_START } from "@veyyon/utils/bracketed-paste";

const reports = [
	"\x1b[I",
	"\x1b[O",
	"\x1b[?62;c",
	"\x1b[>0;1;2c",
	"\x1b[12;34R",
	"\x1b[?2026;2$y",
	"\x1b[<0;10;20M",
	"\x1b[<0;10;20m",
	"\x1b]11;rgb:0000/0000/0000\x07",
	"\x1b]10;rgb:aa/bb/cc\x1b\\",
	"\x1bP1$r0m\x1b\\",
	"\x1b_Gi=1;OK\x1b\\",
];

function capture(pasteTimeout?: number) {
	const input = new StdinBuffer({ pasteTimeout });
	const events: string[] = [];
	input.on("data", data => events.push(data));
	input.on("paste", text => events.push(`paste:${text}`));
	return { input, events };
}

test("reports arrive in order before paste completion and trailing keys", () => {
	const { input, events } = capture();
	input.process(`${PASTE_START}\u03b1${reports.join("\n")}\u{1f642}`);
	expect(events).toEqual(reports);
	input.process(`${PASTE_END}x`);
	expect(events).toEqual([...reports, `paste:\u03b1${"\n".repeat(reports.length - 1)}\u{1f642}`, "x"]);
});

test("every report split preserves adjacent text", () => {
	for (const report of reports) {
		for (let split = 1; split < report.length; split++) {
			const { input, events } = capture();
			input.process(`${PASTE_START}a${report.slice(0, split)}`);
			expect(events).toEqual([]);
			input.process(`${report.slice(split)}b`);
			expect(events).toEqual([report]);
			input.process(PASTE_END);
			expect(events).toEqual([report, "paste:ab"]);
		}
	}
});

test("literal escapes and unfinished reports cannot hide the paste boundary", () => {
	const { input, events } = capture();
	const text = "\u96ea\n\u{1f642}\t\x1bx\x1b[31mred\x1b[0m\x1b[A\x1b[?25h\x1b[12;\x1b]unfinished";
	for (const char of `${PASTE_START + text + PASTE_END}z`) input.process(char);
	expect(events).toEqual([`paste:${text}`, "z"]);
});

test("destroy during a CSI report prevents a delayed watchdog paste", async () => {
	const { input, events } = capture(20);
	input.on("data", () => input.destroy());
	input.process(`${PASTE_START}before\x1b[Iafter`);
	await delay(40);
	expect(events).toEqual(["\x1b[I"]);
});

for (const [kind, report, action] of [
	["CSI", "\x1b[I", "destroy"],
	["OSC", "\x1b]11;rgb:0/0/0\x07", "destroy"],
	["OSC", "\x1b]11;rgb:0/0/0\x07", "clear"],
] as const) {
	test(`${action} during a ${kind} report discards the paste terminator and trailing key`, () => {
		const { input, events } = capture();
		input.on("data", () => input[action]());
		input.process(`${PASTE_START}before${report}after${PASTE_END}z`);
		expect(events).toEqual([report]);
	});
}
