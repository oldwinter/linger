package native

import "strings"

type piJSONExpect uint8

const (
	piJSONRoot piJSONExpect = iota
	piJSONExpectKey
	piJSONExpectColon
	piJSONExpectValue
	piJSONInScalar
	piJSONAfterValue
	piJSONTopDone
)

type piToolJSONCore struct {
	unquotedVal, unquotedIsKey, unquotedArrElem bool
	sawToken, prevIdent, rootBareKeyQuote       bool
	numSawDigit                                 bool
	depth                                       int
	objMask                                     uint64
	phase                                       piJSONExpect
	scalarWord                                  string
	scalarIdx                                   uint8
}

// piToolJSONMachine tracks JSON structure and quote/brace balance across
// well-formed and single-mutation malformed tool-call payloads in O(1) per byte.
type piToolJSONMachine struct {
	inString, escaped, inKeyString, hasPreAngle bool
	lastStringByte                              byte
	core, preAngle                              piToolJSONCore
}

func (m *piToolJSONMachine) reset() { *m = piToolJSONMachine{} }

func (m *piToolJSONMachine) topIsObject() bool {
	return m.core.depth > 0 && m.core.depth <= 64 &&
		(m.core.objMask&(uint64(1)<<(m.core.depth-1))) != 0
}

func (m *piToolJSONMachine) pushContainer(isObj bool) {
	if m.core.depth >= 0 && m.core.depth < 64 {
		if isObj {
			m.core.objMask |= uint64(1) << m.core.depth
		} else {
			m.core.objMask &^= uint64(1) << m.core.depth
		}
	}
	m.core.depth++
	m.core.sawToken, m.core.prevIdent = true, false
	if isObj {
		m.core.phase = piJSONExpectKey
	} else {
		m.core.phase = piJSONExpectValue
	}
}

func (m *piToolJSONMachine) popContainer() {
	if m.core.depth > 0 {
		m.core.depth--
	}
	m.core.prevIdent = false
	if m.core.depth > 0 {
		m.core.phase = piJSONAfterValue
	} else {
		m.core.phase = piJSONTopDone
	}
}

func (m *piToolJSONMachine) enterUnquoted(isKey, isArrElem bool) {
	m.core.unquotedVal, m.core.unquotedIsKey, m.core.unquotedArrElem = true, isKey, isArrElem
	m.core.prevIdent = false
	m.core.scalarWord, m.core.scalarIdx, m.core.numSawDigit = "", 0, false
}

func (m *piToolJSONMachine) startScalar(word string, idx uint8, sawDigit bool) {
	m.core.phase, m.core.scalarWord, m.core.scalarIdx, m.core.numSawDigit = piJSONInScalar, word, idx, sawDigit
}

func (m *piToolJSONMachine) scalarComplete() bool {
	if m.core.scalarWord != "" {
		return int(m.core.scalarIdx) == len(m.core.scalarWord)
	}
	return m.core.numSawDigit
}

func (m *piToolJSONMachine) restoreBeforeAngle() {
	if m.hasPreAngle {
		m.core, m.hasPreAngle = m.preAngle, false
	}
}

func (m *piToolJSONMachine) setDoneOrAfterPhase() {
	if m.core.depth > 0 {
		m.core.phase = piJSONAfterValue
	} else {
		m.core.phase = piJSONTopDone
	}
}

func (m *piToolJSONMachine) clearAfterAmbiguousCloseMatch() {
	m.inString, m.escaped, m.inKeyString, m.lastStringByte, m.hasPreAngle = false, false, false, 0, false
	m.core.unquotedVal, m.core.unquotedIsKey, m.core.unquotedArrElem, m.core.prevIdent = false, false, false, false
	if m.core.phase == piJSONExpectValue || m.core.phase == piJSONExpectColon ||
		(m.core.phase == piJSONInScalar && !m.scalarComplete()) {
		m.setDoneOrAfterPhase()
	}
	m.core.scalarWord, m.core.scalarIdx, m.core.numSawDigit = "", 0, false
}

func (m *piToolJSONMachine) needsAmbiguousClose() bool {
	if !m.core.sawToken {
		return false
	}
	if m.core.depth > 0 || m.core.unquotedVal {
		return true
	}
	switch m.core.phase {
	case piJSONExpectValue, piJSONExpectColon:
		return true
	case piJSONInScalar:
		return !m.scalarComplete()
	default:
		return false
	}
}

func (m *piToolJSONMachine) onEnteredAmbiguousClose() {
	if m.core.phase == piJSONExpectValue || m.core.phase == piJSONExpectColon ||
		(m.core.phase == piJSONInScalar && !m.scalarComplete()) {
		m.enterUnquoted(false, false)
	}
}

func (m *piToolJSONMachine) openString(isKey bool) bool {
	m.inString, m.escaped, m.inKeyString, m.lastStringByte = true, false, isKey, 0
	m.core.sawToken, m.core.prevIdent = true, false
	return true
}

func (m *piToolJSONMachine) advance(c byte) bool {
	if m.inString {
		if m.escaped {
			m.escaped = false
		} else if c == '\\' {
			m.escaped = true
		} else if c == '"' {
			m.inString, m.core.prevIdent = false, false
			if m.inKeyString {
				switch m.lastStringByte {
				case '{':
					m.pushContainer(true)
				case '[':
					m.pushContainer(false)
				case ':':
					m.core.phase = piJSONExpectValue
				default:
					m.core.phase = piJSONExpectColon
				}
			} else {
				m.setDoneOrAfterPhase()
			}
			m.inKeyString, m.lastStringByte = false, 0
		} else {
			m.lastStringByte = c
		}
		return true
	}

	if c == '<' {
		m.preAngle, m.hasPreAngle = m.core, true
	}

	if m.core.unquotedVal {
		switch c {
		case '"':
			isKey := m.core.unquotedIsKey
			m.core.unquotedVal, m.core.unquotedIsKey, m.core.unquotedArrElem, m.core.prevIdent = false, false, false, false
			if isKey {
				m.core.phase = piJSONExpectColon
			} else {
				m.setDoneOrAfterPhase()
			}
		case '}':
			if m.core.unquotedIsKey && m.topIsObject() {
				m.core.unquotedVal, m.core.unquotedIsKey = false, false
				m.popContainer()
			} else {
				m.core.unquotedArrElem = false
			}
		case ']':
			if m.core.unquotedArrElem && m.core.depth > 0 && !m.topIsObject() {
				m.core.unquotedVal, m.core.unquotedArrElem = false, false
				m.popContainer()
			}
		case ':':
			if m.core.unquotedIsKey && m.topIsObject() {
				m.core.unquotedVal, m.core.unquotedIsKey, m.core.phase = false, false, piJSONExpectValue
			} else {
				m.core.unquotedArrElem = false
			}
		case '{', '[', '<', '>':
			m.core.unquotedArrElem = false
		}
		return false
	}

	if m.core.phase == piJSONInScalar {
		if m.core.scalarWord != "" {
			if int(m.core.scalarIdx) < len(m.core.scalarWord) && c == m.core.scalarWord[m.core.scalarIdx] {
				m.core.scalarIdx++
				return false
			}
		} else if (c >= '0' && c <= '9') || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-' {
			if c >= '0' && c <= '9' {
				m.core.numSawDigit = true
			}
			return false
		}
		complete := m.scalarComplete()
		m.core.scalarWord, m.core.scalarIdx, m.core.numSawDigit = "", 0, false
		if c == '"' {
			m.setDoneOrAfterPhase()
			return false
		}
		if !complete {
			m.enterUnquoted(false, m.core.depth > 0 && !m.topIsObject() && c != '{' && c != '}' && c != ':' && c != '<')
			return false
		}
		m.setDoneOrAfterPhase()
	}

	if piIsJSONSpace(c) {
		m.core.prevIdent = false
		return false
	}

	switch m.core.phase {
	case piJSONRoot:
		switch c {
		case '{':
			m.core.rootBareKeyQuote = false
			m.pushContainer(true)
		case '[':
			m.core.rootBareKeyQuote = false
			m.pushContainer(false)
		case '"':
			if !m.core.prevIdent {
				m.core.rootBareKeyQuote = false
				return m.openString(false)
			}
			m.core.rootBareKeyQuote, m.core.prevIdent = true, false
		case ':':
			if m.core.rootBareKeyQuote {
				m.core.rootBareKeyQuote = false
				m.pushContainer(true)
				m.core.phase = piJSONExpectValue
			}
			m.core.prevIdent = false
		case '}', ']':
			m.core.rootBareKeyQuote = false
			if m.core.sawToken {
				m.enterUnquoted(false, false)
			}
			m.core.prevIdent = false
		default:
			m.core.rootBareKeyQuote = false
			m.core.prevIdent = piNameByte(c)
		}

	case piJSONExpectKey:
		switch c {
		case '"':
			return m.openString(true)
		case '}':
			if m.topIsObject() {
				m.popContainer()
			} else {
				m.enterUnquoted(false, false)
			}
		default:
			m.enterUnquoted(true, false)
		}

	case piJSONExpectColon:
		if c == ':' {
			m.core.phase, m.core.prevIdent = piJSONExpectValue, false
		} else {
			m.enterUnquoted(false, false)
		}

	case piJSONExpectValue:
		inArr := m.core.depth > 0 && !m.topIsObject()
		switch c {
		case '"':
			return m.openString(false)
		case '{':
			m.pushContainer(true)
		case '[':
			m.pushContainer(false)
		case ']':
			if inArr {
				m.popContainer()
			} else {
				m.enterUnquoted(false, false)
			}
		case 't':
			m.startScalar("true", 1, false)
		case 'f':
			m.startScalar("false", 1, false)
		case 'n':
			m.startScalar("null", 1, false)
		case '-':
			m.startScalar("", 0, false)
		default:
			if c >= '0' && c <= '9' {
				m.startScalar("", 0, true)
			} else {
				m.enterUnquoted(false, inArr && c != '}' && c != ':' && c != '<')
			}
		}

	case piJSONAfterValue:
		switch c {
		case ',':
			if m.topIsObject() {
				m.core.phase = piJSONExpectKey
			} else {
				m.core.phase = piJSONExpectValue
			}
		case '}':
			if m.topIsObject() {
				m.popContainer()
			} else {
				m.enterUnquoted(false, false)
			}
		case ']':
			if !m.topIsObject() {
				m.popContainer()
			} else {
				m.enterUnquoted(false, false)
			}
		case ':':
			if m.topIsObject() {
				m.core.phase = piJSONExpectValue
			} else {
				m.enterUnquoted(false, false)
			}
		default:
			m.enterUnquoted(false, false)
		}

	case piJSONTopDone:
		switch c {
		case '{':
			m.pushContainer(true)
		case '[':
			m.pushContainer(false)
		case ':':
			m.core.phase = piJSONExpectValue
		case ',':
			m.core.phase = piJSONExpectKey
		case '}', ']':
			m.enterUnquoted(false, false)
		case '"':
			if !m.core.prevIdent {
				return m.openString(false)
			}
			m.core.prevIdent = false
		default:
			m.core.prevIdent = piNameByte(c)
		}
	}
	return false
}

func piSpecialToolOpenSuffix(held []byte) bool {
	const tag = "<|tool_call|>"
	return len(held) >= len(tag) && strings.EqualFold(string(held[len(held)-len(tag):]), tag)
}

func piSpecialToolCloseKind(held []byte) (matched, boundary bool) {
	const closeTag = "<|/tool_call|>"
	if len(held) >= len(closeTag) && strings.EqualFold(string(held[len(held)-len(closeTag):]), closeTag) {
		return true, false
	}
	if core, _, ok := piLastAnglePipeToken(held); ok && piIsHarmonyBoundaryCore(core) {
		return true, true
	}
	return false, false
}

func piTrailingToolOpenSlice(buf []byte) []byte {
	const specialOpen = "<|tool_call|>"
	if len(buf) >= len(specialOpen) && strings.EqualFold(string(buf[len(buf)-len(specialOpen):]), specialOpen) {
		return buf[len(buf)-len(specialOpen):]
	}
	for _, name := range []string{"tool_call", "tool_response", "function_call", "invoke"} {
		exact := "<" + name + ">"
		if len(buf) >= len(exact) && strings.EqualFold(string(buf[len(buf)-len(exact):]), exact) {
			return buf[len(buf)-len(exact):]
		}
		if len(buf) >= len(name)+2 {
			sub := buf[len(buf)-(len(name)+2):]
			last := sub[len(sub)-1]
			if strings.EqualFold(string(sub[:len(sub)-1]), "<"+name) &&
				(last == ' ' || last == '\t' || last == '\n' || last == '\r' || last == '/') {
				return sub
			}
		}
	}
	return nil
}

func piXMLHeldBodyLooksToolAttempt(held []byte) bool {
	if len(held) == 0 || held[0] != '<' {
		return true
	}
	s, j := string(held), 1
	for j < len(s) && piNameByte(s[j]) {
		j++
	}
	endPos, _, closed, _ := piScanTagHeaderClose(s, j, len(s))
	return !closed || piPayloadLooksToolAttempt(s[endPos:])
}

func (f *piMarkupFilter) tryOpenToolInnerPrivate(win []byte, c byte, outerNested bool) bool {
	if name, exact, ok := piPrivateOpenSuffix(win); ok && piIsPrivateBlockTag(name) {
		if !outerNested {
			f.toolJSON.restoreBeforeAngle()
		}
		f.toolSawPrivate = true
		if exact {
			f.priv.openXML(name)
		} else {
			f.priv.openXMLAttrs(name, c)
		}
		return true
	}
	if piHarmonyChannelHeaderSuffix(win) {
		if !outerNested {
			f.toolJSON.restoreBeforeAngle()
		}
		f.toolSawPrivate = true
		f.priv.openChannelHeader()
		return true
	}
	if piHasHarmonyDirectPrivateSuffix(win) {
		if !outerNested {
			f.toolJSON.restoreBeforeAngle()
		}
		f.toolSawPrivate = true
		f.priv.openDirectChannel()
		return true
	}
	return false
}

func (f *piMarkupFilter) enterAmbigPending(raw []byte, overflowOrPrivate bool) {
	f.toolJSON.onEnteredAmbiguousClose()
	f.ambigPending = true
	f.ambigOverflowOrPrivate = overflowOrPrivate
	if !overflowOrPrivate {
		f.ambigRaw = append(f.ambigRaw[:0], raw...)
	} else {
		f.ambigRaw = f.ambigRaw[:0]
	}
	f.ambigTail, f.ambigTailSawPrivate = f.ambigTail[:0], false
}

func (f *piMarkupFilter) finishToolBlock(raw []byte, overflowOrPrivate bool) {
	keepPriv := f.priv
	keepPrivActive := keepPriv.isActive()
	f.held, f.specialRaw, f.closeTag = f.held[:0], f.specialRaw[:0], ""
	f.toolOverflow, f.specialToolDepth = false, 0
	f.specialToolOverflow, f.specialToolRawOverflow = false, false
	f.toolXMLStack = f.toolXMLStack[:0]
	f.toolXMLMismatch, f.toolXMLPendingOpen, f.toolXMLPendingName = false, false, ""
	f.resetToolPayloadTracking()
	f.lastWasCR = false
	f.recordClosedToolBlock(raw, overflowOrPrivate || keepPrivActive)
	if keepPrivActive {
		f.priv, f.state = keepPriv, piPrivate
	} else {
		f.state = piPlain
	}
}

func (f *piMarkupFilter) commitAmbiguousToolClose(openSuffix []byte, out *strings.Builder) {
	openCopy := append([]byte(nil), openSuffix...)
	f.priv.reset()
	f.finishToolBlock(nil, true)
	for _, b := range openCopy {
		f.step(b, out)
	}
}

func (f *piMarkupFilter) stepInnerToolPrivate(c byte, isSpecial bool) bool {
	if !f.priv.isActive() {
		return false
	}
	replay, reconsume, ev := f.priv.step(c)
	if f.priv.sawToolTag {
		f.sawToolTag = true
	}
	switch ev {
	case piPrivEventHarmonyBoundary:
		if isSpecial {
			f.finishToolBlock(nil, true)
			return true
		}
	case piPrivEventSpecialToolClose:
		if isSpecial && !f.specialToolOverflow {
			if f.specialToolDepth <= 1 && (!f.ambigPending || f.toolJSON.core.depth == 0) {
				f.finishToolBlock(nil, true)
				return true
			}
			if f.specialToolDepth > 1 {
				f.specialToolDepth--
			}
		}
	case piPrivEventXMLClose:
		if !isSpecial && !f.toolXMLMismatch {
			if n := len(f.toolXMLStack); n > 0 && f.toolXMLStack[n-1] == f.priv.lastClosedName {
				f.toolXMLStack = f.toolXMLStack[:n-1]
				if len(f.toolXMLStack) == 0 && (!f.ambigPending || f.toolJSON.core.depth == 0) {
					f.finishToolBlock(nil, true)
					return true
				}
			} else if len(f.toolXMLStack) > 0 {
				f.toolXMLMismatch, f.toolOverflow = true, true
			}
		}
	}
	if !f.priv.isActive() {
		nested := (isSpecial && f.specialToolDepth > 1) || (!isSpecial && len(f.toolXMLStack) > 1)
		if !nested {
			for _, b := range replay {
				_ = f.toolJSON.advance(b)
			}
		}
		if reconsume {
			return false
		}
	}
	return true
}

func (f *piMarkupFilter) consumeAmbigToolTail(c byte, isSpecial bool, out *strings.Builder) {
	f.ambigTail = append(f.ambigTail, c)
	if piBufferEndsWithPrivateMarker(f.ambigTail) {
		f.ambigTailSawPrivate = true
	}
	if f.stepInnerToolPrivate(c, isSpecial) {
		f.trimAmbigTailWindow()
		return
	}
	if !f.toolJSON.advance(c) && f.tryOpenToolInnerPrivate(f.ambigTail, c, false) {
		f.ambigTailSawPrivate = true
		f.trimAmbigTailWindow()
		return
	}
	matched, boundary := false, false
	if isSpecial {
		matched, boundary = piSpecialToolCloseKind(f.ambigTail)
	} else if name, ok := piPrivateCloseSuffix(f.ambigTail); ok && "</"+name+">" == f.closeTag {
		matched = true
	}
	if matched {
		f.toolJSON.restoreBeforeAngle()
		f.toolJSON.clearAfterAmbiguousCloseMatch()
		f.toolSawPrivate = f.toolSawPrivate || f.ambigTailSawPrivate
		f.ambigTailSawPrivate = false
		if boundary {
			f.finishToolBlock(nil, true)
			return
		}
		if !f.ambigOverflowOrPrivate && !f.toolSawPrivate && len(f.ambigRaw)+len(f.ambigTail) <= piToolBlockLimit {
			f.ambigRaw = append(f.ambigRaw, f.ambigTail...)
		} else {
			f.ambigOverflowOrPrivate, f.ambigRaw = true, f.ambigRaw[:0]
		}
		f.ambigTail = f.ambigTail[:0]
		if f.toolJSON.core.depth == 0 {
			f.finishToolBlock(append([]byte(nil), f.ambigRaw...), f.ambigOverflowOrPrivate)
		}
		return
	}
	if openSlice := piTrailingToolOpenSlice(f.ambigTail); len(openSlice) > 0 {
		f.commitAmbiguousToolClose(openSlice, out)
		return
	}
	f.trimAmbigTailWindow()
}

func (f *piMarkupFilter) consumeSpecialToolBlock(c byte, out *strings.Builder) {
	if f.ambigPending {
		f.consumeAmbigToolTail(c, true, out)
		return
	}
	f.held = append(f.held, c)
	if !f.specialToolRawOverflow {
		if len(f.specialRaw) < piToolBlockLimit {
			f.specialRaw = append(f.specialRaw, c)
		} else {
			f.specialToolRawOverflow, f.specialRaw = true, f.specialRaw[:0]
		}
	}
	if piBufferEndsWithPrivateMarker(f.held) {
		f.toolSawPrivate = true
	}
	if f.stepInnerToolPrivate(c, true) {
		f.trimPrivateWindow()
		return
	}
	outerNested := f.specialToolDepth > 1
	if outerNested || !f.toolJSON.advance(c) {
		if f.tryOpenToolInnerPrivate(f.held, c, outerNested) {
			f.trimPrivateWindow()
			return
		}
		if piSpecialToolOpenSuffix(f.held) {
			if !outerNested {
				f.toolJSON.restoreBeforeAngle()
			}
			if f.specialToolDepth >= piPrivateMaxDepth || f.specialToolOverflow {
				f.specialToolOverflow = true
			} else {
				f.specialToolDepth++
			}
			f.trimPrivateWindow()
			return
		}
		if matched, boundary := piSpecialToolCloseKind(f.held); matched {
			if !outerNested {
				f.toolJSON.restoreBeforeAngle()
			}
			if !f.specialToolOverflow {
				if boundary || f.specialToolDepth <= 1 {
					if !boundary && f.toolJSON.needsAmbiguousClose() {
						f.enterAmbigPending(f.specialRaw, f.specialToolRawOverflow || f.toolSawPrivate)
						f.trimPrivateWindow()
						return
					}
					f.finishToolBlock(append([]byte(nil), f.specialRaw...), boundary || f.specialToolRawOverflow || f.toolSawPrivate)
					return
				}
				f.specialToolDepth--
			}
		}
	}
	f.trimPrivateWindow()
}

func (f *piMarkupFilter) consumeXMLToolBlock(c byte, out *strings.Builder) {
	if f.ambigPending {
		f.consumeAmbigToolTail(c, false, out)
		return
	}
	f.held = append(f.held, c)
	if piBufferEndsWithPrivateMarker(f.held) {
		f.toolSawPrivate = true
	}
	if f.stepInnerToolPrivate(c, false) {
		f.trimXMLHeld()
		return
	}
	if f.toolXMLPendingOpen {
		if f.attrQuote != 0 {
			if c == f.attrQuote {
				f.attrQuote, f.tagLastByte = 0, c
			}
		} else if c == '\'' || c == '"' {
			f.attrQuote, f.tagLastByte = c, c
		} else if c != '>' {
			f.tagLastByte = c
		} else {
			f.toolXMLPendingOpen, f.sawToolTag = false, true
			if f.tagLastByte != '/' {
				if len(f.toolXMLStack) >= piPrivateMaxDepth || f.toolXMLMismatch {
					f.toolXMLMismatch, f.toolOverflow = true, true
				} else {
					f.toolXMLStack = append(f.toolXMLStack, f.toolXMLPendingName)
				}
			}
			f.toolXMLPendingName = ""
		}
		f.trimXMLHeld()
		return
	}

	outerNested := len(f.toolXMLStack) > 1
	if !outerNested && f.toolJSON.advance(c) {
		f.trimXMLHeld()
		return
	}
	if f.tryOpenToolInnerPrivate(f.held, c, outerNested) {
		f.trimXMLHeld()
		return
	}
	if name, ok := piPrivateCloseSuffix(f.held); ok {
		if !outerNested {
			f.toolJSON.restoreBeforeAngle()
		}
		if !f.toolXMLMismatch {
			if n := len(f.toolXMLStack); n > 0 && f.toolXMLStack[n-1] == name {
				f.toolXMLStack = f.toolXMLStack[:n-1]
				if len(f.toolXMLStack) == 0 {
					if f.toolJSON.needsAmbiguousClose() {
						f.enterAmbigPending(f.held, f.toolOverflow || f.toolSawPrivate)
						f.trimXMLHeld()
						return
					}
					f.finishToolBlock(append([]byte(nil), f.held...), f.toolOverflow || f.toolSawPrivate)
					return
				}
			} else {
				f.toolXMLMismatch, f.toolOverflow = true, true
			}
		}
		f.trimXMLHeld()
		return
	}
	if name, exact, ok := piPrivateOpenSuffix(f.held); ok && piToolTagNames[name] {
		if !outerNested {
			f.toolJSON.restoreBeforeAngle()
		}
		f.sawToolTag = true
		if exact {
			if len(f.toolXMLStack) >= piPrivateMaxDepth || f.toolXMLMismatch {
				f.toolXMLMismatch, f.toolOverflow = true, true
			} else {
				f.toolXMLStack = append(f.toolXMLStack, name)
			}
		} else {
			f.toolXMLPendingOpen, f.toolXMLPendingName = true, name
			f.attrQuote, f.tagLastByte = 0, c
		}
	}
	f.trimXMLHeld()
}
