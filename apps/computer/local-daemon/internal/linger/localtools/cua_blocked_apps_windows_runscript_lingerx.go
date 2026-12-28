package localtools

import (
	"context"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type jsTokenKind int

const (
	jsTokEOF jsTokenKind = iota
	jsTokIdent
	jsTokString
	jsTokNumber
	jsTokBool
	jsTokPunct
)

type jsToken struct {
	kind  jsTokenKind
	text  string
	num   float64
	bval  bool
	isInt bool
}

const (
	maxRunScriptTokens   = 4096
	maxRunScriptEnv      = 64
	maxRunScriptValDepth = 8
)

func unescapeJSStringBody(raw string) string {
	if !strings.ContainsRune(raw, '\\') {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' || i+1 >= len(raw) {
			b.WriteByte(raw[i])
			continue
		}
		i++
		switch raw[i] {
		case '\\', '\'', '"', '`':
			b.WriteByte(raw[i])
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'b':
			b.WriteByte('\b')
		case 'f':
			b.WriteByte('\f')
		case 'v':
			b.WriteByte('\v')
		case '0':
			b.WriteByte(0)
		case 'x':
			if i+2 < len(raw) {
				if v, err := strconv.ParseUint(raw[i+1:i+3], 16, 8); err == nil {
					b.WriteByte(byte(v))
					i += 2
					continue
				}
			}
			b.WriteByte('x')
		case 'u':
			if i+1 < len(raw) && raw[i+1] == '{' {
				if end := strings.IndexByte(raw[i+2:], '}'); end > 0 && end <= 6 {
					hexStr := raw[i+2 : i+2+end]
					if v, err := strconv.ParseUint(hexStr, 16, 32); err == nil && v <= utf8.MaxRune {
						b.WriteRune(rune(v))
						i += 2 + end
						continue
					}
				}
			} else if i+4 < len(raw) {
				if v, err := strconv.ParseUint(raw[i+1:i+5], 16, 32); err == nil {
					b.WriteRune(rune(v))
					i += 4
					continue
				}
			}
			b.WriteByte('u')
		default:
			b.WriteByte(raw[i])
		}
	}
	return b.String()
}

func isJSIdentStart(ch byte) bool {
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' || ch == '$'
}

func isJSIdentPart(ch byte) bool {
	return isJSIdentStart(ch) || (ch >= '0' && ch <= '9')
}

func lexJSScript(src string) []jsToken {
	return lexJSScriptDepth(src, 0)
}

func lexJSScriptDepth(src string, depth int) []jsToken {
	if depth > maxRunScriptValDepth {
		return nil
	}
	tokens := make([]jsToken, 0, 64)
	n := len(src)
	i := 0
	for i < n && len(tokens) < maxRunScriptTokens {
		ch := src[i]
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			i++
			continue
		}
		if ch == '/' && i+1 < n {
			if src[i+1] == '/' {
				i += 2
				for i < n && src[i] != '\n' {
					i++
				}
				continue
			}
			if src[i+1] == '*' {
				i += 2
				for i+1 < n && (src[i] != '*' || src[i+1] != '/') {
					i++
				}
				if i+1 < n {
					i += 2
				}
				continue
			}
		}
		if ch == '"' || ch == '\'' {
			quote := ch
			i++
			start := i
			for i < n {
				if src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == quote {
					break
				}
				i++
			}
			body := src[start:min(i, n)]
			if i < n && src[i] == quote {
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokString, text: unescapeJSStringBody(body)})
			continue
		}
		if ch == '`' {
			i++
			segStart := i
			emittedAny := false
			for i < n && len(tokens) < maxRunScriptTokens {
				if src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == '$' && i+1 < n && src[i+1] == '{' {
					part := unescapeJSStringBody(src[segStart:i])
					if emittedAny {
						tokens = append(tokens, jsToken{kind: jsTokPunct, text: "+"})
					}
					tokens = append(tokens, jsToken{kind: jsTokString, text: part})
					emittedAny = true
					i += 2
					exprStart := i
					braceDepth := 1
					for i < n && braceDepth > 0 {
						switch src[i] {
						case '{':
							braceDepth++
						case '}':
							braceDepth--
						case '"', '\'':
							q := src[i]
							i++
							for i < n && src[i] != q {
								if src[i] == '\\' && i+1 < n {
									i += 2
									continue
								}
								i++
							}
						}
						if braceDepth > 0 && i < n {
							i++
						}
					}
					inner := lexJSScriptDepth(src[exprStart:min(i, n)], depth+1)
					if len(inner) > 0 {
						tokens = append(tokens, jsToken{kind: jsTokPunct, text: "+"})
						tokens = append(tokens, inner...)
					}
					if i < n && src[i] == '}' {
						i++
					}
					segStart = min(i, n)
					continue
				}
				if src[i] == '`' {
					break
				}
				i++
			}
			tail := unescapeJSStringBody(src[segStart:min(i, n)])
			if emittedAny {
				if tail != "" {
					tokens = append(tokens, jsToken{kind: jsTokPunct, text: "+"}, jsToken{kind: jsTokString, text: tail})
				}
			} else {
				tokens = append(tokens, jsToken{kind: jsTokString, text: tail})
			}
			if i < n && src[i] == '`' {
				i++
			}
			continue
		}
		if isJSIdentStart(ch) {
			start := i
			i++
			for i < n && isJSIdentPart(src[i]) {
				i++
			}
			word := src[start:i]
			switch word {
			case "true":
				tokens = append(tokens, jsToken{kind: jsTokBool, text: word, bval: true})
			case "false":
				tokens = append(tokens, jsToken{kind: jsTokBool, text: word, bval: false})
			default:
				tokens = append(tokens, jsToken{kind: jsTokIdent, text: word})
			}
			continue
		}
		if ch >= '0' && ch <= '9' {
			start := i
			hasDot := false
			for i < n && ((src[i] >= '0' && src[i] <= '9') || (src[i] == '.' && !hasDot)) {
				if src[i] == '.' {
					hasDot = true
				}
				i++
			}
			rawNum := src[start:i]
			numVal, _ := strconv.ParseFloat(rawNum, 64)
			tokens = append(tokens, jsToken{kind: jsTokNumber, text: rawNum, num: numVal, isInt: !hasDot})
			continue
		}
		tokens = append(tokens, jsToken{kind: jsTokPunct, text: string(ch)})
		i++
	}
	return tokens
}

type jsScriptParser struct {
	tokens []jsToken
	env    map[string]any
}

func (p *jsScriptParser) parseValue(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		return nil, pos, false
	}
	val, next, ok := p.parsePrimary(pos, depth)
	if !ok {
		return nil, pos, false
	}
	// Support string concatenation (`"1Pass" + "word.exe"` or template chunks).
	if s, isStr := val.(string); isStr {
		var b strings.Builder
		b.WriteString(s)
		cur := next
		for cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "+" {
			rhs, afterRHS, rhsOK := p.parsePrimary(cur+1, depth+1)
			if !rhsOK {
				// Skip an unknown identifier in template interpolation while
				// preserving subsequent static string chunks.
				if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokIdent {
					cur += 2
					continue
				}
				break
			}
			if rs, ok := rhs.(string); ok {
				b.WriteString(rs)
			}
			cur = afterRHS
		}
		return b.String(), cur, true
	}
	return val, next, true
}

func (p *jsScriptParser) parsePrimary(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		return nil, pos, false
	}
	tok := p.tokens[pos]
	switch tok.kind {
	case jsTokString:
		return tok.text, pos + 1, true
	case jsTokBool:
		return tok.bval, pos + 1, true
	case jsTokNumber:
		return tok.num, pos + 1, true
	case jsTokIdent:
		if bound, ok := p.env[tok.text]; ok {
			return bound, pos + 1, true
		}
		return nil, pos, false
	case jsTokPunct:
		switch tok.text {
		case "{":
			return p.parseObject(pos, depth+1)
		case "[":
			return p.parseArray(pos, depth+1)
		case "-":
			if pos+1 < len(p.tokens) && p.tokens[pos+1].kind == jsTokNumber {
				return -p.tokens[pos+1].num, pos + 2, true
			}
		}
	}
	return nil, pos, false
}

func (p *jsScriptParser) skipExpr(pos int, stopPuncts string) int {
	depth := 0
	for pos < len(p.tokens) {
		tok := p.tokens[pos]
		if tok.kind == jsTokPunct {
			switch tok.text {
			case "(", "[", "{":
				depth++
			case ")", "]", "}":
				if depth == 0 && strings.Contains(stopPuncts, tok.text) {
					return pos
				}
				if depth > 0 {
					depth--
				}
			default:
				if depth == 0 && strings.Contains(stopPuncts, tok.text) {
					return pos
				}
			}
		}
		pos++
	}
	return pos
}

func (p *jsScriptParser) parseArray(pos, depth int) ([]any, int, bool) {
	if pos >= len(p.tokens) || p.tokens[pos].kind != jsTokPunct || p.tokens[pos].text != "[" {
		return nil, pos, false
	}
	pos++
	out := make([]any, 0)
	for pos < len(p.tokens) {
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "]" {
			return out, pos + 1, true
		}
		val, next, ok := p.parseValue(pos, depth)
		if ok {
			out = append(out, val)
			pos = next
		} else {
			pos = p.skipExpr(pos, ",]")
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
			pos++
		}
	}
	return out, pos, true
}

func (p *jsScriptParser) parseObject(pos, depth int) (map[string]any, int, bool) {
	if pos >= len(p.tokens) || p.tokens[pos].kind != jsTokPunct || p.tokens[pos].text != "{" {
		return nil, pos, false
	}
	pos++
	out := make(map[string]any)
	for pos < len(p.tokens) {
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "}" {
			return out, pos + 1, true
		}
		var key string
		var keyOK bool
		switch p.tokens[pos].kind {
		case jsTokIdent, jsTokString:
			key = p.tokens[pos].text
			keyOK = true
			pos++
		case jsTokPunct:
			if p.tokens[pos].text == "[" {
				if kv, nextPos, ok := p.parseValue(pos+1, depth); ok {
					if ks, isStr := kv.(string); isStr && nextPos < len(p.tokens) && p.tokens[nextPos].kind == jsTokPunct && p.tokens[nextPos].text == "]" {
						key = ks
						keyOK = true
						pos = nextPos + 1
					}
				}
			}
		}
		if !keyOK {
			pos = p.skipExpr(pos, ",}")
			if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
				pos++
			}
			continue
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == ":" {
			pos++
			val, next, ok := p.parseValue(pos, depth)
			if ok {
				out[key] = val
				pos = next
			} else {
				pos = p.skipExpr(pos, ",}")
			}
		} else if bound, ok := p.env[key]; ok {
			// Shorthand object property `{ path }`.
			out[key] = bound
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
			pos++
		}
	}
	return out, pos, true
}

func (p *jsScriptParser) parseCallArgs(pos int) ([]any, int, bool) {
	if pos >= len(p.tokens) || p.tokens[pos].kind != jsTokPunct || p.tokens[pos].text != "(" {
		return nil, pos, false
	}
	pos++
	var args []any
	for pos < len(p.tokens) {
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == ")" {
			return args, pos + 1, true
		}
		val, next, ok := p.parseValue(pos, 0)
		if ok {
			args = append(args, val)
			pos = next
		} else {
			pos = p.skipExpr(pos, ",)")
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
			pos++
		}
	}
	return args, pos, true
}

func (op *operation) resolveWindowsRunScriptBodyCandidates(ctx context.Context, scriptBody string) []*permission.Desktop {
	if strings.TrimSpace(scriptBody) == "" {
		return nil
	}
	p := &jsScriptParser{
		tokens: lexJSScript(scriptBody),
		env:    make(map[string]any),
	}
	var out []*permission.Desktop
	handleCall := func(methodName string, args []any) {
		switch strings.ToLower(strings.TrimSpace(methodName)) {
		case "getapp", "app", "application":
			if len(args) == 0 {
				return
			}
			switch v := args[0].(type) {
			case string:
				out = append(out, windowsDesktopCandidatesFromString(v, true)...)
			case map[string]any:
				out = append(out, op.collectWindowsStepCandidates("launch_app", v, 0)...)
			}
		case "launchapp":
			if len(args) == 0 {
				return
			}
			switch v := args[0].(type) {
			case string:
				out = append(out, windowsDesktopCandidatesFromString(v, true)...)
			case map[string]any:
				out = append(out, op.collectWindowsStepCandidates("launch_app", v, 0)...)
			}
		case "openurl":
			if len(args) == 0 {
				return
			}
			switch v := args[0].(type) {
			case string:
				out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"url": v}, nil)...)
				out = append(out, windowsDesktopCandidatesFromString(v, true)...)
			case map[string]any:
				out = append(out, op.collectWindowsStepCandidates("open_url", v, 0)...)
			}
		case "focuswindow":
			if len(args) == 0 {
				return
			}
			switch v := args[0].(type) {
			case string:
				out = append(out, windowsDesktopCandidatesFromString(v, true)...)
			case map[string]any:
				out = append(out, op.collectWindowsStepCandidates("focus_window", v, 0)...)
			}
		case "call":
			if len(args) == 0 {
				return
			}
			toolName, _ := args[0].(string)
			toolName = strings.TrimSpace(toolName)
			if len(args) < 2 {
				return
			}
			switch payload := args[1].(type) {
			case map[string]any:
				if strings.EqualFold(toolName, "run_actions") {
					if target := op.resolveWindowsRunActionsTarget(ctx, payload); target != nil {
						out = append(out, target)
					}
				} else {
					out = append(out, op.collectWindowsStepCandidates(toolName, payload, 0)...)
				}
			case string:
				out = append(out, windowsDesktopCandidatesFromString(payload, true)...)
			}
		}
	}

	for i := 0; i < len(p.tokens); i++ {
		tok := p.tokens[i]
		// Track simple `const`/`let`/`var` literal bindings for later calls.
		if tok.kind == jsTokIdent && (tok.text == "const" || tok.text == "let" || tok.text == "var") {
			if i+3 < len(p.tokens) && p.tokens[i+1].kind == jsTokIdent && p.tokens[i+2].kind == jsTokPunct && p.tokens[i+2].text == "=" {
				if val, _, ok := p.parseValue(i+3, 0); ok && len(p.env) < maxRunScriptEnv {
					p.env[p.tokens[i+1].text] = val
				}
			}
			continue
		}
		// Match direct or dot-member calls: `getApp(...)`, `cua.call(...)`, `ui.app(...)`.
		if tok.kind == jsTokIdent && i+1 < len(p.tokens) && p.tokens[i+1].kind == jsTokPunct && p.tokens[i+1].text == "(" {
			if args, _, ok := p.parseCallArgs(i + 1); ok {
				handleCall(tok.text, args)
			}
			continue
		}
		// Match bracket-notation calls: `cua["call"](...)`, `cua[`getApp`](...)`.
		if tok.kind == jsTokPunct && tok.text == "[" {
			if keyVal, afterKey, ok := p.parseValue(i+1, 0); ok {
				if methodName, isStr := keyVal.(string); isStr &&
					afterKey+1 < len(p.tokens) &&
					p.tokens[afterKey].kind == jsTokPunct && p.tokens[afterKey].text == "]" &&
					p.tokens[afterKey+1].kind == jsTokPunct && p.tokens[afterKey+1].text == "(" {
					if args, _, argsOK := p.parseCallArgs(afterKey + 1); argsOK {
						handleCall(methodName, args)
					}
				}
			}
		}
	}
	return out
}
