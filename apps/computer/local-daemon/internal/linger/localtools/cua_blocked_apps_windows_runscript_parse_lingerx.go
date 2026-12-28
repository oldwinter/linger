package localtools

import "strings"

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
		spread := false
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "..." {
			spread = true
			pos++
		}
		val, next, ok := p.evalExpr(pos, depth)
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
			pos = next
		} else {
			out = append(out, jsBoundRef{kind: jsRefUnresolved})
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
		if p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "..." {
			pos++
			val, next, ok := p.evalExpr(pos, depth)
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
				pos = next
			} else {
				out[jsDynamicKeySentinel] = jsBoundRef{kind: jsRefUnresolved}
				pos = p.skipExpr(pos, ",}")
			}
			if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
				pos++
			}
			continue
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
				kv, nextPos, ok := p.evalExpr(pos+1, depth)
				if !ok {
					nextPos = p.skipExpr(pos+1, "]")
				}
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
			pos = p.skipExpr(pos, ",}")
			if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == "," {
				pos++
			}
			continue
		}
		if pos < len(p.tokens) && p.tokens[pos].kind == jsTokPunct && p.tokens[pos].text == ":" {
			pos++
			val, next, ok := p.evalExpr(pos, depth)
			if ok {
				out[key] = val
				pos = next
			} else {
				out[key] = jsBoundRef{kind: jsRefUnresolved}
				pos = p.skipExpr(pos, ",}")
			}
		} else if bound, ok := p.env[key]; ok {
			out[key] = bound
		} else {
			out[key] = jsBoundRef{kind: jsRefUnresolved}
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
		val, next, ok := p.evalExpr(pos, depth)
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
			pos = next
		} else {
			args = append(args, jsBoundRef{kind: jsRefUnresolved})
			pos = p.skipExpr(pos, ",)")
		}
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
				if !ok {
					rhs = jsBoundRef{kind: jsRefUnresolved}
					nextPos = p.skipExpr(cur+1, ",;")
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
				if !ok {
					rhs = jsBoundRef{kind: jsRefUnresolved}
					nextPos = p.skipExpr(cur+1, ",;")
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
				if !ok {
					rhs = jsBoundRef{kind: jsRefUnresolved}
					nextPos = p.skipExpr(cur+1, ",;")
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
					if !ok {
						rhs = jsBoundRef{kind: jsRefUnresolved}
						nextPos = p.skipExpr(i+2, ";")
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
					if !ok {
						p.reassignVar(tok.text, jsBoundRef{kind: jsRefUnresolved})
						nextPos = p.skipExpr(i+3, ";")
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
		if tok.kind == jsTokPunct {
			switch tok.text {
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
