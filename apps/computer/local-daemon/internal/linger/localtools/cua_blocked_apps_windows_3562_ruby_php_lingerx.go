package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func extractRubyCodeRegions(code string) (codeOnly string, hasBacktickOrPctX bool) {
	n := len(code)
	var b strings.Builder
	b.Grow(n)
	for i := 0; i < n; {
		ch := code[i]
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
		if ch == '%' && i+1 < n && (code[i+1] == 'x' || code[i+1] == 'X') &&
			(i+2 < n && !isASCIIIdentChar(code[i+2])) {
			hasBacktickOrPctX = true
			i += 2
			continue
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
			continue
		}
		if ch == '"' {
			b.WriteString(`""`)
			i++
			for i < n {
				if code[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if code[i] == '#' && i+1 < n && code[i+1] == '{' {
					i += 2
					depth := 1
					start := i
					for i < n && depth > 0 {
						if code[i] == '{' {
							depth++
						} else if code[i] == '}' {
							depth--
							if depth == 0 {
								break
							}
						}
						i++
					}
					subCode, subBT := extractRubyCodeRegions(code[start:i])
					if subBT {
						hasBacktickOrPctX = true
					}
					b.WriteByte(' ')
					b.WriteString(subCode)
					b.WriteByte(' ')
					if i < n && code[i] == '}' {
						i++
					}
					continue
				}
				if code[i] == '"' {
					i++
					break
				}
				i++
			}
			continue
		}
		b.WriteByte(ch)
		i++
	}
	return b.String(), hasBacktickOrPctX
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
		"method", "public_method", "instance_method", "define_method",
		"system", "exec", "spawn", "fork", "popen", "eval", "instance_eval",
		"class_eval", "module_eval", "send", "public_send", "__send__",
	} {
		if containsIdentWord(lowCode, word) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX ruby process/dynamic execution " + word)}
		}
	}
	return nil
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
				case "system", "exec", "shell_exec", "passthru", "popen", "proc_open",
					"pcntl_exec", "eval", "assert",
					"call_user_func", "call_user_func_array",
					"forward_static_call", "forward_static_call_array",
					"array_map", "array_filter", "array_walk", "array_walk_recursive",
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
