package localtools

import (
	"encoding/json"
	"strings"
	"testing"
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
