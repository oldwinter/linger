package localtools

import (
	"context"
	"maps"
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
	jsTokRegex
	jsTokPunct
)

type jsToken struct {
	kind  jsTokenKind
	text  string
	num   float64
	bval  bool
	isInt bool
}

type jsDynamicRefKind int

const (
	jsRefNone jsDynamicRefKind = iota
	jsRefCuaObject
	jsRefCuaMethod
	jsRefStringObject
	jsRefStringFromCharCode
	jsRefStringFromCodePoint
	jsRefUnresolved
)

type jsBoundRef struct {
	kind       jsDynamicRefKind
	methodName string
}

type jsPartialString struct {
	fragments []string
}

const (
	maxRunScriptTokens   = 4096
	maxRunScriptEnv      = 128
	maxRunScriptValDepth = 10
	maxRunScriptCharArgs = 1024
	jsDynamicKeySentinel = "\x00__dynamic_key__"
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

func isJSHexDigit(ch byte) bool {
	return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')
}

func lexJSScript(src string) ([]jsToken, bool) {
	return lexJSScriptDepth(src, 0)
}

func lexJSIntPrefix(src string, i int) (jsToken, int, bool) {
	n := len(src)
	if i+2 >= n || src[i] != '0' {
		return jsToken{}, i, false
	}
	var base int
	var valid func(byte) bool
	switch src[i+1] {
	case 'x', 'X':
		base, valid = 16, isJSHexDigit
	case 'o', 'O':
		base, valid = 8, func(b byte) bool { return b >= '0' && b <= '7' }
	case 'b', 'B':
		base, valid = 2, func(b byte) bool { return b == '0' || b == '1' }
	default:
		return jsToken{}, i, false
	}
	start := i + 2
	j := start
	for j < n && valid(src[j]) {
		j++
	}
	if j == start {
		return jsToken{}, i, false
	}
	u, err := strconv.ParseUint(src[start:j], base, 64)
	if err != nil {
		return jsToken{}, i, false
	}
	return jsToken{kind: jsTokNumber, text: src[i:j], num: float64(u), isInt: true}, j, true
}

func canStartJSRegex(tokens []jsToken) bool {
	if len(tokens) == 0 {
		return true
	}
	prev := tokens[len(tokens)-1]
	switch prev.kind {
	case jsTokNumber, jsTokString, jsTokBool, jsTokRegex:
		return false
	case jsTokIdent:
		// Property accesses like `obj.return / 2` end a value expression.
		if len(tokens) >= 2 && tokens[len(tokens)-2].kind == jsTokPunct && tokens[len(tokens)-2].text == "." {
			return false
		}
		switch prev.text {
		case "return", "case", "throw", "typeof", "void", "delete",
			"in", "instanceof", "of", "new", "await", "yield",
			"else", "do", "export", "default":
			return true
		default:
			return false
		}
	case jsTokPunct:
		switch prev.text {
		case "]", "}", ".":
			return false
		case ")":
			// Only control-flow headers (`if (...)`, `while (...)`, `for (...)`,
			// `with (...)`) allow a regex literal immediately after `)`.
			depth := 0
			for j := len(tokens) - 1; j >= 0; j-- {
				if tokens[j].kind != jsTokPunct {
					continue
				}
				if tokens[j].text == ")" {
					depth++
				} else if tokens[j].text == "(" {
					depth--
					if depth == 0 {
						if j > 0 && tokens[j-1].kind == jsTokIdent {
							if j >= 2 && tokens[j-2].kind == jsTokPunct && tokens[j-2].text == "." {
								return false
							}
							switch tokens[j-1].text {
							case "if", "while", "for", "with":
								return true
							}
						}
						return false
					}
				}
			}
			return false
		case "+", "-":
			// Postfix `++` / `--` ends a value expression (`x++ / 2`), whereas
			// unary/binary `+` / `-` expects an operand (`x + /re/`).
			if len(tokens) >= 2 && tokens[len(tokens)-2].kind == jsTokPunct && tokens[len(tokens)-2].text == prev.text {
				return false
			}
			return true
		default:
			return true
		}
	default:
		return true
	}
}

func scanJSRegexLiteral(src string, start int) (jsToken, int, bool) {
	n := len(src)
	if start >= n || src[start] != '/' {
		return jsToken{}, start, false
	}
	j := start + 1
	inClass := false
	for j < n {
		c := src[j]
		if c == '\n' || c == '\r' {
			return jsToken{}, start, false
		}
		if c == '\\' {
			if j+1 >= n || src[j+1] == '\n' || src[j+1] == '\r' {
				return jsToken{}, start, false
			}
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
			for j < n && ((src[j] >= 'a' && src[j] <= 'z') || (src[j] >= 'A' && src[j] <= 'Z')) {
				j++
			}
			return jsToken{kind: jsTokRegex, text: src[start:j]}, j, true
		}
		j++
	}
	return jsToken{}, start, false
}

func lexJSScriptDepth(src string, depth int) ([]jsToken, bool) {
	if depth > maxRunScriptValDepth {
		return nil, true
	}
	tokens := make([]jsToken, 0, 64)
	truncated := false
	n := len(src)
	i := 0
	for i < n {
		if len(tokens) >= maxRunScriptTokens {
			truncated = true
			break
		}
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
		if ch == '/' && canStartJSRegex(tokens) {
			if tok, next, ok := scanJSRegexLiteral(src, i); ok {
				tokens = append(tokens, tok)
				i = next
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
			for i < n {
				if len(tokens) >= maxRunScriptTokens {
					truncated = true
					break
				}
				if src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == '$' && i+1 < n && src[i+1] == '{' {
					part := unescapeJSStringBody(src[segStart:i])
					if !emittedAny {
						tokens = append(tokens, jsToken{kind: jsTokPunct, text: "("})
					} else {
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
					inner, innerTrunc := lexJSScriptDepth(src[exprStart:min(i, n)], depth+1)
					if innerTrunc {
						truncated = true
					}
					if len(inner) > 0 {
						tokens = append(tokens, jsToken{kind: jsTokPunct, text: "+"}, jsToken{kind: jsTokPunct, text: "("})
						tokens = append(tokens, inner...)
						tokens = append(tokens, jsToken{kind: jsTokPunct, text: ")"})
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
				tokens = append(tokens, jsToken{kind: jsTokPunct, text: ")"})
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
			if tok, next, ok := lexJSIntPrefix(src, i); ok {
				tokens = append(tokens, tok)
				i = next
				continue
			}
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
		if ch == '.' && i+2 < n && src[i+1] == '.' && src[i+2] == '.' {
			tokens = append(tokens, jsToken{kind: jsTokPunct, text: "..."})
			i += 3
			continue
		}
		tokens = append(tokens, jsToken{kind: jsTokPunct, text: string(ch)})
		i++
	}
	return tokens, truncated
}

func isWindowsRunScriptLaunchOrShellTool(tool string) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "open_app", "launch", "launch_app", "open_application", "open_url",
		"activate_app", "focus_window", "bring_to_front", "quit_app", "close_app",
		"shell", "exec", "run_command", "run_cmd", "run_actions", "run_script",
		"get_app", "app", "application":
		return true
	default:
		return false
	}
}

func isWindowsRunScriptShellTool(tool string) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "shell", "exec", "run_command", "run_cmd":
		return true
	default:
		return false
	}
}

func isWindowsRunScriptUnambiguousAppMethod(method string) bool {
	switch strings.ToLower(strings.TrimSpace(method)) {
	case "getapp", "launchapp", "openapp", "openurl", "focuswindow", "runcommand", "runcmd":
		return true
	default:
		return false
	}
}

func isWindowsRunScriptKnownUITool(tool string) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "click", "double_click", "right_click", "move_cursor", "drag",
		"type_text", "set_value", "scroll", "press_key", "hotkey",
		"get_window_state", "get_desktop_state", "screenshot", "list_windows":
		return true
	default:
		return false
	}
}

func isWindowsRunScriptUITargetKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "app", "app_name", "appname", "application",
		"exe", "executable", "process", "process_name", "processname",
		"path", "launch_path", "launchpath",
		"aumid", "bundle_id", "bundleid", "app_id", "appid",
		"pid", "window_id", "windowid",
		"element_token", "elementtoken", "target":
		return true
	default:
		return false
	}
}

func isWindowsRunScriptLaunchKey(key string) bool {
	if isWindowsRunScriptUITargetKey(key) {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "name", "url", "urls", "command", "cmd", "cmdline", "command_line", "commandline",
		"args", "arguments", "additional_arguments",
		"actions", "read", "script", "script_file":
		return true
	default:
		return false
	}
}

func valueHasUnresolvedJS(v any, depth int) bool {
	if depth > maxRunScriptValDepth || isUnresolvedJSValue(v) {
		return true
	}
	switch typed := v.(type) {
	case []any:
		for _, elem := range typed {
			if valueHasUnresolvedJS(elem, depth+1) {
				return true
			}
		}
	case map[string]any:
		for k, elem := range typed {
			if k == jsDynamicKeySentinel || valueHasUnresolvedJS(elem, depth+1) {
				return true
			}
		}
	}
	return false
}

func payloadHasUnresolvedFields(m map[string]any, launchMode bool, depth int) bool {
	if m == nil || depth > maxRunScriptValDepth {
		return depth > maxRunScriptValDepth
	}
	for k, v := range m {
		if k == jsDynamicKeySentinel {
			return true
		}
		relevant := isWindowsRunScriptUITargetKey(k)
		if launchMode {
			relevant = isWindowsRunScriptLaunchKey(k)
		}
		if !relevant {
			continue
		}
		if subMap, ok := v.(map[string]any); ok {
			if payloadHasUnresolvedFields(subMap, launchMode, depth+1) {
				return true
			}
			continue
		}
		if valueHasUnresolvedJS(v, depth+1) {
			return true
		}
	}
	return false
}

func sanitizeJSEvalValue(v any, depth int) any {
	if depth > maxRunScriptValDepth {
		return nil
	}
	switch typed := v.(type) {
	case string, float64, bool:
		return typed
	case jsPartialString:
		return strings.Join(typed.fragments, " ")
	case []any:
		out := make([]any, 0, len(typed))
		for _, elem := range typed {
			if cleaned := sanitizeJSEvalValue(elem, depth+1); cleaned != nil {
				out = append(out, cleaned)
			}
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, elem := range typed {
			if k == jsDynamicKeySentinel {
				continue
			}
			if cleaned := sanitizeJSEvalValue(elem, depth+1); cleaned != nil {
				out[k] = cleaned
			}
		}
		return out
	default:
		return nil
	}
}

func windowsDynamicScriptBlockedCandidate() *permission.Desktop {
	return &permission.Desktop{
		App:            "dynamic script target",
		DenyCode:       permission.CodeCuaAppBlockedByUser,
		DenyReason:     permission.FormatCuaAppBlockedMessage("dynamic script target", false),
		SkipPerAppGate: true,
	}
}

func (op *operation) hasWindowsBlockedAppsRules() bool {
	if op == nil {
		return false
	}
	store := op.blockedAppsStore()
	return store != nil && store.HasRulesOrFailClosed()
}

func (op *operation) resolveWindowsRunScriptBodyCandidates(ctx context.Context, scriptBody string) []*permission.Desktop {
	return op.resolveWindowsRunScriptBodyCandidatesDepth(ctx, scriptBody, 0)
}

func (op *operation) resolveWindowsRunScriptBodyCandidatesDepth(ctx context.Context, scriptBody string, depth int) []*permission.Desktop {
	if strings.TrimSpace(scriptBody) == "" {
		return nil
	}
	if depth > 2 {
		if op.hasWindowsBlockedAppsRules() {
			return []*permission.Desktop{windowsDynamicScriptBlockedCandidate()}
		}
		return nil
	}
	tokens, truncated := lexJSScript(scriptBody)
	p := &jsScriptParser{
		tokens: tokens,
		env: map[string]any{
			"cua":    jsBoundRef{kind: jsRefCuaObject},
			"ui":     jsBoundRef{kind: jsRefCuaObject},
			"String": jsBoundRef{kind: jsRefStringObject},
		},
		sawDynamicRisk: truncated,
	}
	var out []*permission.Desktop

	collectPartialOrString := func(v any, isShell bool) {
		switch typed := v.(type) {
		case string:
			out = append(out, windowsDesktopCandidatesFromString(typed, true)...)
			if isShell {
				out = append(out, extractWindowsCommandArgCandidates(typed, true, 0)...)
			}
		case jsPartialString:
			p.sawDynamicRisk = true
			for _, frag := range typed.fragments {
				out = append(out, windowsDesktopCandidatesFromString(frag, true)...)
				if isShell {
					out = append(out, extractWindowsCommandArgCandidates(frag, true, 0)...)
				}
			}
		}
	}

	inspectToolInvocation := func(toolName string, args []any) {
		lowTool := strings.ToLower(strings.TrimSpace(toolName))
		launchLike := isWindowsRunScriptLaunchOrShellTool(lowTool)
		knownUI := isWindowsRunScriptKnownUITool(lowTool)
		shellLike := isWindowsRunScriptShellTool(lowTool)
		if len(args) == 0 {
			if launchLike {
				p.sawDynamicRisk = true
			}
			return
		}
		payloadArg := args[0]
		if isUnresolvedJSValue(payloadArg) {
			collectPartialOrString(payloadArg, shellLike)
			p.sawDynamicRisk = true
			return
		}
		switch payload := payloadArg.(type) {
		case map[string]any:
			if payloadHasUnresolvedFields(payload, launchLike || !knownUI, 0) {
				p.sawDynamicRisk = true
			}
			cleaned, _ := sanitizeJSEvalValue(payload, 0).(map[string]any)
			switch {
			case lowTool == "run_actions":
				if target := op.resolveWindowsRunActionsTarget(ctx, cleaned); target != nil {
					out = append(out, target)
				}
			case lowTool == "run_script":
				if nested, ok := cleaned["script"].(string); ok && strings.TrimSpace(nested) != "" {
					out = append(out, op.resolveWindowsRunScriptBodyCandidatesDepth(ctx, nested, depth+1)...)
				}
				out = append(out, op.collectWindowsStepCandidates(lowTool, cleaned, 0)...)
			case lowTool == "open_app", lowTool == "launch":
				out = append(out, op.collectWindowsStepCandidates("launch_app", cleaned, 0)...)
			case shellLike:
				out = append(out, op.collectWindowsRunScriptShellCandidates(cleaned)...)
			default:
				out = append(out, op.collectWindowsStepCandidates(toolName, cleaned, 0)...)
			}
		case string:
			if lowTool == "open_url" {
				out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"url": payload}, nil)...)
			}
			if shellLike {
				out = append(out, analyzeRunScriptShellPosixCandidates(payload)...)
			}
			collectPartialOrString(payload, shellLike)
			if launchLike && len(args) > 1 {
				launchRefs := []string{payload}
				if shellLike {
					launchRefs = append(launchRefs, "cmd")
				}
				isIndirect := shellLike || isWindowsIndirectLauncher(payload)
				var positionalStrings []any
				flushPositionalStrings := func() {
					if len(positionalStrings) == 0 {
						return
					}
					out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"arguments": positionalStrings}, launchRefs)...)
					positionalStrings = nil
				}
				for _, extra := range args[1:] {
					if isUnresolvedJSValue(extra) {
						flushPositionalStrings()
						collectPartialOrString(extra, isIndirect)
						p.sawDynamicRisk = true
						continue
					}
					switch typed := extra.(type) {
					case map[string]any:
						flushPositionalStrings()
						if payloadHasUnresolvedFields(typed, true, 0) {
							p.sawDynamicRisk = true
						}
						if cleanedExtra, ok := sanitizeJSEvalValue(typed, 0).(map[string]any); ok {
							hasExplicitName := false
							for k := range cleanedExtra {
								if strings.EqualFold(strings.TrimSpace(k), "name") {
									hasExplicitName = true
									break
								}
							}
							if !hasExplicitName {
								merged := maps.Clone(cleanedExtra)
								merged["name"] = payload
								out = append(out, op.collectWindowsStepCandidates("launch_app", merged, 0)...)
							} else {
								out = append(out, op.collectWindowsStepCandidates("launch_app", cleanedExtra, 0)...)
								out = append(out, windowsDesktopCandidatesFromLaunchPayload(cleanedExtra, launchRefs)...)
							}
						}
					case []any:
						flushPositionalStrings()
						if valueHasUnresolvedJS(typed, 0) {
							p.sawDynamicRisk = true
						}
						if cleanedArr := sanitizeJSEvalValue(typed, 0); cleanedArr != nil {
							out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"arguments": cleanedArr}, launchRefs)...)
						}
					case string:
						positionalStrings = append(positionalStrings, typed)
					}
				}
				flushPositionalStrings()
			}
		default:
			if launchLike {
				p.sawDynamicRisk = true
			}
		}
	}

	p.onCall = func(methodName string, args []any, isCuaReceiver bool) {
		low := strings.ToLower(strings.TrimSpace(methodName))
		if low == "*" {
			p.sawDynamicRisk = true
			return
		}
		switch low {
		case "getapp", "app", "application":
			inspectToolInvocation("launch_app", args)
		case "launch", "launchapp", "openapp", "launch_app", "open_app", "open_application":
			inspectToolInvocation("launch_app", args)
		case "openurl", "open_url":
			inspectToolInvocation("open_url", args)
		case "focuswindow", "focus_window":
			inspectToolInvocation("focus_window", args)
		case "shell", "exec", "runcommand", "runcmd", "run_command", "run_cmd":
			inspectToolInvocation("shell", args)
		case "run_actions":
			inspectToolInvocation("run_actions", args)
		case "run_script":
			inspectToolInvocation("run_script", args)
		case "call":
			if !isCuaReceiver {
				return
			}
			if len(args) == 0 {
				p.sawDynamicRisk = true
				return
			}
			toolName, ok := args[0].(string)
			if !ok || strings.TrimSpace(toolName) == "" {
				collectPartialOrString(args[0], true)
				p.sawDynamicRisk = true
				return
			}
			inspectToolInvocation(toolName, args[1:])
		}
	}

	p.scanStatements()

	if p.sawDynamicRisk && op.hasWindowsBlockedAppsRules() {
		out = append(out, windowsDynamicScriptBlockedCandidate())
	}
	return out
}

func (op *operation) collectWindowsRunScriptShellCandidates(cleaned map[string]any) []*permission.Desktop {
	cmdOnly, allPure := len(cleaned) > 0, true
	var cmds []string
	for k, v := range cleaned {
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "command", "cmd", "cmdline", "command_line", "commandline":
			for _, s := range extractStringSliceFieldValues(v) {
				allPure = allPure && isPurePosixRunScriptShellCommand(s)
				cmds = append(cmds, s)
			}
		default:
			cmdOnly = false
		}
	}
	var out []*permission.Desktop
	if cmdOnly && len(cmds) > 0 && allPure {
		for _, c := range cmds {
			out = append(out, analyzeRunScriptShellPosixCandidates(c)...)
		}
		return out
	}
	out = append(op.collectWindowsStepCandidates("launch_app", cleaned, 0), windowsDesktopCandidatesFromLaunchPayload(cleaned, []string{"cmd"})...)
	for _, c := range cmds {
		out = append(out, analyzeRunScriptShellPosixCandidates(c)...)
	}
	return out
}

func isPurePosixRunScriptShellCommand(raw string) bool {
	if segs := splitPosixShellSegments(raw); len(segs) > 0 && len(segs[0].argv) > 0 {
		argv, flags := skipLeadingPosixRedirsAll(segs[0].argv, segs[0].tokFlags)
		if _, cmdArgv, _ := splitPosixLeadingAssignsForBuiltin(argv, flags); len(cmdArgv) > 0 {
			h := asciiLowerString(strings.TrimSpace(cmdArgv[0]))
			return isWindowsPosixShellWrapper(h) || h == "mapfile" || h == "readarray" || h == "enable" || h == "read" || h == "printf" || h == "builtin" || h == "command"
		}
	}
	return false
}

func analyzeRunScriptShellPosixCandidates(raw string) []*permission.Desktop {
	if isPurePosixRunScriptShellCommand(raw) || strings.Contains(raw, "<(") || strings.Contains(raw, ">(") || strings.Contains(raw, "<<<") || strings.Contains(raw, "$(") || strings.Contains(raw, "${") || strings.Count(raw, "`") >= 2 || strings.Contains(raw, "mapfile") || strings.Contains(raw, "readarray") || strings.Contains(raw, "enable") {
		if pc, ok := analyzePosixShellCommandStringWithFallback(raw, 0, true); ok {
			return pc
		}
	}
	return nil
}
