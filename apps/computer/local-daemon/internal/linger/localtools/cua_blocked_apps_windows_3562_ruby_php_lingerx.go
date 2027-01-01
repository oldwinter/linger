package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type rubyLitFrame struct {
	openDelim   byte
	closeDelim  byte
	nestDepth   int
	allowInterp bool
	isRegex     bool
	inCharClass bool
	inInterp    bool
	braceDepth  int
}

func rubyPairedCloseDelim(open byte) byte {
	switch open {
	case '(':
		return ')'
	case '[':
		return ']'
	case '{':
		return '}'
	case '<':
		return '>'
	default:
		return open
	}
}

func isRubyRegexTriggerKeyword(word string) bool {
	switch word {
	case "if", "unless", "while", "until", "when", "and", "or", "not",
		"then", "do", "else", "elsif", "return", "yield", "begin",
		"rescue", "ensure", "case", "in":
		return true
	default:
		return false
	}
}

func isRubyCharLiteralStart(code string, i int) bool {
	n := len(code)
	if i+1 >= n {
		return false
	}
	next := code[i+1]
	if next == ' ' || next == '\t' || next == '\r' || next == '\n' || next == '\f' || next == '\v' {
		return false
	}
	if i > 0 {
		prev := code[i-1]
		if isASCIIIdentChar(prev) || prev == ')' || prev == ']' || prev == '}' || prev == '"' || prev == '\'' {
			return false
		}
	}
	if isASCIIIdentChar(next) && i+2 < n && isASCIIIdentChar(code[i+2]) {
		return false
	}
	return true
}

func skipRubyCharLiteral(code string, i int) int {
	n := len(code)
	j := i + 1
	if j >= n {
		return n
	}
	if code[j] != '\\' {
		return j + 1
	}
	j++
	if j >= n {
		return n
	}
	switch code[j] {
	case 'x':
		j++
		for k := 0; k < 2 && j < n; k++ {
			if _, ok := hexNibble(code[j]); !ok {
				break
			}
			j++
		}
		return j
	case 'u':
		j++
		if j < n && code[j] == '{' {
			if end := strings.IndexByte(code[j+1:], '}'); end >= 0 {
				return j + 1 + end + 1
			}
			return n
		}
		for k := 0; k < 4 && j < n; k++ {
			if _, ok := hexNibble(code[j]); !ok {
				break
			}
			j++
		}
		return j
	case 'C', 'M':
		if j+1 < n && code[j+1] == '-' {
			j += 2
			if j < n && code[j] == '\\' && j+1 < n {
				j += 2
			} else if j < n {
				j++
			}
			return j
		}
	}
	return j + 1
}

// extractRubyCodeRegions scans Ruby source in a single O(N) iterative pass
// (eliminating recursive O(N^2) rescans on unmatched `"#{` runs), properly
// lexing single/double strings, `#{...}` interpolations, `/.../` regex
// literals, `%q`/`%Q`/`%r`/`%w`/`%W`/`%i`/`%I`/`%s`/`%x` percent literals,
// `?x` character literals (`?"`), and `#` comments.
func extractRubyCodeRegions(code string) (codeOnly string, hasBacktickOrPctX bool) {
	n := len(code)
	var b strings.Builder
	b.Grow(n)
	stack := make([]rubyLitFrame, 0, 8)
	regexAllowed := true
	identThenSpace := false

	for i := 0; i < n; {
		if len(stack) > 0 && !stack[len(stack)-1].inInterp {
			f := &stack[len(stack)-1]
			ch := code[i]
			if ch == '\\' && i+1 < n {
				i += 2
				continue
			}
			if f.isRegex {
				if f.inCharClass {
					if ch == ']' {
						f.inCharClass = false
					}
					i++
					continue
				}
				if ch == '[' {
					f.inCharClass = true
					i++
					continue
				}
			}
			if f.allowInterp && ch == '#' && i+1 < n && code[i+1] == '{' {
				f.inInterp = true
				f.braceDepth = 1
				b.WriteByte(' ')
				regexAllowed = true
				identThenSpace = false
				i += 2
				continue
			}
			if f.openDelim != f.closeDelim && ch == f.openDelim {
				f.nestDepth++
				i++
				continue
			}
			if ch == f.closeDelim {
				if f.nestDepth > 0 {
					f.nestDepth--
					i++
					continue
				}
				wasRegex := f.isRegex
				stack = stack[:len(stack)-1]
				i++
				if wasRegex {
					for i < n && ((code[i] >= 'a' && code[i] <= 'z') || (code[i] >= 'A' && code[i] <= 'Z')) {
						i++
					}
				}
				regexAllowed = false
				identThenSpace = false
				continue
			}
			i++
			continue
		}

		ch := code[i]
		if ch == ' ' || ch == '\t' || ch == '\r' {
			b.WriteByte(ch)
			i++
			continue
		}
		if ch == '\n' {
			b.WriteByte(ch)
			regexAllowed = true
			identThenSpace = false
			i++
			continue
		}
		if ch == '#' {
			for i < n && code[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '`' {
			hasBacktickOrPctX = true
			i++
			continue
		}
		if ch == '{' && len(stack) > 0 && stack[len(stack)-1].inInterp {
			stack[len(stack)-1].braceDepth++
			b.WriteByte(ch)
			regexAllowed = true
			identThenSpace = false
			i++
			continue
		}
		if ch == '}' && len(stack) > 0 && stack[len(stack)-1].inInterp {
			stack[len(stack)-1].braceDepth--
			if stack[len(stack)-1].braceDepth == 0 {
				stack[len(stack)-1].inInterp = false
				b.WriteByte(' ')
				i++
				continue
			}
			b.WriteByte(ch)
			regexAllowed = true
			identThenSpace = false
			i++
			continue
		}
		if ch == '?' && isRubyCharLiteralStart(code, i) {
			b.WriteString(`""`)
			i = skipRubyCharLiteral(code, i)
			regexAllowed = false
			identThenSpace = false
			continue
		}
		if ch == '%' && i+1 < n {
			kind := code[i+1]
			if (kind == 'x' || kind == 'X') && i+2 < n && !isASCIIIdentChar(code[i+2]) {
				hasBacktickOrPctX = true
				i += 2
				continue
			}
			if (kind == 'q' || kind == 'Q' || kind == 'r' || kind == 'w' || kind == 'W' || kind == 'i' || kind == 'I' || kind == 's') &&
				i+2 < n && !isASCIIIdentChar(code[i+2]) && code[i+2] != ' ' && code[i+2] != '\t' && code[i+2] != '\n' {
				openD := code[i+2]
				b.WriteString(`""`)
				stack = append(stack, rubyLitFrame{
					openDelim:   openD,
					closeDelim:  rubyPairedCloseDelim(openD),
					allowInterp: kind == 'Q' || kind == 'r' || kind == 'W' || kind == 'I',
					isRegex:     kind == 'r',
				})
				i += 3
				continue
			}
			isBarePercentDelim := !isASCIIIdentChar(kind) && kind != ' ' && kind != '\t' && kind != '\n' && kind != '='
			if isBarePercentDelim && (regexAllowed || (identThenSpace && strings.IndexByte("([{</|!", kind) >= 0)) {
				b.WriteString(`""`)
				stack = append(stack, rubyLitFrame{
					openDelim:   kind,
					closeDelim:  rubyPairedCloseDelim(kind),
					allowInterp: true,
				})
				i += 2
				continue
			}
		}
		if ch == '\'' {
			b.WriteString(`""`)
			i++
			for i < n {
				if code[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if code[i] == '\'' {
					i++
					break
				}
				i++
			}
			regexAllowed = false
			identThenSpace = false
			continue
		}
		if ch == '"' {
			b.WriteString(`""`)
			stack = append(stack, rubyLitFrame{
				openDelim:   '"',
				closeDelim:  '"',
				allowInterp: true,
			})
			i++
			continue
		}
		if ch == '/' {
			isMethodArgRegex := identThenSpace && i+1 < n && code[i+1] != ' ' && code[i+1] != '\t' && code[i+1] != '=' && code[i+1] != '\n'
			if regexAllowed || isMethodArgRegex {
				b.WriteString(`""`)
				stack = append(stack, rubyLitFrame{
					openDelim:   '/',
					closeDelim:  '/',
					allowInterp: true,
					isRegex:     true,
				})
				i++
				continue
			}
			b.WriteByte(ch)
			regexAllowed = true
			identThenSpace = false
			i++
			continue
		}
		if isASCIIIdentChar(ch) {
			start := i
			for i < n && isASCIIIdentChar(code[i]) {
				i++
			}
			if i < n && (code[i] == '?' || code[i] == '!') {
				i++
			}
			word := code[start:i]
			b.WriteString(word)
			regexAllowed = isRubyRegexTriggerKeyword(word)
			identThenSpace = !regexAllowed && i < n && (code[i] == ' ' || code[i] == '\t')
			continue
		}
		b.WriteByte(ch)
		switch ch {
		case ')', ']', '}':
			regexAllowed = false
		default:
			regexAllowed = strings.IndexByte("=([{,;?:!~&|^+-*%<>.", ch) >= 0
		}
		identThenSpace = false
		i++
	}
	return b.String(), hasBacktickOrPctX
}

// containsRubyDangerousIdent checks for word at identifier boundaries in Ruby
// code while excluding Ruby Symbols (`:method`, not `Kernel::method`), Hash
// keys (`method: "GET"`, not `ERB::new`), and method definitions (`def method`).
func containsRubyDangerousIdent(codeOnly, lowCode, word string) bool {
	wLen := len(word)
	n := len(lowCode)
	for pos := 0; pos+wLen <= n; {
		idx := strings.Index(lowCode[pos:], word)
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + wLen
		pos = end
		if start > 0 && isASCIIIdentChar(lowCode[start-1]) {
			continue
		}
		if end < n && isASCIIIdentChar(lowCode[end]) {
			continue
		}
		// Exclude Ruby symbol `:word` (but NOT scope resolution `Kernel::word`).
		if start > 0 && codeOnly[start-1] == ':' && (start < 2 || codeOnly[start-2] != ':') {
			continue
		}
		// Exclude Ruby hash keyword key `word:` (but NOT `Mod::const`).
		if end < n && codeOnly[end] == ':' && (end+1 >= n || codeOnly[end+1] != ':') {
			continue
		}
		// Exclude `def <word>` method definitions (except metaprogramming `define_method`).
		if word != "define_method" {
			prevEnd := skipASCIIHorizSpaceBack(lowCode, start-1)
			if prevEnd >= 0 && lowCode[prevEnd] == '.' {
				recvEnd := skipASCIIHorizSpaceBack(lowCode, prevEnd-1)
				for recvEnd >= 0 && isASCIIIdentChar(lowCode[recvEnd]) {
					recvEnd--
				}
				prevEnd = skipASCIIHorizSpaceBack(lowCode, recvEnd)
			}
			if prevEnd >= 2 && lowCode[prevEnd-2:prevEnd+1] == "def" &&
				(prevEnd-2 == 0 || !isASCIIIdentChar(lowCode[prevEnd-3])) {
				continue
			}
		}
		return true
	}
	return false
}

func isRubyOpenCallUnsafe(code, low string) bool {
	n := len(low)
	for pos := 0; pos+4 <= n; {
		idx := strings.Index(low[pos:], "open")
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + 4
		pos = end
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if end < n && isASCIIIdentChar(low[end]) {
			continue
		}
		// Check receiver before `.open`.
		prev := skipASCIIHorizSpaceBack(code, start-1)
		if prev >= 0 && code[prev] == '.' {
			recvEnd := skipASCIIHorizSpaceBack(code, prev-1)
			recvStart := recvEnd
			for recvStart >= 0 && isASCIIIdentChar(low[recvStart]) {
				recvStart--
			}
			recv := low[recvStart+1 : recvEnd+1]
			// `File.open` never invokes shell pipes in Ruby.
			if recv == "file" {
				continue
			}
			if recv != "io" && recv != "kernel" {
				continue
			}
		}
		// Inspect the first argument to bare `open` / `IO.open` / `Kernel.open`.
		j := skipASCIIHorizSpace(code, end)
		if j < n && code[j] == '(' {
			j = skipASCIIHorizSpace(code, j+1)
		}
		if j >= n {
			return true
		}
		q := code[j]
		if q != '"' && q != '\'' {
			return true
		}
		closeIdx := -1
		for k := j + 1; k < n; k++ {
			if code[k] == '\\' && k+1 < n {
				k++
				continue
			}
			if code[k] == q {
				closeIdx = k
				break
			}
		}
		if closeIdx < 0 {
			return true
		}
		inner := code[j+1 : closeIdx]
		if q == '"' && (strings.ContainsRune(inner, '\\') || strings.Contains(inner, "#{")) {
			return true
		}
		if strings.HasPrefix(strings.TrimSpace(inner), "|") {
			return true
		}
		after := skipASCIIHorizSpace(code, closeIdx+1)
		if after < n {
			switch code[after] {
			case ')', ',', ';', '\n', '\r', '#', '}', ']', '{':
			default:
				return true
			}
		}
	}
	return false
}

// analyzePosixRubyCode3562 scans Ruby code outside string literals and comments
// (still inspecting `#{...}` interpolations), catching parentheseless method
// lookups (`method "sys"+"tem"`, `send`, `system`, `exec`, `spawn`) while
// keeping `File.open("README.md") { |f| puts f.gets }` and string literals
// containing `method(x)` zero-FP.
func analyzePosixRubyCode3562(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	codeOnly, hasBT := extractRubyCodeRegions(trimmed)
	if hasBT {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby backtick/%x command execution")}
	}
	lowCode := asciiLowerString(codeOnly)
	lowRaw := asciiLowerString(trimmed)
	for _, marker := range []string{
		"open3", "io.popen", "io.sysopen", "pty", "fiddle", "win32ole", "const_get",
		"kernel.method", "kernel.public_method", "kernel.exec", "kernel.system",
		"process.spawn", "process.exec", "process.fork",
	} {
		if strings.Contains(lowCode, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution primitive")}
		}
	}
	for _, ioRead := range []string{"io.read", "io.readlines", "io.foreach", "io.binread"} {
		if strings.Contains(lowCode, ioRead) && rubyIOReadCallIsUnsafe(trimmed, lowRaw, ioRead) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby piped/dynamic " + ioRead + " command execution")}
		}
	}
	if strings.Contains(lowCode, "open") && isRubyOpenCallUnsafe(trimmed, lowRaw) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby piped/dynamic open command execution")}
	}
	for _, word := range []string{
		"erb",
		"method", "public_method", "instance_method", "define_method",
		"system", "exec", "spawn", "fork", "popen", "eval", "instance_eval",
		"class_eval", "module_eval", "send", "public_send", "__send__",
	} {
		if containsRubyDangerousIdent(codeOnly, lowCode, word) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution " + word)}
		}
	}
	return nil
}

func isPHPSafeStaticCallbackArg(raw string) bool {
	s := strings.TrimSpace(raw)
	for len(s) > 0 {
		next := skipPHPSpaceAndComments(s, 0)
		if next == 0 {
			break
		}
		s = strings.TrimSpace(s[next:])
	}
	if s == "" {
		return false
	}
	if strings.EqualFold(s, "null") {
		return true
	}
	if len(s) < 2 || (s[0] != '\'' && s[0] != '"') || s[len(s)-1] != s[0] {
		return false
	}
	q := s[0]
	inner := s[1 : len(s)-1]
	if strings.IndexByte(inner, q) >= 0 || strings.IndexByte(inner, '\\') >= 0 {
		return false
	}
	if q == '"' && strings.ContainsAny(inner, "${") {
		return false
	}
	fn := asciiLowerString(strings.TrimPrefix(strings.TrimSpace(inner), `\`))
	switch fn {
	case "trim", "ltrim", "rtrim", "strtolower", "strtoupper",
		"intval", "floatval", "strval", "boolval", "abs", "strlen",
		"is_string", "is_int", "is_integer", "is_numeric", "is_array",
		"is_bool", "is_null", "is_float", "is_scalar", "is_finite", "is_nan",
		"htmlspecialchars", "urlencode", "urldecode", "rawurlencode", "rawurldecode",
		"json_encode", "json_decode", "basename", "dirname", "strip_tags",
		"addslashes", "stripslashes", "nl2br", "ucfirst", "ucwords", "lcfirst",
		"md5", "sha1", "crc32", "round", "floor", "ceil", "count", "sizeof",
		"ctype_alpha", "ctype_alnum", "ctype_digit", "ctype_space",
		"ctype_lower", "ctype_upper", "str_rot13", "strrev", "ord", "chr":
		return true
	default:
		return false
	}
}

func splitPHPTopLevelArgs(inner string) []string {
	var args []string
	start := 0
	parenD := 0
	brackD := 0
	braceD := 0
	inQuote := byte(0)
	n := len(inner)
	for i := 0; i < n; i++ {
		ch := inner[i]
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
		if (ch == '/' && i+1 < n && (inner[i+1] == '*' || inner[i+1] == '/')) ||
			(ch == '#' && !(i+1 < n && inner[i+1] == '[')) {
			i = skipPHPSpaceAndComments(inner, i) - 1
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			parenD++
		case ')':
			if parenD > 0 {
				parenD--
			}
		case '[':
			brackD++
		case ']':
			if brackD > 0 {
				brackD--
			}
		case '{':
			braceD++
		case '}':
			if braceD > 0 {
				braceD--
			}
		case ',':
			if parenD == 0 && brackD == 0 && braceD == 0 {
				args = append(args, strings.TrimSpace(inner[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(inner[start:]); tail != "" {
		args = append(args, tail)
	}
	return args
}

// skipPHPSpaceAndComments advances past ASCII whitespace, newlines, `/*...*/`
// block comments, and `//` / `#` line comments so PHP bypasses such as
// `system/*comment*/("1Password")` and `("sys"."tem")\n("1Password")` are
// normalized cleanly.
func skipPHPSpaceAndComments(s string, pos int) int {
	n := len(s)
	for pos < n {
		switch s[pos] {
		case ' ', '\t', '\r', '\n':
			pos++
		case '/':
			if pos+1 < n && s[pos+1] == '*' {
				pos += 2
				for pos+1 < n && !(s[pos] == '*' && s[pos+1] == '/') {
					pos++
				}
				if pos+1 < n {
					pos += 2
				} else {
					return n
				}
			} else if pos+1 < n && s[pos+1] == '/' {
				pos += 2
				for pos < n && s[pos] != '\n' {
					pos++
				}
			} else {
				return pos
			}
		case '#':
			if pos+1 < n && s[pos+1] == '[' {
				return pos
			}
			pos++
			for pos < n && s[pos] != '\n' {
				pos++
			}
		default:
			return pos
		}
	}
	return pos
}

// analyzePosixPHPCode3562 scans PHP code outside string literals and comments,
// catching inline `/*...*/` comments and newlines between callables and `(`,
// dynamic callable invocations (`("sys"."tem")\n(...)`, `$fn\n(...)`), and
// callback-invoking sinks (`array_map`, `array_filter`, `array_walk`, `usort`,
// `call_user_func`, `preg_replace_callback`, etc.).
func analyzePosixPHPCode3562(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	n := len(trimmed)
	var parenMatches []int
	inQuote := byte(0)
	for i := 0; i < n; i++ {
		ch := trimmed[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
				after := skipPHPSpaceAndComments(trimmed, i+1)
				if after < n && trimmed[after] == '(' {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php string callable invocation")}
				}
			}
			continue
		}
		if ch == '/' && i+1 < n && (trimmed[i+1] == '*' || trimmed[i+1] == '/') {
			i = skipPHPSpaceAndComments(trimmed, i) - 1
			continue
		}
		if ch == '#' && !(i+1 < n && trimmed[i+1] == '[') {
			for i < n && trimmed[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '`' {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php backtick command execution")}
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == ')' || ch == ']' {
			after := skipPHPSpaceAndComments(trimmed, i+1)
			if after < n && trimmed[after] == '(' {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php dynamic callable invocation")}
			}
			continue
		}
		if ch == '$' && i+1 < n && (isASCIIIdentChar(trimmed[i+1]) || trimmed[i+1] == '{') {
			j := i + 1
			for j < n && (isASCIIIdentChar(trimmed[j]) || trimmed[j] == '{' || trimmed[j] == '}' || trimmed[j] == '[' || trimmed[j] == ']') {
				j++
			}
			after := skipPHPSpaceAndComments(trimmed, j)
			if after < n && trimmed[after] == '(' {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php variable function invocation")}
			}
			i = j - 1
			continue
		}
		if isASCIIIdentChar(ch) && (i == 0 || !isASCIIIdentChar(trimmed[i-1])) {
			end := i + 1
			for end < n && isASCIIIdentChar(trimmed[end]) {
				end++
			}
			after := skipPHPSpaceAndComments(trimmed, end)
			if after < n && trimmed[after] == '(' {
				wordLow := asciiLowerString(trimmed[i:end])
				switch wordLow {
				case "array_filter", "array_map":
					if parenMatches == nil {
						parenMatches = computeSimpleParenMatches(trimmed)
					}
					closeIdx := -1
					if after < len(parenMatches) {
						closeIdx = parenMatches[after]
					}
					if closeIdx <= after {
						return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX php " + wordLow + " call")}
					}
					callArgs := splitPHPTopLevelArgs(trimmed[after+1 : closeIdx])
					if wordLow == "array_filter" && (len(callArgs) == 1 || (len(callArgs) >= 2 && isPHPSafeStaticCallbackArg(callArgs[1]))) {
						break
					}
					if wordLow == "array_map" && len(callArgs) >= 1 && isPHPSafeStaticCallbackArg(callArgs[0]) {
						break
					}
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php process/dynamic execution call " + wordLow)}
				case "system", "exec", "shell_exec", "passthru", "popen", "proc_open",
					"pcntl_exec", "eval", "assert",
					"call_user_func", "call_user_func_array",
					"forward_static_call", "forward_static_call_array",
					"array_walk", "array_walk_recursive",
					"array_reduce", "usort", "uasort", "uksort",
					"array_uintersect", "array_udiff",
					"preg_replace", "preg_replace_callback", "preg_replace_callback_array",
					"register_shutdown_function", "register_tick_function",
					"set_error_handler", "set_exception_handler", "ob_start",
					"iterator_apply", "spl_autoload_register",
					"reflectionfunction", "fromcallable", "create_function",
					"com", "dotnet":
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX php process/dynamic execution call " + wordLow)}
				}
			}
			i = end - 1
		}
	}
	return nil
}
