/**
 * WHY: `kernel/src/session/artifacts.ts` duplicated `atomic-write.ts`'s temp-file naming regexes
 * (`^\.record\.json\.\d+\.\d+\.tmp$` and `^\.\.artifact-sequence\.\d+\.\d+\.tmp$`) to sweep stray
 * temps after a hard kill, drifting outside the single owner and tripping the atomic-write source
 * lock.
 *
 * Class closed: any caller checking whether a directory entry is a staging temp sibling for a
 * given target basename uses `isAtomicWriteTempName`, which agrees with the real staged temp names
 * `atomicWriteFileWith` produces (including dot-prefixed and regex-metacharacter basenames) and
 * rejects `.previous` backups, malformed counters, path separators, and unrelated entries.
 *
 * Gap: does not test SIGKILL crash recovery end to end (covered by kernel artifact-gate tests).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { atomicWriteFileWith, isAtomicWriteTempName } from "../src/atomic-write";
import { TempDir } from "../src/temp";

describe("isAtomicWriteTempName", () => {
	let dir: TempDir;

	beforeEach(async () => {
		dir = await TempDir.create("@veyyon-atomic-temp-name-");
	});

	afterEach(async () => {
		await dir.remove();
	});

	it.each(["record.json", ".artifact-sequence", "a+b[c](d)$.json"])(
		"matches the real staging sibling produced for %s and rejects unrelated targets",
		async basename => {
			const target = path.join(dir.path(), basename);
			let observedTempName = "";
			await atomicWriteFileWith(target, async tempPath => {
				observedTempName = path.basename(tempPath);
				await fsp.writeFile(tempPath, "payload");
			});

			expect(observedTempName).not.toBe("");
			expect(isAtomicWriteTempName(observedTempName, basename)).toBe(true);
			expect(isAtomicWriteTempName(observedTempName, `${basename}.other`)).toBe(false);
			expect(isAtomicWriteTempName(basename, basename)).toBe(false);
		},
	);

	it.each([
		["Windows backup sibling", ".record.json.previous.4242.1.tmp", "record.json"],
		["missing counter", ".record.json.4242.tmp", "record.json"],
		["missing pid and counter", ".record.json.tmp", "record.json"],
		["empty pid and counter", ".record.json..tmp", "record.json"],
		["extra numeric segment", ".record.json.4242.1.2.tmp", "record.json"],
		["non-numeric pid", ".record.json.abc.1.tmp", "record.json"],
		["trailing newline", ".record.json.4242.1.tmp\n", "record.json"],
		["wrong leading dot count", ".artifact-sequence.4242.1.tmp", ".artifact-sequence"],
		["empty target basename", "..4242.1.tmp", ""],
		["forward slash in target basename", ".dir/record.json.4242.1.tmp", "dir/record.json"],
		["backslash in target basename", ".dir\\record.json.4242.1.tmp", "dir\\record.json"],
	])("rejects %s", (_label, entryName, targetBasename) => {
		expect(isAtomicWriteTempName(entryName, targetBasename)).toBe(false);
	});
});
