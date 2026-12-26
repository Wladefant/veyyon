import { expect, it } from "bun:test";
import { getTerminalInfo, isOsc99Supported, setOsc99Supported } from "@veyyon/tui/terminal-capabilities";

it("preserves sanitized caller IDs and numbers generated OSC 99 IDs under one process prefix", () => {
	const supported = isOsc99Supported();
	setOsc99Supported(true);
	try {
		const terminal = getTerminalInfo("kitty");
		function notificationId(id?: string): string {
			const output = terminal.formatNotification({ title: "Session", id });
			return output.split("i=")[1]?.split(":")[0] ?? "";
		}

		expect(notificationId("Task_1+.a-b")).toBe("Task_1+.a-b");
		expect(notificationId("Task: 2;")).toBe("Task2");
		const first = notificationId();
		expect(first).toMatch(/^veyyon-[0-9a-f]{8}-1$/);
		const prefix = first.slice(0, -2);
		expect(notificationId()).toBe(`${prefix}-2`);
		expect(notificationId("0")).toBe(`${prefix}-3`);
	} finally {
		setOsc99Supported(supported);
	}
});
