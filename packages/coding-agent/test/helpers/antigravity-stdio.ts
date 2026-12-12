import { afterAll } from "bun:test";
import { chmod } from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@veyyon/utils";

let directory: TempDir | undefined;
let executable: Promise<string> | undefined;

afterAll(async () => {
	await directory?.remove();
	directory = undefined;
	executable = undefined;
});

async function compilePeer(entry: string): Promise<string> {
	directory = TempDir.createSync("antigravity-peer-");
	const binary = directory.join("agy.exe");
	await Bun.build({
		entrypoints: [entry],
		compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
	});
	return binary;
}

/** Run the same offline ACP peer on both platforms. Windows needs an executable instead of a shebang. */
export async function prepareAntigravityFixture(home: string, wireFixture: string): Promise<string> {
	if (process.platform === "win32") {
		executable ??= compilePeer(wireFixture);
		return executable;
	}
	const binary = path.join(home, "agy");
	await Bun.write(binary, `#!/bin/sh\nexec "${process.execPath}" "${wireFixture}" "$@"\n`);
	await chmod(binary, 0o700);
	return binary;
}
