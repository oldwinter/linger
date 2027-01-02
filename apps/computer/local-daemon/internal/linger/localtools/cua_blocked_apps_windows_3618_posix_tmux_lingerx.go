package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixTmuxToolBase(base string) bool {
	return base == "tmux"
}

func inspectPosixTmuxCommandTail(tail []string, label string, depth int, allowTailFallback bool) []*permission.Desktop {
	if len(tail) == 0 {
		return nil
	}
	if len(tail) == 1 {
		return inspectPosixToolExecOption(tail[0], label, depth, allowTailFallback)
	}
	return analyzePosixSubcommandArgv(tail, depth+1, allowTailFallback)
}

func inspectPosixTmuxConfigPath(cfg, label string) []*permission.Desktop {
	trimmed := strings.TrimSpace(unwrapMatchingQuotes(strings.TrimSpace(cfg)))
	if trimmed == "" || canonicalizePosixDevicePath(trimmed) == "/dev/null" {
		return nil
	}
	if isPosixFDOrStdinDevicePath(trimmed) || strings.Contains(trimmed, "<(") || hasPosixDollarRef(trimmed) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic " + label)}
	}
	return windowsDesktopCandidatesFromString(trimmed, true)
}

func parseTmuxSubcommandFlags(subArgs []string, argFlags string, inspectEnv bool, depth int, allowTailFallback bool) (rest []string, hasCFlag bool, hasFFlag bool, extra []*permission.Desktop) {
	var envBindings []posixEnvBinding
	i := 0
	for i < len(subArgs) {
		tok := strings.TrimSpace(subArgs[i])
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			break
		}
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			if ch == 'C' {
				hasCFlag = true
			}
			if ch == 'F' {
				hasFFlag = true
			}
			if strings.IndexByte(argFlags, ch) >= 0 {
				var val string
				if j+1 < len(tok) {
					val = tok[j+1:]
				} else if i+1 < len(subArgs) {
					i++
					val = subArgs[i]
				}
				if inspectEnv && ch == 'e' && val != "" {
					if b, ok, dyn := parsePosixEnvOptionValue(val, false); dyn {
						extra = append(extra, windowsFailClosedBlockedAppDesktop("dynamic POSIX tmux -e env option"))
					} else if ok {
						envBindings = append(envBindings, b)
					}
				}
				break
			}
		}
		i++
	}
	if len(envBindings) > 0 {
		envCands, _ := inspectPosixRuntimeEnvBindings(envBindings, "", depth, allowTailFallback)
		extra = append(extra, envCands...)
	}
	if i < len(subArgs) {
		rest = subArgs[i:]
	}
	return rest, hasCFlag, hasFFlag, extra
}

func analyzePosixTmuxSubcommand(tokens []string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth || len(tokens) == 0 {
		return nil
	}
	sub := asciiLowerString(strings.TrimSpace(tokens[0]))
	subArgs := tokens[1:]
	switch {
	case sub == "new" || isUnambiguousOptionPrefix(sub, "new-session", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "cefFnstxy", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux new-session command", depth, allowTailFallback)...)
	case sub == "neww" || isUnambiguousOptionPrefix(sub, "new-window", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "ceFnt", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux new-window command", depth, allowTailFallback)...)
	case sub == "splitw" || isUnambiguousOptionPrefix(sub, "split-window", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "ceFlpt", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux split-window command", depth, allowTailFallback)...)
	case sub == "run" || isUnambiguousOptionPrefix(sub, "run-shell", 3):
		rest, isTmuxCmd, _, extra := parseTmuxSubcommandFlags(subArgs, "cdt", false, depth, allowTailFallback)
		if isTmuxCmd && len(rest) > 0 {
			segs := splitPosixShellSegments(strings.Join(rest, " "))
			for _, seg := range segs {
				extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
			}
			return extra
		}
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux run-shell command", depth, allowTailFallback)...)
	case sub == "if" || isUnambiguousOptionPrefix(sub, "if-shell", 2):
		rest, _, isFormat, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if len(rest) >= 1 && !isFormat {
			extra = append(extra, inspectPosixToolExecOption(rest[0], "tmux if-shell condition command", depth, allowTailFallback)...)
		}
		for idx := 1; idx < len(rest); idx++ {
			segs := splitPosixShellSegments(rest[idx])
			for _, seg := range segs {
				extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
			}
		}
		return extra
	case sub == "respawnp" || isUnambiguousOptionPrefix(sub, "respawn-pane", 9):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "cet", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux respawn-pane command", depth, allowTailFallback)...)
	case sub == "respawnw" || isUnambiguousOptionPrefix(sub, "respawn-window", 9):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "cet", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux respawn-window command", depth, allowTailFallback)...)
	case sub == "pipep" || isUnambiguousOptionPrefix(sub, "pipe-pane", 4):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux pipe-pane command", depth, allowTailFallback)...)
	case sub == "popup" || isUnambiguousOptionPrefix(sub, "display-popup", 9):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "bcdehsStTwxy", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux display-popup command", depth, allowTailFallback)...)
	case sub == "source" || isUnambiguousOptionPrefix(sub, "source-file", 6):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "", false, depth, allowTailFallback)
		for _, p := range rest {
			extra = append(extra, inspectPosixTmuxConfigPath(p, "tmux source-file config")...)
		}
		return extra
	case sub == "set-option" || sub == "set" || sub == "set-window-option" || sub == "setw":
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			optLow := asciiLowerString(strings.TrimSpace(rest[0]))
			if optLow == "default-command" || optLow == "default-shell" || optLow == "lock-command" {
				extra = append(extra, inspectPosixToolExecOption(strings.Join(rest[1:], " "), "tmux "+optLow+" option", depth, allowTailFallback)...)
			}
		}
		return extra
	case sub == "set-hook":
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			segs := splitPosixShellSegments(strings.Join(rest[1:], " "))
			for _, seg := range segs {
				extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
			}
		}
		return extra
	case sub == "bind-key" || sub == "bind":
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "TN", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			extra = append(extra, analyzePosixTmuxSubcommand(rest[1:], depth+1, allowTailFallback)...)
		}
		return extra
	default:
		return nil
	}
}

func analyzePosixTmuxArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return nil
	}
	// Flatten single-string tmux invocations (preserving `;`-chained commands).
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		} else if len(segs) > 1 {
			var flat []string
			for idx, seg := range segs {
				if idx > 0 {
					flat = append(flat, ";")
				}
				flat = append(flat, seg.argv...)
			}
			args = flat
		}
	}
	var out []*permission.Desktop
	i := 0
	for i < len(args) {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			break
		}
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			switch ch {
			case 'c':
				var val string
				if j+1 < len(tok) {
					val = tok[j+1:]
				} else if i+1 < len(args) {
					i++
					val = args[i]
				}
				out = append(out, inspectPosixToolExecOption(val, "tmux -c command", depth, allowTailFallback)...)
				j = len(tok)
			case 'f':
				var val string
				if j+1 < len(tok) {
					val = tok[j+1:]
				} else if i+1 < len(args) {
					i++
					val = args[i]
				}
				out = append(out, inspectPosixTmuxConfigPath(val, "tmux -f config")...)
				j = len(tok)
			case 'L', 'S', 'T':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
		i++
	}
	if i >= len(args) {
		return out
	}
	var cur []string
	flush := func() {
		if len(cur) > 0 {
			out = append(out, analyzePosixTmuxSubcommand(cur, depth, allowTailFallback)...)
			cur = cur[:0]
		}
	}
	for ; i < len(args); i++ {
		t := strings.TrimSpace(args[i])
		if t == ";" || t == `\;` {
			flush()
			continue
		}
		cur = append(cur, args[i])
	}
	flush()
	return out
}

func hasPosixFindExecTool3618Placeholder(base string, args []string) bool {
	if isPosixVimToolBase(base) {
		isExMode := isPosixVimExModeActive(base, args)
		isNvim := base == "nvim" || strings.HasPrefix(base, "nvim.")
		for i := 0; i < len(args); i++ {
			t := strings.TrimSpace(args[i])
			if t == "--" {
				break
			}
			if strings.HasPrefix(t, "+") && strings.Contains(t, "{}") {
				return true
			}
			if (t == "--cmd" || t == "--remote-expr" || t == "--remote-send") && i+1 < len(args) && strings.Contains(args[i+1], "{}") {
				return true
			}
			if (strings.HasPrefix(t, "--cmd=") || strings.HasPrefix(t, "--remote-expr=") || strings.HasPrefix(t, "--remote-send=")) && strings.Contains(t, "{}") {
				return true
			}
			if strings.HasPrefix(t, "-") && !strings.HasPrefix(t, "--") && t != "-" {
				for j := 1; j < len(t); j++ {
					ch := t[j]
					if ch == 'c' || ch == 'S' || ch == 'u' || ch == 'U' || (ch == 's' && !isExMode) || (ch == 'l' && isNvim) {
						if j+1 < len(t) {
							if strings.Contains(t[j+1:], "{}") {
								return true
							}
						} else if i+1 < len(args) {
							i++
							if strings.Contains(args[i], "{}") {
								return true
							}
						}
						break
					}
				}
			}
		}
		return false
	}
	if isPosixTmuxToolBase(base) {
		for _, a := range args {
			if strings.Contains(a, "{}") {
				return true
			}
		}
	}
	return false
}
