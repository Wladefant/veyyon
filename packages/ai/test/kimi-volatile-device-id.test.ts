import { expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Each child starts with empty device ID and header caches.
function readIds(agentDir: string, failure: string): string[] {
	const script = `
		import { spyOn } from "bun:test";
		import * as fs from "node:fs";
		import { setAgentDir } from "@veyyon/utils/dirs";
		import { getKimiCommonHeaders } from "./src/utils/kimi-headers";
		setAgentDir(process.env.TEST_AGENT_DIR);
		const method = process.env.TEST_FAILURE;
		if (method) {
			spyOn(fs, method).mockImplementation(() => {
				throw Object.assign(new Error("storage unavailable"), { code: method === "readFileSync" ? "EACCES" : "EROFS" });
			});
		}
		const readId = () => getKimiCommonHeaders()["X-Msh-Device-Id"];
		process.stdout.write(JSON.stringify([readId(), readId()]));
	`;
	return JSON.parse(
		execFileSync(process.execPath, ["-e", script], {
			cwd: path.join(import.meta.dirname, ".."),
			env: { ...process.env, TEST_AGENT_DIR: agentDir, TEST_FAILURE: failure },
			encoding: "utf8",
		}),
	);
}

for (const failure of ["readFileSync", "mkdirSync", "writeFileSync", ""]) {
	it(`keeps a stable Kimi device ID ${failure ? `when ${failure} fails` : "across launches"}`, () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-device-"));
		try {
			const file = path.join(root, "kimi-device-id");
			if (failure === "readFileSync") fs.writeFileSync(file, "existing");
			const [first, second] = readIds(root, failure);
			expect(first).toMatch(/^[a-f0-9]{32}$/);
			expect(second).toBe(first);
			if (!failure) {
				expect(fs.readFileSync(file, "utf8")).toBe(`${first}\n`);
				expect(readIds(root, "")).toEqual([first, first]);
			} else if (failure === "readFileSync") {
				expect(fs.readFileSync(file, "utf8")).toBe("existing");
			} else {
				expect(fs.existsSync(file)).toBe(false);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
}
