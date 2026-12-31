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

// containsStandaloneCallIdent matches `name(` ONLY when NOT preceded by `.`
// (ignoring whitespace), so Python `compile(...)` is caught while
// `re.compile(...)` and `regex.compile(...)` remain allowed.
func containsStandaloneCallIdent(s, name string) bool {
	nLen := len(name)
	for pos := 0; pos+nLen < len(s); {
		idx := strings.Index(s[pos:], name)
		if idx < 0 {
			return false
		}
		start := pos + idx
		pos = start + nLen
		if start > 0 && isASCIIIdentChar(s[start-1]) {
			continue
		}
		if pos < len(s) && isASCIIIdentChar(s[pos]) {
			continue
		}
		prev := skipASCIIHorizSpaceBack(s, start-1)
		if prev >= 0 && s[prev] == '.' {
			continue
		}
		after := skipASCIIHorizSpace(s, pos)
		if after < len(s) && s[after] == '(' {
			return true
		}
	}
	return false
}

// containsCallIdentCaseSensitive matches `name(` with exact case (so JS
// `Function(...)` / `new Function(...)` is caught while lowercase
// `function(x){...}` remains allowed).
func containsCallIdentCaseSensitive(s, name string) bool {
	return containsCallIdent(s, name)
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

// analyzePosixNodeCode3453 inspects JavaScript/Node.js code outside string
// literals and comments so aliased `require`, computed property access on
// `require(...)`/`process`/`global`/`globalThis`/`module`, dynamic `import(`,
// case-sensitive `Function(`, `vm.runIn*`, and `child_process` are blocked
// while benign `function(x){...}`, `/foo/.exec("foobar")`, and static
// `require("path")` remain zero-FP.
func analyzePosixNodeCode3453(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	low := asciiLowerString(trimmed)
	for _, marker := range []string{
		"child_process", "execsync", "execfile", "execfilesync", "spawnsync",
		"worker_threads", "process.binding", "process._linkedbinding",
		"process.dlopen", "process.mainmodule", "process.getbuiltinmodule",
		"createrequire", "module._load", "vm.run",
		"runinthiscontext", "runinnewcontext", "runincontext",
	} {
		if strings.Contains(low, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node process/dynamic execution primitive")}
		}
	}
	// Case-sensitive `Function(` catches `Function(...)` / `new Function(...)`
	// without false-positiving lowercase `function(x){...}`.
	if containsCallIdentCaseSensitive(trimmed, "Function") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic Function() constructor")}
	}
	for _, fn := range []string{"eval", "spawn", "fork"} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic execution call " + fn)}
		}
	}
	// Bare standalone `exec(` (not preceded by `.`) is flagged; regex `.exec(`
	// (such as `/foo/.exec("foobar")` or `re.exec(...)`) is allowed when no
	// child_process/dynamic loader is present.
	if containsStandaloneCallIdent(low, "exec") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic execution call exec")}
	}

	// Single-pass code-aware scan skipping string literals and comments (while
	// still scanning template `${...}` expressions).
	n := len(trimmed)
	inQuote := byte(0)
	tplBraceDepth := 0
	for i := 0; i < n; i++ {
		ch := trimmed[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if inQuote == '`' && ch == '$' && i+1 < n && trimmed[i+1] == '{' {
				inQuote = 0
				tplBraceDepth++
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '/' && i+1 < n && trimmed[i+1] == '/' {
			for i < n && trimmed[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '/' && i+1 < n && trimmed[i+1] == '*' {
			i += 2
			for i+1 < n && !(trimmed[i] == '*' && trimmed[i+1] == '/') {
				i++
			}
			i++
			continue
		}
		if ch == '\'' || ch == '"' || ch == '`' {
			inQuote = ch
			continue
		}
		if ch == '}' && tplBraceDepth > 0 {
			tplBraceDepth--
			inQuote = '`'
			continue
		}
		if !isASCIIIdentChar(ch) || (i > 0 && isASCIIIdentChar(trimmed[i-1])) {
			continue
		}
		end := i + 1
		for end < n && isASCIIIdentChar(trimmed[end]) {
			end++
		}
		word := trimmed[i:end]
		wordLow := low[i:end]
		after := skipASCIIHorizSpace(trimmed, end)
		prevNonWS := skipASCIIHorizSpaceBack(trimmed, i-1)
		switch word {
		case "require":
			if after >= n || trimmed[after] != '(' {
				// Aliased or indirect `require` (e.g. `const r = require`).
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node aliased require reference")}
			}
			closeIdx := findBalancedParensSimple(trimmed, after)
			if closeIdx <= after {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX node require() call")}
			}
			arg := strings.TrimSpace(trimmed[after+1 : closeIdx])
			folded, ok := foldSimpleQuotedConcat(arg, false)
			if !ok {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX node require() module")}
			}
			if isNodeDangerousModuleName(folded) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous module " + folded)}
			}
			postCall := skipASCIIHorizSpace(trimmed, closeIdx+1)
			if postCall < n && trimmed[postCall] == '[' {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on require()")}
			}
		case "import":
			if after < n && trimmed[after] == '(' {
				closeIdx := findBalancedParensSimple(trimmed, after)
				if closeIdx <= after {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX node import() call")}
				}
				arg := strings.TrimSpace(trimmed[after+1 : closeIdx])
				folded, ok := foldSimpleQuotedConcat(arg, false)
				if !ok {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX node import() module")}
				}
				if isNodeDangerousModuleName(folded) {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous module " + folded)}
				}
			}
		case "process", "global", "globalThis", "module":
			if after < n && trimmed[after] == '[' {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on " + word)}
			}
		case "constructor":
			if prevNonWS >= 0 && trimmed[prevNonWS] == '.' && after < n && (trimmed[after] == '(' || trimmed[after] == '[' || trimmed[after] == '.') {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node .constructor dynamic execution")}
			}
		case "from":
			if after < n && (trimmed[after] == '\'' || trimmed[after] == '"') {
				q := trimmed[after]
				qEnd := after + 1
				for qEnd < n && trimmed[qEnd] != q {
					if trimmed[qEnd] == '\\' && qEnd+1 < n {
						qEnd += 2
						continue
					}
					qEnd++
				}
				if qEnd < n && isNodeDangerousModuleName(trimmed[after+1:qEnd]) {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node static ES import of dangerous module")}
				}
			}
		default:
			if wordLow == "function" && prevNonWS >= 0 && trimmed[prevNonWS] == '.' && word == "Function" {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic Function reference")}
			}
		}
		i = end - 1
	}
	return nil
}

// hasPHPDynamicCallableInvocation detects PHP variable function calls
// (`$fn(...)`, `${fn}(...)`, `$a[0](...)`) as well as dynamic parenthesized/
// bracketed/string callable expressions (`("sys"."tem")(...)`,
// `["sys"."tem"][0](...)`, `"system"(...)`).
func hasPHPDynamicCallableInvocation(code string) bool {
	inQuote := byte(0)
	n := len(code)
	for i := 0; i < n; i++ {
		ch := code[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
				after := skipASCIIHorizSpace(code, i+1)
				if after < n && code[after] == '(' {
					return true
				}
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch == ')' || ch == ']' {
			after := skipASCIIHorizSpace(code, i+1)
			if after < n && code[after] == '(' {
				return true
			}
			continue
		}
		if ch == '$' && i+1 < n && (isASCIIIdentChar(code[i+1]) || code[i+1] == '{') {
			j := i + 1
			for j < n && (isASCIIIdentChar(code[j]) || code[j] == '{' || code[j] == '}' || code[j] == '[' || code[j] == ']') {
				j++
			}
			after := skipASCIIHorizSpace(code, j)
			if after < n && code[after] == '(' {
				return true
			}
		}
	}
	return false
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
