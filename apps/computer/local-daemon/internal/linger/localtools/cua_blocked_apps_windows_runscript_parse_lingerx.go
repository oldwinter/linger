package localtools

import (
	"math"
	"strings"
)

func unresolvedOrPartial(vals ...any) any {
	var frags []string
	for _, v := range vals {
		frags = append(frags, collectPartialFragments(v)...)
	}
	if len(frags) > 0 {
		return jsPartialString{fragments: frags}
	}
	return jsBoundRef{kind: jsRefUnresolved}
}

func (p *jsScriptParser) evalUnary(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		if depth > maxRunScriptValDepth {
			p.sawDynamicRisk = true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	tok := p.tokens[pos]
	if tok.kind == jsTokPunct {
		switch tok.text {
		case "!", "~":
			val, next, ok := p.evalUnary(pos+1, depth+1)
			if !ok {
				return nil, pos, false
			}
			if tok.text == "!" {
				if b, isBool := val.(bool); isBool {
					return !b, next, true
				}
			}
			return jsBoundRef{kind: jsRefUnresolved}, next, true
		case "+", "-":
			if pos+1 < len(p.tokens) && p.tokens[pos+1].kind == jsTokPunct && p.tokens[pos+1].text == tok.text {
				_, next, ok := p.evalUnary(pos+2, depth+1)
				if !ok {
					return nil, pos, false
				}
				return jsBoundRef{kind: jsRefUnresolved}, next, true
			}
			val, next, ok := p.evalUnary(pos+1, depth+1)
			if !ok {
				return nil, pos, false
			}
			if n, isNum := val.(float64); isNum {
				if tok.text == "-" {
					return -n, next, true
				}
				return n, next, true
			}
			return jsBoundRef{kind: jsRefUnresolved}, next, true
		}
	}
	if tok.kind == jsTokIdent {
		switch tok.text {
		case "typeof", "void", "delete", "await", "new":
			_, next, ok := p.evalUnary(pos+1, depth+1)
			if !ok {
				return nil, pos, false
			}
			return jsBoundRef{kind: jsRefUnresolved}, next, true
		}
	}
	return p.evalPostfix(pos, depth)
}

func (p *jsScriptParser) isUnaryStart(pos int) bool {
	if pos >= len(p.tokens) {
		return false
	}
	tok := p.tokens[pos]
	if tok.kind == jsTokPunct {
		switch tok.text {
		case "!", "~", "+", "-":
			return true
		}
	}
	if tok.kind == jsTokIdent {
		switch tok.text {
		case "typeof", "void", "delete", "await", "new":
			return true
		}
	}
	return false
}

func (p *jsScriptParser) evalExponentiation(pos, depth int) (any, int, bool) {
	if pos >= len(p.tokens) || depth > maxRunScriptValDepth {
		if depth > maxRunScriptValDepth {
			p.sawDynamicRisk = true
		}
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	// Per ECMAScript, an unparenthesized UnaryExpression cannot be the base of
	// `**`; parse unary expressions directly (including on the RHS of `**`).
	if p.isUnaryStart(pos) {
		return p.evalUnary(pos, depth)
	}
	val, cur, ok := p.evalPostfix(pos, depth)
	if !ok {
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	if cur+1 < len(p.tokens) &&
		p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "*" &&
		p.tokens[cur+1].kind == jsTokPunct && p.tokens[cur+1].text == "*" &&
		!(cur+2 < len(p.tokens) && p.tokens[cur+2].kind == jsTokPunct && p.tokens[cur+2].text == "=") {
		rhs, afterRHS, rhsOK := p.evalExponentiation(cur+2, depth+1)
		if !rhsOK {
			return val, cur, true
		}
		ln, lok := val.(float64)
		rn, rok := rhs.(float64)
		if lok && rok {
			res := math.Pow(ln, rn)
			if !math.IsNaN(res) && !math.IsInf(res, 0) {
				val = res
			} else {
				val = jsBoundRef{kind: jsRefUnresolved}
			}
		} else {
			val = jsBoundRef{kind: jsRefUnresolved}
		}
		cur = afterRHS
	}
	return val, cur, true
}

func (p *jsScriptParser) evalMultiplicative(pos, depth int) (any, int, bool) {
	val, cur, ok := p.evalExponentiation(pos, depth)
	if !ok {
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	for cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct {
		op := p.tokens[cur].text
		if op != "*" && op != "/" && op != "%" {
			break
		}
		if op == "*" && cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct && p.tokens[cur+1].text == "*" {
			break
		}
		if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct && p.tokens[cur+1].text == "=" {
			break
		}
		rhs, afterRHS, rhsOK := p.evalExponentiation(cur+1, depth+1)
		if !rhsOK {
			break
		}
		ln, lok := val.(float64)
		rn, rok := rhs.(float64)
		if lok && rok {
			var res float64
			valid := true
			switch op {
			case "*":
				res = ln * rn
			case "/":
				if rn == 0 {
					valid = false
				} else {
					res = ln / rn
				}
			case "%":
				if rn == 0 {
					valid = false
				} else {
					res = math.Mod(ln, rn)
				}
			}
			if valid && !math.IsNaN(res) && !math.IsInf(res, 0) {
				val = res
			} else {
				val = jsBoundRef{kind: jsRefUnresolved}
			}
		} else {
			val = jsBoundRef{kind: jsRefUnresolved}
		}
		cur = afterRHS
	}
	return val, cur, true
}

func (p *jsScriptParser) evalAdditive(pos, depth int) (any, int, bool) {
	val, cur, ok := p.evalMultiplicative(pos, depth)
	if !ok {
		return jsBoundRef{kind: jsRefUnresolved}, pos, false
	}
	for cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct {
		op := p.tokens[cur].text
		if op != "+" && op != "-" {
			break
		}
		if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct &&
			(p.tokens[cur+1].text == "=" || p.tokens[cur+1].text == op) {
			break
		}
		rhs, afterRHS, rhsOK := p.evalMultiplicative(cur+1, depth+1)
		if !rhsOK {
			break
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
			val = unresolvedOrPartial(val, rhs)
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
			val = unresolvedOrPartial(val, rhs)
		}
		cur = afterRHS
	}
	return val, cur, true
}

func (p *jsScriptParser) matchBinaryOp(cur int) (op string, opLen int, isLogical bool) {
	if cur >= len(p.tokens) {
		return "", 0, false
	}
	tok := p.tokens[cur]
	if tok.kind == jsTokIdent && (tok.text == "in" || tok.text == "instanceof") {
		return tok.text, 1, false
	}
	if tok.kind != jsTokPunct {
		return "", 0, false
	}
	nextText := ""
	if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct {
		nextText = p.tokens[cur+1].text
	}
	thirdText := ""
	if cur+2 < len(p.tokens) && p.tokens[cur+2].kind == jsTokPunct {
		thirdText = p.tokens[cur+2].text
	}
	switch tok.text {
	case "&", "|", "?":
		if nextText == tok.text {
			if thirdText == "=" {
				return "", 0, false
			}
			return tok.text + tok.text, 2, true
		}
		if tok.text == "?" || nextText == "=" {
			return "", 0, false
		}
		return tok.text, 1, false
	case "^":
		if nextText == "=" {
			return "", 0, false
		}
		return "^", 1, false
	case "=", "!":
		if nextText != "=" {
			return "", 0, false
		}
		if thirdText == "=" {
			return tok.text + "==", 3, false
		}
		return tok.text + "=", 2, false
	case "<", ">":
		if nextText == tok.text {
			if tok.text == ">" && thirdText == ">" {
				if cur+3 < len(p.tokens) && p.tokens[cur+3].kind == jsTokPunct && p.tokens[cur+3].text == "=" {
					return "", 0, false
				}
				return ">>>", 3, false
			}
			if thirdText == "=" {
				return "", 0, false
			}
			return tok.text + tok.text, 2, false
		}
		if nextText == "=" {
			return tok.text + "=", 2, false
		}
		return tok.text, 1, false
	}
	return "", 0, false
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

func (p *jsScriptParser) matchAssignOp(cur int) (opLen int, isSimple bool) {
	if cur >= len(p.tokens) || p.tokens[cur].kind != jsTokPunct {
		return 0, false
	}
	nextText := ""
	if cur+1 < len(p.tokens) && p.tokens[cur+1].kind == jsTokPunct {
		nextText = p.tokens[cur+1].text
	}
	thirdText := ""
	if cur+2 < len(p.tokens) && p.tokens[cur+2].kind == jsTokPunct {
		thirdText = p.tokens[cur+2].text
	}
	switch p.tokens[cur].text {
	case "=":
		if nextText == "=" || nextText == ">" {
			return 0, false
		}
		return 1, true
	case "+", "-", "/", "%", "^":
		if nextText == "=" {
			return 2, false
		}
	case "*":
		if nextText == "=" {
			return 2, false
		}
		if nextText == "*" && thirdText == "=" {
			return 3, false
		}
	case "&", "|", "?":
		if nextText == "=" && p.tokens[cur].text != "?" {
			return 2, false
		}
		if nextText == p.tokens[cur].text && thirdText == "=" {
			return 3, false
		}
	case "<", ">":
		if nextText == p.tokens[cur].text {
			if thirdText == "=" {
				return 3, false
			}
			if p.tokens[cur].text == ">" && thirdText == ">" &&
				cur+3 < len(p.tokens) && p.tokens[cur+3].kind == jsTokPunct && p.tokens[cur+3].text == "=" {
				return 4, false
			}
		}
	}
	return 0, false
}

func (p *jsScriptParser) scanSubRange(start, end int) {
	if start < 0 || end > len(p.tokens) || start >= end || (start == 0 && end == len(p.tokens)) {
		return
	}
	child := &jsScriptParser{
		tokens:         p.tokens[start:end],
		env:            p.env,
		sawDynamicRisk: p.sawDynamicRisk,
		sawControlFlow: p.sawControlFlow,
		onCall:         p.onCall,
	}
	child.scanStatements()
	p.sawDynamicRisk = p.sawDynamicRisk || child.sawDynamicRisk
	p.sawControlFlow = p.sawControlFlow || child.sawControlFlow
}

func (p *jsScriptParser) evalExprUntil(pos, depth int, stopPuncts string) (any, int, bool) {
	end := p.skipExpr(pos, stopPuncts)
	val, next, ok := p.evalExpr(pos, depth)
	if ok && next == end {
		return val, end, true
	}
	scanStart := pos
	if ok && next > pos && next <= end {
		scanStart = next
	}
	if scanStart < end {
		p.scanSubRange(scanStart, end)
	}
	if ok {
		return unresolvedOrPartial(val), end, false
	}
	return jsBoundRef{kind: jsRefUnresolved}, end, false
}

func (p *jsScriptParser) isInfixOperatorAt(pos int) bool {
	if pos >= len(p.tokens) {
		return false
	}
	tok := p.tokens[pos]
	if tok.kind == jsTokIdent {
		return tok.text == "in" || tok.text == "instanceof"
	}
	if tok.kind != jsTokPunct {
		return false
	}
	switch tok.text {
	case "+", "-", "*", "/", "%", "&", "|", "^", "<", ">", "=", "!", "?":
		return true
	}
	return false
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
		spread := false
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "..." {
			spread = true
			pos++
		}
		val, next, ok := p.evalExprUntil(pos, depth, ",]")
		if ok {
			if spread {
				if sub, isArr := val.([]any); isArr {
					out = append(out, sub...)
				} else {
					out = append(out, jsBoundRef{kind: jsRefUnresolved})
				}
			} else {
				out = append(out, val)
			}
		} else {
			out = append(out, val)
		}
		pos = next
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
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "..." {
			pos++
			val, next, ok := p.evalExprUntil(pos, depth, ",}")
			if ok {
				if isCuaEscapeValue(val) {
					p.sawDynamicRisk = true
				}
				if sub, isMap := val.(map[string]any); isMap {
					for k, v := range sub {
						out[k] = v
					}
				} else {
					out[jsDynamicKeySentinel] = jsBoundRef{kind: jsRefUnresolved}
				}
			} else {
				out[jsDynamicKeySentinel] = jsBoundRef{kind: jsRefUnresolved}
			}
			pos = next
			if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
				pos++
			}
			continue
		}
		var key string
		var keyOK bool
		switch p.tokens[pos].kind {
		case jsTokIdent, jsTokString, jsTokNumber:
			key = p.tokens[pos].text
			keyOK = true
			pos++
		case jsTokPunct:
			if p.tokens[pos].text == "[" {
				kv, nextPos, ok := p.evalExprUntil(pos+1, depth, "]")
				if nextPos < len(p.tokens) && p.tokens[nextPos].kind == jsTokPunct && p.tokens[nextPos].text == "]" {
					if ks, isStr := kv.(string); ok && isStr {
						key = ks
					} else {
						key = jsDynamicKeySentinel
					}
					keyOK = true
					pos = nextPos + 1
				}
			}
		}
		if !keyOK {
			out[jsDynamicKeySentinel] = jsBoundRef{kind: jsRefUnresolved}
			end := p.skipExpr(pos, ",}")
			p.scanSubRange(pos, end)
			pos = end
			if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
				pos++
			}
			continue
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == ":" {
			pos++
			// Consume the full field value expression up to the top-level ',' or '}'.
			// Nested calls inside the expression are inspected; unresolvable values
			// only mark this known key's value as unresolved, never jsDynamicKeySentinel.
			val, next, _ := p.evalExprUntil(pos, depth, ",}")
			out[key] = val
			pos = next
		} else if pos >= len(p.tokens) || (p.tokens[pos].kind == jsTokPunct && (p.tokens[pos].text == "," || p.tokens[pos].text == "}")) {
			if bound, ok := p.env[key]; ok {
				out[key] = bound
			} else {
				out[key] = jsBoundRef{kind: jsRefUnresolved}
			}
		} else {
			// Method shorthand, getter/setter, or unexpected syntax after property name.
			out[jsDynamicKeySentinel] = jsBoundRef{kind: jsRefUnresolved}
			end := p.skipExpr(pos, ",}")
			p.scanSubRange(pos, end)
			pos = end
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
			pos++
		}
	}
	return out, pos, true
}

func (p *jsScriptParser) parseCallArgs(pos, depth int) ([]any, int, bool) {
	if pos >= len(p.tokens) || p.tokens[pos].kind != jsTokPunct || p.tokens[pos].text != "(" {
		return nil, pos, false
	}
	pos++
	var args []any
	for pos < len(p.tokens) {
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == ")" {
			return args, pos + 1, true
		}
		spread := false
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "..." {
			spread = true
			pos++
		}
		val, next, ok := p.evalExprUntil(pos, depth, ",)")
		if ok {
			if spread {
				if sub, isArr := val.([]any); isArr {
					args = append(args, sub...)
				} else {
					args = append(args, jsBoundRef{kind: jsRefUnresolved})
				}
			} else {
				args = append(args, val)
			}
		} else {
			args = append(args, val)
		}
		pos = next
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
			pos++
		}
	}
	return args, pos, true
}

type jsObjectBindingEntry struct {
	propKey   string
	keyKnown  bool
	isRest    bool
	localName string
}

func (p *jsScriptParser) parseVarDecl(pos int) int {
	cur := pos + 1
	for cur < len(p.tokens) {
		switch {
		case p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "{":
			cur++
			var entries []jsObjectBindingEntry
			for cur < len(p.tokens) && !(p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "}") {
				var entry jsObjectBindingEntry
				switch p.tokens[cur].kind {
				case jsTokIdent, jsTokString:
					entry.propKey = p.tokens[cur].text
					entry.keyKnown = true
					entry.localName = p.tokens[cur].text
					cur++
				case jsTokPunct:
					if p.tokens[cur].text == "..." {
						cur++
						if cur < len(p.tokens) && p.tokens[cur].kind == jsTokIdent {
							entry.isRest = true
							entry.localName = p.tokens[cur].text
							cur++
						}
					} else if p.tokens[cur].text == "[" {
						kv, nextPos, ok := p.evalExpr(cur+1, 0)
						if !ok {
							nextPos = p.skipExpr(cur+1, "]")
						}
						if ks, isStr := kv.(string); ok && isStr {
							entry.propKey = ks
							entry.keyKnown = true
						}
						if nextPos < len(p.tokens) && p.tokens[nextPos].kind == jsTokPunct && p.tokens[nextPos].text == "]" {
							cur = nextPos + 1
						} else {
							cur = nextPos
						}
					} else {
						cur = p.skipExpr(cur, ",}")
					}
				default:
					cur++
				}
				if !entry.isRest && cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == ":" {
					cur++
					if cur < len(p.tokens) && p.tokens[cur].kind == jsTokIdent {
						entry.localName = p.tokens[cur].text
						cur++
					}
				}
				if entry.localName != "" {
					entries = append(entries, entry)
				}
				if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "=" {
					cur = p.skipExpr(cur+1, ",}")
				}
				if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "," {
					cur++
				}
			}
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "}" {
				cur++
			}
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "=" {
				rhs, nextPos, ok := p.evalExpr(cur+1, 0)
				if !ok || p.isInfixOperatorAt(nextPos) {
					end := p.skipExpr(cur+1, ",;")
					scanFrom := cur + 1
					if ok && nextPos > cur+1 && nextPos <= end {
						scanFrom = nextPos
					}
					p.scanSubRange(scanFrom, end)
					rhs = unresolvedOrPartial(rhs)
					nextPos = end
				}
				for _, entry := range entries {
					if entry.isRest {
						if ref, isRef := rhs.(jsBoundRef); isRef && ref.kind == jsRefCuaObject {
							p.bindVar(entry.localName, ref)
						} else {
							p.bindVar(entry.localName, jsBoundRef{kind: jsRefUnresolved})
						}
						continue
					}
					p.bindVar(entry.localName, p.accessMember(rhs, entry.propKey, entry.keyKnown))
				}
				cur = nextPos
			}
		case p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "[":
			cur++
			var names []string
			for cur < len(p.tokens) && !(p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "]") {
				if p.tokens[cur].kind == jsTokIdent {
					names = append(names, p.tokens[cur].text)
					cur++
				} else if p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "," {
					names = append(names, "")
					cur++
					continue
				} else {
					cur = p.skipExpr(cur, ",]")
				}
				if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "," {
					cur++
				}
			}
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "]" {
				cur++
			}
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "=" {
				rhs, nextPos, ok := p.evalExpr(cur+1, 0)
				if !ok || p.isInfixOperatorAt(nextPos) {
					end := p.skipExpr(cur+1, ",;")
					scanFrom := cur + 1
					if ok && nextPos > cur+1 && nextPos <= end {
						scanFrom = nextPos
					}
					p.scanSubRange(scanFrom, end)
					rhs = unresolvedOrPartial(rhs)
					nextPos = end
				}
				arr, isArr := rhs.([]any)
				for idx, name := range names {
					if name == "" {
						continue
					}
					if isArr && idx < len(arr) {
						p.bindVar(name, arr[idx])
					} else {
						p.bindVar(name, jsBoundRef{kind: jsRefUnresolved})
					}
				}
				cur = nextPos
			}
		case p.tokens[cur].kind == jsTokIdent:
			varName := p.tokens[cur].text
			cur++
			if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "=" {
				rhs, nextPos, ok := p.evalExpr(cur+1, 0)
				if !ok || p.isInfixOperatorAt(nextPos) {
					end := p.skipExpr(cur+1, ",;")
					scanFrom := cur + 1
					if ok && nextPos > cur+1 && nextPos <= end {
						scanFrom = nextPos
					}
					p.scanSubRange(scanFrom, end)
					rhs = unresolvedOrPartial(rhs)
					nextPos = end
				}
				p.bindVar(varName, rhs)
				cur = nextPos
			} else {
				p.bindVar(varName, jsBoundRef{kind: jsRefUnresolved})
			}
		default:
			return cur
		}
		if cur < len(p.tokens) && p.tokens[cur].kind == jsTokPunct && p.tokens[cur].text == "," {
			cur++
			continue
		}
		break
	}
	return cur
}

func (p *jsScriptParser) scanStatements() {
	for i := 0; i < len(p.tokens); {
		tok := p.tokens[i]
		if tok.kind == jsTokIdent {
			if isDangerousJSDynamicIdent(tok.text) {
				p.sawDynamicRisk = true
				i++
				continue
			}
			switch tok.text {
			case "const", "let", "var":
				next := p.parseVarDecl(i)
				if next <= i {
					i++
				} else {
					i = next
				}
				continue
			case "function":
				i++
				if i < len(p.tokens) && p.tokens[i].kind == jsTokIdent {
					i++
				}
				if i < len(p.tokens) && p.tokens[i].kind == jsTokPunct && p.tokens[i].text == "(" {
					i++
					for i < len(p.tokens) && !(p.tokens[i].kind == jsTokPunct && p.tokens[i].text == ")") {
						if p.tokens[i].kind == jsTokIdent {
							p.bindVar(p.tokens[i].text, jsBoundRef{kind: jsRefUnresolved})
						}
						i++
					}
					if i < len(p.tokens) && p.tokens[i].kind == jsTokPunct && p.tokens[i].text == ")" {
						i++
					}
				}
				continue
			case "if", "else", "for", "while", "do", "try", "catch", "switch", "case":
				p.sawControlFlow = true
				i++
				continue
			case "return", "await", "async", "throw", "yield", "typeof", "void",
				"delete", "new", "finally", "default", "break", "continue", "export", "import":
				i++
				continue
			}
			if i+2 < len(p.tokens) && p.tokens[i+1].kind == jsTokPunct {
				if p.tokens[i+1].text == "=" && !(p.tokens[i+2].kind == jsTokPunct && (p.tokens[i+2].text == "=" || p.tokens[i+2].text == ">")) {
					rhs, nextPos, ok := p.evalExpr(i+2, 0)
					if !ok || p.isInfixOperatorAt(nextPos) {
						end := p.skipExpr(i+2, ";")
						scanFrom := i + 2
						if ok && nextPos > i+2 && nextPos <= end {
							scanFrom = nextPos
						}
						p.scanSubRange(scanFrom, end)
						rhs = unresolvedOrPartial(rhs)
						nextPos = end
					}
					p.reassignVar(tok.text, rhs)
					if nextPos <= i {
						i++
					} else {
						i = nextPos
					}
					continue
				}
				if p.tokens[i+1].text == "+" && p.tokens[i+2].kind == jsTokPunct && p.tokens[i+2].text == "=" {
					rhs, nextPos, ok := p.evalExpr(i+3, 0)
					if !ok || p.isInfixOperatorAt(nextPos) {
						end := p.skipExpr(i+3, ";")
						scanFrom := i + 3
						if ok && nextPos > i+3 && nextPos <= end {
							scanFrom = nextPos
						}
						p.scanSubRange(scanFrom, end)
						p.reassignVar(tok.text, jsBoundRef{kind: jsRefUnresolved})
						nextPos = end
					} else if prev, hasPrev := p.env[tok.text]; hasPrev && !p.sawControlFlow {
						if ps, ok1 := jsPrimitiveToString(prev); ok1 {
							if rs, ok2 := jsPrimitiveToString(rhs); ok2 {
								p.bindVar(tok.text, ps+rs)
							} else {
								p.bindVar(tok.text, jsPartialString{fragments: append([]string{ps}, collectPartialFragments(rhs)...)})
							}
						} else {
							p.bindVar(tok.text, jsBoundRef{kind: jsRefUnresolved})
						}
					} else {
						p.reassignVar(tok.text, jsBoundRef{kind: jsRefUnresolved})
					}
					if nextPos <= i {
						i++
					} else {
						i = nextPos
					}
					continue
				}
			}
			_, nextPos, ok := p.evalExpr(i, 0)
			if ok && nextPos > i {
				i = nextPos
				continue
			}
			i++
			continue
		}
		if tok.kind == jsTokRegex {
			_, nextPos, ok := p.evalExpr(i, 0)
			if ok && nextPos > i {
				i = nextPos
				continue
			}
			i++
			continue
		}
		if tok.kind == jsTokPunct {
			switch tok.text {
			case ".":
				// Keep detached member accesses (e.g. after a regex literal like
				// `/hello/.exec(text)`) as member invocations rather than bare calls,
				// while still inspecting their call arguments for nested calls.
				if i+1 < len(p.tokens) && p.tokens[i+1].kind == jsTokIdent {
					member := p.tokens[i+1].text
					if member == "constructor" {
						p.sawDynamicRisk = true
					}
					if i+2 < len(p.tokens) && p.tokens[i+2].kind == jsTokPunct && p.tokens[i+2].text == "(" {
						args, nextPos, _ := p.parseCallArgs(i+2, 0)
						p.evalInvocation(jsBoundRef{kind: jsRefUnresolved}, jsBoundRef{kind: jsRefUnresolved}, "", member, false, args)
						if nextPos > i {
							i = nextPos
							continue
						}
					}
					i += 2
					continue
				}
			case "(":
				if i > 0 && p.tokens[i-1].kind == jsTokPunct && p.tokens[i-1].text == ")" {
					args, nextPos, _ := p.parseCallArgs(i, 0)
					for _, a := range args {
						if isCuaEscapeValue(a) {
							p.sawDynamicRisk = true
						}
					}
					if nextPos > i {
						i = nextPos
						continue
					}
				}
				_, nextPos, ok := p.evalExpr(i, 0)
				if ok && nextPos > i {
					i = nextPos
					continue
				}
			case "[":
				_, nextPos, ok := p.evalExpr(i, 0)
				if ok && nextPos > i {
					i = nextPos
					continue
				}
			}
		}
		i++
	}
}
