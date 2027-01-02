package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixTmuxToolBase(base string) bool {
	return base == "tmux"
}

// isPosixTmuxStdinExec reports whether tmux is invoked in control mode (`-C`,
// `-CC`, or combined short flags containing `C` such as `-uC`), which reads
// and executes tmux commands directly from standard input.
func isPosixTmuxStdinExec(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" || !strings.HasPrefix(tok, "-") || tok == "-" {
			break
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'C':
				return true
			case 'c', 'f', 'L', 'S', 'T':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	return false
}

func isPosixTmuxSendKeysNewlineToken(low string) bool {
	switch low {
	case "enter", "kpenter", "c-m", "^m", "c-j", "^j", "return":
		return true
	default:
		return false
	}
}

func isPosixTmuxControlNavKey(low string) bool {
	switch low {
	case "escape", "up", "down", "left", "right", "bspace", "dc", "ic",
		"home", "end", "ppage", "npage", "c-c", "c-d", "c-z", "c-l",
		"c-a", "c-e", "c-u", "c-k", "c-w", "c-r":
		return true
	default:
		return false
	}
}

func decodeTmuxHexKeyPayload(tokens []string) (string, bool) {
	var b strings.Builder
	b.Grow(len(tokens))
	for _, rawTok := range tokens {
		tok := strings.TrimSpace(rawTok)
		if tok == "" {
			continue
		}
		if len(tok) != 2 {
			return "", false
		}
		hi, ok1 := hexNibble(tok[0])
		lo, ok2 := hexNibble(tok[1])
		if !ok1 || !ok2 {
			return "", false
		}
		b.WriteByte(hi<<4 | lo)
	}
	return b.String(), true
}

func inspectTmuxFormatShellCommands(val string, depth int, allowTailFallback bool) []*permission.Desktop {
	if !strings.Contains(val, "#(") {
		return nil
	}
	var out []*permission.Desktop
	n := len(val)
	for i := 0; i+1 < n; i++ {
		if val[i] == '#' && val[i+1] == '(' {
			depthP := 1
			j := i + 2
			for j < n && depthP > 0 {
				if val[j] == '(' {
					depthP++
				} else if val[j] == ')' {
					depthP--
				}
				j++
			}
			end := j
			if depthP == 0 {
				end = j - 1
			}
			out = append(out, inspectPosixToolExecOption(val[i+2:end], "tmux #() format shell command", depth, allowTailFallback)...)
			i = j - 1
		}
	}
	return out
}

func analyzePosixTmuxSendKeys(subArgs []string, depth int, allowTailFallback bool) []*permission.Desktop {
	hasHex := false
	for i := 0; i < len(subArgs); i++ {
		tok := strings.TrimSpace(subArgs[i])
		if tok == "" {
			continue
		}
		if tok == "--" || !strings.HasPrefix(tok, "-") || tok == "-" {
			break
		}
		for j := 1; j < len(tok); j++ {
			if tok[j] == 'H' {
				hasHex = true
			}
			if tok[j] == 'N' || tok[j] == 't' {
				if j+1 >= len(tok) && i+1 < len(subArgs) {
					i++
				}
				break
			}
		}
	}
	rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "Nt", false, depth, allowTailFallback)
	if len(rest) == 0 {
		return extra
	}
	if hasHex {
		decoded, ok := decodeTmuxHexKeyPayload(rest)
		if !ok {
			return append(extra, windowsFailClosedBlockedAppDesktop("dynamic POSIX tmux send-keys -H hex payload"))
		}
		for _, line := range strings.FieldsFunc(decoded, func(r rune) bool { return r == '\r' || r == '\n' }) {
			extra = append(extra, inspectPosixToolExecOption(line, "tmux send-keys -H command", depth, allowTailFallback)...)
		}
		return extra
	}
	var (
		lineConcat strings.Builder
		lineToks   []string
	)
	flushLine := func() {
		concat := strings.TrimSpace(lineConcat.String())
		if concat != "" {
			extra = append(extra, inspectPosixToolExecOption(concat, "tmux send-keys payload", depth, allowTailFallback)...)
		}
		if len(lineToks) > 1 {
			joined := strings.TrimSpace(strings.Join(lineToks, " "))
			if joined != "" && joined != concat {
				extra = append(extra, inspectPosixToolExecOption(joined, "tmux send-keys payload", depth, allowTailFallback)...)
			}
		}
		lineConcat.Reset()
		lineToks = lineToks[:0]
	}
	for _, rawTok := range rest {
		trimmed := strings.TrimSpace(rawTok)
		low := asciiLowerString(trimmed)
		if isPosixTmuxSendKeysNewlineToken(low) {
			flushLine()
			continue
		}
		if low == "space" {
			lineConcat.WriteByte(' ')
			continue
		}
		if low == "tab" || low == "btab" {
			lineConcat.WriteByte(' ')
			continue
		}
		if low == "semicolon" {
			lineConcat.WriteByte(';')
			lineToks = append(lineToks, ";")
			continue
		}
		if isPosixTmuxControlNavKey(low) {
			continue
		}
		dec := decodePosixAnsiCFragments(rawTok)
		if strings.ContainsAny(dec, "\r\n") {
			for idxPart, part := range strings.FieldsFunc(dec, func(r rune) bool { return r == '\r' || r == '\n' }) {
				if idxPart > 0 {
					flushLine()
				}
				lineConcat.WriteString(part)
				if p := strings.TrimSpace(part); p != "" {
					lineToks = append(lineToks, p)
				}
			}
			if strings.HasSuffix(dec, "\n") || strings.HasSuffix(dec, "\r") {
				flushLine()
			}
			continue
		}
		lineConcat.WriteString(dec)
		if p := strings.TrimSpace(dec); p != "" {
			lineToks = append(lineToks, p)
		}
	}
	flushLine()
	return extra
}

func analyzePosixTmuxControlScript(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return nil
	}
	var out []*permission.Desktop
	for _, line := range strings.Split(script, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		for _, seg := range splitPosixShellSegments(trimmed) {
			out = append(out, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
		}
	}
	return out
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
	case sub == "newp" || isUnambiguousOptionPrefix(sub, "new-pane", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "ceFlpt", true, depth, allowTailFallback)
		return append(extra, inspectPosixTmuxCommandTail(rest, "tmux new-pane command", depth, allowTailFallback)...)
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
	case sub == "send" || isUnambiguousOptionPrefix(sub, "send-keys", 6):
		return analyzePosixTmuxSendKeys(subArgs, depth, allowTailFallback)
	case sub == "set" || isUnambiguousOptionPrefix(sub, "set-option", 5) ||
		sub == "setw" || isUnambiguousOptionPrefix(sub, "set-window-option", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			optLow := asciiLowerString(strings.TrimSpace(rest[0]))
			optVal := strings.Join(rest[1:], " ")
			if optLow == "default-command" || optLow == "default-shell" || optLow == "lock-command" {
				extra = append(extra, inspectPosixToolExecOption(optVal, "tmux "+optLow+" option", depth, allowTailFallback)...)
			} else if optLow == "command-alias" || strings.HasPrefix(optLow, "command-alias[") {
				if _, aliasCmd, hasEq := strings.Cut(optVal, "="); hasEq {
					for _, seg := range splitPosixShellSegments(aliasCmd) {
						extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
					}
				}
			}
			extra = append(extra, inspectTmuxFormatShellCommands(optVal, depth, allowTailFallback)...)
		}
		return extra
	case isUnambiguousOptionPrefix(sub, "set-hook", 5):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			segs := splitPosixShellSegments(strings.Join(rest[1:], " "))
			for _, seg := range segs {
				extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
			}
		}
		return extra
	case sub == "setenv" || isUnambiguousOptionPrefix(sub, "set-environment", 5):
		unsetMode := false
		for i := 0; i < len(subArgs); i++ {
			tok := strings.TrimSpace(subArgs[i])
			if tok == "" {
				continue
			}
			if tok == "--" || !strings.HasPrefix(tok, "-") || tok == "-" {
				break
			}
			for j := 1; j < len(tok); j++ {
				if tok[j] == 'u' || tok[j] == 'r' {
					unsetMode = true
				}
				if tok[j] == 't' {
					if j+1 >= len(tok) && i+1 < len(subArgs) {
						i++
					}
					break
				}
			}
		}
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "t", false, depth, allowTailFallback)
		if !unsetMode && len(rest) >= 2 {
			envName := strings.TrimSpace(rest[0])
			envVal := strings.Join(rest[1:], " ")
			envCands, _ := inspectPosixRuntimeEnvBindings([]posixEnvBinding{{name: envName, val: envVal}}, "", depth, allowTailFallback)
			extra = append(extra, envCands...)
			if (envName == "PATH" || envName == "SHELL") && strings.TrimSpace(envVal) != "" {
				extra = append(extra, windowsFailClosedBlockedAppDesktop("POSIX tmux set-environment "+envName+" override"))
			}
		}
		return extra
	case sub == "bind" || isUnambiguousOptionPrefix(sub, "bind-key", 2):
		rest, _, _, extra := parseTmuxSubcommandFlags(subArgs, "TN", false, depth, allowTailFallback)
		if len(rest) >= 2 {
			if len(rest) == 2 && strings.ContainsAny(rest[1], " \t;") {
				for _, seg := range splitPosixShellSegments(rest[1]) {
					extra = append(extra, analyzePosixTmuxSubcommand(seg.argv, depth+1, allowTailFallback)...)
				}
			} else {
				extra = append(extra, analyzePosixTmuxSubcommand(rest[1:], depth+1, allowTailFallback)...)
			}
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
