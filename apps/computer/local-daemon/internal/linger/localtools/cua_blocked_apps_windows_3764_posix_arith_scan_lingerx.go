package localtools

import "strings"

// decodePosixAnsiCFragments decodes any POSIX ANSI-C `$'...'` literals inside s
// in a single O(N) pass, returning s unchanged with zero allocations when no
// `$'` sequence is present.
func decodePosixAnsiCFragments(s string) string {
	if !strings.Contains(s, "$'") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	for i := 0; i < n; {
		if s[i] == '$' && i+1 < n && s[i+1] == '\'' {
			if decoded, endQ, ok := decodePosixAnsiCQuoted(s, i); ok {
				b.WriteString(decoded)
				i = endQ + 1
				continue
			}
			// No closing quote exists anywhere to EOF; copy tail verbatim in O(N).
			b.WriteString(s[i:])
			break
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

// scanPosixBacktickSpan atomically scans a legacy POSIX backtick command
// substitution starting at s[openIdx] == '`'. Per POSIX §2.6.3, backslash
// escapes only `$`, “ ` “, `\` (and `"` when inDouble is true) plus line
// continuations; single and double quotes inside backticks never leak into or
// mutate outer shell quoting state.
func scanPosixBacktickSpan(s string, openIdx int, inDouble bool, unescape bool) (inner string, closeIdx int, closed bool) {
	n := len(s)
	if openIdx < 0 || openIdx >= n || s[openIdx] != '`' {
		return "", openIdx, false
	}
	var b strings.Builder
	for i := openIdx + 1; i < n; {
		ch := s[i]
		if ch == '\\' && i+1 < n {
			next := s[i+1]
			if next == '\n' {
				i += 2
				continue
			}
			if next == '\r' && i+2 < n && s[i+2] == '\n' {
				i += 3
				continue
			}
			if next == '\\' || next == '`' || next == '$' || (inDouble && next == '"') {
				if unescape {
					b.WriteByte(next)
				}
				i += 2
				continue
			}
			if unescape {
				b.WriteByte('\\')
				b.WriteByte(next)
			}
			i += 2
			continue
		}
		if ch == '`' {
			if unescape {
				return b.String(), i, true
			}
			return "", i, true
		}
		if unescape {
			b.WriteByte(ch)
		}
		i++
	}
	if unescape {
		return b.String(), n, false
	}
	return "", n, false
}

func nextPosixNonLineContByte(raw string, idx int) (byte, int, bool) {
	n := len(raw)
	for idx < n {
		if raw[idx] == '\\' && idx+1 < n {
			if raw[idx+1] == '\n' {
				idx += 2
				continue
			}
			if raw[idx+1] == '\r' && idx+2 < n && raw[idx+2] == '\n' {
				idx += 3
				continue
			}
		}
		return raw[idx], idx, true
	}
	return 0, n, false
}

func skipPosixAnsiCSingleQuoted(raw string, start int) int {
	n := len(raw)
	i := start + 2
	for i < n {
		if raw[i] == '\\' && i+1 < n {
			i += 2
			continue
		}
		if raw[i] == '\'' {
			return i
		}
		i++
	}
	return i
}

func scanPosixArithParenAndBracketMatches(raw string, hasDP, hasBA bool) (parenMatch []int, bracketArithOpen []bool) {
	n := len(raw)
	if hasDP {
		parenMatch = make([]int, n)
		for i := range parenMatch {
			parenMatch[i] = -1
		}
	}
	type brkEntry struct {
		idx      int
		isDollar bool
	}
	var parenStack []int
	var brkStack []brkEntry
	inQuote := byte(0)
	hasTok := false
	for i := 0; i < n; i++ {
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
			if ch == '`' {
				_, closeIdx, closed := scanPosixBacktickSpan(raw, i, true, false)
				if !closed {
					break
				}
				i = closeIdx
				continue
			}
			if ch == '"' {
				inQuote = 0
			}
			continue
		}
		if ch == '\\' && i+1 < n {
			if raw[i+1] == '\n' {
				i++
				continue
			}
			if raw[i+1] == '\r' && i+2 < n && raw[i+2] == '\n' {
				i += 2
				continue
			}
			hasTok = true
			i++
			continue
		}
		if ch == '#' && isPosixCommentStart(raw, i, hasTok) {
			for i+1 < n && raw[i+1] != '\n' {
				i++
			}
			hasTok = false
			continue
		}
		if ch == '$' && i+1 < n && raw[i+1] == '\'' {
			i = skipPosixAnsiCSingleQuoted(raw, i)
			hasTok = true
			continue
		}
		if ch == '`' {
			_, closeIdx, closed := scanPosixBacktickSpan(raw, i, false, false)
			if !closed {
				break
			}
			i = closeIdx
			hasTok = true
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
			hasTok = true
		case ' ', '\t', '\r', '\n', ';', '&', '|', '<', '>':
			hasTok = false
		case '(':
			if hasDP {
				parenStack = append(parenStack, i)
			}
			hasTok = false
		case ')':
			if hasDP && len(parenStack) > 0 {
				openIdx := parenStack[len(parenStack)-1]
				parenStack = parenStack[:len(parenStack)-1]
				parenMatch[openIdx] = i
			}
			hasTok = false
		case '[':
			if hasBA {
				brkStack = append(brkStack, brkEntry{idx: i, isDollar: i > 0 && raw[i-1] == '$'})
			}
			hasTok = true
		case ']':
			if hasBA && len(brkStack) > 0 {
				top := brkStack[len(brkStack)-1]
				brkStack = brkStack[:len(brkStack)-1]
				if top.isDollar {
					if bracketArithOpen == nil {
						bracketArithOpen = make([]bool, n)
					}
					bracketArithOpen[top.idx] = true
				}
			}
			hasTok = true
		default:
			hasTok = true
		}
	}
	return parenMatch, bracketArithOpen
}

// computePosixArithDelims precomputes in a single O(N) pass which opening `(`
// indices form a genuinely closed `(( ... ))` / `$(( ... ))` / `for (( ... ))`
// arithmetic pair (with contiguous closing `))`, distinguishing them from
// backtracked nested subshells `((cmd); cmd2)`) and which `$[` indices have a
// matching `]`.
func computePosixArithDelims(raw string) (doubleParenOpen []bool, bracketArithOpen []bool) {
	hasDP := strings.Contains(raw, "((") || strings.Contains(raw, "(\\\n") || strings.Contains(raw, "(\\\r\n")
	hasBA := strings.Contains(raw, "$[")
	if !hasDP && !hasBA {
		return nil, nil
	}
	parenMatch, bracketArithOpen := scanPosixArithParenAndBracketMatches(raw, hasDP, hasBA)
	if !hasDP {
		return nil, bracketArithOpen
	}
	n := len(raw)
	for i := 0; i < n; i++ {
		c2 := parenMatch[i]
		if c2 <= i {
			continue
		}
		b1, nextIdx, ok1 := nextPosixNonLineContByte(raw, i+1)
		if !ok1 || b1 != '(' || nextIdx >= n {
			continue
		}
		c1 := parenMatch[nextIdx]
		if c1 <= nextIdx {
			continue
		}
		b2, close2Idx, ok2 := nextPosixNonLineContByte(raw, c1+1)
		if ok2 && b2 == ')' && close2Idx == c2 {
			if doubleParenOpen == nil {
				doubleParenOpen = make([]bool, n)
			}
			doubleParenOpen[i] = true
		}
	}
	return doubleParenOpen, bracketArithOpen
}

func isPosixSpecialBuiltin(head string) bool {
	switch asciiLowerString(strings.TrimSpace(head)) {
	case ":", ".", "break", "continue", "eval", "exec", "exit",
		"export", "readonly", "return", "set", "shift", "times",
		"trap", "unset", "declare", "typeset", "local":
		return true
	default:
		return false
	}
}

// splitPosixLeadingAssignsForBuiltin strips leading unquoted `VAR=VAL` inline
// assignments and interleaved `builtin`/`command` prefixes before a command or
// shell builtin while preserving pure assignment segments (`a=1 b=2`,
// `a=1 b+=2`, `a=1 b[0]=2`, `a=1 b=(...)`) untouched.
func splitPosixLeadingAssignsForBuiltin(argv []string, flags []uint8) (leading []posixEnvBinding, cmdArgv []string, cmdFlags []uint8) {
	idx := 0
	for idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "" {
			idx++
			continue
		}
		if !isPosixRedirTokenQuoted(flags, idx) {
			if name, val, ok := extractPosixAssignmentBinding(argv[idx]); ok {
				if strings.HasPrefix(val, "(") {
					return nil, argv, flags
				}
				leading = append(leading, posixEnvBinding{name: name, val: val})
				idx++
				continue
			}
		}
		break
	}
	if len(leading) == 0 || idx >= len(argv) {
		return nil, argv, flags
	}
	if !isPosixRedirTokenQuoted(flags, idx) {
		if _, _, ok := extractPosixAppendAssignment(argv[idx]); ok {
			return nil, argv, flags
		}
		if _, ok := extractPosixArrayElemAssignName(argv[idx]); ok {
			return nil, argv, flags
		}
	}
	for idx < len(argv) {
		if idx < len(flags) && flags[idx]&posixTokQuoted != 0 {
			break
		}
		low := asciiLowerString(strings.TrimSpace(argv[idx]))
		switch low {
		case "builtin":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		case "command":
			idx++
			for idx < len(argv) {
				t := strings.TrimSpace(argv[idx])
				if t == "--" {
					idx++
					break
				}
				if t == "-p" || t == "-v" || t == "-V" {
					idx++
					continue
				}
				break
			}
			continue
		}
		break
	}
	if idx >= len(argv) {
		return leading, nil, nil
	}
	var outFlags []uint8
	if idx < len(flags) {
		outFlags = flags[idx:]
	}
	return leading, argv[idx:], outFlags
}
