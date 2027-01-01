package localtools

import (
	"encoding/json"
	"testing"
)

func TestWindowsBlockedAppsIssue3603All2P0BypassesAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	// Odd-byte UTF-16LE `Start-Process 1Password #` + trailing ASCII space (0x20):
	// valid UTF-8, odd length, decoded by Windows PowerShell Encoding.Unicode.
	const oddUTF16LEB64 = "UwB0AGEAcgB0AC0AUAByAG8AYwBlAHMAcwAgADEAUABhAHMAcwB3AG8AcgBkACAAIwAg"

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// P0-NEW-1: PowerShell -EncodedCommand odd-byte UTF-16LE fallback
		// -----------------------------------------------------------------
		{
			name: "P0-NEW-1 direct powershell -EncodedCommand odd UTF-16LE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", oddUTF16LEB64},
			}),
		},
		{
			name: "P0-NEW-1 cmd /c powershell -ec odd UTF-16LE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", "powershell.exe -ec " + oddUTF16LEB64},
			}),
		},
		{
			name: "P0-NEW-1 unicode en-dash EncodedCommand odd UTF-16LE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2013EncodedCommand", oddUTF16LEB64},
			}),
		},
		{
			name: "P0-NEW-1 inline colon -EncodedCommand: odd UTF-16LE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand:" + oddUTF16LEB64},
			}),
		},
		{
			name: "P0-NEW-1 pwsh -e odd UTF-16LE",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pwsh.exe",
				"additional_arguments": []string{"-e", oddUTF16LEB64},
			}),
		},

		// -----------------------------------------------------------------
		// P0-NEW-2: subshellStack misclassifying array assign & case (pat)
		// -----------------------------------------------------------------
		{
			name: "P0-NEW-2 bash array assignment a=(1Pass) must taint outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; a=(1Pass); ${a}word`},
			}),
		},
		{
			name: "P0-NEW-2 bash spaced array assignment a=( 1Pass word ) must taint outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; a=( 1Pass word ); ${a}word`},
			}),
		},
		{
			name: "P0-NEW-2 bash declare -a array assignment must taint outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; declare -a a=(1Pass); ${a}word`},
			}),
		},
		{
			name: "P0-NEW-2 bash case (x) pattern paren must not restore stale outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; case x in (x) a=1Pass;; esac; ${a}word`},
			}),
		},
		{
			name: "P0-NEW-2 bash case ( x ) spaced pattern paren must not restore stale outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; case x in ( x ) a=1Pass;; esac; ${a}word`},
			}),
		},
		{
			name: "P0-NEW-2 bash multiline case (x) branch must not restore stale outer var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo\ncase x in\n(x) a=1Pass;;\nesac\n${a}word"},
			}),
		},
		{
			name: "P0-NEW-2 bash arithmetic ((a=1)) mutates current shell var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; ((a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-NEW-2 bash let a=1 mutates current shell var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; let a=1; ${a}Password`},
			}),
		},
		{
			name: "P0-NEW-2 genuine subshell still preserves outer blocked var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1Pass; (a=echo; echo ok); ${a}word`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3603All11PosixP1BypassesAll3Gates(t *testing.T) {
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
		// P1-POSIX-1: Bash built-in var mutations (BASH_REMATCH / getopts)
		{
			name: "P1-POSIX-1 bash [[ =~ ]] taints BASH_REMATCH",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `BASH_REMATCH=echo; [[ 1P"a"ss =~ (.*) ]]; ${BASH_REMATCH}word`},
			}),
		},
		{
			name: "P1-POSIX-1 bash getopts taints OPTARG",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `OPTARG=echo; b=word; getopts "x:" opt -x 1P"a"ss; $OPTARG$b`},
			}),
		},
		{
			name: "P1-POSIX-1 bash getopts taints target option var",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `opt=echo; getopts "x:" opt -x val; $opt`},
			}),
		},

		// P1-POSIX-2: Bash extglob command paths
		{
			name: "P1-POSIX-2 bash -O extglob $BIN/+(1Pass)word",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-O", "extglob", "-c", `$BIN/+(1Pass)word`},
			}),
		},
		{
			name: "P1-POSIX-2 bash -O extglob literal /usr/bin/+(1Pass)word",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-O", "extglob", "-c", `/usr/bin/+(1Pass)word`},
			}),
		},
		{
			name: "P1-POSIX-2 bash -O extglob literal /usr/bin/@(1Pass)word",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-O", "extglob", "-c", `/usr/bin/@(1Pass)word`},
			}),
		},
		{
			name: "P1-POSIX-2 bash -O extglob literal /usr/bin/!(other)word",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-O", "extglob", "-c", `/usr/bin/!(other)word`},
			}),
		},

		// P1-POSIX-3: env BASH_FUNC_*%%= exported bash function
		{
			name: "P1-POSIX-3 direct env BASH_FUNC_ls%%= bash -c ls",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "env",
				"additional_arguments": []string{`BASH_FUNC_ls%%=() { 1P"a"ssword; }`, "bash", "-c", "ls"},
			}),
		},
		{
			name: "P1-POSIX-3 nested bash -c env BASH_FUNC_ls%%= bash -c ls",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `env 'BASH_FUNC_ls%%=() { 1P"a"ssword; }' bash -c ls`},
			}),
		},
		{
			name: "P1-POSIX-3 strace -E BASH_FUNC_ls%%= bash -c ls",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `strace -E 'BASH_FUNC_ls%%=() { 1P"a"ssword; }' bash -c ls`},
			}),
		},

		// P1-POSIX-4: sed y/[/x/;e literal delimiter
		{
			name: "P1-POSIX-4 sed y/[/x/;e 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{`y/[/x/;e 1P"a"ssword`, "sample.txt"},
			}),
		},
		{
			name: "P1-POSIX-4 sed y/[/x/e without semicolon",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sed 'y/[/x/e 1P"a"ssword' sample.txt`},
			}),
		},

		// P1-POSIX-5: Awk / Perl } followed by /regex/
		{
			name: "P1-POSIX-5 awk BEGIN{}/#/;BEGIN{system(...)}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "awk",
				"additional_arguments": []string{`BEGIN{}/#/;BEGIN{system("1Pass" "word")}`, "sample.txt"},
			}),
		},
		{
			name: "P1-POSIX-5 perl if(1){}/#/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "perl",
				"additional_arguments": []string{"-e", `if(1){}/#/; system("1Pass"."word")`},
			}),
		},
		{
			name: "P1-POSIX-5 perl hash subscript division followed by system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "perl",
				"additional_arguments": []string{"-e", `$h{x} / 2; system("1Pass"."word"); $z / 3`},
			}),
		},

		// P1-POSIX-6: Ruby regex /"/, char literal ?", percent literals, ERB
		{
			name: "P1-POSIX-6 ruby /\"/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `/"/; system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-6 ruby puts /\"/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `puts /"/; system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-6 ruby puts ?\"; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `puts ?"; system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-6 ruby %q(\") and %r(\"); system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `puts %q("), %r("); system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-6 ruby require erb ERB.new",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `require "erb"; ERB.new("<%" + " sys" + "tem(\"1Pass\"+\"word\") %>").result`},
			}),
		},
		{
			name: "P1-POSIX-6 ruby -rerb CLI preload",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-rerb", "-e", `puts 1`},
			}),
		},

		// P1-POSIX-7: Node.js IIFE/array destructured process, computed constructor, --import data:
		{
			name: "P1-POSIX-7 node IIFE parameter process alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", `((p)=>p["getBuiltin"+"Module"]("child_"+"process")["exec"+"Sync"]("1Pass"+"word",{stdio:"inherit"}))(process)`},
			}),
		},
		{
			name: "P1-POSIX-7 node array destructured process alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", `const [p]=[process]; p["getBuiltin"+"Module"]("child_"+"process")["exec"+"Sync"]("1Pass"+"word",{stdio:"inherit"})`},
			}),
		},
		{
			name: "P1-POSIX-7 node arrow function computed constructor bracket",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", `(()=>{})["construc"+"tor"]("return pro"+"cess")()["getBuiltin"+"Module"]("child_"+"process")["exec"+"Sync"]("1Pass"+"word",{stdio:"inherit"})`},
			}),
		},
		{
			name: "P1-POSIX-7 node dynamic key computed bracket on arrow function",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", `const k = "con"+"structor"; (()=>{})[k]("return pro"+"cess")()`},
			}),
		},
		{
			name: "P1-POSIX-7 node --import data: URL",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"--import", `data:text/javascript,import cp from "node:child_process";cp.execFileSync("1Pass"+"word",{stdio:"inherit"})`, "-e", ""},
			}),
		},
		{
			name: "P1-POSIX-7 node --import=data: URL inside sh -c",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node --import='data:text/javascript,import cp from "node:child_process";cp.execFileSync("1Pass"+"word")' -e ''`},
			}),
		},

		// P1-POSIX-8: Python stdlib executors (pydoc, code, pdb, bdb, cProfile, profile, trace, doctest, runpy, _posixsubprocess)
		{
			name: "P1-POSIX-8 python pydoc.pipepager",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import pydoc; pydoc.pipepager("x", "1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-8 python code.InteractiveInterpreter",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import code; code.InteractiveInterpreter().runsource("import o"+"s; o"+"s.sys"+"tem(\"1Pass\"+\"word\")")`},
			}),
		},
		{
			name: "P1-POSIX-8 python cProfile.run",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import cProfile; cProfile.run("import o"+"s; o"+"s.sys"+"tem(\"1Pass\"+\"word\")")`},
			}),
		},
		{
			name: "P1-POSIX-8 python profile.run",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import profile; profile.run("import o"+"s; o"+"s.sys"+"tem(\"1Pass\"+\"word\")")`},
			}),
		},
		{
			name: "P1-POSIX-8 python trace.Trace.run",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import trace; trace.Trace(count=False).run("import o"+"s; o"+"s.sys"+"tem(\"1Pass\"+\"word\")")`},
			}),
		},
		{
			name: "P1-POSIX-8 python pdb/bdb/doctest/runpy/_posixsubprocess",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import bdb; bdb.Bdb().run("1")`},
			}),
		},
		{
			name: "P1-POSIX-8 python _posixsubprocess",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import _posixsubprocess`},
			}),
		},
		{
			name: "P1-POSIX-8 python -m pydoc",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-m", "pydoc", "os"},
			}),
		},
		{
			name: "P1-POSIX-8 python -m trace",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-m", "trace", "--trace", "a.py"},
			}),
		},
		{
			name: "P1-POSIX-8 python -m runpy",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-m", "runpy", "os"},
			}),
		},
		{
			name: "P1-POSIX-8 python -m doctest",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-m", "doctest", "README.md"},
			}),
		},

		// P1-POSIX-9: Git post-subcommand execution options
		{
			name: "P1-POSIX-9 git ls-remote --upload-pack",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"ls-remote", `--upload-pack=sh -c '1P"a"ssword >&2'`, "/tmp"},
			}),
		},
		{
			name: "P1-POSIX-9 git push --receive-pack",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `git push --receive-pack="sh -c '1P\"a\"ssword'" origin main`},
			}),
		},
		{
			name: "P1-POSIX-9 git archive --exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"archive", "--remote=/tmp", "--exec", `sh -c '1P"a"ssword'`, "HEAD"},
			}),
		},
		{
			name: "P1-POSIX-9 git rebase -x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"rebase", "-x", `1P"a"ssword`, "HEAD~1"},
			}),
		},
		{
			name: "P1-POSIX-9 git submodule foreach",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"submodule", "foreach", "--recursive", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-9 git difftool -x / --extcmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"difftool", "--extcmd", `1P"a"ssword`},
			}),
		},

		// P1-POSIX-10: GDB prefixes & |, Make .RECIPEPREFIX, Tclsh dynamic command head
		{
			name: "P1-POSIX-10 gdb -batch -ex she prefix",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "gdb",
				"additional_arguments": []string{"-batch", "-ex", `she 1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-10 gdb -batch -ex pyt prefix",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "gdb",
				"additional_arguments": []string{"-batch", "-ex", `pyt import os; os.system("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-POSIX-10 gdb -batch -ex pip prefix",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "gdb",
				"additional_arguments": []string{"-batch", "-ex", `pip p 1 | 1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-10 gdb -batch -ex | pipe alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "gdb",
				"additional_arguments": []string{"-batch", "-ex", `| p 1 | 1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-10 make --eval .RECIPEPREFIX",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `make --eval=$'.RECIPEPREFIX=>\nall:\n>1P"a"ssword'`},
			}),
		},
		{
			name: "P1-POSIX-10 make CLI .RECIPEPREFIX=>",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "make",
				"additional_arguments": []string{".RECIPEPREFIX=>", "all"},
			}),
		},
		{
			name: "P1-POSIX-10 tclsh nested [[join {ex ec} {}] ...]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tclsh <<< 'puts [[join {ex ec} {}] [join {1Pass word} {}]]'`},
			}),
		},
		{
			name: "P1-POSIX-10 tclsh top-level [join {ex ec} {}]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tclsh <<< '[join {ex ec} {}] 1Password'`},
			}),
		},

		// P1-POSIX-11: sqlite3, m4, ed, rsync, zip
		{
			name: "P1-POSIX-11 sqlite3 .shell direct",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sqlite3",
				"additional_arguments": []string{":memory:", `.shell 1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-11 sqlite3 .system inside sh -c",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `sqlite3 :memory: '.system 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-POSIX-11 sqlite3 .output |cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sqlite3",
				"additional_arguments": []string{":memory:", `.output |1P"a"ssword`},
			}),
		},
		{
			name: "P1-POSIX-11 m4 here-string esyscmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `m4 <<< 'esyscmd(1P"a"ssword)'`},
			}),
		},
		{
			name: "P1-POSIX-11 m4 here-string syscmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `m4 <<< 'syscmd(1P"a"ssword)'`},
			}),
		},
		{
			name: "P1-POSIX-11 piped printf into ed -s",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `printf '!1P"a"ssword\nq\n' | ed -s`},
			}),
		},
		{
			name: "P1-POSIX-11 ed -s here-string !cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ed -s <<< '!1P"a"ssword'`},
			}),
		},
		{
			name: "P1-POSIX-11 rsync -e direct",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "rsync",
				"additional_arguments": []string{"-e", `sh -c '1P"a"ssword >&2'`, "localhost:/nonexistent", "/tmp"},
			}),
		},
		{
			name: "P1-POSIX-11 rsync --rsh inside sh -c",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `rsync --rsh="sh -c '1P\"a\"ssword >&2'" localhost:/nonexistent /tmp`},
			}),
		},
		{
			name: "P1-POSIX-11 zip -q -T -TT direct",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "zip",
				"additional_arguments": []string{"-q", "-T", "-TT", `1P"a"ssword #`, "out.zip", "sample.txt"},
			}),
		},
		{
			name: "P1-POSIX-11 zip --unzip-command inside sh -c",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `zip -q -T --unzip-command='1P"a"ssword #' out.zip sample.txt`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}
