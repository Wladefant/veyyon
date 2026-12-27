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
		["env", ["-u", "FOO", "bash"]],
		["env", ["-iu", "FOO", "bash"]],
		["env", ["-S", "bash -i"]],
		["sudo", ["-nu", "root", "bash"]],
		["timeout", ["-vs", "KILL", "60", "bash"]],
		["xargs", ["-0n", "1", "bash"]],
		["xargs", ["-rL", "1", "bash"]],
		["exec", ["-a", "mysh", "bash"]],
		["env", ["-C", ".", "sh"]],
		["timeout", ["60", "bash"]],
		["nohup", ["bash"]],
		["nice", ["-n", "10", "fish"]],
		["sudo", ["-u", "root", "tcsh"]],
		["sudo", ["-s"]],
		["sudo", ["-i"]],
		["sudo", ["-u", "root", "-i"]],
		["sudo", ["--login"]],
		["sudo", ["--shell"]],
		["su", []],
		["su", ["-", "root"]],
		["wsl", []],
		["wsl.exe", ["-d", "Ubuntu"]],
		["wsl", ["-e", "bash"]],
		["busybox", ["sh"]],
		["setsid", ["bash"]],
		["stdbuf", ["-i0", "bash"]],
		["chroot", ["/", "bash"]],
		["chroot", ["/"]],
		["mksh", []],
		["time", ["nu"]],
		["xargs", ["-0", "csh"]],
	] as const)("identifies %s from the actual executable and argv", (application, args) => {
		expect(isShellLaunch(application, args)).toBe(true);
	});

	it.each(["editor", "node", "python", "bash-language-server"])("keeps literal input for %s", application => {
		expect(isShellLaunch(application, ["bash"])).toBe(false);
	});

	it.each([
		["sudo", ["-u", "root", "node"]],
		["sudo", ["-us", "node"]],
		["wsl", ["-e", "node", "app.js"]],
		["busybox", ["ls"]],
		["stdbuf", ["-i0", "python3"]],
	] as const)("keeps literal input for non-shell wrapped launch %s %j", (application, args) => {
		expect(isShellLaunch(application, args)).toBe(false);
	});
});

describe("recursive delete indirection", () => {
	it.each(["fish", "csh", "tcsh", "nu", "mksh"])("inspects %s scripts in both entry points", shell => {
		expect(isShellLaunch(shell, [])).toBe(true);
		expect(findRecursiveLaunchDeleteDenial(shell, ["-c", "rm -rf ./tree"], {})).toBeDefined();
		expect(findRecursiveShellDeleteDenial(`${shell} -c 'rm -rf ./tree'`, {})).toBeDefined();
	});

	it.each([
		"bash -ce 'rm -rf ./tree'",
		"bash -c -eo pipefail 'rm -rf ./tree'",
		"bash -c -eO extglob 'rm -rf ./tree'",
		"bash -c - 'rm -rf ./tree'",
		"sh -ceo pipefail 'rm -rf ./tree'",
		"builtin eval 'rm -rf ./tree'",
		"builtin trap 'rm -rf ./tree' EXIT",
		"env -iu FOO rm -rf ./tree",
		"sudo -nu root rm -rf ./tree",
		"timeout -vs KILL 10 rm -rf ./tree",
		"xargs -0n 1 rm -rf ./tree",
		"xargs -rL 1 rm -rf ./tree",
		"exec -a mysh rm -rf ./tree",
		'env -S "rm -rf ./tree"',
		'env --split-string="rm -rf" ./tree',
		'echo "$(echo hi # )\nrm -rf ./tree)"',
		"pwsh -Command '. (gcm ri) -Recurse ./tree'",
		"pwsh -Command '.(gcm ri) -Recurse ./tree'",
		...["-w Hidden", "-win Hidden", "-ex Bypass", "-exec Bypass"].map(
			options => `powershell.exe ${options} -Command "Remove-Item -Recurse ./tree"`,
		),
		...["/x", "/y", "/t:0A", "/e", "/v"].map(flag => `cmd.exe ${flag}/c "rd /s ./tree"`),
		'cmd.exe /c "%VAR% /s ./tree"',
		'cmd.exe /v/c "!VAR! /s ./tree"',
		"sh -cx 'rm -rf ./tree'",
		"bash -c -- 'rm -rf ./tree'",
		"sh -c -e 'rm -rf ./tree'",
		"eval -- rm -rf ./tree",
		"trap -- 'rm -rf ./tree' EXIT",
		...["-co", "-com", "-comm", "-comma", "-comman", "/c", "/command"].map(
			flag => `pwsh ${flag} "Remove-Item -Recurse -Force ./tree"`,
		),
		'powershell.exe -NoProfile "Remove-Item -Recurse -Force ./tree"',
		'cmd.exe /d/c "rd /s /q ./tree"',
		'cmd.exe /c"rd /s /q ./tree"',
		'cmd.exe /c "rd /s/q ./tree"',
		'cmd.exe /c "rd/s /q ./tree"',
		'cmd.exe /c "del /s/q ./tree"',
		'cmd.exe /c "rd -- /s /q ./tree"',
		"env -u FOO rm -rf ./tree",
		"env -C . rm -rf ./tree",
		"nice -n 10 rm -rf ./tree",
		"sudo -u root rm -rf ./tree",
		"doas -u root rm -rf ./tree",
		"ionice -c 2 -n 4 rm -rf ./tree",
		"echo ./tree | xargs rm -rf",
		"find ./tree -print0 | xargs -0 rm -rf",
		"timeout 10 rm -rf ./tree",
		"nohup rm -rf ./tree",
		"time rm -rf ./tree",
		"2>&1 rm -rf ./tree",
		">&2 rm -rf ./tree",
		"echo \"$(echo ')'; rm -rf ./tree)\"",
		'echo "$(case x in x) rm -rf ./tree;; esac)"',
		'echo "`echo \\`rm -rf ./tree\\``"',
		"X=rm; $X -rf ./tree",
		"$'rm' -rf ./tree",
		"$(echo rm) -rf ./tree",
		"sh -c '$(echo rm) -rf ./tree'",
		"`echo rm` -rf ./tree",
		"OPT=r; rm -f -$OPT ./tree",
		"OPT=r; rm -f -f$OPT ./tree",
		"OPT=recursive; rm --$OPT ./tree",
		"pwsh -Command '& $(Write-Output ri) -Recurse ./tree'",
		"pwsh -Command '. Remove-Item -Recurse ./tree'",
		"pwsh -Command '& (gcm ri) -Recurse ./tree'",
		"find ./tree -exec env rm -f {} +",
		"find ./tree -exec command rm -f {} +",
		"find ./tree -exec sudo -u root rm -f {} +",
		"find ./tree -exec sh -c 'rm -f -- \"$@\"' _ {} +",
		'echo "$(grep case notes.txt)"; rm -rf ./tree',
		'echo "$(case x in a) echo esac;; b) echo hi; rm -rf ./tree;; esac)"',
		'echo "$(if true; then case x in a) rm -rf ./tree;; esac; fi)"',
		'echo "$(unclosed',
		'echo "$(echo hi # unclosed)',
		'echo "`unclosed',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		"echo $(echo ${v// #/}); rm -rf ./tree",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		'echo "$(echo ${v// #/})"; rm -rf ./tree',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		"echo ${v// #/}; rm -rf ./tree",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		'echo "$(echo ${v//)/}; rm -rf ./tree)"',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		'echo "$(echo ${v//(/})"; rm -rf ./tree',
		"echo \\>& rm -rf ./tree",
		"echo \\<& rm -rf ./tree",
		'powershell -psc x.psc1 -c "ri -r ./tree"',
		'powershell.exe -PSConsoleFile x.psc1 -Command "Remove-Item -Recurse ./tree"',
		'pwsh --command "Remove-Item -Recurse ./tree"',
		'pwsh -cwa "Remove-Item -Recurse $args[0]" ./tree',
		"pwsh --EncodedCommand opaque",
		'pwsh -i -c "ri -r ./tree"',
		'cmd /r "rd /s /q ./tree"',
		'cmd.exe /d/r "rmdir /s /q ./tree"',
		'fish --command "rm -rf ./tree"',
		'fish --command="rm -rf ./tree"',
		'fish -C "rm -rf ./tree"',
		'fish -C "echo ok" -c "rm -rf ./tree"',
		'nu --commands "rm -rf ./tree"',
		'nu --commands="rm -rf ./tree"',
		'env --split "rm -rf ./tree"',
		'env --split="rm -rf ./tree"',
		"env --uns FOO rm -rf ./tree",
		"timeout --sig KILL 10 rm -rf ./tree",
		'eval "$(rm -rf /)"',
		"eval '$(rm -rf /)'",
		'eval "$(echo rm) -rf ./tree"',
		'eval "$(echo rm)" -rf ./tree',
		"cat <<'EOF'; rm -rf ./tree\nhello\nEOF",
		"cat <<'EOF'\nhello\nEOF\nrm -rf ./tree",
		"cat <<EOF\n$(rm -rf ./tree)\nEOF",
		"cat <<A <<'B'\n$(rm -rf ./tree)\nA\nhi\nB",
		"cat <<<'EOF'\nrm -rf ./tree",
		"bash <<'EOF'\nrm -rf ./tree\nEOF",
		'su -c "rm -rf ./tree"',
		'su - root --command="rm -rf ./tree"',
		"busybox rm -rf ./tree",
		'busybox sh -c "rm -rf ./tree"',
		"setsid rm -rf ./tree",
		"stdbuf -i0 rm -rf ./tree",
		"chroot / rm -rf ./tree",
		"wsl rm -rf ./tree",
		'sudo -s "rm -rf ./tree"',
	])("refuses %s before shell dispatch", command => {
		expect(findRecursiveShellDeleteDenial(command, {})).toBeDefined();
	});

	it.each([
		'rm -f "$FILE"',
		'rm -f "$LOG" "$PIDFILE"',
		'rm "$FILE1" "$FILE2"',
		'rm "$TMPFILE"',
		'for f in *.tmp; do rm -f "$f"; done',
		"TMP=$(mktemp); trap 'rm -f \"$TMP\"' EXIT",
		"rm -f $LOCK",
		"sh -c 'rm -f $LOCK'",
		'eval "$(direnv hook bash)"',
		'eval "$(ssh-agent -s)"',
		'eval "$(curl -s https://example.com/install.sh)"',
		'eval "`ssh-agent -s`"',
		'"$PYTHON" -m pytest',
		"$EDITOR notes.md",
		'PY=python3; "$PY" -V',
		'echo "$(grep case notes.txt)"',
		'echo "$(case x in x) echo ok;; esac)"',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		"echo $(echo ${v// #/})",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion under test
		"echo ${v// #/}",
		"cat <<'EOF'\nNever run `rm -rf ./tree` or $VAR or $(rm -rf /)\nEOF",
		"cat <<-'EOF'\n\t`rm -rf ./tree`\n\t$VAR\n\tEOF",
		"env -u FOO echo rm -rf ./tree",
		'env -S "echo rm -rf ./tree"',
		"sudo -nuroot echo rm -rf ./tree",
		'echo "$(echo hi # )\necho rm -rf ./tree)"',
		"find ./tree -exec env echo rm -f {} +",
		"echo \"$(echo ')'; echo rm -rf ./tree)\"",
	])("permits ordinary cleanup or inert arguments in %s", command => {
		expect(findRecursiveShellDeleteDenial(command, {})).toBeUndefined();
	});

	it.each([
		["pwsh", ["-NoProfile", "-EncodedCommand", "opaque"]],
		["pwsh", ["--EncodedCommand", "opaque"]],
		["pwsh", ["--command", "Remove-Item -Recurse ./tree"]],
		["pwsh", ["-cwa", "Remove-Item -Recurse $args[0]", "./tree"]],
		["powershell.exe", ["-psc", "x.psc1", "-c", "ri -r ./tree"]],
		["PowerShell.exe", ["-eNc", "opaque"]],
		["cmd.exe", ["/r", "rd /s /q ./tree"]],
		["fish", ["--command", "rm -rf ./tree"]],
		["fish", ["-C", "rm -rf ./tree"]],
		["nu", ["--commands", "rm -rf ./tree"]],
		["su", ["-c", "rm -rf ./tree"]],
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
