package localtools

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxPowerShellTailScanVisits = 32

func isPowerShellUnicodeDash(r rune) bool {
	return r == '\u2013' || r == '\u2014' || r == '\u2015'
}

func isPowerShellCurlySingleQuote(r rune) bool {
	return r == '\u2018' || r == '\u2019' || r == '\u201a' || r == '\u201b'
}

func isPowerShellCurlyDoubleQuote(r rune) bool {
	return r == '\u201c' || r == '\u201d' || r == '\u201e'
}

func hasNonASCIIByte(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return true
		}
	}
	return false
}

// normalizePowerShellQuotes maps PowerShell's Unicode curly single quotes
// (U+2018-U+201B) and double quotes (U+201C-U+201E) to ASCII single and double quotes.
func normalizePowerShellQuotes(s string) string {
	if !hasNonASCIIByte(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	changed := false
	for _, r := range s {
		switch {
		case isPowerShellCurlySingleQuote(r):
			b.WriteByte('\'')
			changed = true
		case isPowerShellCurlyDoubleQuote(r):
			b.WriteByte('"')
			changed = true
		default:
			b.WriteRune(r)
		}
	}
	if !changed {
		return s
	}
	return b.String()
}

// normalizePowerShellLeadingDash maps a leading PowerShell Unicode dash
// (U+2013/U+2014/U+2015) on a flag/parameter token to ASCII '-'.
func normalizePowerShellLeadingDash(tok string) string {
	if tok == "" || tok[0] < 0x80 {
		return tok
	}
	r, size := utf8.DecodeRuneInString(tok)
	if isPowerShellUnicodeDash(r) {
		return "-" + tok[size:]
	}
	return tok
}

// normalizePowerShellToken normalizes PowerShell curly quotes, paired inline
// quotes, and leading Unicode dash prefixes on a single CLI/cmdlet token.
func normalizePowerShellToken(tok string) string {
	s := stripWindowsPairedInlineQuotes(normalizePowerShellQuotes(strings.TrimSpace(tok)))
	return normalizePowerShellLeadingDash(s)
}

// normalizePowerShellCommandText normalizes PowerShell curly quotes and
// unquoted parameter-leading Unicode dashes (U+2013/U+2014/U+2015) to ASCII
// equivalents while leaving dashes inside quoted strings untouched.
func normalizePowerShellCommandText(raw string) string {
	if strings.Contains(raw, "<#") {
		raw = stripPowerShellBlockComments(raw)
	}
	if !hasNonASCIIByte(raw) {
		return raw
	}
	s := normalizePowerShellQuotes(raw)
	if !hasNonASCIIByte(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	inQuote := byte(0)
	atTokenStart := true
	changed := false
	for i := 0; i < len(s); {
		if s[i] < 0x80 {
			ch := s[i]
			b.WriteByte(ch)
			if inQuote != 0 {
				if ch == '`' && inQuote == '"' && i+1 < len(s) {
					b.WriteByte(s[i+1])
					i += 2
					continue
				}
				if ch == inQuote {
					if i+1 < len(s) && s[i+1] == inQuote {
						b.WriteByte(s[i+1])
						i += 2
						continue
					}
					inQuote = 0
				}
				atTokenStart = false
				i++
				continue
			}
			switch ch {
			case '\'', '"':
				inQuote = ch
				atTokenStart = false
			case ' ', '\t', '\r', '\n', ';', '|', '&', '(', '{', ',':
				atTokenStart = true
			default:
				atTokenStart = false
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if inQuote == 0 && atTokenStart && isPowerShellUnicodeDash(r) {
			b.WriteByte('-')
			changed = true
			atTokenStart = false
			i += size
			continue
		}
		b.WriteString(s[i : i+size])
		atTokenStart = false
		i += size
	}
	if !changed {
		return s
	}
	return b.String()
}

// cleanPowerShellEncodedBase64 trims ASCII/curly quotes and strips all
// ASCII and Unicode whitespace characters like .NET Convert.FromBase64String.
func cleanPowerShellEncodedBase64(raw string) string {
	s := strings.TrimSpace(strings.Trim(normalizePowerShellQuotes(raw), `"'`))
	if s == "" {
		return ""
	}
	hasSpace := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			hasSpace = true
			break
		}
	}
	if !hasSpace {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if !unicode.IsSpace(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// peelOuterPowerShellSubexprWrappers removes consecutive pure outer `$(...)`
// wrappers (such as 500-layer `$($(...echo hi...))`) in a single O(N) pass
// without splitting compound expressions like `$(a) + $(b)`.
func peelOuterPowerShellSubexprWrappers(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 4 || s[0] != '$' || s[1] != '(' {
		return s
	}
	var starts []int
	pos := 0
	for pos+1 < len(s) {
		for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
			pos++
		}
		if pos+1 < len(s) && s[pos] == '$' && s[pos+1] == '(' {
			starts = append(starts, pos)
			pos += 2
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
	// Stack holds index into starts (>= 0) for leading `$(`, or -1 for any other `(`.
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
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			if nextStartIdx < len(starts) && i == starts[nextStartIdx]+1 {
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
		curStart = starts[k] + 2
		curEnd = closePos[k]
	}
	if curStart == 0 && curEnd == len(s) {
		return s
	}
	return strings.TrimSpace(s[curStart:curEnd])
}

type psSubexprDepthFrame struct {
	isSubExpr     bool
	hasNonSpace   bool
	childSubCount int
	maxChildDepth int
	inQuote       byte
}

// powerShellNonPeelableSubexprDepth computes the maximum effective
// non-peelable `$(...)` nesting depth in a single O(N) stack pass.
// Consecutive pure whitespace-only outer wrappers (`$($(...))`) collapse
// without increasing effective depth, matching peelOuterPowerShellSubexprWrappers,
// while respecting PowerShell single quotes (literal), double quotes (which
// still expand `$(...)`), and backtick escapes.
func powerShellNonPeelableSubexprDepth(raw string) int {
	if !strings.Contains(raw, "$(") {
		return 0
	}
	n := len(raw)
	stack := make([]psSubexprDepthFrame, 1, 16)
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
				stack = append(stack, psSubexprDepthFrame{isSubExpr: true})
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
				stack = append(stack, psSubexprDepthFrame{isSubExpr: true})
				i++
			} else {
				cur.hasNonSpace = true
			}
		case '(':
			cur.hasNonSpace = true
			stack = append(stack, psSubexprDepthFrame{isSubExpr: false})
		case ')':
			if len(stack) > 1 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				parent := &stack[len(stack)-1]
				if top.isSubExpr {
					effDepth := top.maxChildDepth
					if top.hasNonSpace || top.childSubCount != 1 {
						effDepth = top.maxChildDepth + 1
					}
					if effDepth > maxSeenDepth {
						maxSeenDepth = effDepth
					}
					parent.childSubCount++
					if effDepth > parent.maxChildDepth {
						parent.maxChildDepth = effDepth
					}
				} else {
					if top.maxChildDepth > parent.maxChildDepth {
						parent.maxChildDepth = top.maxChildDepth
					}
					parent.childSubCount += top.childSubCount
				}
			}
		case ' ', '\t':
			// Horizontal whitespace does not block peelOuterPowerShellSubexprWrappers.
		default:
			cur.hasNonSpace = true
		}
	}
	return maxSeenDepth
}

// isBalancedOuterPair reports whether s[0] == openCh and its matching closeCh
// is at len(s)-1 (respecting PowerShell single/double quotes).
func isBalancedPowerShellOuterPair(s string, openCh, closeCh byte) bool {
	if len(s) < 2 || s[0] != openCh || s[len(s)-1] != closeCh {
		return false
	}
	depth := 0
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
		switch ch {
		case '\'', '"':
			inQuote = ch
		case openCh:
			depth++
		case closeCh:
			depth--
			if depth == 0 {
				return i == len(s)-1
			}
		}
	}
	return false
}

// foldPowerShellStringExpr evaluates constant PowerShell string expressions
// (including quoted literals, `'a'+'b'` concatenation, curly quotes, backtick
// escapes, and balanced `(...)` / `$(...)` grouping). Returns (folded, true)
// ONLY when the expression is completely static; dynamic expressions (`$x`,
// `[char]`, `-f`, `-join`, `"$x"`, command substitutions) return ("", false).
func foldPowerShellStringExpr(raw string) (string, bool) {
	return foldPowerShellStringExprDepth(normalizePowerShellQuotes(strings.TrimSpace(raw)), 0)
}

func foldPowerShellStringExprDepth(s string, depth int) (string, bool) {
	if depth > 16 {
		return "", false
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	for {
		if strings.HasPrefix(s, "$(") && isBalancedPowerShellOuterPair(s[1:], '(', ')') {
			s = strings.TrimSpace(s[2 : len(s)-1])
			continue
		}
		if isBalancedPowerShellOuterPair(s, '(', ')') {
			s = strings.TrimSpace(s[1 : len(s)-1])
			continue
		}
		break
	}
	if s == "" {
		return "", false
	}
	// Bare unquoted static literal word (no PowerShell operators/metacharacters).
	// Unquoted leading `@` denotes PowerShell splatting (`@a`) or here-strings,
	// while mid-word `@` (e.g. `user@example.com`) remains a static literal.
	if s[0] != '\'' && s[0] != '"' && s[0] != '(' && !strings.HasPrefix(s, "$(") {
		if s[0] == '@' || strings.ContainsAny(s, "$+()[]{}|&;\"'\r\n") {
			return "", false
		}
		return unescapePowerShellBackticks(s), true
	}

	var b strings.Builder
	i := 0
	n := len(s)
	expectTerm := true
	terms := 0
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= n {
			break
		}
		if !expectTerm {
			if s[i] != '+' {
				return "", false
			}
			i++
			expectTerm = true
			continue
		}
		switch {
		case s[i] == '\'':
			i++
			closed := false
			for i < n {
				if s[i] == '\'' {
					if i+1 < n && s[i+1] == '\'' {
						b.WriteByte('\'')
						i += 2
						continue
					}
					closed = true
					i++
					break
				}
				b.WriteByte(s[i])
				i++
			}
			if !closed {
				return "", false
			}
			terms++
			expectTerm = false
		case s[i] == '"':
			i++
			closed := false
			for i < n {
				ch := s[i]
				if ch == '`' && i+1 < n {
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
				if ch == '$' {
					return "", false
				}
				if ch == '"' {
					if i+1 < n && s[i+1] == '"' {
						b.WriteByte('"')
						i += 2
						continue
					}
					closed = true
					i++
					break
				}
				b.WriteByte(ch)
				i++
			}
			if !closed {
				return "", false
			}
			terms++
			expectTerm = false
		case s[i] == '(' || (s[i] == '$' && i+1 < n && s[i+1] == '('):
			openStart := i
			if s[i] == '$' {
				openStart = i + 1
			}
			end := findBalancedPowerShellClose(s, openStart, '(', ')')
			if end < 0 {
				return "", false
			}
			inner, ok := foldPowerShellStringExprDepth(s[openStart+1:end], depth+1)
			if !ok {
				return "", false
			}
			b.WriteString(inner)
			i = end + 1
			terms++
			expectTerm = false
		default:
			return "", false
		}
	}
	if expectTerm || terms == 0 {
		return "", false
	}
	return b.String(), true
}

func findBalancedPowerShellClose(s string, openIdx int, openCh, closeCh byte) int {
	if openIdx < 0 || openIdx >= len(s) || s[openIdx] != openCh {
		return -1
	}
	depth := 0
	inQuote := byte(0)
	for i := openIdx; i < len(s); i++ {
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
		switch ch {
		case '\'', '"':
			inQuote = ch
		case openCh:
			depth++
		case closeCh:
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

// splitPowerShellTopLevelCommas splits a PowerShell expression list on
// top-level unquoted commas while keeping nested `(...)`, `@{...}`, and quotes
// intact.
func splitPowerShellTopLevelCommas(raw string) []string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	var parts []string
	start := 0
	inQuote := byte(0)
	parenDepth := 0
	braceDepth := 0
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
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			parenDepth++
		case ')':
			if parenDepth > 0 {
				parenDepth--
			}
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case ',':
			if parenDepth == 0 && braceDepth == 0 {
				parts = append(parts, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts
}

// tokenizePowerShellRawArgs splits PowerShell raw command arguments on
// whitespace while keeping balanced `(...)`, `@(...)`, `@{...}`, `{...}`,
// `'...'`, and `"..."` intact (without stripping quotes or folding `+`).
func tokenizePowerShellRawArgs(raw string) []string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	var toks []string
	inQuote := byte(0)
	parenDepth := 0
	braceDepth := 0
	start := -1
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
		if parenDepth == 0 && braceDepth == 0 && (ch == ' ' || ch == '\t') {
			if start >= 0 {
				toks = append(toks, s[start:i])
				start = -1
			}
			continue
		}
		if start < 0 {
			start = i
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			parenDepth++
		case ')':
			if parenDepth > 0 {
				parenDepth--
			}
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		}
	}
	if start >= 0 {
		toks = append(toks, s[start:])
	}
	return toks
}

func stripPowerShellRawCmdHead(rawSegment string) (head string, rest string) {
	s := stripPowerShellRawAssignmentPrefix(normalizePowerShellCommandText(rawSegment))
	for {
		s = strings.TrimSpace(s)
		if strings.HasPrefix(s, "&") || strings.HasPrefix(s, ".") {
			after := strings.TrimSpace(s[1:])
			if after != "" && !strings.HasPrefix(after, "(") && !strings.HasPrefix(after, "$") && !strings.HasPrefix(after, "{") {
				s = after
				continue
			}
		}
		break
	}
	toks := tokenizePowerShellRawArgs(s)
	if len(toks) == 0 {
		return "", ""
	}
	head = toks[0]
	idx := strings.Index(s, head)
	if idx >= 0 {
		rest = strings.TrimSpace(s[idx+len(head):])
	}
	return head, rest
}
