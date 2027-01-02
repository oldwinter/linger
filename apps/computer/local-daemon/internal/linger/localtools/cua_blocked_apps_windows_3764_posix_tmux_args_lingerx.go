package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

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
