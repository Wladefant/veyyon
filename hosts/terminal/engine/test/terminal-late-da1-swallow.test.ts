import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ProcessTerminal } from "@veyyon/tui/terminal";
import { setTerminalHeadless } from "@veyyon/utils";
import { restoreProperty } from "../../../../packages/utils/test/helpers/restore-global";

describe("DA1 replies after startup", () => {
	const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	const rawMode = Object.getOwnPropertyDescriptor(process.stdin, "setRawMode");
	let previousHeadless: boolean;
	let terminal: ProcessTerminal;
	let received: string[];

	beforeEach(() => {
		vi.useFakeTimers();
		previousHeadless = setTerminalHeadless(false);
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdin, "setRawMode", { value: vi.fn(), configurable: true });
		vi.spyOn(process, "kill").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		let sentinels = 0;
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			sentinels += chunk.toString().split("\x1b[c").length - 1;
			return true;
		});

		received = [];
		terminal = new ProcessTerminal({ conpty: false });
		terminal.start(
			data => received.push(data),
			() => {},
		);
		expect(sentinels).toBeGreaterThan(0);
		process.stdin.emit("data", "\x1b[?1;2c".repeat(sentinels));
		expect(received).toEqual([]);
	});

	afterEach(() => {
		terminal.stop();
		vi.useRealTimers();
		vi.restoreAllMocks();
		setTerminalHeadless(previousHeadless);
		restoreProperty(process.stdin, "isTTY", stdinTty);
		restoreProperty(process.stdout, "isTTY", stdoutTty);
		restoreProperty(process.stdin, "setRawMode", rawMode);
	});

	it("swallows a complete late reply", () => {
		process.stdin.emit("data", "\x1b[?62;22c");
		expect(received).toEqual([]);
	});

	it("swallows both fragments across the stdin flush timeout", () => {
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(50);
		process.stdin.emit("data", ";22c");
		expect(received).toEqual([]);
	});

	it("delivers keystrokes immediately following a late reply", () => {
		process.stdin.emit("data", "\x1b[?62;22cab");
		expect(received).toEqual(["a", "b"]);
	});
});
