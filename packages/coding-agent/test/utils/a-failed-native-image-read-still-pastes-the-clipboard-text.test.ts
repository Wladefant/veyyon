/**
 * WHY: the paste chord reads a clipboard image first and the clipboard text second. On X11 the native image
 * read rejects ("incorrect type received from clipboard") when the selection owner offers text only, instead of
 * reporting no image. Off Windows that rejection left `readImageFromClipboard`, so the paste ended with
 * "Failed to read clipboard" and the copied text was lost.
 *
 * The class closed here: on every desktop environment a native image read that fails, by rejection or by a
 * synchronous throw, reads as "no image", and the later readers (Finder file URLs, then text) still run. The
 * paste is driven through `ComposerPaste` with the production clipboard readers; only the native bridge and the
 * clipboard subprocesses are replaced.
 *
 * WHAT THIS SUITE DOES NOT CATCH: whether the native bridge can read a given selection, and a native read that
 * never settles. Text subprocess failures belong to `clipboard.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@veyyon/ai";
import { resetSettingsForTest, Settings } from "@veyyon/coding-agent/config/settings";
import {
	ComposerPaste,
	type ComposerPasteContext,
} from "@veyyon/coding-agent/modes/terminal/controllers/composer-paste";
import {
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "@veyyon/coding-agent/utils/clipboard";
import * as native from "@veyyon/natives";
import type { Subprocess } from "bun";
import { restorePlatform, setPlatform } from "../../../utils/test/helpers/platform-override";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const COPIED_TEXT = "dictated text";
const X11_TEXT_ONLY_ERROR =
	"Unknown error while interacting with the clipboard: incorrect type received from clipboard";

const ENV_KEYS = ["WSL_DISTRO_NAME", "WSL_INTEROP", "DISPLAY", "WAYLAND_DISPLAY", "TERMUX_VERSION"] as const;
let savedEnv: (string | undefined)[] = [];

interface Desktop {
	name: string;
	platform: NodeJS.Platform;
	env: Partial<Record<(typeof ENV_KEYS)[number], string>>;
	/** Every clipboard program a paste runs, in order, when the native image read fails. */
	readers: string[];
	/** Programs that yield {@link COPIED_TEXT}; any other program finds nothing. */
	textReader: string;
}

const DESKTOPS: Desktop[] = [
	{ name: "X11", platform: "linux", env: { DISPLAY: ":0" }, readers: ["xclip"], textReader: "xclip" },
	{
		name: "Wayland",
		platform: "linux",
		env: { WAYLAND_DISPLAY: "wayland-0" },
		readers: ["wl-paste"],
		textReader: "wl-paste",
	},
	{
		name: "WSL",
		platform: "linux",
		env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0" },
		// The host image read, then the host text read.
		readers: ["powershell.exe", "powershell.exe"],
		textReader: "powershell.exe",
	},
	{ name: "macOS", platform: "darwin", env: {}, readers: ["osascript", "pbpaste"], textReader: "pbpaste" },
	{
		name: "Windows",
		platform: "win32",
		env: {},
		// The host image read, then the host text read.
		readers: ["powershell.exe", "powershell.exe"],
		textReader: "powershell.exe",
	},
];

const NATIVE_FAILURES: { name: string; read: () => Promise<never> }[] = [
	{ name: "rejects", read: () => Promise.reject(new Error(X11_TEXT_ONLY_ERROR)) },
	{
		name: "throws synchronously",
		read: () => {
			throw new Error(X11_TEXT_ONLY_ERROR);
		},
	},
	{ name: "rejects with a null-prototype object", read: () => Promise.reject(Object.create(null)) },
	{
		name: "rejects with an unstringifiable object",
		read: () =>
			Promise.reject({
				toString() {
					throw new Error("boom");
				},
			}),
	},
];

function enter(desktop: Desktop): void {
	setPlatform(desktop.platform);
	for (const [key, value] of Object.entries(desktop.env)) process.env[key] = value;
}

/** Replaces the clipboard subprocesses; returns the programs run, in order. */
function fakeClipboardPrograms(textReader: string): string[] {
	const programs: string[] = [];
	function spawn(first: string[] | { cmd: string[] }): Subprocess {
		const cmd = Array.isArray(first) ? first : first.cmd;
		const program = cmd[0] ?? "";
		programs.push(program);
		const isImageRead = cmd.some(argument => argument.includes("GetImage"));
		return {
			pid: 1,
			stdout: new Blob([program === textReader && !isImageRead ? COPIED_TEXT : ""]).stream(),
			exitCode: 0,
			exited: Promise.resolve(0),
			kill: () => true,
		} as unknown as Subprocess;
	}
	vi.spyOn(Bun, "spawn").mockImplementation(spawn as typeof Bun.spawn);
	return programs;
}

function composer() {
	const pasted: string[] = [];
	const statuses: string[] = [];
	const editor = {
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
		insertText: () => {},
		pasteText: (text: string) => pasted.push(text),
	};
	const ctx = {
		editor,
		sessionManager: { putBlob: async () => ({ hash: "h", path: "blob.png", displayPath: "blob.png" }) },
		showStatus: (message: string) => statuses.push(message),
		ui: { getFocused: () => editor, requestRender: () => {} },
	} as unknown as ComposerPasteContext;
	const paste = new ComposerPaste(ctx, {
		readImage: readImageFromClipboard,
		readText: readTextFromClipboard,
		readMacFileUrls: readMacFileUrlsFromClipboard,
	});
	return { paste, editor, pasted, statuses };
}

beforeEach(() => {
	savedEnv = ENV_KEYS.map(key => process.env[key]);
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	ENV_KEYS.forEach((key, index) => {
		const previous = savedEnv[index];
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
	restorePlatform();
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe.each(DESKTOPS)("on $name", desktop => {
	it.each(NATIVE_FAILURES)("the clipboard text is pasted when the native image read $name", async ({ read }) => {
		enter(desktop);
		const programs = fakeClipboardPrograms(desktop.textReader);
		vi.spyOn(native, "readImageFromClipboard").mockImplementation(read);
		const { paste, editor, pasted, statuses } = composer();

		expect(await paste.handleImagePaste()).toBe(true);

		expect(pasted).toEqual([COPIED_TEXT]);
		expect(statuses).toEqual([]);
		expect(editor.pendingImages).toEqual([]);
		expect(programs).toEqual(desktop.readers);
		expect(await readImageFromClipboard()).toBeNull();
	});

	it("the image is attached and no text is pasted when the native image read succeeds", async () => {
		enter(desktop);
		fakeClipboardPrograms(desktop.textReader);
		await Settings.init({ inMemory: true, overrides: { "images.autoResize": false } });
		const image = { data: Buffer.from(PNG_BASE64, "base64"), mimeType: "image/png" };
		vi.spyOn(native, "readImageFromClipboard").mockResolvedValue(image);
		const { paste, editor, pasted, statuses } = composer();

		expect(await paste.handleImagePaste()).toBe(true);

		expect(await readImageFromClipboard()).toEqual(image);
		expect(editor.pendingImages.map(pending => pending.mimeType)).toEqual(["image/png"]);
		expect(pasted).toEqual([]);
		expect(statuses).toEqual([]);
	});
});
