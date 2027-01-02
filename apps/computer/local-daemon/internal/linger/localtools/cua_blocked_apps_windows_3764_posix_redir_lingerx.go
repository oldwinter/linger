package localtools

import "strings"

const posixTokUnquotedProcSub uint8 = 1 << 7

// scanPosixProcSubSpan scans a balanced unquoted `<(...)` or `>(...)` process
// substitution starting at raw[start] in a single O(N) pass, respecting nested
// quotes, `$'...'`, backticks, backslash escapes, and nested parentheses.
func scanPosixProcSubSpan(raw string, start int) (closeIdx int, closed bool) {
	n := len(raw)
	depth := 1
	inQuote := byte(0)
	for i := start + 2; i < n; i++ {
		ch := raw[i]
		if inQuote == '\'' {
			if ch == '\'' {
				inQuote = 0
			}
			continue
		}
		if inQuote == '"' {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == '"' {
				inQuote = 0
				continue
			}
			if ch == '`' {
				_, closeBT, ok := scanPosixBacktickSpan(raw, i, true, false)
				if !ok {
					return n - 1, false
				}
				i = closeBT
			}
			continue
		}
		if ch == '\\' && i+1 < n {
			i++
			continue
		}
		if ch == '$' && i+1 < n && raw[i+1] == '\'' {
			i += 2
			for i < n {
				if raw[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if raw[i] == '\'' {
					break
				}
				i++
			}
			if i >= n {
				return n - 1, false
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == '`' {
			_, closeBT, ok := scanPosixBacktickSpan(raw, i, false, false)
			if !ok {
				return n - 1, false
			}
			i = closeBT
			continue
		}
		if ch == '(' {
			depth++
		} else if ch == ')' {
			depth--
			if depth == 0 {
				return i, true
			}
		}
	}
	return n - 1, false
}

// cutPosixHereStringTokenAnyFD matches `<<<`, `[n]<<<`, and `{var}<<<`
// here-string tokens (glued or space-separated).
func cutPosixHereStringTokenAnyFD(tok string) (attached string, matched bool) {
	if attached, ok := cutPosixHereStringToken(tok); ok {
		return attached, true
	}
	if endB, ok := isPosixBashVarFDPrefix(tok); ok && strings.HasPrefix(tok[endB:], "<<<") {
		return tok[endB+3:], true
	}
	return "", false
}

// isPosixHereDocTokenAnyFD matches `<<`, `<<-`, `[n]<<`, `[n]<<-`, `{var}<<`,
// and `{var}<<-` here-doc operator tokens.
func isPosixHereDocTokenAnyFD(tok string) bool {
	if isPosixHereDocToken(tok) {
		return true
	}
	if endB, ok := isPosixBashVarFDPrefix(tok); ok {
		rest := tok[endB:]
		return rest == "<<" || rest == "<<-"
	}
	return false
}

// consumePosixRedirArg parses and skips any unquoted Bash/POSIX redirection
// clause at argv[idx] (including `<`, `>`, `>>`, `<<<`, `<<`, `<<-`, `<>`,
// `>|`, `<&`, `>&`, `&>`, `&>>`, numeric `[n]` and named `{var}` FD prefixes,
// both glued and space-separated forms). Malformed, dynamic-FD, or dangling
// redirections return failClosed=true.
func consumePosixRedirArg(argv []string, flags []uint8, idx int) (nextIdx int, consumed bool, failClosed bool) {
	if idx >= len(argv) || isPosixRedirTokenQuoted(flags, idx) {
		return idx, false, false
	}
	tok := argv[idx]
	if tok == "" {
		return idx, false, false
	}
	pos := 0
	var hasFD bool
	if afterBrace, ok := isPosixBashVarFDPrefix(tok); ok {
		pos, hasFD = afterBrace, true
	} else if tok[0] == '{' {
		if rb := strings.IndexByte(tok[1:], '}'); rb >= 0 && 1+rb+1 < len(tok) && (tok[1+rb+1] == '<' || tok[1+rb+1] == '>') {
			return idx, true, true
		}
		return idx, false, false
	} else {
		for pos < len(tok) && tok[pos] >= '0' && tok[pos] <= '9' {
			pos++
		}
		if pos > 4 {
			if pos < len(tok) && (tok[pos] == '<' || tok[pos] == '>') {
				return idx, true, true
			}
			return idx, false, false
		}
		hasFD = pos > 0
	}
	if pos >= len(tok) {
		return idx, false, false
	}
	rem := tok[pos:]
	var opLen int
	switch {
	case !hasFD && strings.HasPrefix(rem, "&>>"):
		opLen = 3
	case !hasFD && strings.HasPrefix(rem, "&>"):
		opLen = 2
	case strings.HasPrefix(rem, "<<<"), strings.HasPrefix(rem, "<<-"):
		opLen = 3
	case strings.HasPrefix(rem, "<<"):
		opLen = 2
	case strings.HasPrefix(rem, "<("), strings.HasPrefix(rem, ">("):
		return idx, false, false
	case strings.HasPrefix(rem, ">>"), strings.HasPrefix(rem, ">|"), strings.HasPrefix(rem, ">&"), strings.HasPrefix(rem, "<>"), strings.HasPrefix(rem, "<&"):
		opLen = 2
	case rem[0] == '>' || rem[0] == '<':
		opLen = 1
	default:
		return idx, false, false
	}
	if rem[opLen:] != "" {
		return idx, true, false
	}
	if idx+1 >= len(argv) {
		return idx, true, true
	}
	nextIdx = idx + 1
	if !isPosixRedirTokenQuoted(flags, nextIdx) && (strings.HasPrefix(argv[nextIdx], "<(") || strings.HasPrefix(argv[nextIdx], ">(")) {
		if _, closed := scanPosixProcSubSpan(argv[nextIdx], 0); !closed {
			return nextIdx, true, true
		}
	}
	return nextIdx, true, false
}

// isUnsafePosixEnableArgs reports whether bash `enable` uses `-n` (disable
// builtin for PATH shadowing), `-f` (`dlopen`), or dynamic options before `--`,
// while skipping any unquoted pre-option redirections.
func isUnsafePosixEnableArgs(argv []string, flags []uint8) bool {
	for i := 1; i < len(argv); i++ {
		if nextI, ok, fail := consumePosixRedirArg(argv, flags, i); ok || fail {
			if fail {
				return true
			}
			i = nextI
			continue
		}
		tok := argv[i]
		if tok == "" {
			continue
		}
		if tok == "--" {
			return false
		}
		var f uint8
		if i < len(flags) {
			f = flags[i]
		}
		dynOK := f&posixTokSingleQuotedOnly == 0
		hasBrace := tokenHasBraceExpansionSyntax(tok) && (len(flags) == 0 || f&posixTokUnquotedBrace != 0)
		if strings.HasPrefix(tok, "-") && tok != "-" {
			for j := 1; j < len(tok); j++ {
				if tok[j] == 'n' || tok[j] == 'f' || (dynOK && (tok[j] == '$' || tok[j] == '`' || (tok[j] == '{' && hasBrace))) {
					return true
				}
			}
			continue
		}
		return (dynOK && strings.ContainsAny(tok, "$`")) || hasBrace
	}
	return false
}
