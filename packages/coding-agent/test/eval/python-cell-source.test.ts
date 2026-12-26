import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describeRequiringTool } from "../../../utils/test/helpers/requires-tool";

const python = process.platform === "win32" ? "python" : "python3";
const runner = path.join(import.meta.dirname, "../../src/eval/py/runner.py");

// Drive the runner's shared namespace without requiring the native host addon.
function runCells(...cells: string[]) {
	const result = spawnSync(
		python,
		[
			"-c",
			`import asyncio, json, runpy, sys
runner = runpy.run_path(sys.argv[1])
async def main():
    for source in json.load(sys.stdin):
        await runner["_exec_source_async"](runner["transform_cell"](source), runner["_STATE"].user_ns)
asyncio.run(main())`,
			runner,
		],
		{ input: JSON.stringify(cells), encoding: "utf8", timeout: 15_000 },
	);
	expect(result.status, result.error?.message ?? result.stderr).toBe(0);
}

describeRequiringTool(python, "Python eval cell source", () => {
	it("retains functions and classes across same-line redefinitions", () => {
		const first = "def answer():\n    return 41\n\nclass Example:\n    value = 41";
		const second = first.replaceAll("41", "42");
		runCells(
			"import inspect",
			`${first}\nassert inspect.getsource(answer) == 'def answer():\\n    return 41\\n'\nassert inspect.getsource(Example) == 'class Example:\\n    value = 41\\n'\nold = answer, Example`,
			second,
			`for (fn, cls), value in [(old, 41), ((answer, Example), 42)]:
    assert inspect.getsource(fn) == f"def answer():\\n    return {value}\\n"
    assert inspect.getsource(cls) == f"class Example:\\n    value = {value}\\n"`,
		);
	});

	it("shows the defining and calling lines in Python tracebacks", () => {
		runCells(
			"def fail():\n    return 1 / 0",
			`import traceback
try:
    fail()
except ZeroDivisionError as error:
    frames = traceback.extract_tb(error.__traceback__)
    assert [frame.line for frame in frames] == ["fail()", "return 1 / 0"]
    assert frames[0].filename != frames[1].filename
else:
    raise AssertionError("expected division by zero")`,
		);
	});

	it("drops cell source and class modules on reset", () => {
		runCells(
			"class Example: pass\ndef f(): pass",
			"import sys\nsys.saved_cell = (Example.__module__, f.__code__.co_filename)",
			"%reset",
			"import sys, linecache\nmodule, filename = sys.saved_cell\nassert module not in sys.modules\nassert not linecache.getlines(filename)",
		);
	});
});
