package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// skipPerlCallGap skips horizontal whitespace, newlines, Perl `#` comments,
// and unary `+` operators separating a Perl builtin keyword (`system`, `exec`,
// `readpipe`, `open`, `qx`) from its argument list (e.g. `system+("1Pass"."word")`
// or `system\n("1Pass"."word")`).
func skipPerlCallGap(s string, pos int) (afterPos int, sawGap bool) {
	i := pos
	n := len(s)
	for i < n {
		switch s[i] {
		case ' ', '\t', '\r', '\n':
			sawGap = true
			i++
		case '#':
			sawGap = true
			for i < n && s[i] != '\n' {
				i++
			}
		case '+':
			// Avoid swallowing `++` increment operators.
			if i+1 < n && s[i+1] == '+' {
				return i, sawGap
			}
			sawGap = true
			i++
		default:
			return i, sawGap
		}
	}
	return i, sawGap
}

func findBalancedPerlBlock(s string, openIdx int, openCh, closeCh byte) int {
	if openIdx < 0 || openIdx >= len(s) || s[openIdx] != openCh {
		return -1
	}
	depth := 0
	inQuote := byte(0)
	for i := openIdx; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(s) {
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

// inspectPerlInterpolatedString inspects double-quoted `"..."`, `qq(...)`, and
// interpolating regex bodies for embedded Perl code execution blocks such as
// `@{[ system(...) ]}`, `${\ system(...) }`, or `@{ do { ... } }` while
// leaving simple variable interpolations (`"$foo"`, `"${foo}"`) untouched.
func inspectPerlInterpolatedString(body string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth || !strings.ContainsAny(body, "@$") {
		return nil
	}
	var out []*permission.Desktop
	n := len(body)
	for i := 0; i < n; i++ {
		ch := body[i]
		if ch == '\\' && i+1 < n {
			i++
			continue
		}
		if (ch == '@' || ch == '$') && i+1 < n && body[i+1] == '{' {
			closeBrace := findBalancedPerlBlock(body, i+1, '{', '}')
			if closeBrace <= i+1 {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl interpolated code block"))
				break
			}
			inner := strings.TrimSpace(body[i+2 : closeBrace])
			// Plain `${var}` / `@{arr}` identifier interpolation is benign.
			if isValidPosixVarName(inner) {
				i = closeBrace
				continue
			}
			code := inner
			if strings.HasPrefix(code, "[") && strings.HasSuffix(code, "]") {
				code = strings.TrimSpace(code[1 : len(code)-1])
			} else if strings.HasPrefix(code, `\`) {
				code = strings.TrimSpace(code[1:])
			}
			if code != "" {
				out = append(out, analyzePosixPerlCode(code, depth+1, allowTailFallback)...)
			}
			i = closeBrace
		}
	}
	return out
}

// inspectPerlRegexCodeAssertions inspects Perl regex patterns (`m{...}`,
// `qr{...}`, `s/.../.../`, `/.../`) for `(?{...})` and `(??{...})` embedded
// code execution assertions.
func inspectPerlRegexCodeAssertions(pat string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth || !strings.Contains(pat, "(?") {
		return nil
	}
	var out []*permission.Desktop
	n := len(pat)
	for i := 0; i+2 < n; i++ {
		if pat[i] == '\\' && i+1 < n {
			i++
			continue
		}
		if pat[i] == '(' && pat[i+1] == '?' {
			braceIdx := -1
			if pat[i+2] == '{' {
				braceIdx = i + 2
			} else if i+3 < n && pat[i+2] == '?' && pat[i+3] == '{' {
				braceIdx = i + 3
			}
			if braceIdx < 0 {
				continue
			}
			closeBrace := findBalancedPerlBlock(pat, braceIdx, '{', '}')
			if closeBrace <= braceIdx {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl regex code assertion"))
				break
			}
			code := strings.TrimSpace(pat[braceIdx+1 : closeBrace])
			if code != "" {
				out = append(out, analyzePosixPerlCode(code, depth+1, allowTailFallback)...)
			}
			i = closeBrace
		}
	}
	return out
}

func isPythonExecImportSymbol(symLow string) bool {
	switch symLow {
	case "*", "system", "popen", "startfile", "fork", "forkpty",
		"posix_spawn", "posix_spawnp",
		"execl", "execle", "execlp", "execlpe", "execv", "execve", "execvp", "execvpe",
		"spawnl", "spawnle", "spawnlp", "spawnlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe",
		"create_subprocess_shell", "create_subprocess_exec", "subprocess_shell", "subprocess_exec":
		return true
	default:
		return false
	}
}

// hasPythonDangerousFromImport detects `from <os|posix|nt|asyncio> import ...`
// importing process-execution primitives (including `as` aliases and
// parenthesized multi-line import lists).
func hasPythonDangerousFromImport(low string) bool {
	if !strings.Contains(low, "from") || !strings.Contains(low, "import") {
		return false
	}
	n := len(low)
	for pos := 0; pos+4 < n; {
		idx := strings.Index(low[pos:], "from")
		if idx < 0 {
			return false
		}
		start := pos + idx
		pos = start + 4
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if pos < n && isASCIIIdentChar(low[pos]) {
			continue
		}
		modStart := skipASCIIHorizSpace(low, pos)
		modEnd := modStart
		for modEnd < n && (isASCIIIdentChar(low[modEnd]) || low[modEnd] == '.') {
			modEnd++
		}
		mod := low[modStart:modEnd]
		switch mod {
		case "os", "posix", "nt", "asyncio", "asyncio.subprocess":
		default:
			continue
		}
		impStart := skipASCIIHorizSpace(low, modEnd)
		if impStart+6 > n || low[impStart:impStart+6] != "import" || (impStart+6 < n && isASCIIIdentChar(low[impStart+6])) {
			continue
		}
		listStart := skipASCIIHorizSpace(low, impStart+6)
		listEnd := listStart
		if listStart < n && low[listStart] == '(' {
			if closeP := findBalancedParensSimple(low, listStart); closeP > listStart {
				listStart++
				listEnd = closeP
			} else {
				listEnd = n
			}
		} else {
			for listEnd < n && low[listEnd] != '\n' && low[listEnd] != ';' {
				listEnd++
			}
		}
		for _, item := range strings.Split(low[listStart:listEnd], ",") {
			fields := strings.Fields(item)
			if len(fields) > 0 && isPythonExecImportSymbol(fields[0]) {
				return true
			}
		}
	}
	return false
}

func isNodeDangerousModuleName(mod string) bool {
	modLow := strings.TrimPrefix(asciiLowerString(strings.TrimSpace(mod)), "node:")
	switch modLow {
	case "child_process", "worker_threads", "vm", "module", "inspector", "cluster":
		return true
	default:
		return false
	}
}

// rubyIOReadCallIsUnsafe checks whether any call to a Ruby IO pipe-capable read
// method (IO.read, IO.readlines, IO.foreach, IO.binread) receives a leading-`|`
// pipe command or a dynamic/interpolated/concatenated first argument, while
// allowing static file path literals even when Ruby blocks (`{|x| ...}`) appear
// elsewhere in the script.
func rubyIOReadCallIsUnsafe(code, low, ident string) bool {
	n := len(low)
	m := len(ident)
	for pos := 0; pos+m <= n; {
		idx := strings.Index(low[pos:], ident)
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + m
		pos = end
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if end < n && isASCIIIdentChar(low[end]) {
			continue
		}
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
			case ')', ',', ';', '\n', '\r', '#', '}', ']':
			default:
				return true
			}
		}
	}
	return false
}
