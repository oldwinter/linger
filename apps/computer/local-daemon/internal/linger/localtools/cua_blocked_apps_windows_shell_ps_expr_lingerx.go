package localtools

import (
	"encoding/base64"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

func isPowerShellEncodedCommandFlag(tok string) bool {
	const encodedCommandName = "encodedcommand"
	low := asciiLowerString(normalizePowerShellToken(tok))
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false
	}
	flag := low[1:]
	if flag == "e" || flag == "ec" {
		return true
	}
	return len(flag) >= 2 && len(flag) <= len(encodedCommandName) && encodedCommandName[:len(flag)] == flag
}

func extractPowerShellEncodedCommandInline(tok string) (string, bool) {
	trimmed := normalizePowerShellToken(tok)
	if len(trimmed) < 4 || (trimmed[0] != '-' && trimmed[0] != '/') {
		return "", false
	}
	flagPart, valPart, hasColon := strings.Cut(trimmed, ":")
	if !hasColon || strings.TrimSpace(valPart) == "" {
		return "", false
	}
	if !isPowerShellEncodedCommandFlag(flagPart) {
		return "", false
	}
	return strings.TrimSpace(valPart), true
}

func decodePowerShellEncodedCommand(raw string) string {
	cleaned := cleanPowerShellEncodedBase64(raw)
	if cleaned == "" || len(cleaned) > 24*1024 {
		return ""
	}
	var decoded []byte
	var err error
	if decoded, err = base64.StdEncoding.DecodeString(cleaned); err != nil {
		if decoded, err = base64.RawStdEncoding.DecodeString(cleaned); err != nil {
			return ""
		}
	}
	if len(decoded) == 0 || len(decoded) > 16*1024 {
		return ""
	}
	if len(decoded)%2 == 0 {
		zeroHigh := 0
		units := make([]uint16, len(decoded)/2)
		for i := range units {
			lo := decoded[i*2]
			hi := decoded[i*2+1]
			if hi == 0 && lo != 0 {
				zeroHigh++
			}
			units[i] = uint16(lo) | uint16(hi)<<8
		}
		if len(units) > 0 && units[0] == 0xFEFF {
			units = units[1:]
		}
		if len(units) > 0 && zeroHigh >= len(units)/2 {
			return strings.TrimSpace(strings.TrimLeft(string(utf16.Decode(units)), "\uFEFF"))
		}
	}
	if utf8.Valid(decoded) {
		return strings.TrimSpace(strings.TrimLeft(string(decoded), "\uFEFF"))
	}
	return ""
}

func isWindowsPowerShellIEXCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.utility" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "iex" || low == "invoke-expression"
}

func extractWindowsPowerShellIEXArg(args []string) (string, bool) {
	if len(args) == 0 {
		return "", false
	}
	idx := 0
	for idx < len(args) {
		tok := normalizePowerShellToken(args[idx])
		low := asciiLowerString(tok)
		if matched, inlineVal, hasColon, _ := matchPowerShellCommandFlag(tok); matched {
			if hasColon && inlineVal != "" {
				rest := append([]string{inlineVal}, args[idx+1:]...)
				return unwrapMatchingQuotes(strings.Join(rest, " ")), true
			}
			idx++
			continue
		}
		if strings.HasPrefix(low, "-") {
			idx++
			continue
		}
		break
	}
	if idx >= len(args) {
		return "", false
	}
	joined := strings.TrimSpace(strings.Join(args[idx:], " "))
	unwrapped := unwrapMatchingQuotes(joined)
	if unwrapped == "" {
		return "", false
	}
	return unwrapped, true
}

type psSubexprOpenFrame struct {
	start     int
	isSubExpr bool
	inQuote   byte
}

type psSubexprSpan struct {
	start int
	end   int
}

// extractPowerShellSubexpressions extracts outermost balanced `$(...)`
// subexpressions in a single O(N) stack pass outside single-quoted literals
// (PowerShell expands `$(...)` inside double quotes).
func extractPowerShellSubexpressions(raw string) []string {
	if !strings.Contains(raw, "$(") {
		return nil
	}
	n := len(raw)
	stack := make([]psSubexprOpenFrame, 1, 16)
	var spans []psSubexprSpan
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
				stack = append(stack, psSubexprOpenFrame{start: i + 2, isSubExpr: true})
				i++
			}
			continue
		}
		if ch == '`' && i+1 < n {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			cur.inQuote = ch
		case '$':
			if i+1 < n && raw[i+1] == '(' {
				stack = append(stack, psSubexprOpenFrame{start: i + 2, isSubExpr: true})
				i++
			}
		case '(':
			stack = append(stack, psSubexprOpenFrame{start: i + 1, isSubExpr: false})
		case ')':
			if len(stack) > 1 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if top.isSubExpr {
					for len(spans) > 0 && spans[len(spans)-1].start > top.start {
						spans = spans[:len(spans)-1]
					}
					spans = append(spans, psSubexprSpan{start: top.start, end: i})
				}
			}
		}
	}
	if len(spans) == 0 {
		return nil
	}
	out := make([]string, 0, len(spans))
	for _, sp := range spans {
		if inner := strings.TrimSpace(raw[sp.start:sp.end]); inner != "" {
			out = append(out, inner)
		}
	}
	return out
}

// extractPowerShellConditionParens extracts balanced top-level `(...)`
// condition expressions following `if`, `elseif`, `while`, `until`, `for`, or
// `switch` anywhere outside quotes (including `do { ... } while (...)` and
// `do { ... } until (...)`).
func extractPowerShellConditionParens(raw string) []string {
	s := strings.TrimSpace(raw)
	if !strings.ContainsRune(s, '(') {
		return nil
	}
	low := asciiLowerString(s)
	n := len(s)
	inQuote := byte(0)
	braceDepth := 0
	var out []string
	for i := 0; i < n; i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < n && s[i+1] == inQuote {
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
		switch ch {
		case '\'', '"':
			inQuote = ch
			continue
		case '{':
			braceDepth++
			continue
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
			continue
		}
		if braceDepth != 0 || !isASCIIIdentChar(ch) || (i > 0 && isASCIIIdentChar(low[i-1])) {
			continue
		}
		end := i + 1
		for end < n && isASCIIIdentChar(low[end]) {
			end++
		}
		switch low[i:end] {
		case "if", "elseif", "while", "until", "for", "switch":
			pos := skipASCIIHorizSpace(s, end)
			if pos < n && s[pos] == '(' {
				closeIdx := findBalancedPowerShellClose(s, pos, '(', ')')
				if closeIdx > pos+1 {
					if inner := strings.TrimSpace(s[pos+1 : closeIdx]); inner != "" {
						out = append(out, inner)
					}
					i = closeIdx
					continue
				}
			}
		}
		i = end - 1
	}
	return out
}

func isPowerShellVarLHS(tok string) bool {
	s := strings.TrimSpace(tok)
	for strings.HasPrefix(s, "[") {
		end := strings.IndexByte(s, ']')
		if end <= 0 {
			return false
		}
		s = strings.TrimSpace(s[end+1:])
	}
	return len(s) >= 2 && s[0] == '$'
}

// stripPowerShellAssignmentPrefix strips leading `$var =`, `$null =`,
// `[void]$x =`, or `$x=cmd` prefixes from PowerShell argv slices.
func stripPowerShellAssignmentPrefix(argv []string, quoted []bool) ([]string, []bool, bool) {
	if len(argv) == 0 {
		return argv, quoted, false
	}
	first := strings.TrimSpace(argv[0])
	if len(argv) >= 3 && isPowerShellVarLHS(first) && strings.TrimSpace(argv[1]) == "=" {
		return argv[2:], quotedAfter(quoted, 2), true
	}
	if eq := strings.IndexByte(first, '='); eq > 1 && isPowerShellVarLHS(first[:eq]) {
		rhs := strings.TrimSpace(first[eq+1:])
		if rhs == "" {
			if len(argv) >= 2 {
				return argv[1:], quotedAfter(quoted, 1), true
			}
			return nil, nil, true
		}
		out := make([]string, 0, len(argv))
		out = append(out, rhs)
		out = append(out, argv[1:]...)
		var outQ []bool
		if len(quoted) > 0 {
			outQ = make([]bool, 0, len(quoted))
			outQ = append(outQ, false)
			outQ = append(outQ, quoted[1:]...)
		}
		return out, outQ, true
	}
	return argv, quoted, false
}

// unescapePowerShellBackticks unescapes PowerShell backtick escapes outside
// single-quoted literals (so Start-Pro`cess -File`Path sftp normalizes to
// Start-Process -FilePath sftp while preserving real escape chars `n/`r/`t).
func unescapePowerShellBackticks(raw string) string {
	if !strings.ContainsRune(raw, '`') {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	inSingle := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inSingle {
			b.WriteByte(ch)
			if ch == '\'' {
				if i+1 < len(raw) && raw[i+1] == '\'' {
					b.WriteByte(raw[i+1])
					i++
					continue
				}
				inSingle = false
			}
			continue
		}
		if ch == '\'' {
			inSingle = true
			b.WriteByte(ch)
			continue
		}
		if ch == '`' && i+1 < len(raw) {
			i++
			switch raw[i] {
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case '0':
				b.WriteByte(' ')
			default:
				b.WriteByte(raw[i])
			}
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// stripPowerShellRawAssignmentPrefix strips a leading PowerShell variable
// assignment such as `$null = ...`, `$res = ...`, or `[void]$x = ...` from a
// raw segment string so dynamic `& $x` / `& (...)` detection applies to the RHS.
func stripPowerShellRawAssignmentPrefix(raw string) string {
	s := strings.TrimSpace(raw)
	for strings.HasPrefix(s, "[") {
		end := strings.IndexByte(s, ']')
		if end <= 0 {
			return strings.TrimSpace(raw)
		}
		s = strings.TrimSpace(s[end+1:])
	}
	if len(s) < 3 || s[0] != '$' {
		return strings.TrimSpace(raw)
	}
	j := 1
	if j < len(s) && s[j] == '{' {
		end := strings.IndexByte(s[j+1:], '}')
		if end <= 0 {
			return strings.TrimSpace(raw)
		}
		j = j + 1 + end + 1
	} else {
		for j < len(s) && (isASCIIIdentChar(s[j]) || s[j] == ':') {
			j++
		}
	}
	for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
		j++
	}
	if j < len(s) && s[j] == '=' && (j+1 >= len(s) || s[j+1] != '=') {
		return strings.TrimSpace(s[j+1:])
	}
	return strings.TrimSpace(raw)
}

func findPowerShellDynamicCallParens(raw string) (inner string, rest string, ok bool) {
	s := stripPowerShellRawAssignmentPrefix(raw)
	if len(s) < 4 || (s[0] != '&' && s[0] != '.') {
		return "", "", false
	}
	pos := 1
	for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	if pos >= len(s) || s[pos] != '(' {
		return "", "", false
	}
	depth := 1
	inQuote := byte(0)
	closeIdx := -1
	for j := pos + 1; j < len(s); j++ {
		ch := s[j]
		if inQuote != 0 {
			if ch == inQuote {
				if j+1 < len(s) && s[j+1] == inQuote {
					j++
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
			depth++
		case ')':
			depth--
			if depth == 0 {
				closeIdx = j
			}
		}
		if closeIdx >= 0 {
			break
		}
	}
	if closeIdx <= pos+1 {
		return "", "", false
	}
	return strings.TrimSpace(s[pos+1 : closeIdx]), strings.TrimSpace(s[closeIdx+1:]), true
}

// foldPowerShellDynamicCallOperator folds simple PowerShell dynamic string
// concatenation calls such as `& ('Start-' + 'Process') -FilePath sftp ...` or
// `. ("s" + "ftp") -D1Password` into their resolved command line.
func foldPowerShellDynamicCallOperator(raw string) (string, bool) {
	inner, rest, ok := findPowerShellDynamicCallParens(raw)
	if !ok {
		return "", false
	}
	var folded strings.Builder
	i := 0
	for i < len(inner) {
		for i < len(inner) && (inner[i] == ' ' || inner[i] == '\t' || inner[i] == '+') {
			i++
		}
		if i >= len(inner) {
			break
		}
		q := inner[i]
		if q != '\'' && q != '"' {
			return "", false
		}
		i++
		closed := false
		for i < len(inner) {
			if inner[i] == q {
				if i+1 < len(inner) && inner[i+1] == q {
					folded.WriteByte(q)
					i += 2
					continue
				}
				closed = true
				i++
				break
			}
			folded.WriteByte(inner[i])
			i++
		}
		if !closed {
			return "", false
		}
	}
	cmdName := strings.TrimSpace(folded.String())
	if cmdName == "" {
		return "", false
	}
	if rest == "" {
		return cmdName, true
	}
	return cmdName + " " + rest, true
}

// extractPowerShellDynamicCallRest detects dynamic PowerShell call operator
// expressions (`& (...)`, `. (...)`, `& $var`, `. $var`, with or without a
// leading `$null =` assignment prefix) and returns `(restArgs, true)`.
func extractPowerShellDynamicCallRest(raw string) (string, bool) {
	if _, rest, ok := findPowerShellDynamicCallParens(raw); ok {
		return rest, true
	}
	s := stripPowerShellRawAssignmentPrefix(raw)
	if len(s) < 3 || (s[0] != '&' && s[0] != '.') {
		return "", false
	}
	pos := 1
	for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	if pos >= len(s) || s[pos] != '$' {
		return "", false
	}
	braceDepth := 0
	bracketDepth := 0
	j := pos + 1
	for j < len(s) {
		switch s[j] {
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case '[':
			bracketDepth++
		case ']':
			if bracketDepth > 0 {
				bracketDepth--
			}
		case ' ', '\t':
			if braceDepth == 0 && bracketDepth == 0 {
				return strings.TrimSpace(s[j+1:]), true
			}
		}
		j++
	}
	return "", true
}

func formatPowerShellCWAArgValue(val string) string {
	if strings.ContainsAny(val, " \t") &&
		!strings.HasPrefix(val, `"`) && !strings.HasPrefix(val, `'`) {
		return `"` + val + `"`
	}
	return val
}

func isASCIIIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func resolvePowerShellArgsIndex(rawIdx string, n int) (int, bool) {
	idx, err := strconv.Atoi(strings.TrimSpace(rawIdx))
	if err != nil {
		return 0, false
	}
	if idx < 0 {
		idx = n + idx
	}
	if idx < 0 || idx >= n {
		return 0, false
	}
	return idx, true
}

func stripPowerShellScopePrefix(low string) string {
	for _, scope := range []string{"local:", "script:", "global:", "private:"} {
		if strings.HasPrefix(low, scope) {
			return low[len(scope):]
		}
	}
	return low
}

// matchPowerShellArgsRef matches `$args`, `@args`, `${args}`, `$local:args`,
// `${local:args}`, `$script:args`, `$global:args`, `$private:args`, optional
// `[index]` suffixes, and `$(...)` wrappers at cmdStr[start:].
func matchPowerShellArgsRef(cmdStr, low string, start int) (indexExpr string, hasIndex bool, endIdx int, ok bool) {
	if start+2 >= len(cmdStr) {
		return "", false, start, false
	}
	if cmdStr[start] == '$' && cmdStr[start+1] == '(' {
		idxExpr, hasIdx, innerEnd, innerOK := matchPowerShellArgsRef(cmdStr, low, start+2)
		if innerOK && innerEnd < len(cmdStr) && cmdStr[innerEnd] == ')' {
			return idxExpr, hasIdx, innerEnd + 1, true
		}
	}
	if cmdStr[start] != '$' && cmdStr[start] != '@' {
		return "", false, start, false
	}
	after := start + 1
	if after < len(cmdStr) && cmdStr[after] == '{' {
		endBrace := strings.IndexByte(cmdStr[after+1:], '}')
		if endBrace <= 0 {
			return "", false, start, false
		}
		innerLow := stripPowerShellScopePrefix(low[after+1 : after+1+endBrace])
		if innerLow != "args" {
			return "", false, start, false
		}
		after = after + 1 + endBrace + 1
	} else {
		remLow := low[after:]
		trimmedScope := stripPowerShellScopePrefix(remLow)
		scopeLen := len(remLow) - len(trimmedScope)
		if !strings.HasPrefix(trimmedScope, "args") {
			return "", false, start, false
		}
		after = after + scopeLen + 4
		if after < len(cmdStr) && isASCIIIdentChar(cmdStr[after]) {
			return "", false, start, false
		}
	}
	if after < len(cmdStr) && cmdStr[after] == '[' {
		endBr := strings.IndexByte(cmdStr[after+1:], ']')
		if endBr > 0 {
			return cmdStr[after+1 : after+1+endBr], true, after + 1 + endBr + 1, true
		}
	}
	return "", false, after, true
}

// substitutePowerShellCWAArgs substitutes PowerShell 7.4+ -CommandWithArgs /
// -cwa positional argument references (`$args`, `@args`, `${args}`,
// `$local:args`, `$args[0]`, `$args[-1]`, `$($args[-1])`, etc.) into cmdStr
// using byte-length-preserving ASCII casefolding.
func substitutePowerShellCWAArgs(cmdStr string, cwaArgs []string) (string, bool) {
	low := asciiLowerString(cmdStr)
	if !strings.Contains(low, "args") {
		return cmdStr, false
	}
	var b strings.Builder
	b.Grow(len(cmdStr) + 32)
	hasUnresolved := false
	writeAllArgs := func() {
		for j, v := range cwaArgs {
			if j > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(formatPowerShellCWAArgValue(v))
		}
	}
	for i := 0; i < len(cmdStr); {
		if indexExpr, hasIdx, endIdx, ok := matchPowerShellArgsRef(cmdStr, low, i); ok {
			if hasIdx {
				if idx, valid := resolvePowerShellArgsIndex(indexExpr, len(cwaArgs)); valid {
					b.WriteString(formatPowerShellCWAArgValue(cwaArgs[idx]))
					i = endIdx
					continue
				}
				if len(cwaArgs) > 0 {
					writeAllArgs()
					i = endIdx
					continue
				}
				hasUnresolved = true
				i = endIdx
				continue
			}
			if len(cwaArgs) > 0 {
				writeAllArgs()
			} else {
				hasUnresolved = true
			}
			i = endIdx
			continue
		}
		b.WriteByte(cmdStr[i])
		i++
	}
	return b.String(), hasUnresolved
}
