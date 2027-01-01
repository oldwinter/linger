package localtools

import "strings"

type posixHereDoc struct {
	body     string
	quoted   bool
	rawStart int
	rawEnd   int
}

type posixPendingHereDoc struct {
	delim     string
	quoted    bool
	stripTabs bool
	segIdx    int
}

type posixHereDocLineState struct {
	awaitingDelim   bool
	awaitingTabs    bool
	awaitingSegIdx  int
	delimInvalid    bool
	lineInvalid     bool
	poisoned        bool
	pending         []posixPendingHereDoc
	unmatchedDelims map[string]struct{}
	scanBudget      int
	inBacktick      bool
	parenDepth      int
	braceExpDepth   int
	bracketDepth    int
	expOpenedOnLine bool
}

func (s *posixHereDocLineState) startOperator(stripTabs bool, segIdx int) {
	if s.poisoned || s.lineInvalid || s.inBacktick || s.parenDepth > 0 || s.braceExpDepth > 0 || s.bracketDepth > 0 {
		s.lineInvalid = true
		return
	}
	s.awaitingDelim = true
	s.awaitingTabs = stripTabs
	s.awaitingSegIdx = segIdx
	s.delimInvalid = false
}

func (s *posixHereDocLineState) markDelimInvalid() {
	if s.awaitingDelim {
		s.delimInvalid = true
	}
}

func (s *posixHereDocLineState) onDoubleQuoteDollar(raw string, i int) {
	if i+1 >= len(raw) {
		return
	}
	next := raw[i+1]
	if next == '(' || next == '\\' {
		// Double-quoted `$(...)` or line-continued `$\<nl>(...)` can nest fresh
		// double quotes across multiple lines and desync flat `inQuote` state.
		s.poisoned = true
		return
	}
	if next == '{' && !isSimplePosixBraceVar(raw, i+2) {
		// Double-quoted `${var:-"..."}` can nest double quotes across lines.
		s.poisoned = true
	}
}

func (s *posixHereDocLineState) onDoubleQuoteBacktick() {
	// Double-quoted backticks can contain escaped quotes and desync `inQuote`.
	s.poisoned = true
}

func (s *posixHereDocLineState) onToken(tokVal string, tokQuoted, tokEscaped bool, flags uint8) {
	// An unquoted `alias` definition can remap subsequent command heads to `#`
	// or a stdin-executing shell (`alias c='#'` / `alias c=bash`), so refuse
	// heredoc body skipping for the remainder of the script (fail-closed).
	if !tokQuoted && !tokEscaped && tokVal == "alias" {
		s.poisoned = true
	}
	if !s.awaitingDelim {
		return
	}
	if !s.delimInvalid && isSafePosixHereDocDelimiter(tokVal, flags) {
		s.pending = append(s.pending, posixPendingHereDoc{
			delim:     tokVal,
			quoted:    tokQuoted || tokEscaped,
			stripTabs: s.awaitingTabs,
			segIdx:    s.awaitingSegIdx,
		})
	} else {
		s.lineInvalid = true
	}
	s.awaitingDelim = false
	s.awaitingTabs = false
	s.delimInvalid = false
}

func (s *posixHereDocLineState) onControlSep() {
	if s.awaitingDelim {
		s.lineInvalid = true
		s.awaitingDelim = false
		s.delimInvalid = false
	}
}

func (s *posixHereDocLineState) onBareCR() {
	s.lineInvalid = true
	s.awaitingDelim = false
	s.delimInvalid = false
}

func (s *posixHereDocLineState) onNewline(raw string, startPos int, segments []posixShellSegment) (int, bool) {
	s.onControlSep()
	if s.inBacktick || s.braceExpDepth > 0 || s.bracketDepth > 0 || (s.parenDepth > 0 && s.expOpenedOnLine) {
		s.poisoned = true
	}
	canConsume := !s.poisoned && !s.lineInvalid && len(s.pending) > 0
	s.lineInvalid = false
	s.expOpenedOnLine = false
	if canConsume {
		if s.unmatchedDelims == nil {
			s.unmatchedDelims = make(map[string]struct{}, 4)
		}
		if nextPos, ok := consumePosixHereDocs(raw, startPos, s.pending, segments, s.unmatchedDelims, &s.scanBudget); ok {
			s.pending = s.pending[:0]
			return nextPos, true
		}
	}
	s.pending = s.pending[:0]
	return startPos, false
}

func (s *posixHereDocLineState) onMetaChar(raw string, i int) {
	ch := raw[i]
	n := len(raw)
	switch ch {
	case '`':
		s.lineInvalid = true
		s.inBacktick = !s.inBacktick
	case '(':
		s.lineInvalid = true
		s.parenDepth++
		if (i > 0 && (raw[i-1] == '$' || raw[i-1] == '=')) || (i+1 < n && raw[i+1] == '(') {
			s.expOpenedOnLine = true
		}
	case ')':
		if s.parenDepth > 0 {
			s.parenDepth--
		}
	case '[':
		s.lineInvalid = true
		s.bracketDepth++
	case ']':
		if s.bracketDepth > 0 {
			s.bracketDepth--
		}
	case '{':
		if i > 0 && raw[i-1] == '$' {
			s.lineInvalid = true
			s.braceExpDepth++
		}
	case '}':
		if s.braceExpDepth > 0 {
			s.braceExpDepth--
		}
	}
}

// isSimplePosixBraceVar reports whether raw[start:] begins with a plain ASCII
// identifier immediately terminated by `}` (e.g. `${HOME}` or `${FOO}`), which
// cannot contain nested double quotes or expansion operators.
func isSimplePosixBraceVar(raw string, start int) bool {
	n := len(raw)
	if start >= n {
		return false
	}
	c0 := raw[start]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_') {
		return false
	}
	i := start + 1
	for i < n && isASCIIIdentChar(raw[i]) {
		i++
	}
	return i < n && raw[i] == '}'
}

// isSafePosixHereDocDelimiter reports whether delim is a simple, non-empty,
// literal POSIX heredoc delimiter free of shell metacharacters, expansions,
// whitespace, or control bytes. Any non-simple delimiter refuses body skipping
// (fail-closed) so dynamic or malformed `<<$d` / `<<$(...)` / `<<""` can never
// swallow following commands.
func isSafePosixHereDocDelimiter(delim string, tokFlags uint8) bool {
	if delim == "" {
		return false
	}
	if tokFlags&(posixTokActiveDollar|posixTokUnquotedBrace|posixTokUnquotedGlob) != 0 {
		return false
	}
	for i := range len(delim) {
		c := delim[i]
		if c <= 0x20 || c >= 0x7f {
			return false
		}
		if strings.IndexByte("$`(){};&|<>*?[]'\"\\#!~", c) >= 0 {
			return false
		}
	}
	return true
}

// hasPosixExecRedirPrefix reports whether segArgv starts with `exec` (optionally
// preceded by inline `VAR=VAL` assignments or `builtin`/`command` prefixes),
// meaning any redirection/heredoc/here-string on an empty-command segment
// persists onto the shell's own FDs for subsequent commands.
func hasPosixExecRedirPrefix(segArgv []string) bool {
	for _, tok := range segArgv {
		t := strings.TrimSpace(tok)
		if t == "" {
			continue
		}
		if isPosixEnvAssignment(t) {
			continue
		}
		switch asciiLowerString(t) {
		case "builtin", "command":
			continue
		case "exec":
			return true
		default:
			return false
		}
	}
	return false
}

func isPosixCommentStart(raw string, i int, hasTok bool) bool {
	if !hasTok || i == 0 {
		return true
	}
	switch raw[i-1] {
	case '(', ')', '<', '>', ';', '&', '|', ' ', '\t', '\r', '\n':
		return true
	default:
		return false
	}
}

func hasTrailingUnescapedBackslash(line string) bool {
	bs := 0
	for i := len(line) - 1; i >= 0 && line[i] == '\\'; i-- {
		bs++
	}
	return bs%2 == 1
}

// consumePosixHereDocs reads queued heredoc bodies in FIFO order starting right
// after a command-line newline at startPos ONLY if EVERY queued heredoc finds
// an exact matching closing delimiter line before EOF (strict all-or-nothing
// fail-closed invariant). If any heredoc is unclosed, exceeds scanBudget, or
// closes ambiguously via unquoted `\<newline>` line continuation (which Bash
// joins before delimiter matching while dash does not), it returns
// (startPos, false) without mutating segments so trailing lines stay live.
func consumePosixHereDocs(
	raw string,
	startPos int,
	pending []posixPendingHereDoc,
	segments []posixShellSegment,
	unmatchedDelims map[string]struct{},
	scanBudget *int,
) (int, bool) {
	if len(pending) == 0 || *scanBudget <= 0 {
		return startPos, false
	}
	n := len(raw)
	pos := startPos
	matched := make([]posixHereDoc, 0, len(pending))
	for _, hd := range pending {
		keyPrefix := "0:"
		if hd.stripTabs {
			keyPrefix = "1:"
		}
		key := keyPrefix + hd.delim
		if _, knownUnmatched := unmatchedDelims[key]; knownUnmatched {
			return startPos, false
		}
		bodyStart := pos
		bodyEnd := -1
		nextPos := n
		var (
			continuing      bool
			logicalOverflow bool
			logicalBuf      []byte
			delimCap        = len(hd.delim)
		)
		for pos < n {
			lineStart := pos
			nl := strings.IndexByte(raw[pos:], '\n')
			var lineEnd int
			if nl < 0 {
				lineEnd = n
				pos = n
			} else {
				lineEnd = lineStart + nl
				pos = lineEnd + 1
			}
			*scanBudget -= pos - lineStart
			rawNoCR := strings.TrimSuffix(raw[lineStart:lineEnd], "\r")
			line := rawNoCR
			if hd.stripTabs {
				line = strings.TrimLeft(line, "\t")
			}
			if line == hd.delim {
				bodyEnd = lineStart
				nextPos = pos
				break
			}
			if !hd.quoted {
				hasCont := nl >= 0 && hasTrailingUnescapedBackslash(rawNoCR)
				if !continuing {
					if hasCont {
						frag := line[:len(line)-1]
						continuing = true
						logicalBuf = logicalBuf[:0]
						if len(frag) > delimCap {
							logicalOverflow = true
						} else {
							logicalOverflow = false
							logicalBuf = append(logicalBuf, frag...)
						}
					}
				} else {
					frag := rawNoCR
					if hasCont {
						frag = frag[:len(frag)-1]
					}
					if !logicalOverflow {
						if len(logicalBuf)+len(frag) > delimCap {
							logicalOverflow = true
						} else {
							logicalBuf = append(logicalBuf, frag...)
						}
					}
					if !hasCont {
						if !logicalOverflow && string(logicalBuf) == hd.delim {
							// Unquoted `EO\<nl>F` / `EOF\<nl><nl>` closes the
							// heredoc in Bash; fail closed so trailing lines stay live.
							return startPos, false
						}
						continuing = false
						logicalOverflow = false
						logicalBuf = logicalBuf[:0]
					}
				}
			}
			if *scanBudget <= 0 {
				return startPos, false
			}
		}
		if bodyEnd < 0 {
			unmatchedDelims[key] = struct{}{}
			return startPos, false
		}
		matched = append(matched, posixHereDoc{
			body:     raw[bodyStart:bodyEnd],
			quoted:   hd.quoted,
			rawStart: bodyStart,
			rawEnd:   nextPos,
		})
		pos = nextPos
	}
	for idx, hd := range pending {
		if hd.segIdx >= 0 && hd.segIdx < len(segments) {
			segments[hd.segIdx].hereDocs = append(segments[hd.segIdx].hereDocs, matched[idx])
		}
	}
	return pos, true
}

// stripPosixHereDocBodiesFromRaw removes heredoc body+delimiter byte ranges
// from raw in O(N) so top-level command-substitution scanning never inspects
// quoted heredoc bodies (while unquoted heredoc bodies are scanned per-segment
// under POSIX unquoted-heredoc expansion rules). Zero allocations when no
// heredocs are present.
func stripPosixHereDocBodiesFromRaw(raw string, segs []posixShellSegment) string {
	hasAny := false
	for i := range segs {
		if len(segs[i].hereDocs) > 0 {
			hasAny = true
			break
		}
	}
	if !hasAny {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	cursor := 0
	for i := range segs {
		for _, hd := range segs[i].hereDocs {
			if hd.rawStart < cursor || hd.rawEnd < hd.rawStart || hd.rawEnd > len(raw) {
				continue
			}
			b.WriteString(raw[cursor:hd.rawStart])
			cursor = hd.rawEnd
		}
	}
	if cursor < len(raw) {
		b.WriteString(raw[cursor:])
	}
	return b.String()
}

// stripPosixLineContinuationsOutsideSingleQuotes removes unescaped POSIX
// `\<newline>` (and `\<CR><LF>`) line continuations outside `'...'`, `$'...'`,
// and `#` comments in a single O(N) pass, preserving `\\` escaped backslashes.
// Zero allocations when no line continuation sequence is present.
func stripPosixLineContinuationsOutsideSingleQuotes(s string) string {
	if !strings.Contains(s, "\\\n") && !strings.Contains(s, "\\\r\n") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	inSingle := false
	inDouble := false
	for i := 0; i < n; {
		ch := s[i]
		if inSingle {
			b.WriteByte(ch)
			if ch == '\'' {
				inSingle = false
			}
			i++
			continue
		}
		if ch == '\\' && i+1 < n {
			if s[i+1] == '\n' {
				i += 2
				continue
			}
			if s[i+1] == '\r' && i+2 < n && s[i+2] == '\n' {
				i += 3
				continue
			}
			b.WriteByte(ch)
			b.WriteByte(s[i+1])
			i += 2
			continue
		}
		if inDouble {
			b.WriteByte(ch)
			if ch == '"' {
				inDouble = false
			}
			i++
			continue
		}
		if ch == '#' && isPosixCommentStart(s, i, i > 0) {
			for i < n && s[i] != '\n' {
				b.WriteByte(s[i])
				i++
			}
			continue
		}
		if ch == '$' && i+1 < n && s[i+1] == '\'' {
			b.WriteString("$'")
			i += 2
			for i < n {
				if s[i] == '\\' && i+1 < n {
					b.WriteByte(s[i])
					b.WriteByte(s[i+1])
					i += 2
					continue
				}
				b.WriteByte(s[i])
				if s[i] == '\'' {
					i++
					break
				}
				i++
			}
			continue
		}
		if ch == '\'' {
			inSingle = true
			b.WriteByte(ch)
			i++
			continue
		}
		if ch == '"' {
			inDouble = true
			b.WriteByte(ch)
			i++
			continue
		}
		b.WriteByte(ch)
		i++
	}
	return b.String()
}

// stripPosixUnquotedHereDocLineContinuations removes unescaped `\<newline>`
// (and `\<CR><LF>`) continuations inside an unquoted POSIX heredoc body while
// preserving escaped `\\`, `\$`, and escaped backticks. Zero allocations when
// no line continuation sequence is present.
func stripPosixUnquotedHereDocLineContinuations(body string) string {
	if !strings.Contains(body, "\\\n") && !strings.Contains(body, "\\\r\n") {
		return body
	}
	var b strings.Builder
	b.Grow(len(body))
	n := len(body)
	for i := 0; i < n; {
		if body[i] == '\\' && i+1 < n {
			next := body[i+1]
			if next == '\n' {
				i += 2
				continue
			}
			if next == '\r' && i+2 < n && body[i+2] == '\n' {
				i += 3
				continue
			}
			if next == '\\' || next == '$' || next == '`' {
				b.WriteByte(body[i])
				b.WriteByte(next)
				i += 2
				continue
			}
		}
		b.WriteByte(body[i])
		i++
	}
	return b.String()
}

func matchPosixKeywordAt(s string, i int, kw string) bool {
	end := i + len(kw)
	if end > len(s) || s[i:end] != kw {
		return false
	}
	if i > 0 && isASCIIIdentChar(s[i-1]) {
		return false
	}
	if end < len(s) && isASCIIIdentChar(s[end]) {
		return false
	}
	return true
}

type posixHDFrameKind uint8

const (
	posixHDFrameParamExp posixHDFrameKind = iota + 1
	posixHDFrameDQParamExp
	posixHDFrameArith
	posixHDFrameBracketArith
	posixHDFrameBracket
	posixHDFrameCmdSub
	posixHDFrameParen
	posixHDFrameDoubleQuote
)

// extractPosixUnquotedHereDocEffects scans an unquoted POSIX/Bash heredoc body
// (`<<EOF`, `<<-EOF`) in a strict single-pass O(N) explicit-stack walk.
// Outside `$(...)`, single and double quotes are literal (matching Bash 3.6.6)
// and only `\\`, `\$`, escaped backtick, and `\<newline>` escape. Returns:
//   - tainted / taintAll from `$((...))`, `$[...]`, `${var:=...}`, `${var=...}`
//   - cmdSubs from `$(...)` (including inside `$[...]` / `$((...))` / `${...}`)
//     and backtick command substitutions
func extractPosixUnquotedHereDocEffects(body string) (tainted []string, taintAll bool, cmdSubs []string) {
	if !strings.ContainsAny(body, "$`") {
		return nil, false, nil
	}
	body = stripPosixUnquotedHereDocLineContinuations(body)
	n := len(body)
	var (
		stack            = make([]posixHDFrameKind, 0, 8)
		arithDepth       int
		outerArithStart  = -1
		cmdSubDepth      int
		outerCmdSubStart = -1
		inCaseInCmdSub   int
		seen             map[string]struct{}
		bracketMatches   []int
		bracketsBuilt    bool
	)
	topKind := func() posixHDFrameKind {
		if len(stack) == 0 {
			return 0
		}
		return stack[len(stack)-1]
	}
	recordArithSpan := func(start, end int) {
		if end <= start {
			return
		}
		mv, dyn := extractPosixArithMutatedVarsDetailed(body[start:end])
		if dyn {
			taintAll = true
		}
		for _, v := range mv {
			tainted, seen = appendUniquePosixVarName(tainted, seen, v)
		}
	}

	for i := 0; i < n; {
		ch := body[i]
		// Inside `$(...)` command substitution, normal Bash quoting, comments,
		// parameter expansions, and `case ... esac` rules apply.
		if cmdSubDepth > 0 {
			if ch == '\\' && i+1 < n {
				i += 2
				continue
			}
			if topKind() == posixHDFrameDoubleQuote {
				if ch == '"' {
					stack = stack[:len(stack)-1]
					i++
					continue
				}
				if ch == '`' {
					i++
					for i < n {
						if body[i] == '\\' && i+1 < n {
							i += 2
							continue
						}
						if body[i] == '`' {
							i++
							break
						}
						i++
					}
					continue
				}
				if ch == '$' && i+1 < n {
					if body[i+1] == '(' {
						cmdSubDepth++
						stack = append(stack, posixHDFrameCmdSub)
						i += 2
						continue
					}
					if body[i+1] == '{' {
						stack = append(stack, posixHDFrameDQParamExp)
						i += 2
						continue
					}
				}
				i++
				continue
			}
			if ch == '\'' && topKind() != posixHDFrameDQParamExp {
				i++
				for i < n && body[i] != '\'' {
					i++
				}
				if i < n {
					i++
				}
				continue
			}
			if ch == '"' {
				stack = append(stack, posixHDFrameDoubleQuote)
				i++
				continue
			}
			if ch == '`' {
				i++
				for i < n {
					if body[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if body[i] == '`' {
						i++
						break
					}
					i++
				}
				continue
			}
			inParamExp := topKind() == posixHDFrameParamExp || topKind() == posixHDFrameDQParamExp
			if ch == '#' && !inParamExp && isPosixCommentStart(body, i, i > 0) {
				for i < n && body[i] != '\n' {
					i++
				}
				continue
			}
			if ch == '$' && i+1 < n {
				if body[i+1] == '(' {
					cmdSubDepth++
					stack = append(stack, posixHDFrameCmdSub)
					i += 2
					continue
				}
				if body[i+1] == '{' {
					stack = append(stack, posixHDFrameParamExp)
					i += 2
					continue
				}
			}
			if ch == '}' && inParamExp {
				stack = stack[:len(stack)-1]
				i++
				continue
			}
			if !inParamExp {
				if ch == 'c' && matchPosixKeywordAt(body, i, "case") {
					inCaseInCmdSub++
					i += 4
					continue
				}
				if ch == 'e' && inCaseInCmdSub > 0 && matchPosixKeywordAt(body, i, "esac") {
					inCaseInCmdSub--
					i += 4
					continue
				}
			}
			if ch == '(' && !inParamExp {
				stack = append(stack, posixHDFrameParen)
				i++
				continue
			}
			if ch == ')' {
				switch topKind() {
				case posixHDFrameParen:
					stack = stack[:len(stack)-1]
					i++
					continue
				case posixHDFrameCmdSub:
					if inCaseInCmdSub > 0 {
						// `case pattern)` terminator inside `$(...)`, not closing `)`.
						i++
						continue
					}
					stack = stack[:len(stack)-1]
					cmdSubDepth--
					if cmdSubDepth == 0 && outerCmdSubStart >= 0 {
						if inner := strings.TrimSpace(body[outerCmdSubStart:i]); inner != "" {
							cmdSubs = append(cmdSubs, inner)
						}
						outerCmdSubStart = -1
					}
					i++
					continue
				}
			}
			i++
			continue
		}

		// Outside `$(...)` in an unquoted heredoc body: quotes are literal,
		// and `\` only escapes `\`, `$`, backtick, or newline.
		if ch == '\\' && i+1 < n {
			next := body[i+1]
			if next == '\\' || next == '$' || next == '`' || next == '\n' {
				i += 2
				continue
			}
			if next == '\r' && i+2 < n && body[i+2] == '\n' {
				i += 3
				continue
			}
			i++
			continue
		}
		if ch == '`' {
			start := i + 1
			j := start
			closed := false
			for j < n {
				if body[j] == '\\' && j+1 < n {
					j += 2
					continue
				}
				if body[j] == '`' {
					closed = true
					break
				}
				j++
			}
			if !closed {
				if inner := strings.TrimSpace(body[start:]); inner != "" {
					cmdSubs = append(cmdSubs, inner)
				}
				break
			}
			if inner := strings.TrimSpace(body[start:j]); inner != "" {
				cmdSubs = append(cmdSubs, inner)
			}
			i = j + 1
			continue
		}
		if ch == '$' && i+1 < n {
			next := body[i+1]
			if next == '{' {
				j := i + 2
				for j < n && isASCIIIdentChar(body[j]) {
					j++
				}
				if j > i+2 {
					name := body[i+2 : j]
					opPos := j
					if opPos < n && body[opPos] == '[' {
						if !bracketsBuilt {
							bracketMatches = computeSimpleBracketMatches(body)
							bracketsBuilt = true
						}
						if opPos < len(bracketMatches) && bracketMatches[opPos] > opPos {
							opPos = bracketMatches[opPos] + 1
						}
					}
					if opPos < n && (body[opPos] == '=' || (body[opPos] == ':' && opPos+1 < n && body[opPos+1] == '=')) {
						tainted, seen = appendUniquePosixVarName(tainted, seen, name)
					}
				}
				stack = append(stack, posixHDFrameParamExp)
				i += 2
				continue
			}
			if next == '[' {
				if arithDepth == 0 {
					outerArithStart = i + 2
				}
				arithDepth++
				stack = append(stack, posixHDFrameBracketArith)
				i += 2
				continue
			}
			if next == '(' && i+2 < n && body[i+2] == '(' {
				if arithDepth == 0 {
					outerArithStart = i + 3
				}
				arithDepth++
				stack = append(stack, posixHDFrameArith)
				i += 3
				continue
			}
			if next == '(' {
				cmdSubDepth = 1
				outerCmdSubStart = i + 2
				inCaseInCmdSub = 0
				stack = append(stack, posixHDFrameCmdSub)
				i += 2
				continue
			}
		}
		if ch == '}' && topKind() == posixHDFrameParamExp {
			stack = stack[:len(stack)-1]
			i++
			continue
		}
		if ch == '[' && arithDepth > 0 {
			stack = append(stack, posixHDFrameBracket)
			i++
			continue
		}
		if ch == ']' {
			switch topKind() {
			case posixHDFrameBracket:
				stack = stack[:len(stack)-1]
				i++
				continue
			case posixHDFrameBracketArith:
				stack = stack[:len(stack)-1]
				arithDepth--
				if arithDepth == 0 && outerArithStart >= 0 {
					recordArithSpan(outerArithStart, i)
					outerArithStart = -1
				}
				i++
				continue
			}
		}
		if ch == '(' && arithDepth > 0 {
			stack = append(stack, posixHDFrameParen)
			i++
			continue
		}
		if ch == ')' {
			switch topKind() {
			case posixHDFrameParen:
				stack = stack[:len(stack)-1]
				i++
				continue
			case posixHDFrameArith:
				stack = stack[:len(stack)-1]
				arithDepth--
				exprEnd := i
				if i+1 < n && body[i+1] == ')' {
					i += 2
				} else {
					i++
				}
				if arithDepth == 0 && outerArithStart >= 0 {
					recordArithSpan(outerArithStart, exprEnd)
					outerArithStart = -1
				}
				continue
			}
		}
		i++
	}
	if cmdSubDepth > 0 && outerCmdSubStart >= 0 && outerCmdSubStart < n {
		if inner := strings.TrimSpace(body[outerCmdSubStart:]); inner != "" {
			cmdSubs = append(cmdSubs, inner)
		}
	}
	if arithDepth > 0 && outerArithStart >= 0 && outerArithStart < n {
		recordArithSpan(outerArithStart, n)
	}
	return tainted, taintAll, cmdSubs
}
