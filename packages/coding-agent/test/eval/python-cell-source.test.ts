import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describeRequiringTool } from "../../../utils/test/helpers/requires-tool";
import { hermeticSpawnEnv } from "../helpers/hermetic-spawn-env";

const pythonTool = process.platform === "win32" ? "python" : "python3";
const runner = path.join(import.meta.dirname, "../../src/eval/py/runner.py");

// Drive the runner's shared namespace without requiring the native host addon.
function runRunner(script: string, cells: string[] = []) {
	const { home, env, cleanup } = hermeticSpawnEnv();
	try {
		const result = spawnSync(
			process.platform === "win32" ? "python" : "python3",
			[
				"-I",
				"-B",
				"-X",
				"utf8",
				"-c",
				`import asyncio, json, runpy, sys
runner = runpy.run_path(sys.argv[1])
state = runner["_STATE"]
async def execute(source):
    await runner["_exec_source_async"](runner["transform_cell"](source), state.user_ns)
${script}
asyncio.run(main())`,
				runner,
			],
			{
				cwd: home,
				env: { ...env, USERPROFILE: home },
				input: JSON.stringify(cells),
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
	} finally {
		cleanup();
	}
}

function runCells(...cells: string[]) {
	runRunner(
		`async def main():
    for source in json.load(sys.stdin):
        await execute(source)`,
		cells,
	);
}

describeRequiringTool(pythonTool, "Python eval cell source", () => {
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

	it("keeps the executing cell inspectable across reset", () => {
		runCells(
			`before = 1
%reset
import inspect, typing
class Example:
    value: "Example"
def answer():
    return 42
assert "before" not in globals()
assert "return 42" in inspect.getsource(answer)
assert "class Example:" in inspect.getsource(Example)
assert typing.get_type_hints(Example) == {"value": Example}`,
		);
	});

	it("reports compile errors as <cell> without publishing source or modules", () => {
		runRunner(`import linecache
async def main():
    frames = []
    emit_error = runner["_emit_error"]
    emit_error.__globals__["_emit"] = frames.append
    for source in ["return 1", "class Bad:\\n    return 1"]:
        try:
            await execute(source)
        except SyntaxError as error:
            emit_error("test", error)
        else:
            raise AssertionError("expected syntax error")
        frame = frames[-1]
        assert frame["ename"] == "SyntaxError"
        assert "<cell>" in "".join(frame["traceback"])
        assert "<cell-" not in json.dumps(frame)
        assert not state.cell_files and state.cell_bytes == 0
        assert not any(key.startswith("<cell-") for key in linecache.cache)
        assert not any(key.startswith("<cell-") for key in sys.modules)`);
	});

	it("evicts oldest source and modules by count and UTF-8 bytes while pinning active cells", () => {
		runRunner(`import linecache
async def main():
    config = runner["_exec_source_async"].__globals__
    config["_MAX_CELL_FILES"] = 2
    for name in "ABC":
        await execute(f"class {name}: pass")
    a, b, c = [state.user_ns[name].__module__ for name in "ABC"]
    assert list(state.cell_files) == [b, c]
    assert a not in linecache.cache and a not in sys.modules
    assert b in linecache.cache and b in sys.modules
    config["_MAX_CELL_BYTES"] = len("class C: pass") + len("x = 'é'")
    await execute("x = 'é'")
    assert c not in linecache.cache and c not in sys.modules
    assert state.cell_bytes == len("x = 'é'".encode())
    await execute("import inspect\\nclass Big: pass\\nassert inspect.getsource(Big)")
    big = state.user_ns["Big"].__module__
    assert big not in linecache.cache and big not in sys.modules
    assert not state.cell_files and state.cell_bytes == 0`);
	});
});
