package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixExecTool3603(exe string) bool {
	base := normalizeWindowsLauncherBase(exe)
	return base == "rsync" || base == "zip" || isPosixVimToolBase(base) || isPosixTmuxToolBase(base)
}

func analyzePosixExecToolWithFallback(exe string, args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if isPosixGitCommand(exe) {
		return analyzePosixGitArgsWithFallback(args, depth, allowTailFallback)
	}
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	base := normalizeWindowsLauncherBase(exe)
	if isPosixTmuxToolBase(base) {
		return analyzePosixTmuxArgs(args, depth, allowTailFallback), true
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	switch {
	case base == "rsync":
		return analyzePosixRsyncArgs(args, depth, allowTailFallback), true
	case base == "zip":
		return analyzePosixZipArgs(args, depth, allowTailFallback), true
	case isPosixVimToolBase(base):
		return analyzePosixVimArgs(base, args, depth, allowTailFallback), true
	default:
		return nil, false
	}
}

func inspectPosixToolExecOption(val, label string, depth int, allowTailFallback bool) []*permission.Desktop {
	cmd := strings.TrimSpace(unwrapMatchingQuotes(strings.TrimSpace(val)))
	if cmd == "" {
		return nil
	}
	if hasPosixDollarRef(cmd) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic " + label)}
	}
	return analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)
}

// analyzePosixGitSubcommandArgs inspects post-subcommand git options that
// execute commands (`--upload-pack`, `--receive-pack`, `--extcmd`,
// `archive`/`rebase`/`push`/`send-pack` `--exec`, `rebase -x`, `difftool -x`,
// `submodule foreach <cmd>`, and `clone -c`/`--config`).
func analyzePosixGitSubcommandArgs(subCmd string, subArgs []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	if subCmd == "submodule" {
		for i := 0; i < len(subArgs); i++ {
			t := strings.TrimSpace(subArgs[i])
			if t == "foreach" {
				j := i + 1
				for j < len(subArgs) {
					ft := strings.TrimSpace(subArgs[j])
					if ft == "--" {
						j++
						break
					}
					if !strings.HasPrefix(ft, "-") || ft == "-" {
						break
					}
					j++
				}
				if j < len(subArgs) {
					out = append(out, inspectPosixToolExecOption(strings.Join(subArgs[j:], " "), "git submodule foreach command", depth, allowTailFallback)...)
				}
				break
			}
		}
	}
	supportsExecFlag := subCmd == "archive" || subCmd == "rebase" || subCmd == "push" || subCmd == "send-pack" || subCmd == "ls-remote" || subCmd == "clone" || subCmd == "fetch" || subCmd == "pull"
	supportsShortX := subCmd == "rebase" || subCmd == "difftool"
	for i := 0; i < len(subArgs); i++ {
		tok := strings.TrimSpace(subArgs[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			continue
		}
		switch {
		case tok == "--upload-pack" || tok == "--receive-pack" || tok == "--extcmd":
			if i+1 < len(subArgs) {
				i++
				out = append(out, inspectPosixToolExecOption(subArgs[i], "git "+tok+" command", depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "--upload-pack="):
			out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--upload-pack="), "git --upload-pack command", depth, allowTailFallback)...)
		case strings.HasPrefix(tok, "--receive-pack="):
			out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--receive-pack="), "git --receive-pack command", depth, allowTailFallback)...)
		case strings.HasPrefix(tok, "--extcmd="):
			out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--extcmd="), "git --extcmd command", depth, allowTailFallback)...)
		case supportsExecFlag && tok == "--exec":
			if i+1 < len(subArgs) {
				i++
				out = append(out, inspectPosixToolExecOption(subArgs[i], "git --exec command", depth, allowTailFallback)...)
			}
		case supportsExecFlag && strings.HasPrefix(tok, "--exec="):
			out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--exec="), "git --exec command", depth, allowTailFallback)...)
		case subCmd == "clone" && (tok == "-c" || tok == "--config"):
			if i+1 < len(subArgs) {
				i++
				out = append(out, inspectGitConfigAssignment(subArgs[i], depth, allowTailFallback)...)
			}
		case subCmd == "clone" && strings.HasPrefix(tok, "--config="):
			out = append(out, inspectGitConfigAssignment(strings.TrimPrefix(tok, "--config="), depth, allowTailFallback)...)
		case subCmd == "clone" && strings.HasPrefix(tok, "-c") && len(tok) > 2:
			out = append(out, inspectGitConfigAssignment(tok[2:], depth, allowTailFallback)...)
		case supportsShortX && !strings.HasPrefix(tok, "--"):
			for j := 1; j < len(tok); j++ {
				if tok[j] == 'x' {
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(subArgs) {
						i++
						val = subArgs[i]
					}
					out = append(out, inspectPosixToolExecOption(val, "git -x command", depth, allowTailFallback)...)
					break
				}
			}
		}
	}
	return out
}

func analyzePosixRsyncArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			continue
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--rsh" || tok == "--rsync-path":
				if i+1 < len(args) {
					i++
					out = append(out, inspectPosixToolExecOption(args[i], "rsync "+tok+" command", depth, allowTailFallback)...)
				}
			case strings.HasPrefix(tok, "--rsh="):
				out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--rsh="), "rsync --rsh command", depth, allowTailFallback)...)
			case strings.HasPrefix(tok, "--rsync-path="):
				out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--rsync-path="), "rsync --rsync-path command", depth, allowTailFallback)...)
			}
			continue
		}
		for j := 1; j < len(tok); j++ {
			if tok[j] == 'e' {
				var val string
				if j+1 < len(tok) {
					val = tok[j+1:]
				} else if i+1 < len(args) {
					i++
					val = args[i]
				}
				out = append(out, inspectPosixToolExecOption(val, "rsync -e command", depth, allowTailFallback)...)
				break
			}
		}
	}
	return out
}

func analyzePosixZipArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		switch {
		case tok == "-TT" || tok == "--unzip-command":
			if i+1 < len(args) {
				i++
				out = append(out, inspectPosixToolExecOption(args[i], "zip "+tok+" command", depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "-TT") && len(tok) > 3:
			out = append(out, inspectPosixToolExecOption(tok[3:], "zip -TT command", depth, allowTailFallback)...)
		case strings.HasPrefix(tok, "--unzip-command="):
			out = append(out, inspectPosixToolExecOption(strings.TrimPrefix(tok, "--unzip-command="), "zip --unzip-command", depth, allowTailFallback)...)
		}
	}
	return out
}

func hasPosixFindExecToolPlaceholder(head string, args []string) bool {
	base := normalizeWindowsLauncherBase(head)
	if isPosixVimToolBase(base) || isPosixTmuxToolBase(base) {
		return hasPosixFindExecTool3618Placeholder(base, args)
	}
	for i := 0; i < len(args); i++ {
		t := strings.TrimSpace(args[i])
		if t == "--" {
			break
		}
		switch base {
		case "git":
			if (t == "-c" || t == "--config-env" || t == "--upload-pack" || t == "--receive-pack" ||
				t == "--exec" || t == "--extcmd" || t == "-x" || t == "--config") &&
				i+1 < len(args) && strings.Contains(args[i+1], "{}") {
				return true
			}
			if (strings.HasPrefix(t, "-c") || strings.HasPrefix(t, "--config-env=") ||
				strings.HasPrefix(t, "--upload-pack=") || strings.HasPrefix(t, "--receive-pack=") ||
				strings.HasPrefix(t, "--exec=") || strings.HasPrefix(t, "--extcmd=") ||
				strings.HasPrefix(t, "--config=") || strings.HasPrefix(t, "-x")) &&
				strings.Contains(t, "{}") {
				return true
			}
			if t == "foreach" {
				for j := i + 1; j < len(args); j++ {
					if strings.Contains(args[j], "{}") {
						return true
					}
				}
			}
		case "rsync":
			if (t == "-e" || t == "--rsh" || t == "--rsync-path") && i+1 < len(args) && strings.Contains(args[i+1], "{}") {
				return true
			}
			if (strings.HasPrefix(t, "-e") || strings.HasPrefix(t, "--rsh=") || strings.HasPrefix(t, "--rsync-path=")) && strings.Contains(t, "{}") {
				return true
			}
		case "zip":
			if (t == "-TT" || t == "--unzip-command") && i+1 < len(args) && strings.Contains(args[i+1], "{}") {
				return true
			}
			if (strings.HasPrefix(t, "-TT") || strings.HasPrefix(t, "--unzip-command=")) && strings.Contains(t, "{}") {
				return true
			}
		}
	}
	return false
}

// analyzePosixSqlite3Script inspects sqlite3 dot-commands (`.shell`, `.system`,
// `.output |...`, `.once |...`, `.import |...`, `.read |...`, `.load`).
func analyzePosixSqlite3Script(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for _, line := range strings.Split(script, "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, ".") {
			continue
		}
		fields := strings.Fields(s)
		if len(fields) == 0 {
			continue
		}
		cmd := asciiLowerString(fields[0][1:])
		rest := strings.TrimSpace(s[len(fields[0]):])
		switch {
		case isUnambiguousOptionPrefix(cmd, "shell", 2) || isUnambiguousOptionPrefix(cmd, "system", 2):
			if rest == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sqlite3 interactive shell command"))
			} else if hasPosixDollarRef(rest) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sqlite3 shell command"))
			} else {
				out = append(out, analyzePosixEmbeddedCommand(rest, depth, allowTailFallback)...)
			}
		case isUnambiguousOptionPrefix(cmd, "output", 2) || isUnambiguousOptionPrefix(cmd, "once", 2):
			unwrapped := strings.TrimSpace(unwrapMatchingQuotes(rest))
			if strings.HasPrefix(unwrapped, "|") {
				pipeCmd := strings.TrimSpace(unwrapped[1:])
				if pipeCmd == "" || hasPosixDollarRef(pipeCmd) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sqlite3 piped output command"))
				} else {
					out = append(out, analyzePosixEmbeddedCommand(pipeCmd, depth, allowTailFallback)...)
				}
			}
		case isUnambiguousOptionPrefix(cmd, "import", 2) || isUnambiguousOptionPrefix(cmd, "read", 2):
			unwrapped := strings.TrimSpace(unwrapMatchingQuotes(rest))
			if strings.HasPrefix(unwrapped, "|") {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sqlite3 piped "+cmd+" execution"))
			} else if isUnambiguousOptionPrefix(cmd, "read", 2) && isPosixFDOrStdinDevicePath(unwrapped) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sqlite3 stdin/fd .read execution"))
			}
		case isUnambiguousOptionPrefix(cmd, "load", 2):
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sqlite3 native extension .load"))
		}
	}
	return out
}

func analyzePosixSqlite3Args(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out         []*permission.Desktop
		scripts     []string
		positionals int
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			for j := i + 1; j < len(args); j++ {
				if positionals >= 1 {
					scripts = append(scripts, args[j])
				}
				positionals++
			}
			break
		}
		if positionals == 0 && strings.HasPrefix(tok, "-") && tok != "-" {
			switch tok {
			case "-cmd":
				if i+1 < len(args) {
					i++
					scripts = append(scripts, args[i])
				}
			case "-init":
				if i+1 < len(args) {
					i++
					if canonicalizePosixDevicePath(args[i]) != "/dev/null" {
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sqlite3 -init script execution"))
					}
				}
			case "-separator", "-newline", "-nullvalue", "-mmap", "-vfs", "-nonce":
				if i+1 < len(args) {
					i++
				}
			case "-lookaside", "-pagecache":
				i = min(i+2, len(args)-1)
			}
			continue
		}
		if positionals >= 1 {
			scripts = append(scripts, args[i])
		}
		positionals++
	}
	for _, s := range scripts {
		out = append(out, analyzePosixSqlite3Script(s, depth, allowTailFallback)...)
	}
	return out
}

func isPosixSqlite3StdinExec(args []string) bool {
	positionals := 0
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "-version" || tok == "--version" || tok == "-help" || tok == "--help" {
			return false
		}
		if tok == "--" {
			positionals += len(args) - (i + 1)
			break
		}
		if positionals == 0 && strings.HasPrefix(tok, "-") && tok != "-" {
			switch tok {
			case "-cmd", "-init", "-separator", "-newline", "-nullvalue", "-mmap", "-vfs", "-nonce":
				if i+1 < len(args) {
					i++
				}
			case "-lookaside", "-pagecache":
				i = min(i+2, len(args)-1)
			}
			continue
		}
		positionals++
	}
	return positionals < 2
}

// analyzePosixM4Script inspects GNU m4 scripts for `esyscmd` / `syscmd`
// (including `-P` prefixed `m4_esyscmd` / `m4_syscmd`) shell command macros.
func analyzePosixM4Script(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(script)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	for _, kw := range []string{"esyscmd", "syscmd", "m4_esyscmd", "m4_syscmd"} {
		if containsIdentWord(low, kw) {
			out := []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX m4 shell execution macro " + kw)}
			if idx := strings.Index(low, kw); idx >= 0 {
				openIdx := skipASCIIHorizSpace(trimmed, idx+len(kw))
				if openIdx < len(trimmed) && trimmed[openIdx] == '(' {
					if closeIdx := findBalancedParensSimple(trimmed, openIdx); closeIdx > openIdx {
						out = append(out, analyzePosixEmbeddedCommand(trimmed[openIdx+1:closeIdx], depth, allowTailFallback)...)
					}
				}
			}
			return out
		}
	}
	return nil
}

func analyzePosixM4Args(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			for j := i + 1; j < len(args); j++ {
				if isPosixFDOrStdinDevicePath(args[j]) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX m4 stdin script execution"))
				}
			}
			break
		}
		if tok == "-" {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX m4 stdin script execution"))
			continue
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--define":
				if i+1 < len(args) {
					i++
					out = append(out, analyzePosixM4Script(args[i], depth, allowTailFallback)...)
				}
			case strings.HasPrefix(tok, "--define="):
				out = append(out, analyzePosixM4Script(strings.TrimPrefix(tok, "--define="), depth, allowTailFallback)...)
			case tok == "--undefine" || tok == "--include" || tok == "--error-output" ||
				tok == "--trace" || tok == "--debug" || tok == "--arglength" ||
				tok == "--nesting-limit" || tok == "--reload-state" || tok == "--freeze-state":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") {
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'D':
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					out = append(out, analyzePosixM4Script(val, depth, allowTailFallback)...)
					j = len(tok)
				case 'U', 'I', 'o', 't', 'd', 'l', 'L', 'B', 'H', 'S', 'T', 'R', 'F':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
			continue
		}
		if isPosixFDOrStdinDevicePath(tok) {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX m4 stdin script execution"))
		}
	}
	return out
}

func isPosixM4StdinExec(args []string) bool {
	sawFile := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--version" || tok == "--help" {
			return false
		}
		if tok == "--" {
			for j := i + 1; j < len(args); j++ {
				if isPosixFDOrStdinDevicePath(args[j]) {
					return true
				}
				sawFile = true
			}
			break
		}
		if tok == "-" {
			return true
		}
		if strings.HasPrefix(tok, "--") {
			switch tok {
			case "--define", "--undefine", "--include", "--error-output",
				"--trace", "--debug", "--arglength", "--nesting-limit",
				"--reload-state", "--freeze-state":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") {
			for j := 1; j < len(tok); j++ {
				if strings.IndexByte("DUIotdlLBHSTRF", tok[j]) >= 0 {
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					break
				}
			}
			continue
		}
		if isPosixFDOrStdinDevicePath(tok) {
			return true
		}
		sawFile = true
	}
	return !sawFile
}

// analyzePosixEdScript inspects ed command scripts for `!cmd` shell escapes
// and `r !cmd` / `w !cmd` / `e !cmd` / `E !cmd` piped shell commands.
func analyzePosixEdScript(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for _, line := range strings.Split(script, "\n") {
		s := strings.TrimSpace(line)
		if s == "" {
			continue
		}
		if strings.HasPrefix(s, "!") {
			cmd := strings.TrimSpace(s[1:])
			if cmd == "" || hasPosixDollarRef(cmd) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX ed shell escape"))
			} else {
				out = append(out, analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)...)
			}
			continue
		}
		if bang := strings.IndexByte(s, '!'); bang > 0 {
			prefix := strings.TrimSpace(s[:bang])
			if len(prefix) > 0 {
				last := prefix[len(prefix)-1]
				if last == 'r' || last == 'w' || last == 'e' || last == 'E' {
					cmd := strings.TrimSpace(s[bang+1:])
					if cmd == "" || hasPosixDollarRef(cmd) {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX ed pipe shell command"))
					} else {
						out = append(out, analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)...)
					}
				}
			}
		}
	}
	return out
}

func analyzePosixEdArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) && strings.HasPrefix(strings.TrimSpace(args[i+1]), "!") {
				out = append(out, analyzePosixEdScript(args[i+1], depth, allowTailFallback)...)
			}
			break
		}
		if tok == "-p" || tok == "--prompt" {
			if i+1 < len(args) {
				i++
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			continue
		}
		if strings.HasPrefix(tok, "!") {
			out = append(out, analyzePosixEdScript(tok, depth, allowTailFallback)...)
		}
		break
	}
	return out
}

func isPosixEdStdinExec(args []string) bool {
	for _, a := range args {
		t := strings.TrimSpace(a)
		if t == "-V" || t == "--version" || t == "-h" || t == "--help" {
			return false
		}
	}
	return true
}
