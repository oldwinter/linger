package native

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	piPrivateMaxDepth    = 32
	piPrivateWindowLimit = 64
)

var (
	piControlTagNames = []string{
		"think",
		"thinking",
		"scratchpad",
		"thought",
		"analysis",
		"reasoning",
		"tool_call",
		"tool_response",
		"function_call",
		"invoke",
	}
	piTruncatedControlTagPattern = regexp.MustCompile(`(?i)</?(?:think|thinking|scratchpad|thought|analysis|reasoning|tool_call|tool_response|function_call|invoke)(?:\b|[\s>/]|$)`)
	// Harmony-style channel headers (including single-pipe variants) carry
	// private reasoning payloads under non-final channels; any channel header in
	// truncated text fails closed.
	piChannelControlPattern = regexp.MustCompile(`(?i)<(?:\|channel\|?|\|?channel\|)>|<(?:\|(?:analysis|commentary|thought|thinking|reasoning|scratchpad|internal|tool_call|function_call)\|?|\|?(?:analysis|commentary|thought|thinking|reasoning|scratchpad|internal|tool_call|function_call)\|)>`)
)

// piPrivateBlockTags are reasoning/scratchpad tags whose contents must never
// stream out as visible text; suppression runs unconditionally until all open
// private scopes close regardless of surrounding Markdown context.
var piPrivateBlockTags = map[string]bool{
	"think":      true,
	"thinking":   true,
	"scratchpad": true,
	"thought":    true,
	"reasoning":  true,
	"analysis":   true,
}

var piToolTagNames = map[string]bool{
	"tool_call":     true,
	"tool_response": true,
	"function_call": true,
	"invoke":        true,
}

var piUnifiedTagNames = []string{
	"think", "thinking", "scratchpad", "thought", "reasoning", "analysis",
	"tool_call", "tool_response", "function_call", "invoke",
}

var piPrivateDirectTokens = map[string]bool{
	"analysis": true, "commentary": true, "thought": true, "thinking": true,
	"reasoning": true, "scratchpad": true, "internal": true,
	"tool_call": true, "function_call": true,
}

func piIsPrivateBlockTag(body string) bool {
	return piPrivateBlockTags[strings.ToLower(body)]
}

func piToolBlockCloseTag(name string) string {
	switch name {
	case "tool_call":
		return "</tool_call>"
	case "tool_response":
		return "</tool_response>"
	case "function_call":
		return "</function_call>"
	case "invoke":
		return "</invoke>"
	default:
		return ""
	}
}

// piParsePipeToken parses "<body...>" where body has at least one leading or
// trailing '|' and no internal '|' (covering <|tok|>, <|tok>, and <tok|>).
func piParsePipeToken(body string) (lowerCore string, leadingPipe bool, ok bool) {
	if len(body) < 2 {
		return "", false, false
	}
	leadingPipe = body[0] == '|'
	trailingPipe := body[len(body)-1] == '|'
	if !leadingPipe && !trailingPipe {
		return "", false, false
	}
	core := strings.Trim(body, "|")
	if core == "" || strings.Contains(core, "|") {
		return "", false, false
	}
	return strings.ToLower(core), leadingPipe, true
}

func piIsHarmonyBoundaryCore(lowerCore string) bool {
	return lowerCore == "end" || lowerCore == "return" || lowerCore == "final"
}

func piIsHarmonyPrivateDirectCore(lowerCore string) bool {
	return lowerCore != "tool_call" && piPrivateDirectTokens[lowerCore]
}

// piLastAnglePipeToken inspects a rolling byte window ending in '>' and parses
// the trailing "<...>" token if it is a valid pipe token within piAngleLimit.
func piLastAnglePipeToken(buf []byte) (lowerCore string, leadingPipe bool, ok bool) {
	if len(buf) < 4 || buf[len(buf)-1] != '>' {
		return "", false, false
	}
	limit := max(0, len(buf)-piAngleLimit)
	start := -1
	for i := len(buf) - 2; i >= limit; i-- {
		if buf[i] == '<' {
			start = i
			break
		}
	}
	if start < 0 {
		return "", false, false
	}
	return piParsePipeToken(string(buf[start+1 : len(buf)-1]))
}

func piHarmonyChannelHeaderSuffix(buf []byte) bool {
	core, _, ok := piLastAnglePipeToken(buf)
	return ok && core == "channel"
}

func piHasHarmonyDirectPrivateSuffix(buf []byte) bool {
	core, _, ok := piLastAnglePipeToken(buf)
	return ok && piIsHarmonyPrivateDirectCore(core)
}

func piHasHarmonyPrivateSuffix(buf []byte) bool {
	core, _, ok := piLastAnglePipeToken(buf)
	return ok && (core == "channel" || piIsHarmonyPrivateDirectCore(core))
}

func piPrivateCloseSuffix(held []byte) (string, bool) {
	if len(held) < 4 || held[len(held)-1] != '>' {
		return "", false
	}
	limit := max(0, len(held)-piAngleLimit)
	start := -1
	for i := len(held) - 2; i >= limit; i-- {
		if held[i] == '<' {
			start = i
			break
		}
	}
	if start < 0 || start+2 >= len(held)-1 || held[start+1] != '/' {
		return "", false
	}
	rawName := strings.TrimRight(string(held[start+2:len(held)-1]), " \t\r\n")
	if rawName == "" {
		return "", false
	}
	for i := 0; i < len(rawName); i++ {
		if !piNameByte(rawName[i]) {
			return "", false
		}
	}
	lower := strings.ToLower(rawName)
	if piIsPrivateBlockTag(lower) || piToolTagNames[lower] {
		return lower, true
	}
	return "", false
}

func piPrivateOpenSuffix(held []byte) (name string, exact bool, ok bool) {
	for _, candidate := range piUnifiedTagNames {
		exactTag := "<" + candidate + ">"
		if len(held) >= len(exactTag) && strings.EqualFold(string(held[len(held)-len(exactTag):]), exactTag) {
			return candidate, true, true
		}
		if len(held) >= len(candidate)+2 {
			suffix := string(held[len(held)-(len(candidate)+2):])
			last := suffix[len(suffix)-1]
			if strings.EqualFold(suffix[:len(suffix)-1], "<"+candidate) &&
				(last == ' ' || last == '\t' || last == '\n' || last == '\r' || last == '/') {
				return candidate, false, true
			}
		}
	}
	return "", false, false
}

func piBufferEndsWithPrivateMarker(buf []byte) bool {
	if piHasHarmonyPrivateSuffix(buf) {
		return true
	}
	if name, _, ok := piPrivateOpenSuffix(buf); ok && piIsPrivateBlockTag(name) {
		return true
	}
	if name, ok := piPrivateCloseSuffix(buf); ok && piIsPrivateBlockTag(name) {
		return true
	}
	return false
}

// piPrivateEvent reports special tool-close tokens observed inside a Harmony-only
// private channel (when no XML private scope is open) so outer tool blocks can
// terminate cleanly while keeping private channel suppression active.
type piPrivateEvent uint8

const (
	piPrivEventNone piPrivateEvent = iota
	piPrivEventSpecialToolClose
	piPrivEventXMLClose
	piPrivEventHarmonyBoundary
)

// piPrivateMachine is the single unified linear-time O(n) state machine for
// private XML reasoning stacks (<think>, <analysis>, <thought>, <reasoning>,
// <scratchpad>, <thinking>) and Harmony private channels (<|channel|>...,
// <|channel>..., <channel|>..., <|analysis|>, <|analysis>, <analysis|>, etc.).
// Private suppression remains active until ALL open XML scopes AND any open
// non-final Harmony channel have closed.
type piPrivateMachine struct {
	xmlStack       []string
	xmlMismatch    bool
	xmlPendingOpen bool
	xmlPendingName string
	attrQuote      byte
	attrLastByte   byte

	channelOpen     bool
	waitChannelName bool
	channelBuf      []byte
	channelRuneBuf  []byte

	angleBuf       []byte
	sawToolTag     bool
	lastClosedName string
}

func (p *piPrivateMachine) reset() {
	p.xmlStack = p.xmlStack[:0]
	p.xmlMismatch = false
	p.xmlPendingOpen = false
	p.xmlPendingName = ""
	p.attrQuote = 0
	p.attrLastByte = 0
	p.channelOpen = false
	p.waitChannelName = false
	p.channelBuf = p.channelBuf[:0]
	p.channelRuneBuf = nil
	p.angleBuf = p.angleBuf[:0]
	p.sawToolTag = false
	p.lastClosedName = ""
}

func (p *piPrivateMachine) hasXMLScope() bool {
	return len(p.xmlStack) > 0 || p.xmlMismatch || p.xmlPendingOpen
}

func (p *piPrivateMachine) isActive() bool {
	return p.hasXMLScope() || p.channelOpen || p.waitChannelName
}

func (p *piPrivateMachine) pushXMLTag(lowerName string) {
	if piToolTagNames[lowerName] {
		p.sawToolTag = true
	}
	if len(p.xmlStack) >= piPrivateMaxDepth || p.xmlMismatch {
		p.xmlMismatch = true
		return
	}
	p.xmlStack = append(p.xmlStack, lowerName)
}

func (p *piPrivateMachine) openXML(lowerName string) {
	p.angleBuf = p.angleBuf[:0]
	p.pushXMLTag(lowerName)
}

func (p *piPrivateMachine) openXMLAttrs(lowerName string, firstAttrByte byte) {
	p.angleBuf = p.angleBuf[:0]
	p.xmlPendingOpen = true
	p.xmlPendingName = lowerName
	p.attrQuote = 0
	p.attrLastByte = firstAttrByte
}

func (p *piPrivateMachine) openChannelHeader() {
	p.angleBuf = p.angleBuf[:0]
	p.waitChannelName = true
	p.channelBuf = p.channelBuf[:0]
	p.channelRuneBuf = nil
}

func (p *piPrivateMachine) openDirectChannel() {
	p.angleBuf = p.angleBuf[:0]
	p.waitChannelName = false
	p.channelBuf = p.channelBuf[:0]
	p.channelRuneBuf = nil
	p.channelOpen = true
}

func piCanContinuePrivateAngle(angleBuf []byte, c byte) bool {
	if len(angleBuf) >= piAngleLimit-1 {
		return false
	}
	if len(angleBuf) == 1 {
		return c == '/' || c == '|' || piNameByte(c)
	}
	if angleBuf[1] == '|' {
		if len(angleBuf) == 2 && c == '/' {
			return true
		}
		return piNameByte(c) || c == '|'
	}
	if angleBuf[1] == '/' {
		sawSpace := false
		for i := 2; i < len(angleBuf); i++ {
			b := angleBuf[i]
			if b == ' ' || b == '\t' || b == '\n' || b == '\r' {
				sawSpace = true
				break
			}
		}
		if sawSpace {
			return c == ' ' || c == '\t' || c == '\n' || c == '\r'
		}
		return piNameByte(c) || c == ' ' || c == '\t' || c == '\n' || c == '\r'
	}
	return piNameByte(c) || c == '|'
}

// step advances the unified private-block machine by one byte.
// When a "<|channel|>final" header resolves to a public channel with no XML
// private scope open, replay holds any unconsumed non-ASCII rune bytes (or
// reconsumeLast asks the caller to re-process c in public mode).
func (p *piPrivateMachine) step(c byte) (replay []byte, reconsumeLast bool, ev piPrivateEvent) {
	p.lastClosedName = ""

	if p.xmlPendingOpen {
		if p.attrQuote != 0 {
			if c == p.attrQuote {
				p.attrQuote = 0
				p.attrLastByte = c
			}
			return nil, false, piPrivEventNone
		}
		if c == '\'' || c == '"' {
			p.attrQuote = c
			p.attrLastByte = c
			return nil, false, piPrivEventNone
		}
		if c != '>' {
			p.attrLastByte = c
			return nil, false, piPrivEventNone
		}
		name := p.xmlPendingName
		p.xmlPendingOpen = false
		p.xmlPendingName = ""
		if piToolTagNames[name] {
			p.sawToolTag = true
		}
		if p.attrLastByte != '/' {
			p.pushXMLTag(name)
		}
		return nil, false, piPrivEventNone
	}

	if p.waitChannelName {
		if len(p.channelBuf) == 0 && (len(p.channelRuneBuf) > 0 || c >= 0x80) {
			p.channelRuneBuf = append(p.channelRuneBuf, c)
			if !utf8.FullRune(p.channelRuneBuf) {
				return nil, false, piPrivEventNone
			}
			r, _ := utf8.DecodeRune(p.channelRuneBuf)
			buf := p.channelRuneBuf
			p.channelRuneBuf = nil
			if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
				return nil, false, piPrivEventNone
			}
			p.waitChannelName = false
			p.channelOpen = false
			if !p.isActive() {
				return buf, false, piPrivEventNone
			}
			return nil, false, piPrivEventNone
		}
		if len(p.channelBuf) == 0 && unicode.IsSpace(rune(c)) {
			return nil, false, piPrivEventNone
		}
		if piNameByte(c) {
			if len(p.channelBuf) < 128 {
				p.channelBuf = append(p.channelBuf, c)
			}
			return nil, false, piPrivEventNone
		}
		name := strings.ToLower(string(p.channelBuf))
		p.channelBuf = p.channelBuf[:0]
		p.waitChannelName = false
		p.channelOpen = name != "" && name != "final"
		if !p.isActive() {
			return nil, true, piPrivEventNone
		}
		// Fall through so c (for example '<' of <|end|> or </think>) is scanned.
	}

	if !p.isActive() {
		return nil, true, piPrivEventNone
	}

	if c == '<' {
		p.angleBuf = append(p.angleBuf[:0], '<')
		return nil, false, piPrivEventNone
	}
	if len(p.angleBuf) == 0 {
		return nil, false, piPrivEventNone
	}
	if piCanContinuePrivateAngle(p.angleBuf, c) {
		p.angleBuf = append(p.angleBuf, c)
		return nil, false, piPrivEventNone
	}

	body := string(p.angleBuf[1:])
	p.angleBuf = p.angleBuf[:0]

	if c == '>' && strings.EqualFold(body, "|/tool_call|") {
		if !p.hasXMLScope() {
			return nil, false, piPrivEventSpecialToolClose
		}
		return nil, false, piPrivEventNone
	}

	if strings.HasPrefix(body, "/") && !strings.HasPrefix(body, "/|") {
		if c == '>' {
			closeName := strings.ToLower(strings.TrimRight(body[1:], " \t\r\n"))
			valid := closeName != ""
			for i := 0; valid && i < len(closeName); i++ {
				valid = piNameByte(closeName[i])
			}
			if valid && (piIsPrivateBlockTag(closeName) || piToolTagNames[closeName]) {
				if !p.hasXMLScope() && piToolTagNames[closeName] {
					p.lastClosedName = closeName
					return nil, false, piPrivEventXMLClose
				}
				if !p.xmlMismatch {
					if n := len(p.xmlStack); n > 0 {
						if p.xmlStack[n-1] == closeName {
							p.xmlStack = p.xmlStack[:n-1]
						} else {
							p.xmlMismatch = true
						}
					}
				}
			}
		}
		return nil, false, piPrivEventNone
	}

	if !strings.Contains(body, "|") && !strings.HasPrefix(body, "/") {
		lower := strings.ToLower(body)
		if lower != "" && (piIsPrivateBlockTag(lower) || piToolTagNames[lower]) {
			if c == '>' {
				p.pushXMLTag(lower)
				return nil, false, piPrivEventNone
			}
			if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/' {
				p.openXMLAttrs(lower, c)
				return nil, false, piPrivEventNone
			}
		}
		return nil, false, piPrivEventNone
	}

	if c == '>' {
		if lowerCore, _, ok := piParsePipeToken(body); ok {
			switch {
			case lowerCore == "channel":
				p.openChannelHeader()
			case piIsHarmonyBoundaryCore(lowerCore):
				wasOpen := p.channelOpen
				p.channelOpen = false
				if !wasOpen {
					return nil, false, piPrivEventHarmonyBoundary
				}
			case piIsHarmonyPrivateDirectCore(lowerCore):
				p.channelOpen = true
			}
		}
	}
	return nil, false, piPrivEventNone
}

func piMatchOptionalHarmonyMessageAt(text string, pos, limit int) int {
	if pos >= limit || text[pos] != '<' {
		return 0
	}
	end := min(limit, pos+piAngleLimit)
	for k := pos + 1; k < end; k++ {
		if text[k] == '>' {
			if core, _, ok := piParsePipeToken(text[pos+1 : k]); ok && core == "message" {
				return k + 1 - pos
			}
			return 0
		}
		if !piNameByte(text[k]) && text[k] != '|' {
			return 0
		}
	}
	return 0
}

// piSkipLeadingPrivateSpanAt consumes a Stage A private XML reasoning block or
// Harmony channel/delimiter token starting at text[pos] == '<' using the exact
// unified piPrivateMachine stack + channel rules.
func piSkipLeadingPrivateSpanAt(text string, pos, limit int) (endPos int, steps int, matched bool) {
	if pos >= limit || text[pos] != '<' {
		return pos, 0, false
	}
	j := pos + 1
	for j < limit && j-pos < piAngleLimit-1 && (piNameByte(text[j]) || text[j] == '|') {
		steps++
		j++
	}
	if j >= limit {
		return pos, steps, false
	}
	body, c := text[pos+1:j], text[j]

	var priv piPrivateMachine
	var cursor int
	switch {
	case body != "" && !strings.Contains(body, "|") && piIsPrivateBlockTag(body) &&
		(c == '>' || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/'):
		afterHdr, selfClose, closed, hdrSteps := piScanTagHeaderClose(text, j, limit)
		steps += hdrSteps
		if !closed || selfClose {
			return afterHdr, steps, true
		}
		priv.openXML(strings.ToLower(body))
		cursor = afterHdr

	case c == '>':
		lowerCore, _, ok := piParsePipeToken(body)
		if !ok {
			return pos, steps, false
		}
		cursor = j + 1
		switch {
		case piIsHarmonyBoundaryCore(lowerCore):
			return cursor, steps, true
		case lowerCore == "message":
			return cursor, steps, true
		case lowerCore == "channel":
			priv.openChannelHeader()
		case piIsHarmonyPrivateDirectCore(lowerCore):
			priv.openDirectChannel()
		default:
			return pos, steps, false
		}

	default:
		return pos, steps, false
	}

	for cursor < limit && priv.isActive() {
		steps++
		replay, reconsume, _ := priv.step(text[cursor])
		if !priv.isActive() {
			if len(replay) > 0 {
				// Rewind over the multi-byte non-space rune that ended an empty channel header.
				cursor = cursor + 1 - len(replay)
				break
			}
			if reconsume {
				if msgLen := piMatchOptionalHarmonyMessageAt(text, cursor, limit); msgLen > 0 {
					steps += msgLen
					cursor += msgLen
				}
				break
			}
			cursor++
			break
		}
		cursor++
	}
	return cursor, steps, true
}
