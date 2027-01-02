package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixVimToolBase(base string) bool {
	switch base {
	case "vi", "vim", "nvim", "ex", "view", "rview", "rvim", "vimdiff", "gvim", "mvim", "evim", "nvi", "elvis":
		return true
	default:
		return strings.HasPrefix(base, "vim.") || strings.HasPrefix(base, "nvim.")
	}
}

func isPosixVimNoRCValue(val string) bool {
	v := strings.TrimSpace(unwrapMatchingQuotes(strings.TrimSpace(val)))
	if v == "" {
		return false
	}
	if strings.EqualFold(v, "NONE") || strings.EqualFold(v, "NORC") || strings.EqualFold(v, "DEFAULTS") {
		return true
	}
	return canonicalizePosixDevicePath(v) == "/dev/null"
}

func isPosixVimExModeActive(base string, args []string) bool {
	if base == "ex" {
		return true
	}
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" || strings.HasPrefix(tok, "--") {
			continue
		}
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			if ch == 'e' || ch == 'E' {
				return true
			}
			if ch == 'c' || ch == 'S' || ch == 'u' || ch == 'U' || ch == 'T' || ch == 't' || ch == 'q' || ch == 'w' || ch == 'W' || ch == 'i' {
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				break
			}
		}
	}
	return false
}

func isPosixVimStdinExec(base string, args []string) bool {
	isExMode := isPosixVimExModeActive(base, args)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--version" || tok == "--help" || tok == "-h" {
			return false
		}
		if tok == "--" {
			break
		}
		if strings.HasPrefix(tok, "-") && tok != "-" && !strings.HasPrefix(tok, "--") {
			for j := 1; j < len(tok); j++ {
				ch := tok[j]
				switch ch {
				case 'S', 'u', 'U':
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					if isPosixFDOrStdinDevicePath(val) {
						return true
					}
					j = len(tok)
				case 's':
					if !isExMode {
						var val string
						if j+1 < len(tok) {
							val = tok[j+1:]
						} else if i+1 < len(args) {
							i++
							val = args[i]
						}
						if isPosixFDOrStdinDevicePath(val) {
							return true
						}
						j = len(tok)
					}
				case 'c', 'T', 't', 'q', 'w', 'W', 'i':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
		}
	}
	return isExMode
}

func stripVimExLeadingRange(s string) string {
	i := 0
	n := len(s)
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == ':') {
			i++
		}
		if i >= n {
			break
		}
		ch := s[i]
		switch {
		case ch == '%' || ch == '.' || ch == '$' || ch == ',' || ch == ';':
			i++
		case ch >= '0' && ch <= '9':
			for i < n && s[i] >= '0' && s[i] <= '9' {
				i++
			}
		case ch == '\'' && i+1 < n:
			i += 2
		case (ch == '+' || ch == '-') && (i+1 == n || (s[i+1] >= '0' && s[i+1] <= '9') || s[i+1] == ',' || s[i+1] == ';' || s[i+1] == '!'):
			i++
		case ch == '/' || ch == '?':
			delim := ch
			j := i + 1
			closed := false
			for j < n {
				if s[j] == '\\' && j+1 < n {
					j += 2
					continue
				}
				if s[j] == delim {
					j++
					closed = true
					break
				}
				j++
			}
			if !closed {
				return s[i:]
			}
			i = j
		default:
			return s[i:]
		}
	}
	return ""
}

func isVimExModifierWord(w string) bool {
	w = strings.TrimSuffix(w, "!")
	switch {
	case isUnambiguousOptionPrefix(w, "silent", 3),
		isUnambiguousOptionPrefix(w, "unsilent", 3),
		isUnambiguousOptionPrefix(w, "noautocmd", 3),
		isUnambiguousOptionPrefix(w, "keepalt", 5),
		isUnambiguousOptionPrefix(w, "keepjumps", 5),
		isUnambiguousOptionPrefix(w, "keepmarks", 5),
		isUnambiguousOptionPrefix(w, "keeppatterns", 5),
		isUnambiguousOptionPrefix(w, "lockmarks", 5),
		isUnambiguousOptionPrefix(w, "verbose", 4),
		isUnambiguousOptionPrefix(w, "sandbox", 3),
		isUnambiguousOptionPrefix(w, "horizontal", 3),
		isUnambiguousOptionPrefix(w, "vertical", 4),
		isUnambiguousOptionPrefix(w, "topleft", 2),
		isUnambiguousOptionPrefix(w, "botright", 2),
		isUnambiguousOptionPrefix(w, "aboveleft", 3),
		isUnambiguousOptionPrefix(w, "belowright", 3),
		isUnambiguousOptionPrefix(w, "leftabove", 5),
		isUnambiguousOptionPrefix(w, "rightbelow", 6),
		isUnambiguousOptionPrefix(w, "hide", 3),
		isUnambiguousOptionPrefix(w, "confirm", 3),
		isUnambiguousOptionPrefix(w, "browse", 3),
		isUnambiguousOptionPrefix(w, "bufdo", 4),
		isUnambiguousOptionPrefix(w, "windo", 4),
		isUnambiguousOptionPrefix(w, "tabdo", 4),
		isUnambiguousOptionPrefix(w, "argdo", 4),
		w == "cdo", w == "ldo",
		isUnambiguousOptionPrefix(w, "cfdo", 3),
		isUnambiguousOptionPrefix(w, "lfdo", 3),
		isUnambiguousOptionPrefix(w, "vim9cmd", 4),
		isUnambiguousOptionPrefix(w, "legacy", 3),
		isUnambiguousOptionPrefix(w, "debug", 3),
		w == "tab":
		return true
	default:
		return false
	}
}

func skipPosixVimWhitespaceTokens(s string, start int, count int) (int, bool) {
	n := len(s)
	pos := start
	for t := 0; t < count; t++ {
		for pos < n && (s[pos] == ' ' || s[pos] == '\t') {
			pos++
		}
		if pos >= n {
			return n, false
		}
		for pos < n && s[pos] != ' ' && s[pos] != '\t' {
			pos++
		}
	}
	for pos < n && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	for pos+2 < n && s[pos] == '+' && s[pos+1] == '+' {
		for pos < n && s[pos] != ' ' && s[pos] != '\t' {
			pos++
		}
		for pos < n && (s[pos] == ' ' || s[pos] == '\t') {
			pos++
		}
	}
	return pos, pos < n
}

func inspectVimExecExprCalls(expr string, depth int, allowTailFallback bool) []*permission.Desktop {
	if !strings.ContainsRune(expr, '(') {
		return nil
	}
	low := asciiLowerString(expr)
	for _, dynFn := range []string{
		"call", "function", "funcref", "feedkeys", "timer_start", "ch_open", "mzeval",
		"libcall", "libcallnr", "pyeval", "py3eval", "pyxeval",
		"luaeval", "perleval", "rubyeval", "execute", "eval", "chansend",
		"nvim_exec", "nvim_exec2", "nvim_command", "nvim_eval",
		"nvim_call_function", "nvim_feedkeys", "nvim_input",
	} {
		if containsCallIdent(low, dynFn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim dynamic execution call " + dynFn)}
		}
	}
	parenMatches := computeSimpleParenMatches(expr)
	var (
		out      []*permission.Desktop
		seenCmds map[string]struct{}
	)
	for _, fn := range []string{
		"system", "systemlist", "job_start", "jobstart", "term_start", "termopen",
	} {
		if !strings.Contains(low, fn) {
			continue
		}
		pos := 0
		for pos < len(low) {
			idx := strings.Index(low[pos:], fn)
			if idx < 0 {
				break
			}
			start := pos + idx
			end := start + len(fn)
			pos = end
			if (start > 0 && isASCIIIdentChar(low[start-1])) || (end < len(low) && isASCIIIdentChar(low[end])) {
				continue
			}
			openIdx := skipASCIIHorizSpace(expr, end)
			if openIdx >= len(expr) || expr[openIdx] != '(' {
				continue
			}
			closeIdx := -1
			if openIdx < len(parenMatches) {
				closeIdx = parenMatches[openIdx]
			}
			if closeIdx <= openIdx {
				return append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX vim "+fn+"() call"))
			}
			inner := strings.TrimSpace(expr[openIdx+1 : closeIdx])
			parts := splitTopLevelCommasSimple(inner)
			if len(parts) == 0 {
				return append(out, windowsFailClosedBlockedAppDesktop("empty POSIX vim "+fn+"() call"))
			}
			arg0 := strings.TrimSpace(parts[0])
			if strings.HasPrefix(arg0, "[") && strings.HasSuffix(arg0, "]") {
				elemRaw := splitTopLevelCommasSimple(arg0[1 : len(arg0)-1])
				var subArgv []string
				allStatic := len(elemRaw) > 0
				for _, er := range elemRaw {
					if folded, ok := foldSimpleQuotedConcat(er, false); ok {
						subArgv = append(subArgv, folded)
					} else {
						allStatic = false
						break
					}
				}
				if allStatic {
					out = append(out, analyzePosixSubcommandArgv(subArgv, depth+1, allowTailFallback)...)
				} else {
					return append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX vim "+fn+"() list command"))
				}
				continue
			}
			if folded, ok := foldSimpleQuotedConcat(arg0, false); ok {
				if hasPosixDollarRef(folded) {
					return append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX vim "+fn+"() shell command"))
				}
				if seenCmds == nil {
					seenCmds = make(map[string]struct{}, 4)
				}
				if _, dup := seenCmds[folded]; !dup {
					seenCmds[folded] = struct{}{}
					out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
				}
			} else {
				return append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX vim "+fn+"() command"))
			}
		}
	}
	return out
}

func isVimDangerousOptionSet(restLow string) bool {
	n := len(restLow)
	for _, opt := range []string{
		"shell", "sh", "shellcmdflag", "shcf", "makeprg", "mp",
		"grepprg", "gp", "keywordprg", "kp", "equalprg", "ep",
		"formatprg", "fp", "diffexpr", "dex", "shellpipe", "shellredir",
	} {
		oLen := len(opt)
		for pos := 0; pos+oLen < n; {
			idx := strings.Index(restLow[pos:], opt)
			if idx < 0 {
				break
			}
			start := pos + idx
			end := start + oLen
			pos = end
			if start > 0 && isASCIIIdentChar(restLow[start-1]) {
				continue
			}
			after := skipASCIIHorizSpace(restLow, end)
			if after < n && (restLow[after] == '=' || restLow[after] == ':' ||
				((restLow[after] == '+' || restLow[after] == '^' || restLow[after] == '-') && after+1 < n && restLow[after+1] == '=')) {
				return true
			}
		}
	}
	return false
}

func isBenignVimPlusArg(plusArg string) bool {
	if plusArg == "" || plusArg == "$" {
		return true
	}
	if strings.ContainsAny(plusArg, "\r\n") {
		return false
	}
	if plusArg[0] == '/' || plusArg[0] == '?' {
		delim := plusArg[0]
		for i := 1; i < len(plusArg); i++ {
			if plusArg[i] == '\\' && i+1 < len(plusArg) {
				i++
				continue
			}
			if plusArg[i] == delim {
				return i == len(plusArg)-1
			}
		}
		return !strings.ContainsAny(plusArg[1:], "|!;")
	}
	for i := 0; i < len(plusArg); i++ {
		if plusArg[i] < '0' || plusArg[i] > '9' {
			return false
		}
	}
	return true
}

func unwrapVimSingleQuotes(s string) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) >= 2 && trimmed[0] == '\'' && trimmed[len(trimmed)-1] == '\'' {
		return trimmed[1 : len(trimmed)-1]
	}
	return trimmed
}

func analyzePosixVimArgs(base string, args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out    []*permission.Desktop
		exCmds []string
	)
	isExMode := isPosixVimExModeActive(base, args)
	isNvim := base == "nvim" || strings.HasPrefix(base, "nvim.")

	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if strings.HasPrefix(tok, "+") {
			cmd := unwrapVimSingleQuotes(decodePosixAnsiCFragments(tok[1:]))
			if !isBenignVimPlusArg(cmd) {
				exCmds = append(exCmds, cmd)
			}
			continue
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--cmd":
				if i+1 < len(args) {
					i++
					exCmds = append(exCmds, unwrapVimSingleQuotes(decodePosixAnsiCFragments(args[i])))
				}
			case strings.HasPrefix(tok, "--cmd="):
				exCmds = append(exCmds, unwrapVimSingleQuotes(decodePosixAnsiCFragments(strings.TrimPrefix(tok, "--cmd="))))
			case tok == "--remote-expr" || tok == "--remote-send" ||
				strings.HasPrefix(tok, "--remote-expr=") || strings.HasPrefix(tok, "--remote-send="):
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim remote command execution"))
				if (tok == "--remote-expr" || tok == "--remote-send") && i+1 < len(args) {
					i++
				}
			case tok == "--startuptime" || tok == "--servername" || tok == "--listen":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c':
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					exCmds = append(exCmds, unwrapVimSingleQuotes(decodePosixAnsiCFragments(val)))
					j = len(tok)
				case 'S':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim -S script execution"))
					j = len(tok)
				case 'u', 'U':
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					if !isPosixVimNoRCValue(val) {
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim -u custom rc script execution"))
					}
					j = len(tok)
				case 's':
					if !isExMode {
						if j+1 >= len(tok) && i+1 < len(args) {
							i++
						}
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim -s scriptin execution"))
						j = len(tok)
					}
				case 'l':
					if isNvim {
						if j+1 >= len(tok) && i+1 < len(args) {
							i++
						}
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX nvim -l lua script execution"))
						j = len(tok)
					}
				case 'T', 't', 'q', 'w', 'W', 'i':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
			continue
		}
	}
	for _, cmd := range exCmds {
		out = append(out, analyzePosixVimExScript(cmd, depth, allowTailFallback)...)
	}
	return out
}
