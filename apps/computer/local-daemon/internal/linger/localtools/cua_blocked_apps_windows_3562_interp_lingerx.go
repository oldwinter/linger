package localtools

import (
	"strings"

	"golang.org/x/text/unicode/norm"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// computeSimpleParenMatches precomputes matching `)` indices for every `(` in
// s in a single O(N) stack pass (respecting `'...'`, `"..."`, and `\` escapes)
// so Perl/Awk/Sed scanners look up balanced parens in O(1) without O(N^2)
// blowup on thousands of unmatched `system(` or `open(` calls.
func computeSimpleParenMatches(s string) []int {
	if !strings.ContainsRune(s, '(') {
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
		case '"', '\'':
			inQuote = ch
		case '(':
			stack = append(stack, i)
		case ')':
			if len(stack) > 0 {
				openIdx := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				matches[openIdx] = i
			}
		}
	}
	return matches
}

// computeSimpleBraceMatches precomputes matching `}` indices for every `{` in
// s in a single O(N) stack pass (respecting quotes and escapes).
func computeSimpleBraceMatches(s string) []int {
	if !strings.ContainsRune(s, '{') {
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
		case '"', '\'':
			inQuote = ch
		case '{':
			stack = append(stack, i)
		case '}':
			if len(stack) > 0 {
				openIdx := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				matches[openIdx] = i
			}
		}
	}
	return matches
}

// probePosixBracketSubclass checks whether s[start:] (at `[` followed by `:`,
// `.`, or `=`) forms a bounded, properly closed POSIX bracket sub-class
// (`[:digit:]`, `[.ch.]`, `[=a=]`) before any `/`, `\n`, or `]`. Returning
// matched=false prevents malformed `/[[.]/` patterns from swallowing trailing
// code to EOF.
func probePosixBracketSubclass(s string, start int, regexDelim byte) (closeBracketIdx int, matched bool) {
	n := len(s)
	if start+4 >= n || s[start] != '[' {
		return start, false
	}
	sub := s[start+1]
	if sub != ':' && sub != '.' && sub != '=' {
		return start, false
	}
	limit := min(n, start+64)
	for k := start + 2; k+1 < limit; k++ {
		c := s[k]
		if c == '\n' || c == regexDelim || c == ']' {
			return start, false
		}
		if c == sub && s[k+1] == ']' {
			if k == start+2 {
				return start, false
			}
			return k + 1, true
		}
	}
	return start, false
}

func isAwkRegexTriggerKeyword(wordLow string) bool {
	switch wordLow {
	case "print", "printf", "return", "if", "else", "while", "do", "for",
		"in", "delete", "exit", "getline", "switch", "case":
		return true
	default:
		return false
	}
}

func isPerlRegexTriggerKeyword(wordLow string) bool {
	switch wordLow {
	case "if", "unless", "while", "until", "when", "split", "grep", "map",
		"and", "or", "not", "xor", "print", "say", "return", "die", "warn",
		"elsif", "else", "for", "foreach":
		return true
	default:
		return false
	}
}

// skipPerlBareRegex consumes a bare Perl `/.../[flags]` regex literal starting
// at s[start] == '/' and returns the body, index after flags, and ok=true.
func skipPerlBareRegex(s string, start int) (body string, afterFlags int, ok bool) {
	n := len(s)
	if start >= n || s[start] != '/' {
		return "", start, false
	}
	i := start + 1
	for i < n {
		if s[i] == '\\' && i+1 < n {
			i += 2
			continue
		}
		if s[i] == '/' {
			endBody := i
			i++
			for i < n && ((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= 'A' && s[i] <= 'Z')) {
				i++
			}
			return s[start+1 : endBody], i, true
		}
		i++
	}
	return s[start+1:], n, false
}

// normalizePythonCodeForScan strips Python string literals (preserving `{...}`
// expressions inside f-strings) and `#` comments, folds `\`+`\n` physical line
// continuations, and collapses horizontal/newline whitespace around `.` so
// `os . system`, `from os import\\\nsystem as s`, and builtin aliases are
// analyzed cleanly without false positives on string literals.
func normalizePythonCodeForScan(code string) string {
	n := len(code)
	var b strings.Builder
	b.Grow(n)
	i := 0
	for i < n {
		ch := code[i]
		if ch == '#' {
			for i < n && code[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '\\' && i+1 < n {
			if code[i+1] == '\n' {
				b.WriteByte(' ')
				i += 2
				continue
			}
			if code[i+1] == '\r' && i+2 < n && code[i+2] == '\n' {
				b.WriteByte(' ')
				i += 3
				continue
			}
		}
		// Check optional string prefix (`r`, `b`, `u`, `f` and 2-char combos).
		isFStr := false
		quotePos := -1
		if ch == '\'' || ch == '"' {
			quotePos = i
		} else if (i == 0 || !isASCIIIdentChar(code[i-1])) &&
			(ch == 'f' || ch == 'F' || ch == 'r' || ch == 'R' || ch == 'b' || ch == 'B' || ch == 'u' || ch == 'U') {
			if i+1 < n && (code[i+1] == '\'' || code[i+1] == '"') {
				isFStr = ch == 'f' || ch == 'F'
				quotePos = i + 1
			} else if i+2 < n && (code[i+2] == '\'' || code[i+2] == '"') {
				c2 := code[i+1]
				if c2 == 'f' || c2 == 'F' || c2 == 'r' || c2 == 'R' || c2 == 'b' || c2 == 'B' {
					isFStr = ch == 'f' || ch == 'F' || c2 == 'f' || c2 == 'F'
					quotePos = i + 2
				}
			}
		}
		if quotePos >= 0 {
			q := code[quotePos]
			triple := quotePos+2 < n && code[quotePos+1] == q && code[quotePos+2] == q
			j := quotePos + 1
			if triple {
				j = quotePos + 3
			}
			b.WriteByte(' ')
			if isFStr {
				// Extract `{...}` expressions inside f-strings as code.
				for j < n {
					if code[j] == '\\' && j+1 < n {
						j += 2
						continue
					}
					if triple {
						if j+2 < n && code[j] == q && code[j+1] == q && code[j+2] == q {
							j += 3
							break
						}
					} else if code[j] == q {
						j++
						break
					}
					if code[j] == '{' {
						if j+1 < n && code[j+1] == '{' {
							j += 2
							continue
						}
						j++
						depth := 1
						innerQ := byte(0)
						exprStart := j
						for j < n && depth > 0 {
							c := code[j]
							if innerQ != 0 {
								if c == '\\' && j+1 < n {
									j += 2
									continue
								}
								if c == innerQ {
									innerQ = 0
								}
								j++
								continue
							}
							if c == '\'' || c == '"' {
								innerQ = c
							} else if c == '{' {
								depth++
							} else if c == '}' {
								depth--
								if depth == 0 {
									break
								}
							}
							j++
						}
						b.WriteByte(' ')
						b.WriteString(normalizePythonCodeForScan(code[exprStart:j]))
						b.WriteByte(' ')
						if j < n && code[j] == '}' {
							j++
						}
						continue
					}
					j++
				}
			} else {
				for j < n {
					if code[j] == '\\' && j+1 < n {
						j += 2
						continue
					}
					if triple {
						if j+2 < n && code[j] == q && code[j+1] == q && code[j+2] == q {
							j += 3
							break
						}
					} else if code[j] == q {
						j++
						break
					}
					j++
				}
			}
			b.WriteByte(' ')
			i = j
			continue
		}
		b.WriteByte(ch)
		i++
	}
	// Collapse whitespace around `.` in O(N) using in-place `[]byte` truncation
	// so `os . system` / `os .\nsystem` -> `os.system` without O(N^2) rebuilds.
	raw := b.String()
	if !strings.ContainsRune(raw, '.') {
		return raw
	}
	out := make([]byte, 0, len(raw))
	for k := 0; k < len(raw); k++ {
		if raw[k] == '.' {
			// Trim trailing horizontal space already written before `.`
			// ONLY when preceded by an identifier/closing bracket (not float `.5`).
			trimmedLen := len(out)
			for trimmedLen > 0 && (out[trimmedLen-1] == ' ' || out[trimmedLen-1] == '\t') {
				trimmedLen--
			}
			if trimmedLen > 0 && (isASCIIIdentChar(out[trimmedLen-1]) || out[trimmedLen-1] == ')' || out[trimmedLen-1] == ']') {
				out = out[:trimmedLen]
				out = append(out, '.')
				next := k + 1
				for next < len(raw) && (raw[next] == ' ' || raw[next] == '\t' || raw[next] == '\r' || raw[next] == '\n') {
					next++
				}
				if next < len(raw) && isASCIIIdentChar(raw[next]) {
					k = next - 1
				}
				continue
			}
		}
		out = append(out, raw[k])
	}
	return string(out)
}

func isPythonExecStdlibModuleWord(mod string) bool {
	switch mod {
	case "code", "profile", "trace", "pydoc", "pdb", "bdb", "cprofile", "doctest", "runpy", "_posixsubprocess":
		return true
	default:
		return false
	}
}

// hasPythonDangerousModuleImport detects `import <mod>` / `from <mod> import`
// for common-word stdlib executor modules (`code`, `profile`, `trace`) so
// variable names like `code = 200` stay zero-FP while importing those modules
// is blocked.
func hasPythonDangerousModuleImport(low string) bool {
	if !strings.Contains(low, "import") {
		return false
	}
	n := len(low)
	readIdent := func(pos int) (string, int) {
		end := pos
		for end < n && (isASCIIIdentChar(low[end]) || low[end] == '.') {
			end++
		}
		return low[pos:end], end
	}
	for pos := 0; pos < n; {
		if !isASCIIIdentChar(low[pos]) {
			pos++
			continue
		}
		word, end := readIdent(pos)
		pos = end
		switch word {
		case "from":
			mStart := skipASCIIHorizSpace(low, pos)
			mod, mEnd := readIdent(mStart)
			root, _, _ := strings.Cut(mod, ".")
			if isPythonExecStdlibModuleWord(root) {
				after := skipASCIIHorizSpace(low, mEnd)
				if after+6 <= n && low[after:after+6] == "import" && (after+6 == n || !isASCIIIdentChar(low[after+6])) {
					return true
				}
			}
		case "import":
			cur := pos
			for cur < n && low[cur] != '\n' && low[cur] != ';' {
				cur = skipASCIIHorizSpace(low, cur)
				if cur >= n || low[cur] == '\n' || low[cur] == ';' {
					break
				}
				mod, mEnd := readIdent(cur)
				root, _, _ := strings.Cut(mod, ".")
				if isPythonExecStdlibModuleWord(root) {
					return true
				}
				cur = mEnd
				cur = skipASCIIHorizSpace(low, cur)
				// Skip optional `as <alias>`.
				if cur+2 <= n && low[cur:cur+2] == "as" && (cur+2 == n || !isASCIIIdentChar(low[cur+2])) {
					cur = skipASCIIHorizSpace(low, cur+2)
					_, cur = readIdent(cur)
					cur = skipASCIIHorizSpace(low, cur)
				}
				if cur < n && low[cur] == ',' {
					cur++
					continue
				}
				break
			}
		}
	}
	return false
}

// pythonHasUnsafeDictLookup scopes `__dict__` inspection to subscripted or
// method-accessed `__dict__` (`__dict__[`, `__dict__.`) OR `.__dict__` on
// dangerous modules/meta-objects (including `import os as o` / `x = os`
// aliases), allowing benign `import os; class A: x=1; print(os.getcwd(), A().__dict__)`.
func pythonHasUnsafeDictLookup(low string) bool {
	if !containsIdentWord(low, "__dict__") {
		return false
	}
	if strings.Contains(low, "__dict__[") || strings.Contains(low, "__dict__.") {
		return true
	}
	dangerNames := map[string]bool{
		"os": true, "posix": true, "nt": true, "sys": true, "builtins": true,
		"__builtins__": true, "importlib": true, "subprocess": true, "pty": true,
		"ctypes": true, "asyncio": true, "__class__": true, "__base__": true,
		"__bases__": true, "__mro__": true, "__globals__": true, "__init__": true,
	}
	n := len(low)
	// Track `import <danger> as <alias>` and `<alias> = <danger>`.
	for pos := 0; pos < n; {
		if !isASCIIIdentChar(low[pos]) {
			pos++
			continue
		}
		end := pos
		for end < n && isASCIIIdentChar(low[end]) {
			end++
		}
		w := low[pos:end]
		if dangerNames[w] {
			after := skipASCIIHorizSpace(low, end)
			if after+2 < n && low[after:after+2] == "as" && !isASCIIIdentChar(low[after+2]) {
				aStart := skipASCIIHorizSpace(low, after+2)
				aEnd := aStart
				for aEnd < n && isASCIIIdentChar(low[aEnd]) {
					aEnd++
				}
				if aEnd > aStart {
					dangerNames[low[aStart:aEnd]] = true
				}
			}
			before := skipASCIIHorizSpaceBack(low, pos-1)
			if before >= 0 && low[before] == '=' && (before == 0 || low[before-1] != '=' && low[before-1] != '!' && low[before-1] != '<' && low[before-1] != '>') {
				lhsEnd := skipASCIIHorizSpaceBack(low, before-1)
				lhsStart := lhsEnd
				for lhsStart >= 0 && isASCIIIdentChar(low[lhsStart]) {
					lhsStart--
				}
				if lhsEnd >= lhsStart+1 {
					dangerNames[low[lhsStart+1:lhsEnd+1]] = true
				}
			}
		}
		pos = end
	}
	const key = "__dict__"
	for pos := 0; pos+len(key) <= n; {
		idx := strings.Index(low[pos:], key)
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + len(key)
		pos = end
		if (start > 0 && isASCIIIdentChar(low[start-1])) || (end < n && isASCIIIdentChar(low[end])) {
			continue
		}
		if start == 0 || low[start-1] != '.' {
			return true
		}
		rEnd := skipASCIIHorizSpaceBack(low, start-2)
		if rEnd < 0 || low[rEnd] == ']' {
			return true
		}
		if low[rEnd] == ')' {
			depth := 1
			openP := rEnd - 1
			for openP >= 0 && depth > 0 {
				if low[openP] == ')' {
					depth++
				} else if low[openP] == '(' {
					depth--
				}
				openP--
			}
			if depth != 0 {
				return true
			}
			openP++
			inner := low[openP+1 : rEnd]
			if containsIdentWord(inner, "lambda") {
				return true
			}
			for dn := range dangerNames {
				if containsIdentWord(inner, dn) {
					return true
				}
			}
			if openP > 0 && isASCIIIdentChar(low[openP-1]) {
				cStart := openP - 1
				for cStart >= 0 && isASCIIIdentChar(low[cStart]) {
					cStart--
				}
				callee := low[cStart+1 : openP]
				if dangerNames[callee] || callee == "type" || callee == "object" || callee == "super" {
					return true
				}
			}
			continue
		}
		if isASCIIIdentChar(low[rEnd]) {
			rStart := rEnd
			for rStart >= 0 && isASCIIIdentChar(low[rStart]) {
				rStart--
			}
			recv := low[rStart+1 : rEnd+1]
			if dangerNames[recv] {
				return true
			}
			continue
		}
		return true
	}
	return false
}

// containsPythonStandaloneBuiltinRef matches standalone Python builtin
// references (both calls like `eval(...)` and aliases like `f = exec`,
// `f = compile`, `[__import__][0]`) while excluding attribute accesses
// (`re.compile(...)`) and keyword/assignment LHS targets (`compile=True`).
func containsPythonStandaloneBuiltinRef(low, name string) bool {
	nLen := len(name)
	for pos := 0; pos+nLen <= len(low); {
		idx := strings.Index(low[pos:], name)
		if idx < 0 {
			return false
		}
		start := pos + idx
		end := start + nLen
		pos = end
		if start > 0 && isASCIIIdentChar(low[start-1]) {
			continue
		}
		if end < len(low) && isASCIIIdentChar(low[end]) {
			continue
		}
		prev := skipASCIIHorizSpaceBack(low, start-1)
		if prev >= 0 && low[prev] == '.' {
			continue
		}
		after := skipASCIIHorizSpace(low, end)
		if after < len(low) && low[after] == '=' && (after+1 >= len(low) || low[after+1] != '=') {
			continue
		}
		return true
	}
	return false
}

// analyzePosixPythonCode3562 enforces PEP 3131 NFKC identifier normalization,
// `\`+`\n` line continuations, whitespace-tolerant attribute access
// (`os . system`), builtin aliasing (`f = exec`/`eval`/`compile`/`__import__`),
// `timeit`, and context-aware `__dict__` inspection (allowing benign
// `class A: x=1; print(A().__dict__)` while blocking `os.__dict__[...]`).
func analyzePosixPythonCode3562(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	if hasNonASCIIByte(trimmed) {
		trimmed = norm.NFKC.String(trimmed)
	}
	codeOnly := normalizePythonCodeForScan(trimmed)
	low := asciiLowerString(codeOnly)
	for _, mod := range []string{
		"subprocess", "pty", "ctypes", "cffi", "win32process", "win32api", "win32com",
		"importlib", "webbrowser", "timeit",
		"pydoc", "pdb", "bdb", "cprofile", "doctest", "runpy", "_posixsubprocess",
		"__builtins__", "builtins",
		"__getattribute__", "__subclasses__", "__globals__",
		"attrgetter", "create_subprocess_shell", "create_subprocess_exec",
	} {
		if containsIdentWord(low, mod) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution module " + mod)}
		}
	}
	if hasPythonDangerousModuleImport(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python stdlib execution module import")}
	}
	if pythonHasUnsafeDictLookup(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python __dict__ dynamic lookup")}
	}
	if hasPythonDangerousFromImport(low) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python from-import process execution primitive")}
	}
	for _, attr := range []string{
		"os.system", "os.popen", "os.startfile", "os.spawn", "os.exec", "os.fork", "os.posix_spawn",
		"posix.system", "posix.popen", "posix.spawn", "posix.exec", "posix.fork", "posix.posix_spawn",
		"nt.system", "nt.popen", "nt.startfile", "nt.spawn", "nt.exec",
		"sys.modules",
	} {
		if strings.Contains(low, attr) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process execution primitive " + attr)}
		}
	}
	if containsIdentWord(low, "os") || containsIdentWord(low, "posix") || containsIdentWord(low, "nt") {
		for _, dotAttr := range []string{
			".system", ".popen", ".startfile", ".posix_spawn", ".posix_spawnp", ".forkpty",
			".execl", ".execle", ".execlp", ".execlpe", ".execv", ".execve", ".execvp", ".execvpe",
			".spawnl", ".spawnle", ".spawnlp", ".spawnlpe", ".spawnv", ".spawnve", ".spawnvp", ".spawnvpe",
		} {
			if strings.Contains(low, dotAttr) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python aliased os process primitive " + dotAttr)}
			}
		}
	}
	for _, fn := range []string{
		"system", "popen", "startfile", "spawnl", "spawnle", "spawnlp", "spawnlpe",
		"spawnv", "spawnve", "spawnvp", "spawnvpe", "execl", "execle", "execlp",
		"execlpe", "execv", "execve", "execvp", "execvpe", "fork", "forkpty",
		"posix_spawn", "posix_spawnp",
	} {
		if containsCallIdent(low, fn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python process/dynamic execution call " + fn)}
		}
	}
	for _, builtinFn := range []string{"eval", "exec", "__import__", "compile", "getattr", "globals", "locals", "vars"} {
		if containsPythonStandaloneBuiltinRef(low, builtinFn) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX python dynamic builtin " + builtinFn)}
		}
	}
	return nil
}

// extractRubyCodeRegions strips single/double quoted string literals (while
// preserving `#{...}` interpolation code inside double-quoted strings), `#`
// comments, and `/.../` regex literals so keyword/call checks never match
// plain text strings like `puts "use method(x) carefully"`.
