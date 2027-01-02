package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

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

func isPosixHereDocCompoundKeyword(low string) bool {
	switch low {
	case "if", "then", "elif", "else", "fi",
		"while", "until", "for", "select", "do", "done",
		"case", "esac", "in", "function", "coproc",
		"{", "}", "(", ")", "[[", "]]", "!", "time":
		return true
	default:
		return false
	}
}

func isPosixCompoundCloserToken(tok string) bool {
	switch asciiLowerString(strings.TrimSpace(tok)) {
	case "}", ")", "fi", "done", "esac":
		return true
	default:
		return false
	}
}

func isPosixCompoundSegmentForHereRedir(seg posixShellSegment, condDepth, caseDepth, funcBraceDepth, subshellDepth int, hadSubshellGroup bool) bool {
	if hadSubshellGroup || condDepth > 0 || caseDepth > 0 || funcBraceDepth > 0 || subshellDepth > 0 {
		return true
	}
	if len(seg.argv) == 0 {
		return false
	}
	firstQuoted := len(seg.quoted) > 0 && seg.quoted[0]
	if !firstQuoted {
		t0 := strings.TrimSpace(seg.argv[0])
		if t0 != "" && (t0[0] == '{' || t0[0] == '(' || isPosixHereDocCompoundKeyword(asciiLowerString(t0))) {
			return true
		}
	}
	for i, tok := range seg.argv {
		if i < len(seg.quoted) && seg.quoted[i] {
			continue
		}
		t := strings.TrimSpace(tok)
		if t == "" {
			continue
		}
		if isPosixHereDocToken(t) {
			break
		}
		if t[len(t)-1] == ')' || t[len(t)-1] == '}' {
			return true
		}
	}
	return false
}

// inspectPosixCompoundHereRedirs enforces fail-closed compound-command heredoc
// and here-string inspection inside processSeg before any early return:
//   - Any top-level heredoc on a compound command (`{ ... } <<`, `( ... ) <<`,
//     `if ... fi <<`, `while/until/for ... done <<`, `case ... esac <<`) fails
//     closed immediately.
//   - Any here-string attached to a compound closer (`} <<<`, `) <<<`,
//     `fi <<<`, `done <<<`, `esac <<<`) inspects every here-string payload.
func inspectPosixCompoundHereRedirs(
	seg posixShellSegment,
	condDepth, caseDepth, funcBraceDepth, subshellDepth int,
	hadSubshellGroup, homeMutated bool,
	depth int,
	allowTailFallback bool,
) []*permission.Desktop {
	if !seg.hasTopHereDoc && !strings.Contains(seg.rawText, "<<<") {
		return nil
	}
	var out []*permission.Desktop
	if seg.hasTopHereDoc && isPosixCompoundSegmentForHereRedir(seg, condDepth, caseDepth, funcBraceDepth, subshellDepth, hadSubshellGroup) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX compound-command here-doc execution"))
	}
	if strings.Contains(seg.rawText, "<<<") && len(seg.argv) > 0 && (len(seg.quoted) == 0 || !seg.quoted[0]) && isPosixCompoundCloserToken(seg.argv[0]) {
		_, _, _, hsList := extractPosixHereStringsWithFlags(seg.argv, seg.quoted, seg.tokFlags)
		for _, hs := range hsList {
			trimmed := strings.TrimSpace(hs)
			if trimmed == "" {
				continue
			}
			if hasUnsafePosixVarInLauncherArg(trimmed, homeMutated) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX compound-command here-string execution"))
				continue
			}
			if subCands, ok := analyzePosixShellCommandStringWithFallback(trimmed, depth+1, allowTailFallback); ok {
				out = append(out, subCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(trimmed, true, 0, allowTailFallback)...)
			}
		}
	}
	return out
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
			if ch == '`' {
				_, closeIdx, closed := scanPosixBacktickSpan(s, i, true, false)
				if !closed {
					b.WriteString(s[i:])
					break
				}
				b.WriteString(s[i : closeIdx+1])
				i = closeIdx + 1
				continue
			}
			b.WriteByte(ch)
			if ch == '"' {
				inDouble = false
			}
			i++
			continue
		}
		if ch == '`' {
			_, closeIdx, closed := scanPosixBacktickSpan(s, i, false, false)
			if !closed {
				b.WriteString(s[i:])
				break
			}
			b.WriteString(s[i : closeIdx+1])
			i = closeIdx + 1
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
