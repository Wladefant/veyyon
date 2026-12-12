// A newly published client must never split discovery and requests across versions.
// Use a private cache and simulated npm replies. This does not probe account access.
import { expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { TempDir } from "@veyyon/utils";
import { CODEX_CLIENT_VERSION } from "../src/wire/codex";
import { CodexClientVersion } from "../src/wire/codex-version";

it("adopts a stable release on the next launch and checks only once per interval", async () => {
	const dir = await TempDir.create("codex-version-");
	try {
		const file = dir.join("version.json");
		const current = new CodexClientVersion(file);
		let calls = 0;
		const latest = async () => {
			calls++;
			return Response.json({ version: "999.1.0" });
		};
		await Promise.all([current.refresh(latest), current.refresh(latest)]);
		expect(current.version).toBe(CODEX_CLIENT_VERSION);
		const next = new CodexClientVersion(file);
		expect(next.version).toBe("999.1.0");
		await next.refresh(latest);
		expect(calls).toBe(1);
	} finally {
		await dir.remove();
	}
});

it("retains the floor on a corrupt cache, downgrade, prerelease or unavailable registry", async () => {
	const dir = await TempDir.create("codex-version-");
	try {
		const file = dir.join("version.json");
		await writeFile(file, "{");
		for (const reply of [
			Response.json({ version: "0.169.0" }),
			Response.json({ version: "999.1.0-rc" }),
			Response.error(),
		]) {
			await new CodexClientVersion(file).refresh(async () => reply);
			expect(new CodexClientVersion(file).version).toBe(CODEX_CLIENT_VERSION);
		}
	} finally {
		await dir.remove();
	}
});
