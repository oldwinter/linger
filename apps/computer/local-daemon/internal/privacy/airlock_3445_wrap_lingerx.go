package privacy

func matchWrapOpen3432(s string, pos int) (kind uint8, size int) {
	n := len(s)
	if pos >= n {
		return wrapNone3432, 0
	}
	switch s[pos] {
	case '(':
		return wrapParen3432, 1
	case '[':
		return wrapBracket3432, 1
	case '{':
		return wrapBrace3432, 1
	case '<':
		return wrapAngle3432, 1
	case '`':
		return wrapBacktick3432, 1
	case '"':
		return wrapDQuote3432, 1
	case '\'':
		return wrapSQuote3432, 1
	case '*':
		if pos+1 < n && s[pos+1] == '*' {
			return wrapStar23432, 2
		}
		return wrapStar3432, 1
	case '~':
		if pos+1 < n && s[pos+1] == '~' {
			return wrapTilde23432, 2
		}
		return wrapTilde3432, 1
	case '\\':
		if pos+1 < n {
			if s[pos+1] == '"' {
				return wrapEscDQuote3432, 2
			}
			if s[pos+1] == '\'' {
				return wrapEscSQuote3432, 2
			}
		}
	case 0xe2:
		if pos+2 < n && s[pos+1] == 0x80 {
			if s[pos+2] == 0x9c {
				return wrapCurlyDQuote3432, 3
			}
			if s[pos+2] == 0x98 {
				return wrapCurlySQuote3432, 3
			}
		}
	}
	if s[pos] >= 0x80 {
		return matchNonASCIIWrapOpen3595(s, pos)
	}
	return wrapNone3432, 0
}

func matchWrapClose3432(s string, pos int, kind uint8) (size int, ok bool) {
	n := len(s)
	if pos >= n {
		return 0, false
	}
	switch kind {
	case wrapParen3432, wrapBracket3432, wrapBrace3432, wrapAngle3432:
		return 1, isBracketClose3502(s[pos])
	case wrapBacktick3432:
		return 1, s[pos] == '`'
	case wrapDQuote3432:
		return 1, s[pos] == '"'
	case wrapSQuote3432:
		return 1, s[pos] == '\''
	case wrapStar3432:
		return 1, s[pos] == '*' && (pos+1 >= n || s[pos+1] != '*')
	case wrapStar23432:
		return 2, pos+1 < n && s[pos] == '*' && s[pos+1] == '*'
	case wrapTilde3432:
		return 1, s[pos] == '~' && (pos+1 >= n || s[pos+1] != '~')
	case wrapTilde23432:
		return 2, pos+1 < n && s[pos] == '~' && s[pos+1] == '~'
	case wrapEscDQuote3432:
		return 2, pos+1 < n && s[pos] == '\\' && s[pos+1] == '"'
	case wrapEscSQuote3432:
		return 2, pos+1 < n && s[pos] == '\\' && s[pos+1] == '\''
	case wrapCurlyDQuote3432:
		return 3, pos+2 < n && s[pos] == 0xe2 && s[pos+1] == 0x80 && s[pos+2] == 0x9d
	case wrapCurlySQuote3432:
		return 3, pos+2 < n && s[pos] == 0xe2 && s[pos+1] == 0x80 && s[pos+2] == 0x99
	default:
		return matchNonASCIIWrapClose3595(s, pos, kind)
	}
}

// parseWrappedBase64Token3432 parses one single- or nested-wrapped Base64
// token starting at pos in strictly O(token_len) time with zero allocations,
// permitting horizontal whitespace inside wrappers ("( QUtJ )") and up to 16
// nested wrapper layers while flagging >16-layer wrapped Base64 tokens so
// Strict callers fail closed.
func parseWrappedBase64Token3432(s string, pos int) (tok string, nextPos int, hasSlash, hadAngle, depthExceeded, ok bool) {
	n := len(s)
	var stackBuf [maxWrappedNestDepth3445]uint8
	stack := stackBuf[:0]
	i := pos
	for len(stack) < cap(stack) && i < n {
		kind, sz := matchWrapOpen3432(s, i)
		if kind == wrapNone3432 {
			break
		}
		if kind == wrapAngle3432 {
			hadAngle = true
		}
		stack = append(stack, kind)
		i += sz
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
	}
	if len(stack) == 0 || i >= n {
		return "", pos, false, false, false, false
	}
	if len(stack) == cap(stack) {
		if extraKind, extraSz := matchWrapOpen3432(s, i); extraKind != wrapNone3432 {
			var extraBuf [48]uint8
			extra := extraBuf[:0]
			extra = append(extra, extraKind)
			j := i + extraSz
			for j < n && (s[j] == ' ' || s[j] == '\t') {
				j++
			}
			moreOpens := 0
			for j < n && moreOpens < 1024 {
				k2, sz2 := matchWrapOpen3432(s, j)
				if k2 == wrapNone3432 {
					break
				}
				if len(extra) < cap(extra) {
					extra = append(extra, k2)
				} else {
					moreOpens++
				}
				j += sz2
				for j < n && (s[j] == ' ' || s[j] == '\t') {
					j++
				}
			}
			tStart := j
			for j < n && isEmbeddedBase64Byte(s[j]) {
				j++
			}
			tEnd := j
			if tEnd-tStart >= 1 {
				closedExtra := 0
				for d := len(extra) - 1; d >= 0 && j < n; d-- {
					for j < n && (s[j] == ' ' || s[j] == '\t') {
						j++
					}
					cSz, matched := matchWrapClose3432(s, j, extra[d])
					if !matched {
						break
					}
					j += cSz
					closedExtra++
				}
				if moreOpens > 0 || closedExtra == len(extra) {
					return s[tStart:tEnd], j, false, hadAngle, true, false
				}
			}
			return "", pos, false, false, false, false
		}
	}
	tokStart := i
	eqCount := 0
	sawEq := false
	for i < n && isEmbeddedBase64Byte(s[i]) {
		c := s[i]
		if c == '=' {
			sawEq = true
			eqCount++
			if eqCount > 2 {
				return "", pos, false, false, false, false
			}
		} else {
			if sawEq {
				return "", pos, false, false, false, false
			}
			if c == '/' {
				hasSlash = true
			}
		}
		i++
	}
	tokEnd := i
	if tokEnd == tokStart || eqCount == tokEnd-tokStart {
		return "", pos, false, false, false, false
	}
	for d := len(stack) - 1; d >= 0; d-- {
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		closeSz, matched := matchWrapClose3432(s, i, stack[d])
		if !matched {
			return "", pos, false, false, false, false
		}
		i += closeSz
	}
	return s[tokStart:tokEnd], i, hasSlash, hadAngle, false, true
}
