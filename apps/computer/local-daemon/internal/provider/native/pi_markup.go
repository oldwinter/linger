package native

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// An angle token's closing '>' must lie within the first 64 bytes.
const piAngleLimit = 64

// piToolBlockLimit bounds a leaked XML tool block (<tool_call>...</tool_call>
// or <tool_response>...</tool_response>). Blocks longer than this or left
// unclosed fall back to bounded suppression or literal plain-prose text so
// memory stays bounded and chunk invariance holds across all split boundaries.
const piToolBlockLimit = 16 * 1024

const piAltQuote = `<|"|>`

type piMarkupState uint8

const (
	piPlain piMarkupState = iota
	piPrefix
	piName
	piObject
	piAngle
	piXMLToolBlock
	piSpecialToolBlock
	piSkipName
	piPrivate
	piLeadJSON
	piTagAttrs
	piFenceHeader
	piFenceToolCall
)

const (
	piFenceStageTicks uint8 = iota
	piFenceStageBeforeInfo
	piFenceStageToolWord
	piFenceStageAfterToolWord
)

const (
	piSetextULLead uint8 = iota
	piSetextULBlankOrIndent
	piSetextULChars
	piSetextULPara
	piSetextULBlockCheck
	piSetextULAbort
)

func piIsJSONSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

func piIsASCIIPunct(c byte) bool {
	return (c >= '!' && c <= '/') ||
		(c >= ':' && c <= '@') ||
		(c >= '[' && c <= '`') ||
		(c >= '{' && c <= '~')
}

func piNameByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-'
}

// piMarkupFilter strips private reasoning blocks, Harmony channels, and
// control envelopes unconditionally across all contexts via piPrivateMachine,
// while driving raw tool-call markup suppression directly from the single-pass
// Stage A/B/C positive allowlist.
type piMarkupFilter struct {
	state                      piMarkupState
	held                       []byte
	prefix, closeTag           string
	depth, bracket, altMatch   int
	quoted, escaped, alternate bool
	tagLastByte, attrQuote     byte
	leadDone                   bool

	leadExpectKey, leadPendingKey, leadKeyString    bool
	leadJSONControl, leadOverflow                   bool
	leadEmitControl, leadPassthrough                bool
	leadKey                                         string
	leadKeyBuf, leadRuneBuf, leadInvisiblePrefix    []byte
	priv                                            piPrivateMachine
	toolJSON                                        piToolJSONMachine
	toolOverflow, toolSawPrivate, sawToolTag        bool
	toolXMLStack                                    []string
	toolXMLMismatch, toolXMLPendingOpen             bool
	toolXMLPendingName                              string
	stageInitialized, toolSuppressionDisabled       bool
	stageInB, stageInC, stageClosedByBlank          bool
	stageAtLineIndent, stageLineHasTab              bool
	stageOrderedDelim, stagePendingBackslash        bool
	stagePendingUnderscore, stagePrevWordRune       bool
	stageLineSpaces                                 int
	stagePendingSign                                byte
	stageOrderedDigits, stageUTF8Len                uint8
	stageUTF8Buf                                    [4]byte
	lastWasCR                                       bool
	lineLeadStart, fenceLen, fenceExtra             int
	lineLeadSpaces                                  []byte
	fenceChar                                       byte
	fenceStage, fenceToolIdx                        uint8
	fenceSkipLF, fenceCloseCR, fenceCloseTrl        bool
	fenceCloseBad                                   bool
	fenceCloseSp, fenceCloseCnt                     int
	specialToolDepth                                int
	specialToolOverflow, specialToolRawOverflow     bool
	specialRaw                                      []byte
	ambigPending, ambigOverflowOrPrivate            bool
	ambigTailSawPrivate                             bool
	ambigRaw, ambigTail                             []byte
	setextActive, setextAborted, setextOnNewLine    bool
	setextULTrailWS, setextBlockDelim               bool
	setextULPhase                                   uint8
	setextULSpaces, setextULCount, setextBlockCount int
	setextULChar, setextBlockMarker                 byte
	setextRaw, setextPub                            []byte
}

func piFilterMarkup(text string) string {
	var f piMarkupFilter
	visible := f.push(text)
	return visible + f.flush()
}

func (f *piMarkupFilter) ensureStageInit() {
	if !f.stageInitialized {
		f.stageInitialized = true
		f.stageAtLineIndent = true
	}
}

func (f *piMarkupFilter) disableToolSuppression() { f.toolSuppressionDisabled = true }

func (f *piMarkupFilter) beginStageLine() {
	f.ensureStageInit()
	f.stageAtLineIndent, f.stageLineSpaces, f.stageLineHasTab = true, 0, false
	f.stagePendingSign, f.stageOrderedDigits, f.stageOrderedDelim = 0, 0, false
	f.stagePendingBackslash, f.stagePendingUnderscore = false, false
	f.stagePrevWordRune, f.stageUTF8Len = false, 0
}

func (f *piMarkupFilter) onStagePrivateSpan() {
	f.ensureStageInit()
	if !f.toolSuppressionDisabled && !f.stageInB && !f.stageInC && f.stageAtLineIndent &&
		(f.stageLineHasTab || f.stageLineSpaces >= 4) {
		f.disableToolSuppression()
	}
}

func (f *piMarkupFilter) resolveStageBeforeCandidate(c byte) {
	f.ensureStageInit()
	if f.toolSuppressionDisabled {
		return
	}
	if f.stageAtLineIndent && (f.stageLineHasTab || f.stageLineSpaces >= 4) {
		f.disableToolSuppression()
		return
	}
	if f.stageUTF8Len > 0 {
		f.stageUTF8Len, f.stagePrevWordRune = 0, false
		if f.stagePendingUnderscore {
			f.stagePendingUnderscore = false
			f.disableToolSuppression()
			return
		}
	}
	if f.stagePendingSign != 0 {
		sign := f.stagePendingSign
		f.stagePendingSign = 0
		if c == ' ' || c == '\t' || c == sign {
			f.disableToolSuppression()
			return
		}
	}
	if f.stageOrderedDigits > 0 {
		if f.stageOrderedDelim {
			f.stageOrderedDigits, f.stageOrderedDelim = 0, false
			if c == ' ' || c == '\t' {
				f.disableToolSuppression()
				return
			}
		} else if (c < '0' || c > '9' || f.stageOrderedDigits >= 9) && c != '.' && c != ')' {
			f.stageOrderedDigits = 0
		}
	}
	if f.stagePendingBackslash {
		f.stagePendingBackslash = false
		if piIsASCIIPunct(c) {
			f.disableToolSuppression()
			return
		}
	}
	if f.stagePendingUnderscore {
		f.stagePendingUnderscore = false
		if c < 0x80 && !piIsASCIIAlnum(c) {
			f.disableToolSuppression()
		}
	}
}

func (f *piMarkupFilter) observeStageNewline() {
	f.ensureStageInit()
	if !f.toolSuppressionDisabled {
		if f.stageUTF8Len > 0 {
			f.stageUTF8Len = 0
			if f.stagePendingUnderscore {
				f.stagePendingUnderscore = false
				f.disableToolSuppression()
			}
		}
		if f.stagePendingBackslash || f.stagePendingUnderscore || f.stagePendingSign != 0 || f.stageOrderedDelim {
			f.disableToolSuppression()
		} else if f.stageAtLineIndent && f.stageInB && !f.stageInC {
			f.stageClosedByBlank = true
		}
	}
	f.beginStageLine()
}

func (f *piMarkupFilter) observeStagePlainByte(c byte) {
	f.ensureStageInit()
	if f.toolSuppressionDisabled {
		return
	}
	if c == '\r' || c == '\n' {
		f.observeStageNewline()
		return
	}
	if f.stageAtLineIndent {
		if c == ' ' {
			f.stageLineSpaces++
			return
		}
		if c == '\t' {
			f.stageLineHasTab = true
			return
		}
		if f.stageLineHasTab || f.stageLineSpaces >= 4 {
			f.stageAtLineIndent = false
			f.disableToolSuppression()
			return
		}
		f.stageAtLineIndent = false
		if f.stageClosedByBlank && !f.stageInC {
			f.disableToolSuppression()
			return
		}
		f.stageInB = true
		if c < 0x80 {
			switch c {
			case '>', '#', '`', '~', '<', '{', '}', '[', ']', '|', '=', '*', '_':
				f.disableToolSuppression()
			case '-', '+':
				f.stagePendingSign, f.stagePrevWordRune = c, false
			case '\\':
				f.stagePendingBackslash, f.stagePrevWordRune = true, false
			default:
				if c >= '0' && c <= '9' {
					f.stageOrderedDigits, f.stageOrderedDelim, f.stagePrevWordRune = 1, false, true
				} else {
					f.stagePrevWordRune = piIsASCIIAlnum(c)
				}
			}
			return
		}
	}

	if c >= 0x80 {
		f.stagePendingSign, f.stageOrderedDigits, f.stageOrderedDelim, f.stagePendingBackslash = 0, 0, false, false
		if int(f.stageUTF8Len) < len(f.stageUTF8Buf) {
			f.stageUTF8Buf[f.stageUTF8Len] = c
			f.stageUTF8Len++
		}
		if utf8.FullRune(f.stageUTF8Buf[:f.stageUTF8Len]) || int(f.stageUTF8Len) == len(f.stageUTF8Buf) {
			r, _ := utf8.DecodeRune(f.stageUTF8Buf[:f.stageUTF8Len])
			f.stageUTF8Len = 0
			isWord := r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsNumber(r))
			if f.stagePendingUnderscore {
				f.stagePendingUnderscore = false
				if !isWord {
					f.disableToolSuppression()
					return
				}
			}
			f.stagePrevWordRune = isWord
		}
		return
	}

	if f.stageOrderedDigits > 0 && !f.stageOrderedDelim {
		if c >= '0' && c <= '9' && f.stageOrderedDigits < 9 {
			f.stageOrderedDigits++
			f.stagePrevWordRune = true
			return
		}
		if c == '.' || c == ')' {
			f.stageOrderedDelim, f.stagePrevWordRune = true, false
			return
		}
		f.stageOrderedDigits = 0
	}
	f.resolveStageBeforeCandidate(c)
	if f.toolSuppressionDisabled {
		return
	}
	if piIsDisallowedPreambleInlineByte(c) || c == '<' {
		f.disableToolSuppression()
		return
	}
	if c == '\\' {
		f.stagePendingBackslash, f.stagePrevWordRune = true, false
		return
	}
	if c == '_' {
		if !f.stagePrevWordRune {
			f.disableToolSuppression()
			return
		}
		f.stagePendingUnderscore, f.stagePrevWordRune = true, false
		return
	}
	f.stagePrevWordRune = piIsASCIIAlnum(c)
}

func (f *piMarkupFilter) resetLineLeadTracking() {
	f.lineLeadSpaces = f.lineLeadSpaces[:0]
	f.lineLeadStart = len(f.leadInvisiblePrefix)
}

func (f *piMarkupFilter) resetFenceCloseLine() {
	f.fenceCloseSp, f.fenceCloseCnt = 0, 0
	f.fenceCloseTrl, f.fenceCloseBad = false, false
}

func (f *piMarkupFilter) resetToolPayloadTracking() {
	f.toolJSON.reset()
	f.priv.reset()
	f.toolSawPrivate, f.ambigPending = false, false
	f.ambigOverflowOrPrivate, f.ambigTailSawPrivate = false, false
	f.ambigRaw, f.ambigTail = f.ambigRaw[:0], f.ambigTail[:0]
}

func (f *piMarkupFilter) clearSetext() {
	f.setextActive, f.setextAborted, f.setextOnNewLine = false, false, false
	f.beginSetextNewLine()
	f.setextOnNewLine = false
	f.setextRaw, f.setextPub = f.setextRaw[:0], f.setextPub[:0]
}

func (f *piMarkupFilter) beginSetextNewLine() {
	f.setextOnNewLine, f.setextULPhase = true, piSetextULLead
	f.setextULSpaces, f.setextULChar, f.setextULCount = 0, 0, 0
	f.setextULTrailWS, f.setextBlockDelim = false, false
	f.setextBlockMarker, f.setextBlockCount = 0, 0
}

func (f *piMarkupFilter) isConfirmedSetextUnderline() bool {
	return f.setextActive && !f.setextAborted && f.setextOnNewLine &&
		f.setextULPhase == piSetextULChars && f.setextULCount >= 1
}

func (f *piMarkupFilter) observeSetextNewLineByte(c byte) {
	switch f.setextULPhase {
	case piSetextULLead:
		if c == ' ' && f.setextULSpaces < 3 {
			f.setextULSpaces++
		} else if c == ' ' || c == '\t' {
			f.setextULPhase = piSetextULBlankOrIndent
		} else if c == '=' || c == '-' {
			f.setextULChar, f.setextULCount, f.setextULTrailWS = c, 1, false
			f.setextULPhase = piSetextULChars
		} else if c == '>' {
			f.setextULPhase = piSetextULAbort
		} else if c == '#' || c == '*' || c == '+' || c == '_' || c == '1' {
			f.setextBlockMarker, f.setextBlockCount, f.setextBlockDelim = c, 1, false
			f.setextULPhase = piSetextULBlockCheck
		} else {
			f.setextULPhase = piSetextULPara
		}

	case piSetextULBlankOrIndent:
		if c != ' ' && c != '\t' {
			f.setextULPhase = piSetextULPara
		}

	case piSetextULChars:
		if c == f.setextULChar && !f.setextULTrailWS {
			f.setextULCount++
		} else if c == ' ' || c == '\t' {
			f.setextULTrailWS = true
		} else if f.setextULChar == '-' && f.setextULTrailWS {
			f.setextULPhase = piSetextULAbort
		} else {
			f.setextULPhase = piSetextULPara
		}

	case piSetextULBlockCheck:
		switch f.setextBlockMarker {
		case '#':
			if c == '#' && f.setextBlockCount < 6 {
				f.setextBlockCount++
			} else if c == ' ' || c == '\t' {
				f.setextULPhase = piSetextULAbort
			} else {
				f.setextULPhase = piSetextULPara
			}
		case '+':
			if c == ' ' || c == '\t' {
				f.setextULPhase = piSetextULAbort
			} else {
				f.setextULPhase = piSetextULPara
			}
		case '*', '_':
			if c == f.setextBlockMarker {
				f.setextBlockCount++
				if f.setextBlockCount >= 3 {
					f.setextULPhase = piSetextULAbort
				}
			} else if c == ' ' || c == '\t' {
				if f.setextBlockMarker == '*' && f.setextBlockCount == 1 {
					f.setextULPhase = piSetextULAbort
				}
			} else {
				f.setextULPhase = piSetextULPara
			}
		case '1':
			if !f.setextBlockDelim && (c == '.' || c == ')') {
				f.setextBlockDelim = true
			} else if f.setextBlockDelim && (c == ' ' || c == '\t') {
				f.setextULPhase = piSetextULAbort
			} else {
				f.setextULPhase = piSetextULPara
			}
		default:
			f.setextULPhase = piSetextULPara
		}
	}
}

func (f *piMarkupFilter) recordClosedToolBlock(raw []byte, overflowOrPrivate bool) {
	f.stageInC, f.stageAtLineIndent = true, false
	if !overflowOrPrivate && !f.toolSuppressionDisabled && len(raw) > 0 && len(f.setextRaw)+len(raw) <= 2*piToolBlockLimit {
		if !f.setextActive {
			f.setextActive, f.setextAborted, f.setextOnNewLine = true, false, false
			f.setextRaw, f.setextPub = f.setextRaw[:0], f.setextPub[:0]
			if !f.leadDone && len(f.leadInvisiblePrefix) > 0 {
				f.setextRaw = append(f.setextRaw, f.leadInvisiblePrefix...)
				f.setextPub = append(f.setextPub, f.leadInvisiblePrefix...)
				f.leadInvisiblePrefix, f.lineLeadStart = f.leadInvisiblePrefix[:0], 0
			}
			if len(f.lineLeadSpaces) > 0 {
				f.setextRaw = append(f.setextRaw, f.lineLeadSpaces...)
				f.setextPub = append(f.setextPub, f.lineLeadSpaces...)
				f.lineLeadSpaces = f.lineLeadSpaces[:0]
			}
			f.leadDone = true
		} else {
			f.setextOnNewLine = false
		}
		f.setextRaw = append(f.setextRaw, raw...)
		return
	}
	f.sawToolTag = true
	if f.setextActive {
		f.setextAborted = true
	}
}

func (f *piMarkupFilter) emitLineLeadSpaces(out *strings.Builder) {
	if len(f.lineLeadSpaces) > 0 {
		out.Write(f.lineLeadSpaces)
		f.lineLeadSpaces = f.lineLeadSpaces[:0]
	}
}

func (f *piMarkupFilter) writeHeldFenceHeader(out *strings.Builder) {
	f.emitLeadPrefix(out)
	f.leadDone = true
	out.Write(f.held)
	for range f.fenceExtra {
		out.WriteByte(' ')
	}
	f.fenceExtra = 0
	f.held = f.held[:0]
}

func (f *piMarkupFilter) consumeFenceCloseByte(c byte) bool {
	if f.fenceSkipLF {
		f.fenceSkipLF = false
		if c == '\n' {
			return false
		}
	}
	if c == '\n' && f.fenceCloseCR {
		f.fenceCloseCR = false
		return false
	}
	if c == '\r' || c == '\n' {
		f.fenceCloseCR = (c == '\r')
		closed := !f.fenceCloseBad && f.fenceCloseCnt >= f.fenceLen
		f.resetFenceCloseLine()
		return closed
	}
	f.fenceCloseCR = false
	if f.fenceCloseBad {
		return false
	}
	if f.fenceCloseCnt == 0 {
		if c == ' ' && f.fenceCloseSp < 3 {
			f.fenceCloseSp++
		} else if c == f.fenceChar {
			f.fenceCloseCnt = 1
		} else {
			f.fenceCloseBad = true
		}
		return false
	}
	if !f.fenceCloseTrl && c == f.fenceChar {
		f.fenceCloseCnt++
	} else if c == ' ' || c == '\t' {
		f.fenceCloseTrl = true
	} else {
		f.fenceCloseBad = true
	}
	return false
}

func (f *piMarkupFilter) trimAmbigTailWindow() {
	if len(f.ambigTail) >= piToolBlockLimit {
		f.ambigOverflowOrPrivate, f.ambigRaw = true, f.ambigRaw[:0]
		if len(f.ambigTail) > piPrivateWindowLimit {
			trim := len(f.ambigTail) - piPrivateWindowLimit
			copy(f.ambigTail, f.ambigTail[trim:])
			f.ambigTail = f.ambigTail[:piPrivateWindowLimit]
		}
	}
}

func (f *piMarkupFilter) trimXMLHeld() {
	if !f.toolOverflow && len(f.held) >= piToolBlockLimit {
		f.toolOverflow = true
	}
	if f.toolOverflow && len(f.held) > piPrivateWindowLimit {
		trim := len(f.held) - piPrivateWindowLimit
		copy(f.held, f.held[trim:])
		f.held = f.held[:piPrivateWindowLimit]
	}
}

func (f *piMarkupFilter) trimPrivateWindow() {
	if len(f.held) > piPrivateWindowLimit {
		trim := len(f.held) - piPrivateWindowLimit
		copy(f.held, f.held[trim:])
		f.held = f.held[:piPrivateWindowLimit]
	}
}

func (f *piMarkupFilter) flushStateTail() string {
	switch f.state {
	case piPrivate, piTagAttrs, piLeadJSON, piFenceToolCall, piSpecialToolBlock:
		return ""
	case piFenceHeader:
		if !f.toolSuppressionDisabled && f.fenceLen >= 3 && f.fenceStage == piFenceStageAfterToolWord {
			return ""
		}
		var out strings.Builder
		out.Write(f.leadInvisiblePrefix)
		out.Write(f.lineLeadSpaces)
		out.Write(f.leadRuneBuf)
		out.Write(f.held)
		for range f.fenceExtra {
			out.WriteByte(' ')
		}
		return out.String()
	case piXMLToolBlock:
		if f.priv.isActive() || f.ambigPending || f.toolOverflow || f.toolSawPrivate ||
			piHasTrailingPartialControlTag(string(f.held)) || piXMLHeldBodyLooksToolAttempt(f.held) {
			return ""
		}
	}
	return string(f.leadInvisiblePrefix) + string(f.lineLeadSpaces) + string(f.leadRuneBuf) + string(f.held)
}

func (f *piMarkupFilter) flush() string {
	prefix := ""
	if f.setextActive {
		if f.state == piPlain && f.isConfirmedSetextUnderline() {
			prefix = string(f.setextRaw)
		} else {
			prefix = string(f.setextPub)
		}
	}
	tail := f.flushStateTail()
	*f = piMarkupFilter{}
	return prefix + tail
}

func (f *piMarkupFilter) emitLeadPrefix(out *strings.Builder) {
	if len(f.leadInvisiblePrefix) > 0 {
		out.Write(f.leadInvisiblePrefix)
		f.leadInvisiblePrefix, f.lineLeadStart = f.leadInvisiblePrefix[:0], 0
	}
}

func (f *piMarkupFilter) consumeLeadRune(c byte, out *strings.Builder) {
	f.leadRuneBuf = append(f.leadRuneBuf, c)
	if !utf8.FullRune(f.leadRuneBuf) {
		return
	}
	r, _ := utf8.DecodeRune(f.leadRuneBuf)
	buf := f.leadRuneBuf
	f.leadRuneBuf = nil
	if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
		f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, buf...)
		return
	}
	for _, b := range buf {
		f.observeStagePlainByte(b)
	}
	f.emitLeadPrefix(out)
	out.Write(buf)
	f.leadDone = true
}

func (f *piMarkupFilter) hasUnclosedControl() bool {
	switch f.state {
	case piXMLToolBlock, piSpecialToolBlock, piFenceToolCall, piObject, piPrivate, piLeadJSON, piTagAttrs:
		return true
	case piFenceHeader:
		return !f.toolSuppressionDisabled && f.fenceLen >= 3 && f.fenceStage == piFenceStageAfterToolWord
	case piAngle:
		return piHasTrailingPartialControlTag(string(f.held))
	default:
		return false
	}
}

func piHasTrailingPartialControlTag(raw string) bool {
	idx := strings.LastIndexByte(raw, '<')
	if idx < 0 {
		return false
	}
	tail := raw[idx:]
	if strings.ContainsRune(tail, '>') {
		return false
	}
	if strings.HasPrefix(tail, "<|") {
		return true
	}
	lower := strings.ToLower(tail)
	for _, tag := range piControlTagNames {
		if strings.HasPrefix("<"+tag, lower) || strings.HasPrefix("</"+tag, lower) || strings.HasPrefix("<"+tag+"|", lower) {
			return true
		}
	}
	for _, hdr := range []string{"<channel|", "<message|"} {
		if strings.HasPrefix(hdr, lower) {
			return true
		}
	}
	return false
}

func piTextHasUnsafeTruncatedControl(raw string) bool {
	if raw == "" {
		return false
	}
	if piTruncatedControlTagPattern.MatchString(raw) || piHasTrailingPartialControlTag(raw) ||
		piChannelControlPattern.MatchString(raw) || piHasControlEnvelope(raw) {
		return true
	}
	var f piMarkupFilter
	_ = f.push(raw)
	return f.hasUnclosedControl()
}

func piTextHasUnclosedTruncatedControl(raw string) bool {
	if raw == "" {
		return false
	}
	if piHasControlEnvelope(piSanitizedPublicText(raw)) {
		return true
	}
	var f piMarkupFilter
	_ = f.push(raw)
	if f.sawToolTag || (f.setextActive && !(f.state == piPlain && f.isConfirmedSetextUnderline())) {
		return true
	}
	return f.hasUnclosedControl()
}

func piSanitizedPublicText(raw string) string {
	var f piMarkupFilter
	f.leadEmitControl = true
	visible := f.push(raw)
	return visible + f.flush()
}

func (f *piMarkupFilter) push(chunk string) string {
	var out strings.Builder
	for i := 0; i < len(chunk); i++ {
		f.step(chunk[i], &out)
	}
	return out.String()
}

func (f *piMarkupFilter) step(c byte, out *strings.Builder) {
	if !f.setextActive {
		f.consume(c, out)
		return
	}

	if f.state == piPlain && c == '\n' && f.lastWasCR {
		var stage strings.Builder
		f.consume(c, &stage)
		if stage.Len() > 0 {
			emitted := stage.String()
			f.setextRaw = append(f.setextRaw, emitted...)
			f.setextPub = append(f.setextPub, emitted...)
		}
		return
	}

	if f.state == piPlain && (c == '\r' || c == '\n') {
		if f.setextOnNewLine {
			if f.isConfirmedSetextUnderline() {
				var stage strings.Builder
				f.consume(c, &stage)
				if stage.Len() > 0 {
					f.setextRaw = append(f.setextRaw, stage.String()...)
				}
				out.Write(f.setextRaw)
				f.clearSetext()
				f.disableToolSuppression()
				return
			}
			if f.setextULPhase == piSetextULLead || f.setextULPhase == piSetextULBlankOrIndent ||
				(f.setextULPhase == piSetextULBlockCheck && (f.setextBlockMarker == '#' || f.setextBlockMarker == '+' || (f.setextBlockMarker == '*' && f.setextBlockCount == 1) || (f.setextBlockMarker == '1' && f.setextBlockDelim))) {
				var stage strings.Builder
				f.consume(c, &stage)
				if stage.Len() > 0 {
					f.setextPub = append(f.setextPub, stage.String()...)
				}
				out.Write(f.setextPub)
				f.sawToolTag = true
				f.clearSetext()
				return
			}
		}
		var stage strings.Builder
		f.consume(c, &stage)
		if stage.Len() > 0 {
			emitted := stage.String()
			f.setextRaw = append(f.setextRaw, emitted...)
			f.setextPub = append(f.setextPub, emitted...)
		}
		f.beginSetextNewLine()
		if f.setextAborted || len(f.setextRaw) > 2*piToolBlockLimit {
			out.Write(f.setextPub)
			f.sawToolTag = true
			f.clearSetext()
		}
		return
	}

	var stage strings.Builder
	f.consume(c, &stage)
	if stage.Len() > 0 {
		emitted := stage.String()
		f.setextPub = append(f.setextPub, emitted...)
		f.setextRaw = append(f.setextRaw, emitted...)
		if f.setextOnNewLine {
			for i := 0; i < len(emitted); i++ {
				f.observeSetextNewLineByte(emitted[i])
			}
		}
	}
	if f.setextAborted || f.setextULPhase == piSetextULAbort || len(f.setextRaw) > 2*piToolBlockLimit ||
		f.state == piFenceToolCall || f.state == piLeadJSON {
		out.Write(f.setextPub)
		f.sawToolTag = true
		f.clearSetext()
	}
}

func (f *piMarkupFilter) consume(c byte, out *strings.Builder) {
	f.ensureStageInit()
	switch f.state {
	case piPlain:
		if !f.leadDone && (len(f.leadRuneBuf) > 0 || c >= 0x80) {
			f.lastWasCR = false
			f.consumeLeadRune(c, out)
			return
		}
		if c == '\n' && f.lastWasCR {
			f.lastWasCR = false
			if !f.leadDone {
				f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, '\n')
			} else {
				f.emitLineLeadSpaces(out)
				out.WriteByte('\n')
			}
			f.resetLineLeadTracking()
			return
		}
		if c == '\r' || c == '\n' {
			f.lastWasCR = (c == '\r')
			f.observeStageNewline()
			if !f.leadDone {
				f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, c)
			} else {
				f.emitLineLeadSpaces(out)
				out.WriteByte(c)
			}
			f.resetLineLeadTracking()
			return
		}
		f.lastWasCR = false

		if !f.toolSuppressionDisabled && f.stageAtLineIndent && !f.stageLineHasTab && c == ' ' && f.stageLineSpaces < 3 {
			f.observeStagePlainByte(' ')
			if !f.leadDone {
				f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, ' ')
			} else {
				f.lineLeadSpaces = append(f.lineLeadSpaces, ' ')
			}
			return
		}

		if !f.toolSuppressionDisabled && (c == '`' || c == '~') {
			f.resolveStageBeforeCandidate(c)
			if !f.toolSuppressionDisabled && f.stageAtLineIndent && !f.stageLineHasTab && f.stageLineSpaces <= 3 {
				f.held = f.held[:0]
				if !f.leadDone {
					if f.lineLeadStart < len(f.leadInvisiblePrefix) {
						f.held = append(f.held, f.leadInvisiblePrefix[f.lineLeadStart:]...)
						f.leadInvisiblePrefix = f.leadInvisiblePrefix[:f.lineLeadStart]
					}
				} else if len(f.lineLeadSpaces) > 0 {
					f.held = append(f.held, f.lineLeadSpaces...)
					f.lineLeadSpaces = f.lineLeadSpaces[:0]
				}
				f.held = append(f.held, c)
				f.fenceChar, f.fenceLen, f.fenceStage = c, 1, piFenceStageTicks
				f.fenceToolIdx, f.fenceExtra, f.state = 0, 0, piFenceHeader
				return
			}
		}

		if !f.leadDone && unicode.IsSpace(rune(c)) {
			f.observeStagePlainByte(c)
			f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, c)
			return
		}
		if f.leadDone && len(f.lineLeadSpaces) > 0 {
			f.emitLineLeadSpaces(out)
		}
		if c == '<' {
			f.resolveStageBeforeCandidate('<')
			f.state = piAngle
			f.held = append(f.held, '<')
			return
		}

		switch c {
		case 'c':
			f.resolveStageBeforeCandidate('c')
			if !f.toolSuppressionDisabled {
				f.prefix, f.state = "call:", piPrefix
				f.held = append(f.held, c)
				return
			}
		case 'r':
			f.resolveStageBeforeCandidate('r')
			if !f.toolSuppressionDisabled {
				f.prefix, f.state = "response:", piPrefix
				f.held = append(f.held, c)
				return
			}
		case '{':
			if !f.leadDone && f.leadPassthrough {
				f.observeStagePlainByte(c)
				f.emitLeadPrefix(out)
				f.leadDone = true
				out.WriteByte(c)
				return
			}
			if !f.leadDone {
				f.leadDone = true
				f.leadInvisiblePrefix, f.lineLeadStart = f.leadInvisiblePrefix[:0], 0
				f.leadJSONControl, f.leadOverflow, f.state = false, false, piLeadJSON
				f.held = append(f.held[:0], c)
				f.depth, f.bracket, f.quoted, f.escaped = 1, 0, false, false
				f.leadExpectKey, f.leadPendingKey, f.leadKeyString = true, false, false
				f.leadKeyBuf = f.leadKeyBuf[:0]
				return
			}
		}

		f.observeStagePlainByte(c)
		if !f.leadDone {
			f.emitLeadPrefix(out)
			f.leadDone = true
		}
		out.WriteByte(c)

	case piFenceHeader:
		const toolWord = "tool_call"
		switch f.fenceStage {
		case piFenceStageTicks:
			if c == f.fenceChar {
				f.fenceLen++
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else {
					f.disableToolSuppression()
					f.writeHeldFenceHeader(out)
					out.WriteByte(c)
					f.state = piPlain
				}
				return
			}
			if f.fenceLen < 3 {
				f.disableToolSuppression()
				f.writeHeldFenceHeader(out)
				f.state = piPlain
				f.consume(c, out)
				return
			}
			f.fenceStage = piFenceStageBeforeInfo
			f.consume(c, out)

		case piFenceStageBeforeInfo:
			if c == ' ' || c == '\t' {
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else if c == ' ' {
					f.fenceExtra++
				} else {
					f.disableToolSuppression()
					f.writeHeldFenceHeader(out)
					f.state = piPlain
					f.consume(c, out)
				}
				return
			}
			if c != '\r' && c != '\n' && piAsciiLowerByte(c) == toolWord[0] {
				f.held = append(f.held, c)
				f.fenceToolIdx, f.fenceStage = 1, piFenceStageToolWord
				return
			}
			f.disableToolSuppression()
			f.writeHeldFenceHeader(out)
			f.state = piPlain
			f.consume(c, out)

		case piFenceStageToolWord:
			if int(f.fenceToolIdx) < len(toolWord) && piAsciiLowerByte(c) == toolWord[f.fenceToolIdx] {
				f.held = append(f.held, c)
				f.fenceToolIdx++
				if int(f.fenceToolIdx) == len(toolWord) {
					f.fenceStage = piFenceStageAfterToolWord
				}
				return
			}
			f.disableToolSuppression()
			f.writeHeldFenceHeader(out)
			f.state = piPlain
			f.consume(c, out)

		case piFenceStageAfterToolWord:
			if c == ' ' {
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else {
					f.fenceExtra++
				}
				return
			}
			if c == '\t' && len(f.held) < piToolBlockLimit {
				f.held = append(f.held, c)
				return
			}
			if c == '\r' || c == '\n' {
				f.held, f.fenceExtra = f.held[:0], 0
				f.sawToolTag, f.stageInC = true, true
				f.fenceSkipLF, f.fenceCloseCR = (c == '\r'), false
				f.resetFenceCloseLine()
				f.beginStageLine()
				f.resetLineLeadTracking()
				f.state = piFenceToolCall
				return
			}
			f.disableToolSuppression()
			f.writeHeldFenceHeader(out)
			f.state = piPlain
			f.consume(c, out)
		}

	case piFenceToolCall:
		if f.consumeFenceCloseByte(c) {
			f.lastWasCR, f.fenceCloseCR, f.state = f.fenceCloseCR, false, piPlain
			f.beginStageLine()
			f.resetLineLeadTracking()
		}

	case piPrefix:
		if c == f.prefix[len(f.held)] {
			f.held = append(f.held, c)
			if len(f.held) == len(f.prefix) {
				f.state = piName
			}
			return
		}
		f.leadDone = true
		f.emitLeadPrefix(out)
		for _, b := range f.held {
			f.observeStagePlainByte(b)
		}
		out.Write(f.held)
		f.held, f.state = f.held[:0], piPlain
		f.consume(c, out)

	case piName:
		if piNameByte(c) {
			f.held = append(f.held, c)
			return
		}
		if c == '{' && len(f.held) > len(f.prefix) {
			f.held = append(f.held, c)
			f.stageInC, f.stageAtLineIndent = true, false
			f.state, f.depth = piObject, 1
			return
		}
		if c == ':' {
			name := f.held[len(f.prefix):]
			for _, prefix := range []string{"call:", "response:"} {
				n := len(prefix) - 1
				if len(name) >= n && string(name[len(name)-n:]) == prefix[:n] {
					f.leadDone = true
					f.emitLeadPrefix(out)
					emitted := f.held[:len(f.held)-n]
					for _, b := range emitted {
						f.observeStagePlainByte(b)
					}
					out.Write(emitted)
					f.held, f.prefix = append(f.held[:0], prefix...), prefix
					return
				}
			}
		}
		f.leadDone = true
		f.emitLeadPrefix(out)
		for _, b := range f.held {
			f.observeStagePlainByte(b)
		}
		out.Write(f.held)
		f.held, f.state = f.held[:0], piPlain
		f.consume(c, out)

	case piAngle:
		if len(f.held) < piAngleLimit-1 &&
			(piNameByte(c) || c == '|' ||
				(!f.toolSuppressionDisabled && len(f.held) == 1 && c == '/') ||
				(!f.toolSuppressionDisabled && len(f.held) == 2 && f.held[1] == '|' && c == '/')) {
			f.held = append(f.held, c)
			return
		}
		body := string(f.held[1:])
		if c == '>' && !f.toolSuppressionDisabled {
			isStrayToolClose := strings.EqualFold(body, "|/tool_call|") ||
				(strings.HasPrefix(body, "/") && len(body) > 1 && piToolBlockCloseTag(strings.ToLower(body[1:])) != "")
			if isStrayToolClose {
				f.held, f.sawToolTag = f.held[:0], true
				if f.setextActive {
					f.setextAborted = true
				}
				f.state = piPlain
				return
			}
		}
		isPrivateTag := !strings.Contains(body, "|") && !strings.HasPrefix(body, "/") && piIsPrivateBlockTag(body)
		isAllowedToolTag := !isPrivateTag && !strings.Contains(body, "|") && !strings.HasPrefix(body, "/") &&
			!f.toolSuppressionDisabled && piToolBlockCloseTag(strings.ToLower(body)) != ""
		if c != '>' && (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') &&
			(isPrivateTag || isAllowedToolTag) {
			lower := strings.ToLower(body)
			if isPrivateTag {
				f.onStagePrivateSpan()
				f.held = f.held[:0]
				f.priv.reset()
				f.priv.openXMLAttrs(lower, c)
				f.state = piPrivate
				return
			}
			f.attrQuote, f.closeTag = 0, piToolBlockCloseTag(lower)
			f.held = append(f.held, c)
			f.tagLastByte, f.state = c, piTagAttrs
			return
		}
		if c == '>' {
			if lowerCore, leadingPipe, ok := piParsePipeToken(body); ok {
				if !(leadingPipe && lowerCore == "tool_call" && f.toolSuppressionDisabled) {
					rawAngle := f.held
					f.held = f.held[:0]
					switch {
					case lowerCore == "channel":
						f.onStagePrivateSpan()
						f.priv.reset()
						f.priv.openChannelHeader()
						f.state = piPrivate
					case lowerCore == "message" || piIsHarmonyBoundaryCore(lowerCore):
						f.state = piPlain
					case leadingPipe && lowerCore == "tool_call":
						f.specialToolDepth, f.specialToolOverflow, f.specialToolRawOverflow = 1, false, false
						f.specialRaw = append(append(f.specialRaw[:0], rawAngle...), '>')
						f.resetToolPayloadTracking()
						f.state = piSpecialToolBlock
					case piIsHarmonyPrivateDirectCore(lowerCore):
						f.onStagePrivateSpan()
						f.priv.reset()
						f.priv.openDirectChannel()
						f.state = piPrivate
					case leadingPipe:
						f.state = piSkipName
					default:
						f.state = piPlain
					}
					return
				}
			}
		}
		if c == '>' && isPrivateTag {
			f.held = f.held[:0]
			f.onStagePrivateSpan()
			f.priv.reset()
			f.priv.openXML(strings.ToLower(body))
			f.state = piPrivate
			return
		}
		if c == '>' && !f.toolSuppressionDisabled {
			lower := strings.ToLower(body)
			if closeTag := piToolBlockCloseTag(lower); closeTag != "" {
				f.held = append(f.held, c)
				f.closeTag, f.toolOverflow = closeTag, false
				f.toolXMLStack = append(f.toolXMLStack[:0], lower)
				f.toolXMLMismatch, f.toolXMLPendingOpen, f.toolXMLPendingName = false, false, ""
				f.resetToolPayloadTracking()
				f.state = piXMLToolBlock
				return
			}
		}
		held := f.held
		f.held = nil
		f.observeStagePlainByte('<')
		f.state, f.leadDone = piPlain, true
		f.emitLeadPrefix(out)
		out.WriteByte('<')
		for _, b := range held[1:] {
			f.consume(b, out)
		}
		f.consume(c, out)

	case piSpecialToolBlock:
		f.consumeSpecialToolBlock(c, out)

	case piXMLToolBlock:
		f.consumeXMLToolBlock(c, out)

	case piSkipName:
		if !piNameByte(c) {
			f.state = piPlain
			f.consume(c, out)
		}

	case piPrivate:
		replay, reconsume, _ := f.priv.step(c)
		if f.priv.sawToolTag {
			f.sawToolTag = true
		}
		if !f.priv.isActive() {
			f.lastWasCR, f.state = false, piPlain
			for _, b := range replay {
				f.consume(b, out)
			}
			if reconsume {
				f.consume(c, out)
			}
		}

	case piLeadJSON:
		f.consumeLeadJSON(c, out)

	case piTagAttrs:
		f.held = append(f.held, c)
		if f.toolOverflow {
			if len(f.held) > piPrivateWindowLimit {
				trim := len(f.held) - piPrivateWindowLimit
				copy(f.held, f.held[trim:])
				f.held = f.held[:piPrivateWindowLimit]
			}
		} else if len(f.held) >= piToolBlockLimit {
			f.toolOverflow = true
			if len(f.held) > piPrivateWindowLimit {
				trim := len(f.held) - piPrivateWindowLimit
				copy(f.held, f.held[trim:])
				f.held = f.held[:piPrivateWindowLimit]
			}
		}
		if f.attrQuote != 0 {
			if c == f.attrQuote {
				f.attrQuote, f.tagLastByte = 0, c
			}
			return
		}
		if c == '\'' || c == '"' {
			f.attrQuote, f.tagLastByte = c, c
			return
		}
		if c == '>' {
			if f.tagLastByte == '/' {
				f.recordClosedToolBlock(f.held, f.toolOverflow)
				f.held, f.closeTag, f.toolOverflow = f.held[:0], "", false
				f.lastWasCR, f.state = false, piPlain
			} else {
				toolName := strings.TrimSuffix(strings.TrimPrefix(f.closeTag, "</"), ">")
				f.toolXMLStack = append(f.toolXMLStack[:0], toolName)
				f.toolXMLMismatch, f.toolXMLPendingOpen, f.toolXMLPendingName = false, false, ""
				f.resetToolPayloadTracking()
				f.state = piXMLToolBlock
			}
			return
		}
		f.tagLastByte = c

	case piObject:
		f.held = append(f.held, c)
		if f.escaped {
			f.escaped = false
			return
		}
		if c == piAltQuote[f.altMatch] {
			f.altMatch++
			if f.altMatch == len(piAltQuote) {
				if !f.quoted {
					f.alternate = !f.alternate
				}
				f.altMatch = 0
			}
			return
		}
		for i := 0; i < f.altMatch; i++ {
			f.objectByte(piAltQuote[i])
		}
		f.altMatch = 0
		if c == piAltQuote[0] {
			f.altMatch = 1
			return
		}
		f.objectByte(c)
		if f.depth == 0 {
			f.held, f.state = f.held[:0], piPlain
		}
	}
}

func (f *piMarkupFilter) objectByte(c byte) {
	switch {
	case f.quoted:
		if c == '\\' {
			f.escaped = true
		} else if c == '"' {
			f.quoted = false
		}
	case f.alternate:
		if c == '|' {
			f.alternate = false
		}
	case c == '"':
		f.quoted = true
	case c == '{':
		f.depth++
	case c == '}':
		f.depth--
	}
}
