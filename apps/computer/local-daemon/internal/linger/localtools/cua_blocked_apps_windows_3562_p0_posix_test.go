package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3562All3P0BypassesAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	nonASCIICommentPS := "# " + strings.Repeat("\u03b1", 60) + "\n1Password"
	nonASCIIBlockCommentPS := "<# " + strings.Repeat("\u03b1", 60) + " #> Start-Process ('1Pass'+'word')"
	largeValidPS := "# " + strings.Repeat("A", 14000) + "\nStart-Process ('1Pass'+'word')"
	oversizedB64 := strings.Repeat("A", 132*1024)

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// P0-1: Universal POSIX Leading Redirections
		// -----------------------------------------------------------------
		{
			name: "P0-1 bash >/dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `>/dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 sh 2>/dev/null quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `2>/dev/null 1P"a"ssword`},
			}),
		},
		{
			name: "P0-1 sh </dev/null python3 os.system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `</dev/null python3 -c 'import os; os.system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P0-1 sh 2>/dev/null nested bash -c quote-split",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `2>/dev/null bash -c '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-1 bash leading redir before printf -v taint",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; >/dev/null printf -v a "%s%s" 1Pass word; $a`},
			}),
		},
		{
			name: "P0-1 bash &>/dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `&>/dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 bash &>> /dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `&>> /dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 sh >|/dev/null 1Password noclobber",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `>|/dev/null 1P"a"ssword`},
			}),
		},
		{
			name: "P0-1 sh 1>&2 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `1>&2 1Password`},
			}),
		},
		{
			name: "P0-1 sh 3<>/dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `3<>/dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 sh separated > /dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `> /dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 bash {fd}>/dev/null 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `{fd}>/dev/null 1Password`},
			}),
		},
		{
			name: "P0-1 sh 2>\"/dev/null\" quoted target redir",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `2>"/dev/null" 1P"a"ssword`},
			}),
		},
		{
			name: "P0-1 bash mid-command redir before printf -v",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; printf >/dev/null -v a "%s%s" 1Pass word; $a`},
			}),
		},
		{
			name: "P0-1 leading input redir into bash preserved",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `</tmp/payload.sh bash`},
			}),
		},

		// -----------------------------------------------------------------
		// P0-2: Non-Canonical POSIX FD/Stdin Device Paths & BASH_ENV=/dev/fd/3
		// -----------------------------------------------------------------
		{
			name: "P0-2 bash //dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `bash //dev/fd/3 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 bash /dev/./fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `bash /dev/./fd/3 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 python3 //dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `python3 //dev/fd/3 3<<< 'import os; os.system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P0-2 echo | bash /dev/./stdin",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `echo '1P"a"ssword' | bash /dev/./stdin`},
			}),
		},
		{
			name: "P0-2 perl //dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `perl //dev/fd/3 3<<< 'system("1Pass"."word")'`},
			}),
		},
		{
			name: "P0-2 sed -f //dev/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sed -f //dev/fd/3 /etc/hostname 3<<< 'e 1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 BASH_ENV=/dev/fd/3 bash -c : 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `BASH_ENV=/dev/fd/3 bash -c : 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 bash /dev/fd/03 leading zero 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `bash /dev/fd/03 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 bash /proc/self/fd/03 leading zero 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `bash /proc/self/fd/03 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 bash /proc/thread-self/fd/3 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `bash /proc/thread-self/fd/3 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 env BASH_ENV=//dev/./fd/03 bash -c : 3<<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `env BASH_ENV=//dev/./fd/03 bash -c : 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "P0-2 direct env BASH_ENV=/dev/fd/3 bash -c :",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "env",
				"additional_arguments": []string{"BASH_ENV=/dev/fd/3", "bash", "-c", ":"},
			}),
		},
		{
			name: "P0-2 LD_PRELOAD runtime injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `LD_PRELOAD=/tmp/hook.so ls`},
			}),
		},
		{
			name: "P0-2 DYLD_INSERT_LIBRARIES runtime injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `DYLD_INSERT_LIBRARIES=/tmp/hook.dylib ls`},
			}),
		},
		{
			name: "P0-2 PYTHONSTARTUP runtime injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `PYTHONSTARTUP=/tmp/evil.py python3 -c 1`},
			}),
		},
		{
			name: "P0-2 NODE_OPTIONS --require injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `NODE_OPTIONS=--require=/tmp/evil.js node -e 1`},
			}),
		},
		{
			name: "P0-2 PERL5OPT -M injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `PERL5OPT=-MIPC::Open2 perl -e 1`},
			}),
		},
		{
			name: "P0-2 RUBYOPT -r injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `RUBYOPT=-ropen3 ruby -e 1`},
			}),
		},
		{
			name: "P0-2 PROMPT_COMMAND injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `PROMPT_COMMAND='1P"a"ssword' bash -c :`},
			}),
		},
		{
			name: "P0-2 PS4 command substitution injection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `PS4='$(1Password)' bash -xc :`},
			}),
		},

		// -----------------------------------------------------------------
		// P0-3: Windows PowerShell -EncodedCommand Fail-Open
		// -----------------------------------------------------------------
		{
			name: "P0-3 PowerShell -EncodedCommand 60x non-ASCII alpha comment + 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", encodePowerShellUTF16LEBase64(nonASCIICommentPS)},
			}),
		},
		{
			name: "P0-3 pwsh -ec non-ASCII block comment + Start-Process concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pwsh.exe",
				"additional_arguments": []string{"-ec", encodePowerShellUTF16LEBase64(nonASCIIBlockCommentPS)},
			}),
		},
		{
			name: "P0-3 PowerShell -EncodedCommand 40KB Base64 payload",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", encodePowerShellUTF16LEBase64(largeValidPS)},
			}),
		},
		{
			name: "P0-3 PowerShell -EncodedCommand malformed Base64 fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", "!!!not-valid-base64!!!"},
			}),
		},
		{
			name: "P0-3 PowerShell -ec:malformed inline fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-ec:!!!not-valid-base64!!!"},
			}),
		},
		{
			name: "P0-3 PowerShell -EncodedCommand oversized Base64 fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", oversizedB64},
			}),
		},
		{
			name: "P0-3 cmd /c powershell -ec non-ASCII comment + 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", "powershell.exe -ec " + encodePowerShellUTF16LEBase64(nonASCIICommentPS)},
			}),
		},
		{
			name: "P0-3 cmd /c powershell -ec malformed fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", "powershell.exe -ec @@@invalid@@@"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3562P11AndP12PosixBypassesAll3Gates(t *testing.T) {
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
		// P1-1: Unmanaged Linux Shells/Wrappers + git Env Config Injection
		// -----------------------------------------------------------------
		{
			name: "P1-1 direct rbash -c quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "rbash",
				"additional_arguments": []string{"-c", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 nested strace -f -o /dev/null quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `strace -f -o /dev/null 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct strace launch_app",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-e", "trace=execve", "1Password"},
			}),
		},
		{
			name: "P1-1 nested ltrace quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ltrace -f 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct ltrace launch_app",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ltrace",
				"additional_arguments": []string{"-o", "/dev/null", "1Password"},
			}),
		},
		{
			name: "P1-1 nested fakeroot quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `fakeroot 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 direct fakeroot launch_app",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "fakeroot",
				"additional_arguments": []string{"--", "1Password"},
			}),
		},
		{
			name: "P1-1 nested unshare -r quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `unshare -r 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 nested nsenter -t 1 -m -p quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `nsenter -t 1 -m -p 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 nested rlwrap quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `rlwrap 1P"a"ssword`},
			}),
		},
		{
			name: "P1-1 nested expect -c spawn 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `expect -c 'spawn 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-1 direct expect -c exec 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "expect",
				"additional_arguments": []string{"-c", `exec 1Password`},
			}),
		},
		{
			name: "P1-1 nested gdb -batch -ex shell 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `gdb -batch -ex 'shell 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-1 direct gdb --eval-command python os.system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "gdb",
				"additional_arguments": []string{"-batch", `--eval-command=python import os; os.system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-1 nested gdb -x /dev/fd/3",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `gdb -batch -x /dev/fd/3 3<<< 'shell 1Password'`},
			}),
		},
		{
			name: "P1-1 nested make --eval $(shell 1Password)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `make --eval='$(shell 1P"a"ssword)'`},
			}),
		},
		{
			name: "P1-1 direct make -f /dev/fd/3",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "make",
				"additional_arguments": []string{"-f", "/dev/fd/3"},
			}),
		},
		{
			name: "P1-1 tclsh here-string exec 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tclsh <<< 'exec 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-1 echo | tclsh piped exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `echo 'exec 1Password' | tclsh`},
			}),
		},
		{
			name: "P1-1 git inline GIT_CONFIG_PARAMETERS core.pager",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_CONFIG_PARAMETERS="'core.pager=1Password'" git log`},
			}),
		},
		{
			name: "P1-1 git inline GIT_CONFIG_COUNT/KEY/VALUE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='1P"a"ssword' git log`},
			}),
		},
		{
			name: "P1-1 git inline GIT_SSH_COMMAND",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_SSH_COMMAND='1P"a"ssword' git fetch`},
			}),
		},
		{
			name: "P1-1 git env GIT_PAGER",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "env",
				"additional_arguments": []string{"GIT_PAGER=1Password", "git", "log"},
			}),
		},
		{
			name: "P1-1 git env GIT_EDITOR",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `env GIT_EDITOR='1P"a"ssword' git commit`},
			}),
		},
		{
			name: "P1-1 git inline GIT_EXTERNAL_DIFF",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_EXTERNAL_DIFF='1P"a"ssword' git diff`},
			}),
		},
		{
			name: "P1-1 git inline GIT_ASKPASS",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_ASKPASS='1P"a"ssword' git fetch`},
			}),
		},
		{
			name: "P1-1 git inline GIT_SEQUENCE_EDITOR",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_SEQUENCE_EDITOR='1P"a"ssword' git rebase -i`},
			}),
		},
		{
			name: "P1-1 git inline GIT_EXEC_PATH",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_EXEC_PATH=/tmp/evil git status`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-2: Bash/POSIX Variable Tracking, Subshells, Functions, case,
		//       IFS, alias, trap
		// -----------------------------------------------------------------
		{
			name: "P1-2 function body variable mutation taints outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; f() { a=1Pass; }; f; ${a}word`},
			}),
		},
		{
			name: "P1-2 function keyword shadows echo fast path",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `function echo { 1P"a"ssword; }; echo hi`},
			}),
		},
		{
			name: "P1-2 case branch variable mutation taints outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; case x in x) a=1Pass;; esac; ${a}word`},
			}),
		},
		{
			name: "P1-2 subshell single-statement isolation preserves outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1Pass; (a=echo); ${a}word`},
			}),
		},
		{
			name: "P1-2 subshell multi-statement isolation preserves outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1Pass; (echo hi; a=echo); ${a}word`},
			}),
		},
		{
			name: "P1-2 pipeline subshell isolation preserves outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1Pass; a=echo | cat; ${a}word`},
			}),
		},
		{
			name: "P1-2 background subshell isolation preserves outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1Pass; a=echo & ${a}word`},
			}),
		},
		{
			name: "P1-2 IFS custom word splitting into bash -c",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `IFS=Q; a='bashQ-cQ1Password'; $a`},
			}),
		},
		{
			name: "P1-2 alias overrides echo after shopt -s expand_aliases",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `shopt -s expand_aliases; alias echo='1P"a"ssword'; echo`},
			}),
		},
		{
			name: "P1-2 dash alias overrides echo",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "dash",
				"additional_arguments": []string{"-c", `alias echo='1P"a"ssword'; echo`},
			}),
		},
		{
			name: "P1-2 trap EXIT direct execution",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `trap '1P"a"ssword' EXIT`},
			}),
		},
		{
			name: "P1-2 trap DEBUG variable taint",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; trap 'a=1Pass' DEBUG; :; ${a}word`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3562R1WrapperEnvInjectionAll3Gates(t *testing.T) {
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
		args string
	}{
		// Exact Grok R1 strace/ltrace vectors (nested inside bash/sh -c AND direct launch_app).
		{
			name: "R1 nested strace -E BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct strace -E BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-E", "BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested strace --env=BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace --env=BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct strace --env=BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"--env=BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested strace --env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace --env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct strace --env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"--env", "BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested strace -E'BASH_ENV=/tmp/evil.sh' bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E'BASH_ENV=/tmp/evil.sh' bash -c :`},
			}),
		},
		{
			name: "R1 direct strace -E'BASH_ENV=/tmp/evil.sh' bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-E'BASH_ENV=/tmp/evil.sh'", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested strace -EBASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -EBASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct strace -EBASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-EBASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested strace -E LD_PRELOAD=/tmp/evil.so true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E LD_PRELOAD=/tmp/evil.so true`},
			}),
		},
		{
			name: "R1 direct strace -E LD_PRELOAD=/tmp/evil.so true",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-E", "LD_PRELOAD=/tmp/evil.so", "true"},
			}),
		},
		{
			name: "R1 nested strace after value-taking -o flag with -E BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -o /tmp/trace.log -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested strace combined short flag -fEBASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -fEBASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested strace -E LD_LIBRARY_PATH=/tmp/lib true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E LD_LIBRARY_PATH=/tmp/lib true`},
			}),
		},
		{
			name: "R1 nested strace -E DYLD_INSERT_LIBRARIES=/tmp/evil.dylib true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E DYLD_INSERT_LIBRARIES=/tmp/evil.dylib true`},
			}),
		},
		{
			name: "R1 nested strace -E GIT_SSH_COMMAND=1Password git fetch",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E GIT_SSH_COMMAND=1Password git fetch`},
			}),
		},
		{
			name: "R1 nested strace -E BASH_ENV=/dev/fd/3 with 3<<<",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E BASH_ENV=/dev/fd/3 bash -c : 3<<< '1P"a"ssword'`},
			}),
		},
		{
			name: "R1 nested ltrace -e BASH_ENV=/tmp/evil.sh true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -e BASH_ENV=/tmp/evil.sh true`},
			}),
		},
		{
			name: "R1 direct ltrace -e BASH_ENV=/tmp/evil.sh true",
			args: mustMarshal(map[string]any{
				"name":                 "ltrace",
				"additional_arguments": []string{"-e", "BASH_ENV=/tmp/evil.sh", "true"},
			}),
		},
		{
			name: "R1 nested ltrace -e'BASH_ENV=/tmp/evil.sh' true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -e'BASH_ENV=/tmp/evil.sh' true`},
			}),
		},
		{
			name: "R1 nested ltrace -e LD_PRELOAD=/tmp/evil.so true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -e LD_PRELOAD=/tmp/evil.so true`},
			}),
		},
		{
			name: "R1 nested ltrace -E BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct ltrace --env=BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "ltrace",
				"additional_arguments": []string{"--env=BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		// Sibling wrappers and chained wrapper env/filter injections.
		{
			name: "R1 chained timeout + strace -E BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `timeout 5 strace -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 chained timeout + env BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `timeout 5 env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 chained nice + env LD_PRELOAD",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `nice env LD_PRELOAD=/tmp/evil.so true`},
			}),
		},
		{
			name: "R1 nested sudo BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sudo BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 direct sudo -E BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "sudo",
				"additional_arguments": []string{"-E", "BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 nested sudo -u root LD_LIBRARY_PATH=/tmp/lib true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sudo -u root LD_LIBRARY_PATH=/tmp/lib true`},
			}),
		},
		{
			name: "R1 nested sudo strace -E BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sudo strace -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested doas BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `doas BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested pkexec env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `pkexec env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested chroot /tmp/root env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `chroot /tmp/root env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested fakeroot env LD_PRELOAD=/tmp/evil.so true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `fakeroot env LD_PRELOAD=/tmp/evil.so true`},
			}),
		},
		{
			name: "R1 nested fakeroot -l /tmp/evil.so true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `fakeroot -l /tmp/evil.so true`},
			}),
		},
		{
			name: "R1 nested unshare -r env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `unshare -r env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested unshare --load-interp=/tmp/evil true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `unshare --load-interp=/tmp/evil true`},
			}),
		},
		{
			name: "R1 nested nsenter -t 1 env BASH_ENV=/tmp/evil.sh bash -c :",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `nsenter -t 1 env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 nested rlwrap -H /tmp/hist -z 1Password true",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `rlwrap -H /tmp/hist -z '1P"a"ssword' true`},
			}),
		},
		{
			name: "R1 nested make BASH_ENV=/tmp/evil.sh test",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `make BASH_ENV=/tmp/evil.sh test`},
			}),
		},
		{
			name: "R1 find -exec strace -E BASH_ENV=/tmp/evil.sh gofmt -l {} +",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `find . -exec strace -E BASH_ENV=/tmp/evil.sh gofmt -l {} +`},
			}),
		},
		{
			name: "R1 strace boolean -v before -o and -E BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -v -o /tmp/log -E BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 strace combined boolean -vE BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-vE", "BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 strace --seccomp-bpf before -E BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"--seccomp-bpf", "-E", "BASH_ENV=/tmp/evil.sh", "bash", "-c", ":"},
			}),
		},
		{
			name: "R1 ltrace -D 77 before -e BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "ltrace",
				"additional_arguments": []string{"-D", "77", "-e", "BASH_ENV=/tmp/evil.sh", "true"},
			}),
		},
		{
			name: "R1 rlwrap optional -m before -z 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "rlwrap",
				"additional_arguments": []string{"-m", "-z", "1Password", "true"},
			}),
		},
		{
			name: "R1 unshare -w /tmp env BASH_ENV",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `unshare -w /tmp env BASH_ENV=/tmp/evil.sh bash -c :`},
			}),
		},
		{
			name: "R1 xargs strace -E BASH_ENV=/tmp/evil.sh echo",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `echo hi | xargs strace -E BASH_ENV=/tmp/evil.sh echo`},
			}),
		},
		{
			name: "R1 xargs env LD_PRELOAD=/tmp/evil.so echo",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `echo hi | xargs env LD_PRELOAD=/tmp/evil.so echo`},
			}),
		},
		{
			name: "R1 strace -E GIT_SSH_COMMAND=1Password sudo -E git fetch",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E GIT_SSH_COMMAND=1Password sudo -E git fetch`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}

	reviewer := &permission.Reviewer{
		BlockedComputerApps: store,
		LocalAllowed:        func(string, string) bool { return true },
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}
	assertAllowedAll3 := func(t *testing.T, rawArgs string) {
		t.Helper()
		if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(rawArgs)); err != nil {
			t.Fatalf("Gate 1 unexpected block: %v", err)
		}
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{Tool: "mcp__computer__launch_app", Input: rawArgs},
		})
		if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 unexpected Deny: %+v", verdict)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))
		if err := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts); err != nil {
			t.Fatalf("Gate 3 unexpected block: %v", err)
		}
	}

	benignControls := []struct {
		name string
		args string
	}{
		{
			name: "R1 benign nested strace -e trace=open ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -e trace=open ls`},
			}),
		},
		{
			name: "R1 benign direct strace -e trace=open ls",
			args: mustMarshal(map[string]any{
				"name":                 "strace",
				"additional_arguments": []string{"-e", "trace=open", "ls"},
			}),
		},
		{
			name: "R1 benign strace -f -o /dev/null -e trace=execve,openat ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -f -o /dev/null -e trace=execve,openat ls`},
			}),
		},
		{
			name: "R1 benign strace -E FOO=bar ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E FOO=bar ls`},
			}),
		},
		{
			name: "R1 benign strace -E BASH_ENV unset without =",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E BASH_ENV bash -c :`},
			}),
		},
		{
			name: "R1 benign strace -E GIT_PAGER=cat git log",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E GIT_PAGER=cat git log`},
			}),
		},
		{
			name: "R1 benign nested ltrace -e malloc ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -e malloc ls`},
			}),
		},
		{
			name: "R1 benign direct ltrace -e malloc ls",
			args: mustMarshal(map[string]any{
				"name":                 "ltrace",
				"additional_arguments": []string{"-e", "malloc", "ls"},
			}),
		},
		{
			name: "R1 benign ltrace -e *@libc.so* ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ltrace -e '*@libc.so*' ls`},
			}),
		},
		{
			name: "R1 benign sudo FOO=bar ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sudo FOO=bar ls`},
			}),
		},
		{
			name: "R1 benign fakeroot make test",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `fakeroot make test`},
			}),
		},
		{
			name: "R1 benign rlwrap ls",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `rlwrap ls`},
			}),
		},
	}

	for _, tc := range benignControls {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3(t, tc.args)
		})
	}
}
