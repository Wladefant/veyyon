import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ProcessTerminal } from "@veyyon/tui/terminal";
import { setTerminalHeadless } from "@veyyon/utils";
import { restoreProperty } from "../../../../packages/utils/test/helpers/restore-global";
import { SixelProbe } from "../src/core/terminal-session";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "../src/terminal-capabilities";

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

	it("reports Sixel to the Windows Terminal probe without sending DA1 to the prompt", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const session = process.env.WT_SESSION;
		const protocol = TERMINAL.imageProtocol;
		let discovered = false;
		const probe = new SixelProbe({
			addInputListener: () => () => {},
			onSixelDiscovered: () => {
				discovered = true;
			},
		});
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			process.env.WT_SESSION = "test-wt-session";
			setTerminalImageProtocol(null);
			probe.start(terminal);
			process.stdin.emit("data", "\x1b[?1;2;4c");
			expect(discovered).toBe(true);
			expect(TERMINAL.imageProtocol).toBe(ImageProtocol.Sixel);
			expect(received).toEqual([]);
		} finally {
			probe.cancel();
			setTerminalImageProtocol(protocol);
			if (session === undefined) delete process.env.WT_SESSION;
			else process.env.WT_SESSION = session;
			restoreProperty(process, "platform", platform);
		}
	});

	it("expires an unterminated reply before later typing", () => {
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(600);
		process.stdin.emit("data", "4cat");
		expect(received).toEqual(["4", "c", "a", "t"]);
	});

	for (const key of ["\r", "\x7f", "\x03", "é"]) {
		it(`preserves ${JSON.stringify(key)} and abandons the partial reply`, () => {
			process.stdin.emit("data", "\x1b[?62");
			vi.advanceTimersByTime(50);
			process.stdin.emit("data", `${key}c`);
			expect(received).toEqual([key, "c"]);
		});
	}

	it("preserves a printable key that invalidates a flushed reply", () => {
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(100);
		process.stdin.emit("data", ":c");
		expect(received).toEqual([":", "c"]);
	});

	it("starts a fresh deadline for a second split reply", () => {
		process.stdin.emit("data", "\x1b[?62");
		vi.advanceTimersByTime(400);
		process.stdin.emit("data", "\x1b[?1");
		vi.advanceTimersByTime(200);
		process.stdin.emit("data", ";2;4cx");
		expect(received).toEqual(["x"]);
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
