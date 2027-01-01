package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// readPowerShellMemberName parses a PowerShell member or method identifier
// immediately following `.` or `::`, supporting bare identifiers, single- and
// double-quoted names (`::'Start'`, `::"Start"`, `.'InvokeScript'`), parenthesized
// static string expressions (`::('St'+'art')`), and dynamic variable/interpolated
// member expressions (`::$m`, `::"$m"`).
func readPowerShellMemberName(s string, pos int) (nameLow string, nextPos int, isQuotedOrExpr bool, isDynamic bool, ok bool) {
	pos = skipASCIIHorizSpace(s, pos)
	if pos >= len(s) {
		return "", pos, false, false, false
	}
	ch := s[pos]
	switch {
	case ch == '\'' || ch == '"':
		q := ch
		i := pos + 1
		var b strings.Builder
		closed := false
		for i < len(s) {
			c := s[i]
			if q == '"' && c == '`' && i+1 < len(s) {
				i++
				switch s[i] {
				case 'n':
					b.WriteByte('\n')
				case 'r':
					b.WriteByte('\r')
				case 't':
					b.WriteByte('\t')
				case '0':
					b.WriteByte(' ')
				default:
					b.WriteByte(s[i])
				}
				i++
				continue
			}
			if q == '"' && c == '$' {
				for i < len(s) {
					if s[i] == '`' && i+1 < len(s) {
						i += 2
						continue
					}
					if s[i] == '"' {
						if i+1 < len(s) && s[i+1] == '"' {
							i += 2
							continue
						}
						return "", i + 1, true, true, true
					}
					i++
				}
				return "", len(s), true, true, true
			}
			if c == q {
				if i+1 < len(s) && s[i+1] == q {
					b.WriteByte(q)
					i += 2
					continue
				}
				closed = true
				i++
				break
			}
			b.WriteByte(c)
			i++
		}
		if !closed {
			return "", len(s), true, true, true
		}
		return asciiLowerString(strings.TrimSpace(b.String())), i, true, false, true
	case ch == '$':
		return "", pos, true, true, true
	case ch == '(':
		closeIdx := findBalancedPowerShellClose(s, pos, '(', ')')
		if closeIdx <= pos {
			return "", len(s), true, true, true
		}
		folded, static := foldPowerShellStringExpr(s[pos+1 : closeIdx])
		if !static {
			return "", closeIdx + 1, true, true, true
		}
		return asciiLowerString(strings.TrimSpace(folded)), closeIdx + 1, true, false, true
	case isASCIIIdentChar(ch):
		end := pos + 1
		for end < len(s) && isASCIIIdentChar(s[end]) {
			end++
		}
		return asciiLowerString(s[pos:end]), end, false, false, true
	default:
		return "", pos, false, false, false
	}
}

// findPowerShellDotMethodCallQuoted locates `.method(`, `.'method'(`,
// `."method"(`, or `.('me'+'thod')(` in normalized PowerShell text while
// ignoring dots inside quoted string literals.
func findPowerShellDotMethodCallQuoted(s, low, methodLower string, from int) (openParen int, nextFrom int, ok bool) {
	if from < 0 {
		from = 0
	}
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch != '.' || i < from {
			continue
		}
		nameLow, nextPos, _, isDyn, parsed := readPowerShellMemberName(s, i+1)
		if !parsed || isDyn || nameLow != methodLower {
			continue
		}
		after := skipASCIIHorizSpace(s, nextPos)
		if after < len(s) && s[after] == '(' {
			return after, nextPos, true
		}
	}
	return -1, len(low), false
}

// hasPowerShellDynamicDotMemberCall reports whether s contains a dynamic dot
// member invocation (`.$m(`, `.($m)(`) on an object receiver.
func hasPowerShellDynamicDotMemberCall(s string) bool {
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch != '.' {
			continue
		}
		prev := skipASCIIHorizSpaceBack(s, i-1)
		if prev < 0 || (!isASCIIIdentChar(s[prev]) && s[prev] != ')' && s[prev] != ']' && s[prev] != '\'' && s[prev] != '"' && s[prev] != '}') {
			continue
		}
		_, nextPos, _, isDyn, parsed := readPowerShellMemberName(s, i+1)
		if parsed && isDyn {
			after := skipASCIIHorizSpace(s, nextPos)
			if after < len(s) && s[after] == '(' {
				return true
			}
			if s[skipASCIIHorizSpace(s, i+1)] == '$' {
				return true
			}
		}
	}
	return false
}

// peelOuterPowerShellGroupWrappers removes consecutive pure outer `$(...)`,
// `@(...)`, and `(...)` wrappers in a single O(N) pass without splitting
// compound expressions such as `(a) + (b)` or `(New-Object ...).Run(...)`.
func peelOuterPowerShellGroupWrappers(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 3 {
		return s
	}
	type openSpec struct {
		parenPos int
		innerPos int
	}
	var starts []openSpec
	pos := 0
	for pos < len(s) {
		for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
			pos++
		}
		if pos+1 < len(s) && (s[pos] == '$' || s[pos] == '@') && s[pos+1] == '(' {
			starts = append(starts, openSpec{parenPos: pos + 1, innerPos: pos + 2})
			pos += 2
			continue
		}
		if pos < len(s) && s[pos] == '(' {
			starts = append(starts, openSpec{parenPos: pos, innerPos: pos + 1})
			pos++
			continue
		}
		break
	}
	if len(starts) == 0 {
		return s
	}
	closePos := make([]int, len(starts))
	for i := range closePos {
		closePos[i] = -1
	}
	stack := make([]int, 0, len(starts)+8)
	nextStartIdx := 0
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < len(s) {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			if nextStartIdx < len(starts) && i == starts[nextStartIdx].parenPos {
				stack = append(stack, nextStartIdx)
				nextStartIdx++
			} else {
				stack = append(stack, -1)
			}
		case ')':
			if len(stack) > 0 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if top >= 0 {
					closePos[top] = i
				}
			}
		}
	}
	curStart := 0
	curEnd := len(s)
	for k := range starts {
		end := curEnd
		for end > curStart && (s[end-1] == ' ' || s[end-1] == '\t') {
			end--
		}
		if closePos[k] != end-1 {
			break
		}
		curStart = starts[k].innerPos
		curEnd = closePos[k]
	}
	if curStart == 0 && curEnd == len(s) {
		return s
	}
	return strings.TrimSpace(s[curStart:curEnd])
}

// peelOuterPowerShellBraceWrappers removes consecutive pure outer `{ ... }`
// scriptblock wrappers (allowing leading `&` / `.` invocation prefixes) in a
// single O(N) pass so deeply nested benign `{ { ... } }` peels linearly.
func peelOuterPowerShellBraceWrappers(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 2 {
		return s, false
	}
	var starts []int
	pos := 0
	for pos < len(s) {
		for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
			pos++
		}
		if pos < len(s) && (s[pos] == '&' || s[pos] == '.') {
			after := skipASCIIHorizSpace(s, pos+1)
			if after < len(s) && s[after] == '{' {
				starts = append(starts, after)
				pos = after + 1
				continue
			}
		}
		if pos < len(s) && s[pos] == '{' {
			starts = append(starts, pos)
			pos++
			continue
		}
		break
	}
	if len(starts) == 0 {
		return s, false
	}
	closePos := make([]int, len(starts))
	for i := range closePos {
		closePos[i] = -1
	}
	stack := make([]int, 0, len(starts)+8)
	nextStartIdx := 0
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < len(s) {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '{':
			if nextStartIdx < len(starts) && i == starts[nextStartIdx] {
				stack = append(stack, nextStartIdx)
				nextStartIdx++
			} else {
				stack = append(stack, -1)
			}
		case '}':
			if len(stack) > 0 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if top >= 0 {
					closePos[top] = i
				}
			}
		}
	}
	curStart := 0
	curEnd := len(s)
	peeled := false
	for k := range starts {
		end := curEnd
		for end > curStart && (s[end-1] == ' ' || s[end-1] == '\t') {
			end--
		}
		if closePos[k] != end-1 {
			break
		}
		curStart = starts[k] + 1
		curEnd = closePos[k]
		peeled = true
	}
	if !peeled {
		return s, false
	}
	inner := strings.TrimSpace(s[curStart:curEnd])
	if inner == "" {
		return s, false
	}
	return inner, true
}

type psBraceDepthFrame struct {
	isBrace         bool
	hasNonSpace     bool
	childBraceCount int
	maxChildDepth   int
	inQuote         byte
}

// powerShellNonPeelableBraceDepth computes the maximum effective non-peelable
// `{ ... }` scriptblock nesting depth in a single O(N) stack pass, collapsing
// pure outer `{ { ... } }` wrappers while respecting single/double quotes,
// active `$(...)` inside double quotes, and backtick escapes.
func powerShellNonPeelableBraceDepth(raw string) int {
	if !strings.ContainsRune(raw, '{') {
		return 0
	}
	n := len(raw)
	stack := make([]psBraceDepthFrame, 1, 16)
	maxSeenDepth := 0
	for i := 0; i < n; i++ {
		ch := raw[i]
		cur := &stack[len(stack)-1]
		if cur.inQuote == '\'' {
			if ch == '\'' {
				if i+1 < n && raw[i+1] == '\'' {
					i++
					continue
				}
				cur.inQuote = 0
			}
			continue
		}
		if cur.inQuote == '"' {
			if ch == '`' && i+1 < n {
				i++
				continue
			}
			if ch == '"' {
				if i+1 < n && raw[i+1] == '"' {
					i++
					continue
				}
				cur.inQuote = 0
				continue
			}
			if ch == '$' && i+1 < n && raw[i+1] == '(' {
				stack = append(stack, psBraceDepthFrame{isBrace: false})
				i++
			}
			continue
		}
		if ch == '`' && i+1 < n {
			cur.hasNonSpace = true
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			cur.hasNonSpace = true
			cur.inQuote = ch
		case '$':
			if i+1 < n && raw[i+1] == '(' {
				cur.hasNonSpace = true
				stack = append(stack, psBraceDepthFrame{isBrace: false})
				i++
			} else {
				cur.hasNonSpace = true
			}
		case '(':
			cur.hasNonSpace = true
			stack = append(stack, psBraceDepthFrame{isBrace: false})
		case ')':
			if len(stack) > 1 && !stack[len(stack)-1].isBrace {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				parent := &stack[len(stack)-1]
				if top.maxChildDepth > parent.maxChildDepth {
					parent.maxChildDepth = top.maxChildDepth
				}
				parent.childBraceCount += top.childBraceCount
			}
		case '{':
			stack = append(stack, psBraceDepthFrame{isBrace: true})
		case '}':
			if len(stack) > 1 && stack[len(stack)-1].isBrace {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				parent := &stack[len(stack)-1]
				effDepth := top.maxChildDepth
				if top.hasNonSpace || top.childBraceCount != 1 {
					effDepth = top.maxChildDepth + 1
				}
				if effDepth > maxSeenDepth {
					maxSeenDepth = effDepth
				}
				parent.childBraceCount++
				if effDepth > parent.maxChildDepth {
					parent.maxChildDepth = effDepth
				}
			}
		case ' ', '\t':
		default:
			cur.hasNonSpace = true
		}
	}
	return maxSeenDepth
}

// extractPowerShellCommandParens extracts outermost balanced inline `(...)`
// and `@(...)` expressions (excluding `$()` and method-call argument lists)
// so wrapped invocations such as `echo (Start-Process ...)` or `@(iex ...)`
// are inspected structurally without plain-scanning string literals.
func extractPowerShellCommandParens(raw string) []string {
	if !strings.ContainsRune(raw, '(') {
		return nil
	}
	n := len(raw)
	inQuote := byte(0)
	var out []string
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < n && raw[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < n {
			i++
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch != '(' {
			continue
		}
		if i > 0 && raw[i-1] == '$' {
			continue
		}
		if i > 0 {
			prev := raw[i-1]
			if isASCIIIdentChar(prev) || prev == '\'' || prev == '"' || prev == ']' || prev == ')' {
				continue
			}
		}
		closeIdx := findBalancedPowerShellClose(raw, i, '(', ')')
		if closeIdx <= i+1 {
			continue
		}
		inner := strings.TrimSpace(raw[i+1 : closeIdx])
		if inner != "" {
			out = append(out, inner)
		}
		i = closeIdx
	}
	return out
}

func hasPowerShellInlineCommandParens(raw string) bool {
	if !strings.ContainsRune(raw, '(') {
		return false
	}
	for _, inner := range extractPowerShellCommandParens(raw) {
		peeled := peelOuterPowerShellGroupWrappers(inner)
		if peeled == "" {
			continue
		}
		if hasPowerShellDynamicExecPrimitive(peeled) || hasPowerShellDotNetProcessStart(peeled) || hasPowerShellWmiClassReference(peeled) {
			return true
		}
		segs := splitWindowsShellCommandSegments(peeled, winShellDialectPowerShell)
		for _, s := range segs {
			if len(s.argv) == 0 {
				continue
			}
			argv, _ := stripPowerShellInvocationPrefixes(s.argv, nil)
			argv, _, _ = stripPowerShellAssignmentPrefix(argv, nil)
			argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
			if len(argv) == 0 {
				continue
			}
			head := foldWindowsInlineDoubleQuotes(argv[0])
			if isWindowsPowerShellStartProcessCmdlet(head) ||
				isWindowsPowerShellIEXCmdlet(head) ||
				isWindowsPowerShellInvokeItemCmdlet(head) ||
				isWindowsPowerShellInvokeCommandCmdlet(head) ||
				isWindowsPowerShellCimWmiCmdlet(head) ||
				isWindowsPowerShellAliasCreationCmdlet(head) ||
				isWindowsPowerShellProviderItemCmdlet(head) ||
				isWindowsPowerShellJobCmdlet(head) ||
				isWindowsPowerShellAddTypeCmdlet(head) ||
				normalizeWindowsLauncherBase(head) == "forfiles" ||
				windowsStructuredLauncherKindForExe(head) != winStructuredLauncherNone ||
				windowsWrapperKindForExe(head) != winWrapperNone ||
				isPosixScriptInterpreter(head) ||
				isPosixExternalWrapper(head) {
				return true
			}
		}
	}
	return false
}

// unescapePowerShellObfuscationBackticks strips superfluous PowerShell backtick
// obfuscation outside single quotes while preserving syntax-escaping backticks
// ($, backtick, quotes, parens, braces, separators, @) so escaped literals
// never become active subexpressions.
func unescapePowerShellObfuscationBackticks(raw string) string {
	if !strings.ContainsRune(raw, '`') {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	qStack, changed := []byte{0}, false
	for i := 0; i < len(raw); i++ {
		ch, q := raw[i], qStack[len(qStack)-1]
		if q != '\'' && ch == '`' && i+1 < len(raw) {
			next := raw[i+1]
			i++
			if strings.IndexByte("$`\"'(){};|&@", next) >= 0 {
				b.WriteString(raw[i-1 : i+1])
				continue
			}
			if idx := strings.IndexByte("nrt0", next); idx >= 0 {
				next = "\n\r\t "[idx]
			}
			b.WriteByte(next)
			changed = true
			continue
		}
		b.WriteByte(ch)
		switch {
		case q != 0 && ch == q && i+1 < len(raw) && raw[i+1] == q:
			b.WriteByte(q)
			i++
		case q != 0 && ch == q:
			qStack[len(qStack)-1] = 0
		case q != '\'' && ch == '$' && i+1 < len(raw) && raw[i+1] == '(':
			b.WriteByte('(')
			qStack, i = append(qStack, 0), i+1
		case q == 0 && (ch == '\'' || ch == '"'):
			qStack[len(qStack)-1] = ch
		case q == 0 && ch == '(':
			qStack = append(qStack, 0)
		case q == 0 && ch == ')' && len(qStack) > 1:
			qStack = qStack[:len(qStack)-1]
		}
	}
	if !changed {
		return raw
	}
	return b.String()
}

func hasPowerShellParenCallOp(s string) bool {
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == '(' {
			next := skipASCIIHorizSpace(s, i+1)
			if next < len(s) && (s[next] == '&' || s[next] == '.') {
				afterOp := skipASCIIHorizSpace(s, next+1)
				if afterOp < len(s) && (s[afterOp] == '(' || s[afterOp] == '$' || s[afterOp] == '\'' || s[afterOp] == '"' || s[afterOp] == '{') {
					return true
				}
			}
		}
	}
	return false
}

func analyzePowerShellParenCallOps(s string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if !hasPowerShellParenCallOp(s) {
		return nil, false
	}
	var out []*permission.Desktop
	handled := false
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == '(' {
			next := skipASCIIHorizSpace(s, i+1)
			if next < len(s) && (s[next] == '&' || s[next] == '.') {
				afterOp := skipASCIIHorizSpace(s, next+1)
				if afterOp < len(s) && (s[afterOp] == '(' || s[afterOp] == '$' || s[afterOp] == '\'' || s[afterOp] == '"' || s[afterOp] == '{') {
					closeIdx := findBalancedPowerShellClose(s, i, '(', ')')
					if closeIdx > i+1 {
						inner := strings.TrimSpace(s[i+1 : closeIdx])
						handled = true
						if subCands, subOK := resolveStructuredWindowsShellStringWithFallback(inner, winShellDialectPowerShell, depth+1, allowTailFallback); subOK {
							out = append(out, subCands...)
						} else {
							out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(inner, true, 0, allowTailFallback)...)
						}
						i = closeIdx
					}
				}
			}
		}
	}
	return out, handled
}
