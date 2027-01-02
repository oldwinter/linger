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
	posixMutFrameBracketArith
	posixMutFrameBracket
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
	if !strings.ContainsAny(rawSeg, "$(") {
		return nil, false
	}
	rawSeg = stripPosixLineContinuationsOutsideSingleQuotes(rawSeg)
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
				if arithDepth == 0 {
					outerArithStart = i + 2
				}
				arithDepth++
				stack = append(stack, posixMutFrame{kind: posixMutFrameBracketArith, singleLiteral: false})
				i += 2
				continue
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
			if ch == '[' && arithDepth > 0 {
				stack = append(stack, posixMutFrame{kind: posixMutFrameBracket, singleLiteral: false})
				i++
				continue
			}
			if ch == ']' {
				switch topKind() {
				case posixMutFrameBracket:
					stack = stack[:len(stack)-1]
					i++
					continue
				case posixMutFrameBracketArith:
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
