import { expect, it } from "bun:test";
import { canonicalSnapshotKey } from "@veyyon/coding-agent/edit/file-snapshot-store";
import { HashlineFilesystem } from "@veyyon/coding-agent/edit/hashline/filesystem";
import { writethroughNoop } from "@veyyon/coding-agent/lsp/writethrough";
import { stripWindowsExtendedLengthPathPrefix } from "@veyyon/utils/path";
import { makeWorkspaceToolSession } from "../helpers/tool-session";

const incomplete = ["\\\\?\\C:", "\\\\?\\UNC\\"];

it("strips complete Windows drive and UNC prefixes", () => {
	const drive = "C:\\repo\\src\\a.ts";
	const share = "\\\\server\\share\\repo\\a.ts";
	expect(stripWindowsExtendedLengthPathPrefix(`\\\\?\\${drive}`, "win32")).toBe(drive);
	expect(stripWindowsExtendedLengthPathPrefix("\\\\??\\C:\\repo\\src\\a.ts", "win32")).toBe(drive);
	expect(stripWindowsExtendedLengthPathPrefix("//?/C:/repo/src/a.ts", "win32")).toBe("C:/repo/src/a.ts");
	for (const unc of ["UNC", "unc"]) {
		expect(stripWindowsExtendedLengthPathPrefix(`\\\\?\\${unc}\\server\\share\\repo\\a.ts`, "win32")).toBe(share);
	}
	for (const unchanged of [...incomplete, drive, share, "\\\\.\\pipe\\test", "/tmp/foo", "\\\\?\\C:relative"]) {
		expect(stripWindowsExtendedLengthPathPrefix(unchanged, "win32")).toBe(unchanged);
	}
});

it.skipIf(process.platform !== "win32")(
	"shares snapshot keys and confines verbatim tag recovery to the workspace",
	() => {
		const filesystem = new HashlineFilesystem({
			session: makeWorkspaceToolSession("C:\\repo"),
			writethrough: writethroughNoop,
			beginDeferredDiagnosticsForPath: () => {
				throw new Error("Unexpected diagnostics");
			},
		});

		const key = canonicalSnapshotKey("C:\\repo\\src\\a.ts");
		for (const inside of ["\\\\?\\C:\\repo\\src\\a.ts", "\\\\??\\C:\\repo\\src\\a.ts"]) {
			expect(canonicalSnapshotKey(inside)).toBe(key);
			expect(filesystem.canonicalPath(inside)).toBe(key);
			expect(filesystem.allowTagPathRecovery("a.ts", inside)).toBe(true);
		}
		for (const outside of [
			"\\\\?\\C:\\other\\secret.ts",
			"\\\\?\\C:\\repo-evil\\a.ts",
			"\\\\?\\C:\\repo\\..\\other\\a.ts",
		]) {
			expect(filesystem.allowTagPathRecovery("a.ts", outside)).toBe(false);
		}
	},
);

it.skipIf(process.platform !== "win32")("refuses incomplete prefixes with cwd inside the local sandbox", () => {
	const filesystem = new HashlineFilesystem({
		session: { ...makeWorkspaceToolSession("C:\\artifacts\\local\\repo"), getArtifactsDir: () => "C:\\artifacts" },
		writethrough: writethroughNoop,
		beginDeferredDiagnosticsForPath: () => {
			throw new Error("Unexpected diagnostics");
		},
	});
	expect(filesystem.allowTagPathRecovery("a.ts", "C:\\artifacts\\local\\a.ts")).toBe(true);
	for (const target of incomplete) expect(filesystem.allowTagPathRecovery("a.ts", target)).toBe(false);
});
