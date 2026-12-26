import { describe, expect, test } from "bun:test";
import { resolveCliArgv } from "../src/cli-commands";

describe("scoped plugin verb aliases", () => {
	for (const verb of ["uninstall", "upgrade", "enable", "disable", "remove"]) {
		test(`${verb} redirects bare and scoped invocations to the plugin command`, () => {
			const action = verb === "remove" ? "uninstall" : verb;
			for (const args of [[], ["review@official"], ["--scope", "project", "review@official"]]) {
				expect(resolveCliArgv([verb, ...args])).toEqual({
					error: expect.stringContaining(`veyyon plugin ${action}`),
				});
			}
		});
	}

	test("install accepts scoped IDs, versioned packages and Git URLs", () => {
		expect(resolveCliArgv(["install"])).toEqual({ argv: ["install"] });
		for (const source of ["review@official", "my-pkg@1.2.3", "git@github.com:user/repo.git"]) {
			expect(resolveCliArgv(["install", source])).toEqual({ argv: ["install", source] });
		}
	});

	for (const [verb, flag] of [
		["uninstall", "--force"],
		["uninstall", "--dry-run"],
		["enable", "--local"],
		["enable", "--json"],
		["enable", "--fix"],
	]) {
		test(`${verb} ${flag} preserves the scoped plugin ID`, () => {
			expect(resolveCliArgv([verb, flag, "review@official"])).toEqual({
				error: expect.stringContaining(`veyyon plugin ${verb}`),
			});
		});
	}

	test("ordinary prompts, file references and flag values still launch", () => {
		for (const args of [
			["hello"],
			["enable", "logging", "--model", "provider@version"],
			["disable", "--", "review@official"],
			["uninstall", "--", "user@example.com"],
			["list", "alice@example.com"],
			["extensions", "alice@example.com"],
			["upgrade", "the", "deps"],
			["list", "@notes.md"],
			["enable", "logging", "--model=provider@version"],
			["explain", "review@official"],
		]) {
			expect(resolveCliArgv(args)).toEqual({ argv: ["launch", ...args] });
		}
	});
});
