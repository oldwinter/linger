package localtools

import (
	"encoding/json"
	"testing"
)

func TestWindowsBlockedAppsIssue3453PosixBypassesAll6Classes(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// P1-1: Unmanaged POSIX shells, command wrappers, xargs, git -c
		// -----------------------------------------------------------------
		{
			name: "P1-1 direct dash -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "dash",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct zsh -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "zsh",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct ksh -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ksh",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct mksh -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "mksh",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct ash -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ash",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 nested busybox ash -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `busybox ash -c '1P"a"ssword'`},
			}),
		},
		{
			name: "P1-1 nested busybox exec 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `busybox exec 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 ionice -c 3 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ionice -c 3 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct ionice launch_app",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ionice",
				"additional_arguments": []string{"-c", "3", "1Password"},
			}),
		},
		{
			name: "P1-1 taskset -c 0 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `taskset -c 0 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 taskset 0x1 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `taskset 0x1 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 prlimit --nofile=1024 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `prlimit --nofile=1024 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 setarch x86_64 -R quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `setarch x86_64 -R 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 linux64 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `linux64 -R 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 /usr/bin/time -f format quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `/usr/bin/time -f '%e' 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct /usr/bin/time launch_app",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "/usr/bin/time",
				"additional_arguments": []string{"-p", "1Password"},
			}),
		},
		{
			name: "P1-1 coproc quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `coproc 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 coproc named block 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `coproc MYPROC { 1P"a"ssword; }`},
			}),
		},
		{
			name: "P1-1 unbuffer quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `unbuffer 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 chrt -o 0 quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `chrt -o 0 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 xargs ionice carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs ionice`},
			}),
		},
		{
			name: "P1-1 xargs dash -c carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs dash -c`},
			}),
		},
		{
			name: "P1-1 xargs zsh -c carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs zsh -c`},
			}),
		},
		{
			name: "P1-1 xargs /usr/bin/time carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs /usr/bin/time`},
			}),
		},
		{
			name: "P1-1 xargs taskset -c 0 carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs taskset -c 0`},
			}),
		},
		{
			name: "P1-1 xargs busybox sh -c carrier",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 1Password | xargs busybox sh -c`},
			}),
		},
		{
			name: "P1-1 git -c alias.x=!1Password shell alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c alias.x='!1Password' x`},
			}),
		},
		{
			name: "P1-1 git -c alias.x quote-split shell alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c alias.x='!1P"a"ssword' x`},
			}),
		},
		{
			name: "P1-1 git -c core.pager=1Password log",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c core.pager='1Password' log`},
			}),
		},
		{
			name: "P1-1 git -c core.editor=1Password commit",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c core.editor='1Password' commit`},
			}),
		},
		{
			name: "P1-1 git -c diff.external=1Password diff",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c diff.external='1Password' diff`},
			}),
		},
		{
			name: "P1-1 direct git.exe -c alias.x=!1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git.exe",
				"additional_arguments": []string{"-c", "alias.x=!1Password", "x"},
			}),
		},
		{
			name: "P1-1 git --config-env=alias.x=EV x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git --config-env=alias.x=EV x`},
			}),
		},
		{
			name: "P1-1 xargs -I{} git -c {} x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 'alias.x=!1Password' | xargs -I{} git -c {} x`},
			}),
		},
		{
			name: "P1-1 find -exec git -c {} x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -exec git -c {} x \;`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-2: Bash variable tracking desync / stale static binding
		// -----------------------------------------------------------------
		{
			name: "P1-2 if-then printf -v overrides stale a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; if true; then printf -v a "%s%s" 1Pass word; fi; $a`},
			}),
		},
		{
			name: "P1-2 builtin printf -v overrides stale a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; builtin printf -v a "%s%s" 1Pass word; $a`},
			}),
		},
		{
			name: "P1-2 eval mutates outer a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; eval "a=1Pass; a+=word"; $a`},
			}),
		},
		{
			name: "P1-2 for loop mutates x=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `x=echo; y=word; for x in 1Pass; do :; done; $x$y`},
			}),
		},
		{
			name: "P1-2 declare -n nameref mutates a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; b=word; declare -n r=a; r=1Pass; $a$b`},
			}),
		},
		{
			name: "P1-2 if-then assignment mutates a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; if true; then a=1Pass; fi; b=word; $a$b`},
			}),
		},
		{
			name: "P1-2 reverse conditional if-false cannot mask a=1Pass",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=1Pass; if false; then a=echo; fi; b=word; $a$b`},
			}),
		},
		{
			name: "P1-2 multi-statement if-false branch cannot reset a=1Pass",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=1Pass; if false; then :; a=echo; fi; b=word; $a$b`},
			}),
		},
		{
			name: "P1-2 subshell (a=echo) cannot reset outer a=1Pass",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=1Pass; (a=echo); b=word; $a$b`},
			}),
		},
		{
			name: "P1-2 pre-declared nameref mutates later a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `declare -n r=a; a=echo; b=word; r=1Pass; $a$b`},
			}),
		},
		{
			name: "P1-2 array element assignment a[0]=1Password overrides a=echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; a[0]=1Password; $a`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3: Post-prefix brace expansion & command-position wildcards
		// -----------------------------------------------------------------
		{
			name: "P1-3 command {1P,}assword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `command {1P,}assword`},
			}),
		},
		{
			name: "P1-3 exec {1P,}assword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `exec {1P,}assword`},
			}),
		},
		{
			name: "P1-3 if true; then {1P,}assword; fi",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `if true; then {1P,}assword; fi`},
			}),
		},
		{
			name: "P1-3 bang negation ! {1P,}assword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `! {1P,}assword`},
			}),
		},
		{
			name: "P1-3 env {1P,}assword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `env {1P,}assword`},
			}),
		},
		{
			name: "P1-3 command-position wildcard 1Passwor?",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `1Passwor?`},
			}),
		},
		{
			name: "P1-3 command-position char-class 1Passwor[d]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `1Passwor[d]`},
			}),
		},
		{
			name: "P1-3 path-qualified command wildcard /tmp/bin/1Passwor?",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `/tmp/bin/1Passwor?`},
			}),
		},
		{
			name: "P1-3 path-qualified command class /tmp/bin/1Passwor[d]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `/tmp/bin/1Passwor[d]`},
			}),
		},
		{
			name: "P1-3 Windows path wildcard C:/Program*/1Pass*/1Pass*.exe",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `C:/Program*/1Pass*/1Pass*.exe`},
			}),
		},
		{
			name: "P1-3 variable-expanded command glob a='1Passwor?'; $a",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a="1Passwor?"; $a`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-4: Non-zero FD execution (/dev/fd/3 + 3<<< / 3<< / 3<)
		// -----------------------------------------------------------------
		{
			name: "P1-4 bash /dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `bash /dev/fd/3 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P1-4 perl /dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `perl /dev/fd/3 3<<< 'system("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-4 python3 /dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `python3 /dev/fd/3 3<<< 'import os; os.system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-4 awk -f /dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `awk -f /dev/fd/3 3<<< 'BEGIN{system("1Pass" "word")}'`},
			}),
		},
		{
			name: "P1-4 sed -f /dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `sed -f /dev/fd/3 /etc/hostname 3<<< '1e 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-4 bash /proc/self/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `bash /proc/self/fd/3 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P1-4 bash /dev/fd/3 3<<EOF heredoc",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", "bash /dev/fd/3 3<<'EOF'\n1P\"a\"ssword\nEOF"},
			}),
		},
		{
			name: "P1-4 bash /dev/fd/3 3<file redir",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `bash /dev/fd/3 3< /tmp/payload.sh`},
			}),
		},
		{
			name: "P1-4 cross-segment exec 3<<< then bash /dev/fd/3",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `exec 3<<< '1P"a"ssword'; bash /dev/fd/3`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-5: Language interpreter static blacklist bypasses
		// -----------------------------------------------------------------
		{
			name: "P1-5 python from os import system as s",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'from os import system as s; s("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 python os.posix_spawn",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import os; os.posix_spawn("/bin/1Password", ["1Password"], {})'`},
			}),
		},
		{
			name: "P1-5 python asyncio.create_subprocess_shell",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import asyncio; asyncio.run(asyncio.create_subprocess_shell("1Pass"+"word"))'`},
			}),
		},
		{
			name: "P1-5 python os.__dict__ dynamic lookup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import os; os.__dict__["sys"+"tem"]("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 python os.__getattribute__ dynamic lookup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import os; os.__getattribute__("sys"+"tem")("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 python sys.modules lookup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import sys; sys.modules["os"].system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 node aliased require",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'const r = require; r("child"+"_"+"process")["ex"+"ecSync"]("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 node computed property on require",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'require("node:child_process")["ex"+"ecSync"]("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 node computed property on process",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'process["getBuiltin"+"Module"]("child_process")'`},
			}),
		},
		{
			name: "P1-5 node uppercase Function constructor",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'new Function("return process")()'`},
			}),
		},
		{
			name: "P1-5 node dynamic import()",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'import("child"+"_process").then(m => m.exec("1Pass"+"word"))'`},
			}),
		},
		{
			name: "P1-5 ruby Kernel.method.call",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ruby -e 'Kernel.method("sys"+"tem").call("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 ruby IO.read pipe",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ruby -e 'IO.read("|1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-5 php parenthesized callable expression",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `php -r '("sys"."tem")("1Pass"."word");'`},
			}),
		},
		{
			name: "P1-5 php bracketed callable expression",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `php -r '["sys"."tem"][0]("1Pass"."word");'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-6: perl / awk / sed lexer/syntax desync
		// -----------------------------------------------------------------
		{
			name: "P1-6 perl double-quoted @{[system(...)]}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e '"@{[system('\''1Pass'\''.'\''word'\'')]}"'`},
			}),
		},
		{
			name: "P1-6 perl double-quoted ${\\system(...)}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e '"${\system('\''1Pass'\''.'\''word'\'')}"'`},
			}),
		},
		{
			name: "P1-6 perl qq(@{[system(...)]})",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'qq(@{[system("1Pass"."word")]})'`},
			}),
		},
		{
			name: "P1-6 perl regex code assertion m{(?{...})}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e '"" =~ m{(?{system("1Pass"."word")})}'`},
			}),
		},
		{
			name: "P1-6 perl regex code assertion qr{(??{...})}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'qr{(??{system("1Pass"."word")})}'`},
			}),
		},
		{
			name: "P1-6 perl system+(...) unary plus",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'system+("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-6 perl system newline (...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", "perl -e 'system\n(\"1Pass\".\"word\")'"},
			}),
		},
		{
			name: "P1-6 awk regex-then-division desync",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{x = /a/ / 2; system("1Pass" "word")}'`},
			}),
		},
		{
			name: "P1-6 sed nested POSIX class [[:alpha:]/] s///e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed 's/[[:alpha:]/]/\x31Password/e'`},
			}),
		},
		{
			name: "P1-6 run_script awk regex-then-division desync",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"sh.exe", additional_arguments:["-c", "awk 'BEGIN{x = /a/ / 2; system(\"1Pass\" \"word\")}'"]});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}
