package localtools

import (
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type nodeJSTokKind uint8

const (
	nodeJSTokIdent nodeJSTokKind = iota
	nodeJSTokString
	nodeJSTokNumber
	nodeJSTokRegex
	nodeJSTokPunct
)

type nodeJSToken struct {
	kind nodeJSTokKind
	val  string
}

func decodeJSUnicodeEscape(s string, pos int) (r rune, nextPos int, ok bool) {
	if pos+2 >= len(s) || s[pos] != '\\' || s[pos+1] != 'u' {
		return 0, pos, false
	}
	if s[pos+2] == '{' {
		end := strings.IndexByte(s[pos+3:], '}')
		if end <= 0 || end > 8 {
			return 0, pos, false
		}
		var val rune
		for k := pos + 3; k < pos+3+end; k++ {
			d, valid := hexNibble(s[k])
			if !valid {
				return 0, pos, false
			}
			val = val*16 + rune(d)
		}
		if !utf8.ValidRune(val) {
			return 0, pos, false
		}
		return val, pos + 3 + end + 1, true
	}
	if pos+6 > len(s) {
		return 0, pos, false
	}
	var val rune
	for k := pos + 2; k < pos+6; k++ {
		d, valid := hexNibble(s[k])
		if !valid {
			return 0, pos, false
		}
		val = val*16 + rune(d)
	}
	if !utf8.ValidRune(val) {
		return 0, pos, false
	}
	return val, pos + 6, true
}

func isNodeJSIdentStart(ch byte) bool {
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' || ch == '$'
}

func isNodeJSIdentPart(ch byte) bool {
	return isNodeJSIdentStart(ch) || (ch >= '0' && ch <= '9')
}

func jsRegexAllowedAfterKeyword(word string) bool {
	switch word {
	case "return", "throw", "case", "in", "of", "typeof", "void", "delete",
		"new", "yield", "await", "do", "else", "instanceof":
		return true
	default:
		return false
	}
}

// lexNodeJSCodeTokens performs a single-pass O(N) JavaScript tokenization that:
//   - decodes `\uXXXX` and `\u{X...}` inside identifiers and string literals,
//   - skips `//` and `/*...*/` comments and all whitespace/newlines,
//   - lexes regex literals `/.../[flags]` (so `/'/` never desyncs quotes), and
//   - recursively tokenizes `${...}` expressions inside template literals.
func lexNodeJSCodeTokens(code string) []nodeJSToken {
	n := len(code)
	toks := make([]nodeJSToken, 0, min(n/4+4, 256))
	regexAllowed := true
	tplBraceStack := make([]int, 0, 4)

	lexTemplateTail := func(start int) int {
		i := start
		var lit strings.Builder
		for i < n {
			ch := code[i]
			if ch == '\\' && i+1 < n {
				if r, nextP, ok := decodeJSUnicodeEscape(code, i); ok {
					lit.WriteRune(r)
					i = nextP
					continue
				}
				lit.WriteByte(code[i+1])
				i += 2
				continue
			}
			if ch == '$' && i+1 < n && code[i+1] == '{' {
				toks = append(toks, nodeJSToken{kind: nodeJSTokString, val: lit.String()})
				toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: "${"})
				tplBraceStack = append(tplBraceStack, 1)
				regexAllowed = true
				return i + 2
			}
			if ch == '`' {
				toks = append(toks, nodeJSToken{kind: nodeJSTokString, val: lit.String()})
				regexAllowed = false
				return i + 1
			}
			lit.WriteByte(ch)
			i++
		}
		toks = append(toks, nodeJSToken{kind: nodeJSTokString, val: lit.String()})
		return n
	}

	for i := 0; i < n; {
		ch := code[i]
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			i++
			continue
		}
		if ch == '/' && i+1 < n && code[i+1] == '/' {
			i += 2
			for i < n && code[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '/' && i+1 < n && code[i+1] == '*' {
			i += 2
			for i+1 < n && !(code[i] == '*' && code[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			} else {
				i = n
			}
			continue
		}
		if ch == '/' && regexAllowed {
			j := i + 1
			inClass := false
			for j < n {
				c := code[j]
				if c == '\\' && j+1 < n {
					j += 2
					continue
				}
				if inClass {
					if c == ']' {
						inClass = false
					}
					j++
					continue
				}
				if c == '[' {
					inClass = true
					j++
					continue
				}
				if c == '/' {
					j++
					for j < n && ((code[j] >= 'a' && code[j] <= 'z') || (code[j] >= 'A' && code[j] <= 'Z')) {
						j++
					}
					break
				}
				if c == '\n' {
					break
				}
				j++
			}
			toks = append(toks, nodeJSToken{kind: nodeJSTokRegex, val: code[i:j]})
			regexAllowed = false
			i = j
			continue
		}
		if ch == '\'' || ch == '"' {
			q := ch
			i++
			var lit strings.Builder
			for i < n {
				c := code[i]
				if c == '\\' && i+1 < n {
					if r, nextP, ok := decodeJSUnicodeEscape(code, i); ok {
						lit.WriteRune(r)
						i = nextP
						continue
					}
					if code[i+1] == 'x' && i+3 < n {
						d1, ok1 := hexNibble(code[i+2])
						d2, ok2 := hexNibble(code[i+3])
						if ok1 && ok2 {
							lit.WriteByte(d1*16 + d2)
							i += 4
							continue
						}
					}
					switch code[i+1] {
					case 'n':
						lit.WriteByte('\n')
					case 'r':
						lit.WriteByte('\r')
					case 't':
						lit.WriteByte('\t')
					default:
						lit.WriteByte(code[i+1])
					}
					i += 2
					continue
				}
				if c == q {
					i++
					break
				}
				lit.WriteByte(c)
				i++
			}
			toks = append(toks, nodeJSToken{kind: nodeJSTokString, val: lit.String()})
			regexAllowed = false
			continue
		}
		if ch == '`' {
			i = lexTemplateTail(i + 1)
			continue
		}
		if isNodeJSIdentStart(ch) || (ch == '\\' && i+1 < n && code[i+1] == 'u') {
			var ident strings.Builder
			j := i
			for j < n {
				if isNodeJSIdentPart(code[j]) {
					ident.WriteByte(code[j])
					j++
					continue
				}
				if code[j] == '\\' && j+1 < n && code[j+1] == 'u' {
					if r, nextP, ok := decodeJSUnicodeEscape(code, j); ok {
						ident.WriteRune(r)
						j = nextP
						continue
					}
				}
				break
			}
			if j > i {
				word := ident.String()
				toks = append(toks, nodeJSToken{kind: nodeJSTokIdent, val: word})
				regexAllowed = jsRegexAllowedAfterKeyword(word)
				i = j
				continue
			}
		}
		if ch >= '0' && ch <= '9' {
			j := i + 1
			for j < n && (isNodeJSIdentPart(code[j]) || code[j] == '.') {
				j++
			}
			toks = append(toks, nodeJSToken{kind: nodeJSTokNumber, val: code[i:j]})
			regexAllowed = false
			i = j
			continue
		}
		// Template expression brace tracking.
		if ch == '{' && len(tplBraceStack) > 0 {
			tplBraceStack[len(tplBraceStack)-1]++
		} else if ch == '}' && len(tplBraceStack) > 0 {
			tplBraceStack[len(tplBraceStack)-1]--
			if tplBraceStack[len(tplBraceStack)-1] == 0 {
				tplBraceStack = tplBraceStack[:len(tplBraceStack)-1]
				toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: "}"})
				i = lexTemplateTail(i + 1)
				continue
			}
		}
		// Multi-char punctuation: `?.`, `=>`, `++`, `--`.
		if ch == '?' && i+1 < n && code[i+1] == '.' && !(i+2 < n && code[i+2] >= '0' && code[i+2] <= '9') {
			toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: "?."})
			regexAllowed = false
			i += 2
			continue
		}
		if ch == '=' && i+1 < n && code[i+1] == '>' {
			toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: "=>"})
			regexAllowed = true
			i += 2
			continue
		}
		if (ch == '+' && i+1 < n && code[i+1] == '+') || (ch == '-' && i+1 < n && code[i+1] == '-') {
			toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: code[i : i+2]})
			regexAllowed = false
			i += 2
			continue
		}
		p := string(ch)
		toks = append(toks, nodeJSToken{kind: nodeJSTokPunct, val: p})
		switch ch {
		case ')', ']', '}':
			regexAllowed = false
		default:
			regexAllowed = true
		}
		i++
	}
	return toks
}

func nodeJSPrecomputeDelims(toks []nodeJSToken) (parenClose []int, parenOpen []int, brackClose []int) {
	n := len(toks)
	parenClose = make([]int, n)
	parenOpen = make([]int, n)
	brackClose = make([]int, n)
	for i := range n {
		parenClose[i] = -1
		parenOpen[i] = -1
		brackClose[i] = -1
	}
	var pStack, bStack []int
	for i, tk := range toks {
		if tk.kind != nodeJSTokPunct {
			continue
		}
		switch tk.val {
		case "(":
			pStack = append(pStack, i)
		case ")":
			if len(pStack) > 0 {
				o := pStack[len(pStack)-1]
				pStack = pStack[:len(pStack)-1]
				parenClose[o] = i
				parenOpen[i] = o
			}
		case "[":
			bStack = append(bStack, i)
		case "]":
			if len(bStack) > 0 {
				o := bStack[len(bStack)-1]
				bStack = bStack[:len(bStack)-1]
				brackClose[o] = i
			}
		}
	}
	return parenClose, parenOpen, brackClose
}

func isNodeJSDangerousPropName(nameLow string) bool {
	switch nameLow {
	case "constructor", "__proto__", "prototype",
		"getbuiltinmodule", "_linkedbinding", "dlopen", "mainmodule", "_load", "binding",
		"execsync", "execfile", "execfilesync", "spawnsync", "createrequire",
		"child_process", "worker_threads", "runinthiscontext", "runinnewcontext", "runincontext",
		"eval", "function", "require":
		return true
	default:
		return false
	}
}

func isNodeJSPropAccessBracket(toks []nodeJSToken, brIdx int) bool {
	if brIdx == 0 {
		return false
	}
	prev := toks[brIdx-1]
	if prev.kind == nodeJSTokPunct {
		return prev.val == ")" || prev.val == "]" || prev.val == "?."
	}
	if prev.kind == nodeJSTokIdent {
		switch prev.val {
		case "return", "throw", "case", "in", "of", "typeof", "void", "delete",
			"new", "yield", "await", "do", "else", "const", "let", "var", "instanceof":
			return false
		default:
			return true
		}
	}
	return false
}

func isNodeJSBenignFunctionRef(toks []nodeJSToken, i int) bool {
	n := len(toks)
	hasNext := i+1 < n
	next := nodeJSToken{}
	if hasNext {
		next = toks[i+1]
	}
	nextIsAccessOrCall := hasNext && next.kind == nodeJSTokPunct && (next.val == "(" || next.val == "[" || next.val == "." || next.val == "?.")
	if i > 0 && toks[i-1].kind == nodeJSTokIdent && (toks[i-1].val == "instanceof" || toks[i-1].val == "typeof") {
		return !nextIsAccessOrCall
	}
	if hasNext && next.kind == nodeJSTokPunct && next.val == "." && i+2 < n && toks[i+2].kind == nodeJSTokIdent {
		prop := toks[i+2].val
		afterProp := i + 3
		afterIsAccessOrCall := afterProp < n && toks[afterProp].kind == nodeJSTokPunct &&
			(toks[afterProp].val == "(" || toks[afterProp].val == "[" || toks[afterProp].val == "." || toks[afterProp].val == "?.")
		if (prop == "prototype" || prop == "length" || prop == "name") && !afterIsAccessOrCall {
			return true
		}
	}
	return false
}

func isNodeJSSensitiveGlobalValueEscape(toks []nodeJSToken, i int) bool {
	n := len(toks)
	hasNext := i+1 < n
	next := nodeJSToken{}
	if hasNext {
		next = toks[i+1]
	}
	// Static member access (`process.env`, `globalThis?.foo`) is handled separately.
	if hasNext && next.kind == nodeJSTokPunct && (next.val == "." || next.val == "?.") {
		return false
	}
	// `typeof process` is safe.
	if i > 0 && toks[i-1].kind == nodeJSTokIdent && toks[i-1].val == "typeof" {
		return false
	}
	// Direct alias `const p = process` and object destructuring `const { env } = process`
	// are explicitly tracked / validated below.
	if i >= 2 && toks[i-1].kind == nodeJSTokPunct && toks[i-1].val == "=" {
		if toks[i-2].kind == nodeJSTokIdent || (toks[i-2].kind == nodeJSTokPunct && toks[i-2].val == "}") {
			if !hasNext || (next.kind == nodeJSTokPunct && (next.val == ";" || next.val == "," || next.val == ")")) {
				return false
			}
		}
	}
	// Boolean / equality guards (`if (process)`, `process && process.version`, `process !== undefined`).
	if hasNext && next.kind == nodeJSTokPunct && (next.val == "&" || next.val == "|" || next.val == "=" || next.val == "!" || next.val == "?") {
		return false
	}
	if i > 0 && toks[i-1].kind == nodeJSTokPunct && toks[i-1].val == "(" &&
		hasNext && next.kind == nodeJSTokPunct && next.val == ")" {
		if i >= 2 && toks[i-2].kind == nodeJSTokIdent && (toks[i-2].val == "if" || toks[i-2].val == "while" || toks[i-2].val == "Boolean") {
			return false
		}
		// Function call / IIFE argument `((p)=>...)(process)`, `fn(process)`.
		return true
	}
	// Array literal `[process]`, object literal `{p: process}`, arrow/return `=> process` / `return process`, multi-arg `fn(a, process)`.
	if i > 0 {
		prev := toks[i-1]
		if prev.kind == nodeJSTokPunct && (prev.val == "[" || prev.val == "," || prev.val == ":" || prev.val == "(" || prev.val == "=>") {
			return true
		}
		if prev.kind == nodeJSTokIdent && prev.val == "return" {
			return true
		}
	}
	return false
}

func nodeJSFoldStaticStringTokens(toks []nodeJSToken) (string, bool) {
	if len(toks) == 0 {
		return "", false
	}
	var b strings.Builder
	expectStr := true
	for _, tk := range toks {
		if expectStr {
			if tk.kind != nodeJSTokString {
				return "", false
			}
			b.WriteString(tk.val)
			expectStr = false
			continue
		}
		if tk.kind != nodeJSTokPunct || tk.val != "+" {
			return "", false
		}
		expectStr = true
	}
	if expectStr {
		return "", false
	}
	return b.String(), true
}

func nodeJSIsObjectPropKey(toks []nodeJSToken, i int) bool {
	if i+1 >= len(toks) || toks[i+1].kind != nodeJSTokPunct || toks[i+1].val != ":" {
		return false
	}
	if i == 0 {
		return false
	}
	prev := toks[i-1]
	return prev.kind == nodeJSTokPunct && (prev.val == "{" || prev.val == ",")
}

func nodeJSIsMemberAccess(toks []nodeJSToken, i int) bool {
	if i == 0 {
		return false
	}
	prev := toks[i-1]
	return prev.kind == nodeJSTokPunct && (prev.val == "." || prev.val == "?.")
}

func nodeJSNextIsComputedBracket(toks []nodeJSToken, afterIdx int) (bracketIdx int, ok bool) {
	if afterIdx < len(toks) && toks[afterIdx].kind == nodeJSTokPunct && toks[afterIdx].val == "[" {
		return afterIdx, true
	}
	if afterIdx+1 < len(toks) &&
		toks[afterIdx].kind == nodeJSTokPunct && toks[afterIdx].val == "?." &&
		toks[afterIdx+1].kind == nodeJSTokPunct && toks[afterIdx+1].val == "[" {
		return afterIdx + 1, true
	}
	return -1, false
}

// analyzePosixNodeCode3562 analyzes tokenized JavaScript/Node.js code, closing
// variable aliases (`const p = process`, `const F = Function`, `const e = eval`,
// `const r = require`), `\uXXXX`/`\u{...}` identifier escapes, optional chaining
// `?.[` and newline indexing, and regex literal quote desyncs (`/'/`), while
// keeping benign `require.resolve`, `require.cache`, `{ require: true }`,
// `cfg.require`, `require("./package.json")["name"]`, `{ process: [1,2] }`,
// `obj.process[0]`, and strings mentioning `eval`/`Function` zero-FP.
func analyzePosixNodeCode3562(code string) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	toks := lexNodeJSCodeTokens(trimmed)
	if len(toks) == 0 {
		return nil
	}
	parenClose, parenOpen, brackClose := nodeJSPrecomputeDelims(toks)
	sensitiveObjs := map[string]string{
		"process":    "process",
		"global":     "global",
		"globalThis": "globalThis",
		"module":     "module",
	}
	n := len(toks)
	for i := 0; i < n; i++ {
		tk := toks[i]
		// Inspect computed property brackets (`expr[key]`) on any receiver for
		// folded dangerous keys (e.g. `(()=>{})["construc"+"tor"]`) or dynamic
		// keys on function expressions / curried double calls.
		if tk.kind == nodeJSTokPunct && tk.val == "[" && isNodeJSPropAccessBracket(toks, i) {
			brClose := brackClose[i]
			if brClose > i+1 {
				if folded, ok := nodeJSFoldStaticStringTokens(toks[i+1 : brClose]); ok {
					if isNodeJSDangerousPropName(asciiLowerString(folded)) {
						return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed dangerous property [" + folded + "]")}
					}
				} else {
					recvIdx := i - 1
					if recvIdx > 0 && toks[recvIdx].kind == nodeJSTokPunct && toks[recvIdx].val == "?." {
						recvIdx--
					}
					if recvIdx >= 0 && toks[recvIdx].kind == nodeJSTokPunct && toks[recvIdx].val == ")" {
						if openP := parenOpen[recvIdx]; openP >= 0 {
							for k := openP + 1; k < recvIdx; k++ {
								if (toks[k].kind == nodeJSTokPunct && toks[k].val == "=>") ||
									(toks[k].kind == nodeJSTokIdent && toks[k].val == "function") {
									return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic computed property on function expression")}
								}
							}
						}
					}
					if brClose+1 < n && toks[brClose+1].kind == nodeJSTokPunct && toks[brClose+1].val == "(" {
						if callClose := parenClose[brClose+1]; callClose > brClose+1 && callClose+1 < n &&
							toks[callClose+1].kind == nodeJSTokPunct && toks[callClose+1].val == "(" {
							return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic curried computed call")}
						}
					}
				}
			}
			continue
		}
		if tk.kind != nodeJSTokIdent {
			continue
		}
		word := tk.val
		wordLow := asciiLowerString(word)
		isKey := nodeJSIsObjectPropKey(toks, i)
		isMember := nodeJSIsMemberAccess(toks, i)
		hasNext := i+1 < n
		next := nodeJSToken{}
		if hasNext {
			next = toks[i+1]
		}

		// Member receiver identity when preceded by `.` or `?.`.
		recvSensitive := ""
		if isMember && i >= 2 && toks[i-2].kind == nodeJSTokIdent {
			recvSensitive = sensitiveObjs[toks[i-2].val]
		}

		// Dangerous process/VM/module primitives anywhere in code tokens.
		if !isKey {
			switch wordLow {
			case "child_process", "worker_threads",
				"execsync", "execfile", "execfilesync", "spawnsync",
				"createrequire", "runinthiscontext", "runinnewcontext", "runincontext":
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node process/dynamic execution primitive " + word)}
			}
			if isMember {
				switch wordLow {
				case "binding", "_linkedbinding", "dlopen", "mainmodule", "getbuiltinmodule", "_load":
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous member ." + word)}
				case "constructor":
					if hasNext && next.kind == nodeJSTokPunct && (next.val == "(" || next.val == "[" || next.val == "." || next.val == "?.") {
						return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node .constructor dynamic execution")}
					}
				}
				if recvSensitive != "" {
					switch word {
					case "eval", "Function", "require":
						return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node sensitive object ." + word)}
					case "process", "global", "globalThis", "module":
						if _, ok := nodeJSNextIsComputedBracket(toks, i+1); ok {
							return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on " + word)}
						}
						// Track `const p = globalThis.process` style aliasing.
						if i >= 4 && toks[i-3].kind == nodeJSTokPunct && toks[i-3].val == "=" && toks[i-4].kind == nodeJSTokIdent &&
							(!hasNext || (next.kind == nodeJSTokPunct && (next.val == ";" || next.val == "," || next.val == ")"))) {
							sensitiveObjs[toks[i-4].val] = word
						}
					}
				}
				if i >= 2 && toks[i-2].kind == nodeJSTokIdent && asciiLowerString(toks[i-2].val) == "vm" && strings.HasPrefix(wordLow, "run") {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node vm.run dynamic execution")}
				}
				continue
			}
		} else {
			continue
		}

		// Case-sensitive `Function` (catches `Function(...)`, `new Function`,
		// `const F = Function`, `\u0046unction`, while allowing `fn instanceof Function`,
		// `typeof Function`, and non-call `Function.prototype`/`length`/`name` checks).
		if word == "Function" {
			if isNodeJSBenignFunctionRef(toks, i) {
				continue
			}
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic Function reference")}
		}
		// Standalone `eval` (catches `eval(...)`, `const e = eval`, `(0, eval)(...)`, `ev\u0061l`).
		if word == "eval" {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic eval reference")}
		}
		// Standalone `spawn(` / `fork(` / `exec(`.
		if (wordLow == "spawn" || wordLow == "fork" || wordLow == "exec") &&
			hasNext && next.kind == nodeJSTokPunct && next.val == "(" {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dynamic execution call " + word)}
		}
		// `require` handling: allow `require("safe")`, `require.resolve(...)`,
		// `require.cache`, and `require("./file.json")["staticKey"]`; block aliases,
		// dynamic modules, dangerous modules, and unsafe computed access.
		if word == "require" {
			if hasNext && next.kind == nodeJSTokPunct && next.val == "(" {
				closeIdx := parenClose[i+1]
				if closeIdx <= i+1 {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX node require() call")}
				}
				folded, ok := nodeJSFoldStaticStringTokens(toks[i+2 : closeIdx])
				if !ok {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX node require() module")}
				}
				if isNodeDangerousModuleName(folded) {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous module " + folded)}
				}
				if brIdx, isBr := nodeJSNextIsComputedBracket(toks, closeIdx+1); isBr {
					brClose := brackClose[brIdx]
					isSafeJSONProp := false
					if strings.HasSuffix(asciiLowerString(folded), ".json") && brClose == brIdx+2 {
						inner := toks[brIdx+1]
						if inner.kind == nodeJSTokNumber || (inner.kind == nodeJSTokString &&
							inner.val != "constructor" && inner.val != "__proto__" && inner.val != "prototype") {
							isSafeJSONProp = true
						}
					}
					if !isSafeJSONProp {
						return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on require()")}
					}
				}
				continue
			}
			if hasNext && next.kind == nodeJSTokPunct && next.val == "." && i+2 < n && toks[i+2].kind == nodeJSTokIdent {
				prop := toks[i+2].val
				if prop == "resolve" && i+3 < n && toks[i+3].kind == nodeJSTokPunct && toks[i+3].val == "(" {
					continue
				}
				if prop == "cache" {
					if _, isBr := nodeJSNextIsComputedBracket(toks, i+3); !isBr {
						continue
					}
				}
			}
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node aliased or indirect require reference")}
		}
		if word == "import" {
			if hasNext && next.kind == nodeJSTokPunct && next.val == "(" {
				closeIdx := parenClose[i+1]
				if closeIdx <= i+1 {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX node import() call")}
				}
				folded, ok := nodeJSFoldStaticStringTokens(toks[i+2 : closeIdx])
				if !ok {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX node import() module")}
				}
				if isNodeDangerousModuleName(folded) || strings.HasPrefix(asciiLowerString(strings.TrimSpace(folded)), "data:") {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous module " + folded)}
				}
			}
			continue
		}
		if word == "from" && hasNext && next.kind == nodeJSTokString {
			if isNodeDangerousModuleName(next.val) || strings.HasPrefix(asciiLowerString(strings.TrimSpace(next.val)), "data:") {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node static ES import of dangerous module")}
			}
			continue
		}

		// Track sensitive globals (`process`, `global`, `globalThis`, `module`)
		// and their variable aliases (`const p = process; p["binding"]`), while
		// blocking bare value escapes (`((p)=>...)(process)`, `const [p]=[process]`).
		if origSens, isSens := sensitiveObjs[word]; isSens {
			if _, isBr := nodeJSNextIsComputedBracket(toks, i+1); isBr {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on " + origSens)}
			}
			// Parenthesized `(process)["binding"]`.
			if i > 0 && toks[i-1].kind == nodeJSTokPunct && toks[i-1].val == "(" &&
				hasNext && next.kind == nodeJSTokPunct && next.val == ")" {
				if _, isBr := nodeJSNextIsComputedBracket(toks, i+2); isBr {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed property access on " + origSens)}
				}
			}
			if isNodeJSSensitiveGlobalValueEscape(toks, i) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node bare value escape of " + origSens)}
			}
			// Direct alias assignment: `const p = process` / `p = process`.
			isPlainRef := !hasNext || (next.kind == nodeJSTokPunct && next.val != "." && next.val != "?.")
			if isPlainRef && i >= 2 && toks[i-1].kind == nodeJSTokPunct && toks[i-1].val == "=" {
				if toks[i-2].kind == nodeJSTokIdent {
					sensitiveObjs[toks[i-2].val] = origSens
				} else if toks[i-2].kind == nodeJSTokPunct && toks[i-2].val == "}" {
					// Destructuring: `const { binding } = process` or `const { [k]: b } = process`.
					for k := i - 3; k >= 0; k-- {
						if toks[k].kind == nodeJSTokPunct && toks[k].val == "{" {
							break
						}
						if toks[k].kind == nodeJSTokPunct && toks[k].val == "[" {
							return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node computed destructuring on " + origSens)}
						}
						if toks[k].kind == nodeJSTokIdent {
							kl := asciiLowerString(toks[k].val)
							switch kl {
							case "binding", "_linkedbinding", "dlopen", "mainmodule", "getbuiltinmodule",
								"_load", "eval", "function", "require", "process", "global", "globalthis":
								return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX node dangerous destructuring on " + origSens)}
							}
						}
					}
				}
			}
		}
	}
	return nil
}
