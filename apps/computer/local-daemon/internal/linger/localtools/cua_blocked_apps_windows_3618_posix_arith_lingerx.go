package localtools

import "strings"

// computeSimpleBracketMatches precomputes matching `]` indices for every `[`
// in s in a single O(N) stack pass so arithmetic array-element assignments
// (`a[0]=1`, `a[b[0]]=1`) and `${a[0]:=1}` lookups run in O(1) without O(N^2)
// scans on unmatched `[` runs.
func computeSimpleBracketMatches(s string) []int {
	if strings.IndexByte(s, '[') < 0 || strings.IndexByte(s, ']') < 0 {
		return nil
	}
	n := len(s)
	matches := make([]int, n)
	for i := range matches {
		matches[i] = -1
	}
	var stack []int
	inQuote := byte(0)
	for i := 0; i < n; i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '[':
			stack = append(stack, i)
		case ']':
			if len(stack) > 0 {
				openIdx := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				matches[openIdx] = i
			}
		}
	}
	return matches
}

func appendUniquePosixVarName(dst []string, seen map[string]struct{}, name string) ([]string, map[string]struct{}) {
	if !isValidPosixVarName(name) {
		return dst, seen
	}
	if seen != nil {
		if _, dup := seen[name]; dup {
			return dst, seen
		}
		seen[name] = struct{}{}
		return append(dst, name), seen
	}
	for _, existing := range dst {
		if existing == name {
			return dst, nil
		}
	}
	dst = append(dst, name)
	if len(dst) > 8 {
		seen = make(map[string]struct{}, len(dst)*2)
		for _, v := range dst {
			seen[v] = struct{}{}
		}
	}
	return dst, seen
}

func hasPosixArithAssignOpAt(expr string, pos int) bool {
	n := len(expr)
	for pos < n && (expr[pos] == ' ' || expr[pos] == '\t') {
		pos++
	}
	if pos >= n {
		return false
	}
	switch expr[pos] {
	case '=':
		return pos+1 >= n || expr[pos+1] != '='
	case '+', '-':
		return pos+1 < n && (expr[pos+1] == expr[pos] || expr[pos+1] == '=')
	case '*', '/', '%', '&', '|', '^':
		return pos+1 < n && expr[pos+1] == '='
	case '<', '>':
		return pos+2 < n && expr[pos+1] == expr[pos] && expr[pos+2] == '='
	default:
		return false
	}
}

func hasPosixArithPreIncDecBefore(expr string, start int) bool {
	prev := start - 1
	for prev >= 0 && (expr[prev] == ' ' || expr[prev] == '\t') {
		prev--
	}
	return prev >= 1 && ((expr[prev] == '+' && expr[prev-1] == '+') || (expr[prev] == '-' && expr[prev-1] == '-'))
}

// extractPosixArithMutatedVarsDetailed scans a Bash arithmetic expression in a
// single O(N) pass and returns every variable name mutated via `=`, compound
// assignments (`+=`, `-=`, `*=`, `/=`, `%=`, `<<=`, `>>=`, `&=`, `^=`, `|=`),
// `++x`/`x++`/`--x`/`x--`, comma-separated sub-expressions, or array-element
// assignments (`a[0]=1`, `++a[0]`, `a[0]++`). It also sets dynamicLHS=true
// when an unresolved `$var` / `${var}` stands directly on the LHS of an
// assignment or increment/decrement operator.
func extractPosixArithMutatedVarsDetailed(expr string) (vars []string, dynamicLHS bool) {
	n := len(expr)
	if n == 0 {
		return nil, false
	}
	bracketMatches := computeSimpleBracketMatches(expr)
	var seen map[string]struct{}

	for i := 0; i < n; i++ {
		c := expr[i]
		// Check unresolved `$var` / `${var}` on an assignment or inc/dec LHS.
		if c == '$' && i+1 < n {
			if expr[i+1] == '{' {
				endB := strings.IndexByte(expr[i+2:], '}')
				if endB >= 0 {
					after := i + 2 + endB + 1
					if after < n && expr[after] == '[' && after < len(bracketMatches) && bracketMatches[after] > after {
						after = bracketMatches[after] + 1
					}
					if hasPosixArithPreIncDecBefore(expr, i) || hasPosixArithAssignOpAt(expr, after) {
						dynamicLHS = true
					}
					i = i + 2 + endB
					continue
				}
			} else if (expr[i+1] >= 'a' && expr[i+1] <= 'z') || (expr[i+1] >= 'A' && expr[i+1] <= 'Z') || expr[i+1] == '_' {
				j := i + 2
				for j < n && isASCIIIdentChar(expr[j]) {
					j++
				}
				after := j
				if after < n && expr[after] == '[' && after < len(bracketMatches) && bracketMatches[after] > after {
					after = bracketMatches[after] + 1
				}
				if hasPosixArithPreIncDecBefore(expr, i) || hasPosixArithAssignOpAt(expr, after) {
					dynamicLHS = true
				}
				i = j - 1
				continue
			}
		}
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_') {
			continue
		}
		// Skip base-prefixed numeric suffixes like `16#ff` or `0x10` where the
		// identifier immediately follows `#` or a digit.
		if i > 0 && ((expr[i-1] >= '0' && expr[i-1] <= '9') || expr[i-1] == '#') {
			continue
		}
		j := i + 1
		for j < n && isASCIIIdentChar(expr[j]) {
			j++
		}
		name := expr[i:j]
		after := j
		for after < n && (expr[after] == ' ' || expr[after] == '\t') {
			after++
		}
		if after < n && expr[after] == '[' && after < len(bracketMatches) && bracketMatches[after] > after {
			after = bracketMatches[after] + 1
		}
		if hasPosixArithPreIncDecBefore(expr, i) || hasPosixArithAssignOpAt(expr, after) {
			vars, seen = appendUniquePosixVarName(vars, seen, name)
		}
		i = j - 1
	}
	return vars, dynamicLHS
}

type posixMutFrameKind uint8

const (
	posixMutFrameDoubleQuote posixMutFrameKind = iota + 1
	posixMutFrameParamExp
	posixMutFrameArith
	posixMutFrameParen
)

type posixMutFrame struct {
	kind          posixMutFrameKind
	singleLiteral bool
}

// extractPosixEmbeddedMutations scans rawSeg outside single quotes and ANSI-C
// `$'...'` literals in a strict single-pass O(N) explicit-stack walk, finding:
//  1. All variable mutations inside embedded `$((...))` arithmetic expansions
//     and standalone `((...))` arithmetic commands (including nested parens,
//     double-quoted `"$((a=1))"`, comma expressions, and array assignments).
//  2. All parameter-expansion assignment side-effects (`${a:=...}`, `${a=...}`,
//     `${a[0]:=1}`, `${a[0]=1}`).
func extractPosixEmbeddedMutations(rawSeg string) (tainted []string, taintAll bool) {
	hasDollar := strings.IndexByte(rawSeg, '$') >= 0
	hasDoubleParen := strings.Contains(rawSeg, "((")
	if !hasDollar && !hasDoubleParen {
		return nil, false
	}
	n := len(rawSeg)
	var (
		stack           = make([]posixMutFrame, 0, 8)
		arithDepth      int
		outerArithStart = -1
		seen            map[string]struct{}
		bracketMatches  []int
		bracketsBuilt   bool
	)
	topKind := func() posixMutFrameKind {
		if len(stack) == 0 {
			return 0
		}
		return stack[len(stack)-1].kind
	}
	isSingleLiteral := func() bool {
		if len(stack) == 0 {
			return false
		}
		return stack[len(stack)-1].singleLiteral
	}
	recordArithSpan := func(start, end int) {
		if end <= start {
			return
		}
		mv, dyn := extractPosixArithMutatedVarsDetailed(rawSeg[start:end])
		if dyn {
			taintAll = true
		}
		for _, v := range mv {
			tainted, seen = appendUniquePosixVarName(tainted, seen, v)
		}
	}

	for i := 0; i < n; {
		ch := rawSeg[i]
		if ch == '\\' && i+1 < n {
			i += 2
			continue
		}
		if !isSingleLiteral() {
			if ch == '\'' {
				i++
				for i < n && rawSeg[i] != '\'' {
					i++
				}
				if i < n {
					i++
				}
				continue
			}
			if ch == '$' && i+1 < n && rawSeg[i+1] == '\'' {
				i += 2
				for i < n {
					if rawSeg[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if rawSeg[i] == '\'' {
						i++
						break
					}
					i++
				}
				continue
			}
		}
		if ch == '"' {
			if topKind() == posixMutFrameDoubleQuote {
				stack = stack[:len(stack)-1]
			} else {
				stack = append(stack, posixMutFrame{kind: posixMutFrameDoubleQuote, singleLiteral: true})
			}
			i++
			continue
		}
		if ch == '$' && i+1 < n {
			next := rawSeg[i+1]
			if next == '{' {
				j := i + 2
				for j < n && isASCIIIdentChar(rawSeg[j]) {
					j++
				}
				if j > i+2 {
					name := rawSeg[i+2 : j]
					opPos := j
					if opPos < n && rawSeg[opPos] == '[' {
						if !bracketsBuilt {
							bracketMatches = computeSimpleBracketMatches(rawSeg)
							bracketsBuilt = true
						}
						if opPos < len(bracketMatches) && bracketMatches[opPos] > opPos {
							opPos = bracketMatches[opPos] + 1
						}
					}
					if opPos < n && (rawSeg[opPos] == '=' || (rawSeg[opPos] == ':' && opPos+1 < n && rawSeg[opPos+1] == '=')) {
						tainted, seen = appendUniquePosixVarName(tainted, seen, name)
					}
				}
				stack = append(stack, posixMutFrame{kind: posixMutFrameParamExp, singleLiteral: isSingleLiteral()})
				i += 2
				continue
			}
			if next == '[' {
				if !bracketsBuilt {
					bracketMatches = computeSimpleBracketMatches(rawSeg)
					bracketsBuilt = true
				}
				openIdx := i + 1
				if openIdx < len(bracketMatches) && bracketMatches[openIdx] > openIdx {
					recordArithSpan(openIdx+1, bracketMatches[openIdx])
					i = bracketMatches[openIdx] + 1
					continue
				}
				recordArithSpan(openIdx+1, n)
				break
			}
			if next == '(' && i+2 < n && rawSeg[i+2] == '(' {
				if arithDepth == 0 {
					outerArithStart = i + 3
				}
				arithDepth++
				stack = append(stack, posixMutFrame{kind: posixMutFrameArith, singleLiteral: false})
				i += 3
				continue
			}
			if next == '(' {
				stack = append(stack, posixMutFrame{kind: posixMutFrameParen, singleLiteral: false})
				i += 2
				continue
			}
		}
		if ch == '}' && topKind() == posixMutFrameParamExp {
			stack = stack[:len(stack)-1]
			i++
			continue
		}
		if topKind() != posixMutFrameDoubleQuote {
			if ch == '(' {
				if arithDepth == 0 && i+1 < n && rawSeg[i+1] == '(' {
					outerArithStart = i + 2
					arithDepth++
					stack = append(stack, posixMutFrame{kind: posixMutFrameArith, singleLiteral: false})
					i += 2
					continue
				}
				if arithDepth > 0 || topKind() == posixMutFrameParen {
					stack = append(stack, posixMutFrame{kind: posixMutFrameParen, singleLiteral: false})
					i++
					continue
				}
			}
			if ch == ')' {
				switch topKind() {
				case posixMutFrameParen:
					stack = stack[:len(stack)-1]
					i++
					continue
				case posixMutFrameArith:
					stack = stack[:len(stack)-1]
					arithDepth--
					exprEnd := i
					if i+1 < n && rawSeg[i+1] == ')' {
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
		}
		i++
	}
	if arithDepth > 0 && outerArithStart >= 0 && outerArithStart < n {
		recordArithSpan(outerArithStart, n)
	}
	return tainted, taintAll
}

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

// consumePosixHereDocs reads queued heredoc bodies in FIFO order starting right
// after a command-line newline at startPos, attaching each consumed body to
// its opening segment in segments and returning the byte index immediately
// after the last closing delimiter line (or len(raw) if unclosed).
func consumePosixHereDocs(raw string, startPos int, pending []posixPendingHereDoc, segments []posixShellSegment) int {
	n := len(raw)
	pos := startPos
	for _, hd := range pending {
		bodyStart := pos
		bodyEnd := n
		nextPos := n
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
			line := strings.TrimSuffix(raw[lineStart:lineEnd], "\r")
			if hd.stripTabs {
				line = strings.TrimLeft(line, "\t")
			}
			if line == hd.delim {
				bodyEnd = lineStart
				nextPos = pos
				break
			}
		}
		if hd.segIdx >= 0 && hd.segIdx < len(segments) {
			segments[hd.segIdx].hereDocs = append(segments[hd.segIdx].hereDocs, posixHereDoc{
				body:     raw[bodyStart:bodyEnd],
				quoted:   hd.quoted,
				rawStart: bodyStart,
				rawEnd:   nextPos,
			})
		}
		pos = nextPos
	}
	return pos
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

type posixHDFrameKind uint8

const (
	posixHDFrameParamExp posixHDFrameKind = iota + 1
	posixHDFrameArith
	posixHDFrameCmdSub
	posixHDFrameParen
	posixHDFrameDoubleQuote
)

// extractPosixUnquotedHereDocEffects scans an unquoted POSIX/Bash heredoc body
// (`<<EOF`, `<<-EOF`) in a strict single-pass O(N) explicit-stack walk.
// Outside `$(...)`, single and double quotes are literal (matching Bash 3.6.6)
// and only `\\`, `\$`, “ \` “, and `\<newline>` escape. Returns:
//   - tainted / taintAll from `$((...))`, `$[...]`, `${var:=...}`, `${var=...}`
//   - cmdSubs from balanced `$(...)` and backtick command substitutions
func extractPosixUnquotedHereDocEffects(body string) (tainted []string, taintAll bool, cmdSubs []string) {
	if !strings.ContainsAny(body, "$`") {
		return nil, false, nil
	}
	n := len(body)
	var (
		stack            = make([]posixHDFrameKind, 0, 8)
		arithDepth       int
		outerArithStart  = -1
		cmdSubDepth      int
		outerCmdSubStart = -1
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
		// Inside `$(...)` command substitution, normal Bash quoting applies.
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
				if ch == '$' && i+1 < n && body[i+1] == '(' {
					cmdSubDepth++
					stack = append(stack, posixHDFrameCmdSub)
					i += 2
					continue
				}
				i++
				continue
			}
			if ch == '\'' {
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
			if ch == '$' && i+1 < n && body[i+1] == '(' {
				cmdSubDepth++
				stack = append(stack, posixHDFrameCmdSub)
				i += 2
				continue
			}
			if ch == '(' {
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
		// and `\` only escapes `\`, `$`, `` ` ``, or newline.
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
				if !bracketsBuilt {
					bracketMatches = computeSimpleBracketMatches(body)
					bracketsBuilt = true
				}
				openIdx := i + 1
				if openIdx < len(bracketMatches) && bracketMatches[openIdx] > openIdx {
					recordArithSpan(openIdx+1, bracketMatches[openIdx])
					i = bracketMatches[openIdx] + 1
					continue
				}
				recordArithSpan(openIdx+1, n)
				break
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
	if arithDepth > 0 && outerArithStart >= 0 && outerArithStart < n {
		recordArithSpan(outerArithStart, n)
	}
	return tainted, taintAll, cmdSubs
}
