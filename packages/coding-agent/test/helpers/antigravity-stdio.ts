import { afterAll } from "bun:test";
import { chmod } from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@veyyon/utils";

/** Each suite owns one Windows executable or a POSIX shebang per isolated home. */
export function useAntigravityFixture(): (home: string) => Promise<string> {
	const wireFixture = path.resolve(import.meta.dirname, "../fixtures/antigravity-stdio.ts");
	let directory: TempDir | undefined;
	let executable: Promise<string> | undefined;
	afterAll(async () => {
		await directory?.remove();
	});

	async function compilePeer(): Promise<string> {
		directory = TempDir.createSync("antigravity-peer-");
		const binary = directory.join("agy.exe");
		await Bun.build({
			entrypoints: [wireFixture],
			compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
		});
		return binary;
	}

	return async home => {
		if (process.platform === "win32") {
			executable ??= compilePeer();
			return executable;
		}
		const binary = path.join(home, "agy");
		await Bun.write(binary, `#!/bin/sh\nexec "${process.execPath}" "${wireFixture}" "$@"\n`);
		await chmod(binary, 0o700);
		return binary;
	};
}
