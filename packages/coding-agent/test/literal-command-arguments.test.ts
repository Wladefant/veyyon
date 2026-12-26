import { describe, expect, it } from "bun:test";
import { substituteArgs } from "../src/utils/command-args";

describe("slash-command arguments", () => {
	it("preserves placeholder text inserted by every template form", () => {
		const literal = `$1 $2 $@ $ARGUMENTS $@[2:1] \${@:2:1}`;
		const args = [literal, "tail"];
		expect(substituteArgs("$1 | $@[1:1] | $ARGUMENTS | $@", args)).toBe(
			`${literal} | ${literal} | ${literal} tail | ${literal} tail`,
		);
	});

	it("keeps replacement metacharacters literal", () => {
		expect(substituteArgs("$@ $ARGUMENTS", ["$$", "$&"])).toBe("$$ $& $$ $&");
	});

	it("retains one-based positions, open slices and empty out-of-range values", () => {
		expect(substituteArgs("$2/$@[2]/$@[2:]/$@[1:2]/$@[0]/$@[2:0]/$4", ["a", "b", "c"])).toBe("b/b c/b c/a b///");
	});
});
