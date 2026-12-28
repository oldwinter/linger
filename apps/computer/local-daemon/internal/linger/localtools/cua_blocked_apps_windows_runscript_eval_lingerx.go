package localtools

import (
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type jsScriptParser struct {
	tokens         []jsToken
	env            map[string]any
	sawDynamicRisk bool
	sawControlFlow bool
	onCall         func(methodName string, args []any, isCuaReceiver bool)
}

func isUnresolvedJSValue(v any) bool {
	switch typed := v.(type) {
	case nil:
		return true
	case jsBoundRef:
		return typed.kind == jsRefUnresolved
	case jsPartialString:
		return true
	default:
		return false
	}
}

func isCuaEscapeValue(v any) bool {
	if ref, ok := v.(jsBoundRef); ok {
		return ref.kind == jsRefCuaObject || ref.kind == jsRefCuaMethod
	}
	return false
}

func isDangerousJSDynamicIdent(name string) bool {
	switch name {
	case "eval", "Function", "globalThis", "atob", "Reflect", "Proxy":
		return true
	default:
		return false
	}
}

func jsPrimitiveToString(v any) (string, bool) {
	switch typed := v.(type) {
	case string:
		return typed, true
	case float64:
		if math.Trunc(typed) == typed && !math.IsInf(typed, 0) && !math.IsNaN(typed) {
			return strconv.FormatInt(int64(typed), 10), true
		}
		return strconv.FormatFloat(typed, 'f', -1, 64), true
	case bool:
		return strconv.FormatBool(typed), true
	default:
		return "", false
	}
}

func jsExactInt(v any) (int64, bool) {
	n, ok := v.(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
		return 0, false
	}
	return int64(n), true
}

func collectPartialFragments(v any) []string {
	switch typed := v.(type) {
	case string:
		if typed != "" {
			return []string{typed}
		}
	case jsPartialString:
		return typed.fragments
	}
	return nil
}

func (p *jsScriptParser) bindVar(name string, val any) {
	if name == "" {
		return
	}
	if _, exists := p.env[name]; !exists && len(p.env) >= maxRunScriptEnv {
		p.sawDynamicRisk = true
		return
	}
	p.env[name] = val
}

func (p *jsScriptParser) reassignVar(name string, val any) {
	if name == "" {
		return
	}
	if _, exists := p.env[name]; exists && p.sawControlFlow {
		p.env[name] = jsBoundRef{kind: jsRefUnresolved}
		return
	}
	p.bindVar(name, val)
}

func (p *jsScriptParser) isArrowAt(pos int) bool {
	return pos+1 < len(p.tokens) &&
		p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "=" &&
		p.tokens[pos+1].kind == jsTokPunct && p.tokens[pos+1].text == ">"
}

func (p *jsScriptParser) findMatchingParen(openPos int) int {
	if openPos >= len(p.tokens) || p.tokens[openPos].kind != jsTokPunct || p.tokens[openPos].text != "(" {
		return -1
	}
	depth := 0
	for i := openPos; i < len(p.tokens); i++ {
		if p.tokens[i].kind == jsTokPunct {
			switch p.tokens[i].text {
			case "(":
				depth++
			case ")":
				depth--
				if depth == 0 {
					return i
				}
			}
		}
	}
	return -1
}

func (p *jsScriptParser) findMatchingBrace(openPos int) int {
	if openPos >= len(p.tokens) || p.tokens[openPos].kind != jsTokPunct || p.tokens[openPos].text != "{" {
		return -1
	}
	depth := 0
	for i := openPos; i < len(p.tokens); i++ {
		if p.tokens[i].kind == jsTokPunct {
			switch p.tokens[i].text {
			case "{":
				depth++
			case "}":
				depth--
				if depth == 0 {
					return i
				}
			}
		}
	}
	return -1
}

func (p *jsScriptParser) evalFunctionBody(bodyPos int, paramNames []string, depth int) (any, int, bool) {
	if depth > maxRunScriptValDepth {
		p.sawDynamicRisk = true
		return jsBoundRef{kind: jsRefUnresolved}, bodyPos, true
	}
	childEnv := make(map[string]any, len(p.env)+len(paramNames))
	for k, v := range p.env {
		childEnv[k] = v
	}
	for _, name := range paramNames {
		if name != "" {
			childEnv[name] = jsBoundRef{kind: jsRefUnresolved}
		}
	}
	if bodyPos < len(p.tokens) && p.tokens[bodyPos].kind == jsTokPunct && p.tokens[bodyPos].text == "{" {
		closeBrace := p.findMatchingBrace(bodyPos)
		if closeBrace < 0 {
			closeBrace = len(p.tokens)
		}
		child := &jsScriptParser{
			tokens:         p.tokens[bodyPos+1 : closeBrace],
			env:            childEnv,
			sawDynamicRisk: p.sawDynamicRisk,
			sawControlFlow: true,
			onCall:         p.onCall,
		}
		child.scanStatements()
		p.sawDynamicRisk = p.sawDynamicRisk || child.sawDynamicRisk
		if closeBrace < len(p.tokens) {
			return jsBoundRef{kind: jsRefUnresolved}, closeBrace + 1, true
		}
		return jsBoundRef{kind: jsRefUnresolved}, closeBrace, true
	}
	origEnv := p.env
	p.env = childEnv
	_, nextPos, ok := p.evalExpr(bodyPos, depth+1)
	p.env = origEnv
	if !ok {
		return jsBoundRef{kind: jsRefUnresolved}, p.skipExpr(bodyPos, ",;)]}"), true
	}
	return jsBoundRef{kind: jsRefUnresolved}, nextPos, true
}

func (p *jsScriptParser) evalExpr(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		if depth > maxRunScriptValDepth {
			p.sawDynamicRisk = true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	val, cur, ok := p.evalPostfix(pos, depth)
	if !ok {
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	for cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct {
		op := p.tokens[cur].text
		if op == "?" && !(cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct && p.tokens[cur+1].text == ".") {
			p.sawControlFlow = true
			tVal, afterT, tOK := p.evalExpr(cur+1, depth+1)
			if !tOK {
				afterT = p.skipExpr(cur+1, ":,;)]}")
			}
			var fVal any
			if afterT < len(p.tokens) && p.tokens[afterT].kind == jsTokPunct && p.tokens[afterT].text == ":" {
				var fOK bool
				fVal, cur, fOK = p.evalExpr(afterT+1, depth+1)
				if !fOK {
					cur = p.skipExpr(afterT+1, ",;)]}")
				}
			} else {
				cur = afterT
			}
			frags := append(collectPartialFragments(tVal), collectPartialFragments(fVal)...)
			if len(frags) > 0 {
				return jsPartialString{fragments: frags}, cur, true
			}
			return jsBoundRef{kind: jsRefUnresolved}, cur, true
		}
		if op != "+" && op != "-" {
			break
		}
		if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct &&
			(p.tokens[cur+1].text == "=" || p.tokens[cur+1].text == op) {
			break
		}
		rhs, afterRHS, rhsOK := p.evalPostfix(cur+1, depth+1)
		if !rhsOK {
			frags := collectPartialFragments(val)
			return jsPartialString{fragments: frags}, p.skipExpr(cur+1, ",;)]}"), true
		}
		if op == "-" {
			ln, lok := val.(float64)
			rn, rok := rhs.(float64)
			if lok && rok {
				val = ln - rn
			} else {
				val = jsBoundRef{kind: jsRefUnresolved}
			}
			cur = afterRHS
			continue
		}
		if isUnresolvedJSValue(val) || isUnresolvedJSValue(rhs) {
			frags := append(collectPartialFragments(val), collectPartialFragments(rhs)...)
			val = jsPartialString{fragments: frags}
			cur = afterRHS
			continue
		}
		if ln, lok := val.(float64); lok {
			if rn, rok := rhs.(float64); rok {
				val = ln + rn
				cur = afterRHS
				continue
			}
		}
		ls, lok := jsPrimitiveToString(val)
		rs, rok := jsPrimitiveToString(rhs)
		if lok && rok {
			val = ls + rs
		} else {
			frags := append(collectPartialFragments(val), collectPartialFragments(rhs)...)
			val = jsPartialString{fragments: frags}
		}
		cur = afterRHS
	}
	return val, cur, true
}

func (p *jsScriptParser) evalPrimary(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		if depth > maxRunScriptValDepth {
			p.sawDynamicRisk = true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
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
		if tok.text == "async" && pos+1 < len(p.tokens) {
			nextTok := p.tokens[pos+1]
			if (nextTok.kind == jsTokIdent && (nextTok.text == "function" || p.isArrowAt(pos+2))) ||
				(nextTok.kind == jsTokPunct && nextTok.text == "(" && p.findMatchingParen(pos+1) > pos+1 && p.isArrowAt(p.findMatchingParen(pos+1)+1)) {
				return p.evalPrimary(pos+1, depth+1)
			}
		}
		if tok.text == "function" {
			cur := pos + 1
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokIdent {
				cur++
			}
			var params []string
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "(" {
				if closeParen := p.findMatchingParen(cur); closeParen > cur {
					for j := cur + 1; j < closeParen; j++ {
						if p.tokens[j].kind == jsTokIdent {
							params = append(params, p.tokens[j].text)
						}
					}
					cur = closeParen + 1
				}
			}
			return p.evalFunctionBody(cur, params, depth+1)
		}
		if p.isArrowAt(pos + 1) {
			return p.evalFunctionBody(pos+3, []string{tok.text}, depth+1)
		}
		if isDangerousJSDynamicIdent(tok.text) {
			p.sawDynamicRisk = true
			return jsBoundRef{kind: jsRefUnresolved}, pos + 1, true
		}
		if bound, ok := p.env[tok.text]; ok {
			return bound, pos + 1, true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos + 1, true
	case jsTokPunct:
		switch tok.text {
		case "{":
			return p.parseObject(pos, depth+1)
		case "[":
			return p.parseArray(pos, depth+1)
		case "(":
			if closePos := p.findMatchingParen(pos); closePos > pos && p.isArrowAt(closePos+1) {
				var params []string
				for j := pos + 1; j < closePos; j++ {
					if p.tokens[j].kind == jsTokIdent {
						params = append(params, p.tokens[j].text)
					}
				}
				return p.evalFunctionBody(closePos+3, params, depth+1)
			}
			cur := pos + 1
			var lastVal any = jsBoundRef{kind: jsRefUnresolved}
			for cur < len(p.tokens) {
				if p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == ")" {
					return lastVal, cur + 1, true
				}
				v, next, ok := p.evalExpr(cur, depth+1)
				if !ok {
					return nil, pos, false
				}
				lastVal = v
				cur = next
				if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "," {
					cur++
					continue
				}
				if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == ")" {
					return lastVal, cur + 1, true
				}
				return nil, pos, false
			}
			return nil, pos, false
		case "-":
			if pos+1 < len(p.tokens) && p.tokens[pos+1].kind == jsTokNumber {
				return -p.tokens[pos+1].num, pos + 2, true
			}
		case "+":
			if pos+1 < len(p.tokens) && p.tokens[pos+1].kind == jsTokNumber {
				return p.tokens[pos+1].num, pos + 2, true
			}
		}
	}
	return nil, pos, false
}

func evalStringFromCodes(args []any, codePoint bool) (any, bool) {
	if len(args) == 0 || len(args) > maxRunScriptCharArgs {
		return jsBoundRef{kind: jsRefUnresolved}, false
	}
	if codePoint {
		var b strings.Builder
		b.Grow(len(args))
		for _, a := range args {
			code, ok := jsExactInt(a)
			if !ok || code < 0 || code > utf8.MaxRune {
				return jsBoundRef{kind: jsRefUnresolved}, false
			}
			b.WriteRune(rune(code))
		}
		return b.String(), true
	}
	units := make([]uint16, 0, len(args))
	for _, a := range args {
		code, ok := jsExactInt(a)
		if !ok {
			return jsBoundRef{kind: jsRefUnresolved}, false
		}
		units = append(units, uint16(code))
	}
	return string(utf16.Decode(units)), true
}

func clampJSSliceIdx(idx, length int) int {
	if idx < 0 {
		idx = length + idx
	}
	if idx < 0 {
		return 0
	}
	if idx > length {
		return length
	}
	return idx
}

func evalArrayMethod(arr []any, method string, args []any) any {
	switch method {
	case "join":
		sep := ","
		if len(args) > 0 {
			s, ok := jsPrimitiveToString(args[0])
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			sep = s
		}
		parts := make([]string, 0, len(arr))
		for _, elem := range arr {
			s, ok := jsPrimitiveToString(elem)
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			parts = append(parts, s)
		}
		return strings.Join(parts, sep)
	case "concat":
		out := make([]any, 0, len(arr)+len(args))
		out = append(out, arr...)
		for _, a := range args {
			if sub, ok := a.([]any); ok {
				out = append(out, sub...)
			} else {
				out = append(out, a)
			}
		}
		return out
	case "reverse":
		out := make([]any, len(arr))
		for i := range arr {
			out[len(arr)-1-i] = arr[i]
		}
		return out
	case "slice":
		start, end := 0, len(arr)
		if len(args) >= 1 {
			v, ok := jsExactInt(args[0])
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			start = clampJSSliceIdx(int(v), len(arr))
		}
		if len(args) >= 2 {
			v, ok := jsExactInt(args[1])
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			end = clampJSSliceIdx(int(v), len(arr))
		}
		if start > end {
			return []any{}
		}
		out := make([]any, end-start)
		copy(out, arr[start:end])
		return out
	default:
		return jsBoundRef{kind: jsRefUnresolved}
	}
}

func evalStringMethod(s string, method string, args []any) any {
	switch method {
	case "concat":
		var b strings.Builder
		b.WriteString(s)
		for _, a := range args {
			part, ok := jsPrimitiveToString(a)
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			b.WriteString(part)
		}
		return b.String()
	case "trim":
		return strings.TrimSpace(s)
	case "tolowercase":
		return strings.ToLower(s)
	case "touppercase":
		return strings.ToUpper(s)
	case "split":
		if len(args) == 0 {
			return []any{s}
		}
		sep, ok := jsPrimitiveToString(args[0])
		if !ok {
			return jsBoundRef{kind: jsRefUnresolved}
		}
		parts := strings.Split(s, sep)
		out := make([]any, len(parts))
		for i, part := range parts {
			out[i] = part
		}
		return out
	case "replace", "replaceall":
		if len(args) < 2 {
			return jsBoundRef{kind: jsRefUnresolved}
		}
		oldStr, ok1 := jsPrimitiveToString(args[0])
		newStr, ok2 := jsPrimitiveToString(args[1])
		if !ok1 || !ok2 {
			return jsBoundRef{kind: jsRefUnresolved}
		}
		if method == "replaceall" {
			return strings.ReplaceAll(s, oldStr, newStr)
		}
		return strings.Replace(s, oldStr, newStr, 1)
	case "slice", "substring":
		runes := []rune(s)
		start, end := 0, len(runes)
		if len(args) >= 1 {
			v, ok := jsExactInt(args[0])
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			if method == "substring" && v < 0 {
				v = 0
			}
			start = clampJSSliceIdx(int(v), len(runes))
		}
		if len(args) >= 2 {
			v, ok := jsExactInt(args[1])
			if !ok {
				return jsBoundRef{kind: jsRefUnresolved}
			}
			if method == "substring" && v < 0 {
				v = 0
			}
			end = clampJSSliceIdx(int(v), len(runes))
		}
		if method == "substring" && start > end {
			start, end = end, start
		}
		if start > end {
			return ""
		}
		return string(runes[start:end])
	default:
		return jsBoundRef{kind: jsRefUnresolved}
	}
}

func (p *jsScriptParser) evalPostfix(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		if depth > maxRunScriptValDepth {
			p.sawDynamicRisk = true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	baseIdent := ""
	if p.tokens[pos].kind == jsTokIdent {
		baseIdent = p.tokens[pos].text
	}
	val, cur, ok := p.evalPrimary(pos, depth)
	if !ok {
		return nil, pos, false
	}
	memberName := ""
	memberIsBare := baseIdent != ""
	var receiverVal any

	for cur < len(p.tokens) {
		tok := p.tokens[cur]
		if tok.kind == jsTokPunct && tok.text == "?" && cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct && p.tokens[cur+1].text == "." {
			if cur+2 < len(p.tokens) && p.tokens[cur+2].kind == jsTokPunct && (p.tokens[cur+2].text == "[" || p.tokens[cur+2].text == "(") {
				cur += 2
			} else {
				cur++
			}
			tok = p.tokens[cur]
		}
		if tok.kind == jsTokPunct && tok.text == "." {
			if cur+1 >= len(p.tokens) || p.tokens[cur+1].kind != jsTokIdent {
				break
			}
			prop := p.tokens[cur+1].text
			cur += 2
			receiverVal = val
			memberName = prop
			memberIsBare = false
			val = p.accessMember(val, prop, true)
			continue
		}
		if tok.kind == jsTokPunct && tok.text == "[" {
			keyVal, afterKey, keyOK := p.evalExpr(cur+1, depth+1)
			if !keyOK {
				afterKey = p.skipExpr(cur+1, "]")
			}
			if afterKey < len(p.tokens) && p.tokens[afterKey].kind == jsTokPunct && p.tokens[afterKey].text == "]" {
				cur = afterKey + 1
			} else {
				cur = afterKey
			}
			receiverVal = val
			memberIsBare = false
			if keyStr, isStr := keyVal.(string); keyOK && isStr {
				memberName = keyStr
				val = p.accessMember(val, keyStr, true)
			} else if idx, isInt := jsExactInt(keyVal); keyOK && isInt {
				memberName = ""
				switch typed := val.(type) {
				case []any:
					if idx >= 0 && int(idx) < len(typed) {
						val = typed[idx]
					} else {
						val = jsBoundRef{kind: jsRefUnresolved}
					}
				case string:
					runes := []rune(typed)
					if idx >= 0 && int(idx) < len(runes) {
						val = string(runes[idx])
					} else {
						val = jsBoundRef{kind: jsRefUnresolved}
					}
				default:
					val = jsBoundRef{kind: jsRefUnresolved}
				}
			} else {
				memberName = ""
				val = p.accessMember(val, "", false)
			}
			continue
		}
		if tok.kind == jsTokPunct && tok.text == "(" {
			args, afterArgs, _ := p.parseCallArgs(cur, depth+1)
			cur = afterArgs
			val = p.evalInvocation(val, receiverVal, baseIdent, memberName, memberIsBare, args)
			receiverVal = nil
			baseIdent = ""
			memberName = ""
			memberIsBare = false
			continue
		}
		break
	}
	return val, cur, true
}

func (p *jsScriptParser) accessMember(obj any, prop string, propKnown bool) any {
	if propKnown && prop == "constructor" {
		p.sawDynamicRisk = true
		return jsBoundRef{kind: jsRefUnresolved}
	}
	switch typed := obj.(type) {
	case jsBoundRef:
		switch typed.kind {
		case jsRefCuaObject:
			if !propKnown {
				p.sawDynamicRisk = true
				return jsBoundRef{kind: jsRefCuaMethod, methodName: "*"}
			}
			return jsBoundRef{kind: jsRefCuaMethod, methodName: strings.ToLower(strings.TrimSpace(prop))}
		case jsRefCuaMethod:
			if propKnown && (prop == "bind" || prop == "call" || prop == "apply") {
				return typed
			}
			return jsBoundRef{kind: jsRefUnresolved}
		case jsRefStringObject:
			if propKnown {
				switch prop {
				case "fromCharCode":
					return jsBoundRef{kind: jsRefStringFromCharCode}
				case "fromCodePoint":
					return jsBoundRef{kind: jsRefStringFromCodePoint}
				}
			}
			return jsBoundRef{kind: jsRefUnresolved}
		case jsRefStringFromCharCode, jsRefStringFromCodePoint:
			if propKnown && (prop == "apply" || prop == "call" || prop == "bind") {
				return typed
			}
			return jsBoundRef{kind: jsRefUnresolved}
		default:
			return jsBoundRef{kind: jsRefUnresolved}
		}
	case map[string]any:
		if propKnown {
			if v, ok := typed[prop]; ok {
				return v
			}
		}
		return jsBoundRef{kind: jsRefUnresolved}
	default:
		return jsBoundRef{kind: jsRefUnresolved}
	}
}

func (p *jsScriptParser) evalInvocation(callee, receiver any, baseIdent, memberName string, memberIsBare bool, args []any) any {
	if ref, ok := callee.(jsBoundRef); ok {
		switch ref.kind {
		case jsRefCuaMethod:
			switch memberName {
			case "bind":
				if recRef, isRec := receiver.(jsBoundRef); isRec && recRef.kind == jsRefCuaMethod {
					return recRef
				}
				return ref
			case "call":
				if recRef, isRec := receiver.(jsBoundRef); isRec && recRef.kind == jsRefCuaMethod {
					var callArgs []any
					if len(args) > 1 {
						callArgs = args[1:]
					}
					if p.onCall != nil {
						p.onCall(recRef.methodName, callArgs, true)
					}
					return jsBoundRef{kind: jsRefUnresolved}
				}
			case "apply":
				if recRef, isRec := receiver.(jsBoundRef); isRec && recRef.kind == jsRefCuaMethod {
					if len(args) >= 2 {
						if arr, ok := args[1].([]any); ok {
							if p.onCall != nil {
								p.onCall(recRef.methodName, arr, true)
							}
							return jsBoundRef{kind: jsRefUnresolved}
						}
					}
					p.sawDynamicRisk = true
					return jsBoundRef{kind: jsRefUnresolved}
				}
			}
			if p.onCall != nil {
				p.onCall(ref.methodName, args, true)
			}
			return jsBoundRef{kind: jsRefUnresolved}
		case jsRefStringFromCharCode, jsRefStringFromCodePoint:
			if memberName == "bind" {
				return ref
			}
			effective := args
			if memberName == "call" {
				effective = nil
				if len(args) > 1 {
					effective = args[1:]
				}
			} else if memberName == "apply" {
				if len(args) >= 2 {
					if arr, ok := args[1].([]any); ok {
						effective = arr
					} else {
						return jsBoundRef{kind: jsRefUnresolved}
					}
				} else {
					return jsBoundRef{kind: jsRefUnresolved}
				}
			}
			res, _ := evalStringFromCodes(effective, ref.kind == jsRefStringFromCodePoint)
			return res
		}
	}
	if memberName != "" {
		lowMethod := strings.ToLower(memberName)
		switch rec := receiver.(type) {
		case []any:
			return evalArrayMethod(rec, lowMethod, args)
		case string:
			return evalStringMethod(rec, lowMethod, args)
		}
	}
	for _, a := range args {
		if isCuaEscapeValue(a) {
			p.sawDynamicRisk = true
		}
	}
	if memberIsBare && baseIdent != "" && p.onCall != nil {
		p.onCall(baseIdent, args, false)
	} else if !memberIsBare && memberName != "" && p.onCall != nil {
		if strings.EqualFold(memberName, "call") && len(args) >= 1 {
			if toolStr, ok := args[0].(string); ok && isWindowsRunScriptLaunchOrShellTool(toolStr) {
				p.onCall("call", args, true)
			}
		} else if isWindowsRunScriptUnambiguousAppMethod(memberName) {
			p.onCall(memberName, args, false)
		}
	}
	return jsBoundRef{kind: jsRefUnresolved}
}
