import { describe, expect, it } from "bun:test";
import {
	findRecursiveLaunchDeleteDenial,
	findRecursiveShellDeleteDenial,
	isShellLaunch,
} from "../src/tools/shell/bash-guard";

describe("shell input at the launch boundary", () => {
	it.each([
		["/bin/sh", []],
		["/usr/bin/env", ["LANG=C", "bash", "-i"]],
		["C:\\Windows\\System32\\CMD.EXE", ["/k"]],
		["PowerShell.exe", ["-NoProfile"]],
		["pwsh", ["-Command", "-"]],
		["fish", []],
	] as const)("identifies %s from the actual executable and argv", (application, args) => {
		expect(isShellLaunch(application, args)).toBe(true);
	});

	it.each(["editor", "node", "python", "bash-language-server"])("keeps literal input for %s", application => {
		expect(isShellLaunch(application, ["bash"])).toBe(false);
	});
});

describe("recursive delete indirection", () => {
	it.each([
		["pwsh", ["-NoProfile", "-EncodedCommand", "opaque"]],
		["PowerShell.exe", ["-eNc", "opaque"]],
		["pwsh", ["-Command", "Invoke-Expression $source"]],
		["pwsh", ["-Command", "iex 'ri -rec ./tree'"]],
		["pwsh", ["-Command", "Write-Output $(Remove-Item ./tree -Recurse)"]],
		["bash", ["-c", 'echo "$(rm -rf ./tree)"']],
		["sh", ["-c", "eval rm -rf ./tree"]],
		["sh", ["-c", "$SCRIPT"]],
		["sh", ["-c", ">report rm -rf ./tree"]],
		["pwsh", ["-Command", "& $command -Recurse ./tree"]],
		["pwsh", ["-Command", "rm.exe -rf ./tree"]],
		["pwsh", ["-Command", "Remove-Item @parameters"]],
		["bash", ["-lc", "rm $OPTIONS ./tree"]],
		["find", ["./tree", "-exec", "sh", "-c", "rm -r ./tree", ";"]],
		["sh", ["-c", "echo `rm -rf ./tree`"]],
		["sh", ["-c", "sh -c 'sh -c \"sh -c whoami\"'"]],
		["cmd.exe", ["/c", "rd /s /q C:relative"]],
		["rm", ["--recurs", "./tree"]],
		["find", ["./tree", "-type", "f", "-delete"]],
	] as const)("refuses %s %j before launch", (application, args) => {
		expect(findRecursiveLaunchDeleteDenial(application, args, {})).toBeDefined();
	});

	it.each([
		"echo '$(rm -rf ./tree)'",
		"echo $(pwd)",
		"rm -f -- $target",
		"find . -name '-delete' -print",
		"find . -exec echo rm -rf {} +",
		"pwsh -Command 'Get-Item ./tree -ErrorAction Stop'",
		"pwsh -Command 'Write-Output \"-EncodedCommand\"'",
		"sh -c 'echo ok'",
	])("permits %s", command => {
		expect(findRecursiveShellDeleteDenial(command)).toBeUndefined();
	});
});
