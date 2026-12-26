import { expect, it } from "bun:test";
import { canonicalSnapshotKey, stripWindowsVerbatimPrefix } from "@veyyon/coding-agent/edit/file-snapshot-store";
import { HashlineFilesystem } from "@veyyon/coding-agent/edit/hashline/filesystem";
import { writethroughNoop } from "@veyyon/coding-agent/lsp/writethrough";
import { makeWorkspaceToolSession } from "../helpers/tool-session";

it("strips only verbatim drive and UNC prefixes", () => {
	const drive = "C:\\repo\\src\\a.ts";
	const share = "\\\\server\\share\\repo\\a.ts";
	expect(stripWindowsVerbatimPrefix(`\\\\?\\${drive}`)).toBe(drive);
	expect(stripWindowsVerbatimPrefix("\\\\?\\C:")).toBe("C:");
	for (const unc of ["UNC", "unc"]) {
		expect(stripWindowsVerbatimPrefix(`\\\\?\\${unc}\\server\\share\\repo\\a.ts`)).toBe(share);
	}
	for (const unchanged of [drive, share, "\\\\.\\pipe\\test", "/tmp/foo", "\\\\?\\C:relative"]) {
		expect(stripWindowsVerbatimPrefix(unchanged)).toBe(unchanged);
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
		const inside = "\\\\?\\C:\\repo\\src\\a.ts";
		const key = canonicalSnapshotKey("C:\\repo\\src\\a.ts");
		expect(canonicalSnapshotKey(inside)).toBe(key);
		expect(filesystem.canonicalPath(inside)).toBe(key);
		expect(filesystem.allowTagPathRecovery("a.ts", inside)).toBe(true);
		for (const outside of [
			"\\\\?\\C:\\other\\secret.ts",
			"\\\\?\\C:\\repo-evil\\a.ts",
			"\\\\?\\C:\\repo\\..\\other\\a.ts",
		]) {
			expect(filesystem.allowTagPathRecovery("a.ts", outside)).toBe(false);
		}
	},
);
