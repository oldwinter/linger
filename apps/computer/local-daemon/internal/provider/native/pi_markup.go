package native

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// An angle token's closing '>' must lie within the first 64 bytes.
const piAngleLimit = 64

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
	// Harmony-style channel headers carry private reasoning payloads under
	// non-final channels; any channel header in truncated text fails closed.
	piChannelControlPattern = regexp.MustCompile(`(?i)<\|channel\|>|<\|(?:analysis|commentary|thought|thinking|reasoning|scratchpad|internal|tool_call|function_call)\|>`)
)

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
	piPrivateBlock
	piChannelName
	piSuppressChannel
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

// piPrivateBlockTags are reasoning/scratchpad tags whose contents must never
// stream out as visible text; suppression runs unconditionally until the
// matching close tag regardless of surrounding Markdown context.
var piPrivateBlockTags = map[string]bool{
	"think":      true,
	"thinking":   true,
	"scratchpad": true,
	"thought":    true,
	"reasoning":  true,
	"analysis":   true,
}

func piIsPrivateBlockTag(body string) bool {
	return piPrivateBlockTags[strings.ToLower(body)]
}

var piControlEnvelopeFirstKeys = []string{
	"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name",
	"function_call", "function", "name", "arguments", "args", "type",
	"content", "input", "parameters",
}

var piStrictControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true,
	"tool_calls": true, "tool_name": true, "function_call": true,
}

var piPrivateDirectTokens = map[string]bool{
	"analysis": true, "commentary": true, "thought": true, "thinking": true,
	"reasoning": true, "scratchpad": true, "internal": true,
	"tool_call": true, "function_call": true,
}

func piIsJSONSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

func piIsASCIIPunct(c byte) bool {
	return (c >= '!' && c <= '/') ||
		(c >= ':' && c <= '@') ||
		(c >= '[' && c <= '`') ||
		(c >= '{' && c <= '~')
}

func piDecodeJSONStringContent(content string) (decoded string, dangling bool) {
	var b strings.Builder
	b.Grow(len(content))
	for i := 0; i < len(content); {
		c := content[i]
		if c != '\\' {
			b.WriteByte(c)
			i++
			continue
		}
		if i+1 >= len(content) {
			return b.String(), true
		}
		switch content[i+1] {
		case '"', '\\', '/':
			b.WriteByte(content[i+1])
			i += 2
		case 'b':
			b.WriteByte('\b')
			i += 2
		case 'f':
			b.WriteByte('\f')
			i += 2
		case 'n':
			b.WriteByte('\n')
			i += 2
		case 'r':
			b.WriteByte('\r')
			i += 2
		case 't':
			b.WriteByte('\t')
			i += 2
		case 'u':
			if i+6 > len(content) {
				return b.String(), true
			}
			v, err := strconv.ParseUint(content[i+2:i+6], 16, 32)
			if err != nil {
				b.WriteRune(unicode.ReplacementChar)
				i += 6
				continue
			}
			r := rune(v)
			switch {
			case r >= 0xD800 && r <= 0xDBFF:
				if i+12 <= len(content) && content[i+6] == '\\' && content[i+7] == 'u' {
					if v2, err2 := strconv.ParseUint(content[i+8:i+12], 16, 32); err2 == nil {
						if r2 := rune(v2); r2 >= 0xDC00 && r2 <= 0xDFFF {
							b.WriteRune(0x10000 + ((r - 0xD800) << 10) + (r2 - 0xDC00))
							i += 12
							continue
						}
					}
				}
				b.WriteRune(unicode.ReplacementChar)
				i += 6
			case r >= 0xDC00 && r <= 0xDFFF:
				b.WriteRune(unicode.ReplacementChar)
				i += 6
			default:
				b.WriteRune(r)
				i += 6
			}
		default:
			b.WriteByte(content[i+1])
			i += 2
		}
	}
	return b.String(), false
}

func piHasControlEnvelope(raw string) bool {
	if strings.TrimSpace(raw) == "{" {
		return true
	}
	firstNonWS := -1
	for i := 0; i < len(raw); i++ {
		if !piIsJSONSpace(raw[i]) {
			firstNonWS = i
			break
		}
	}
	for i := 0; i < len(raw); {
		if raw[i] != '"' {
			i++
			continue
		}
		prevIdx := -1
		var prev byte
		for p := i - 1; p >= 0; p-- {
			if !piIsJSONSpace(raw[p]) {
				prevIdx, prev = p, raw[p]
				break
			}
		}
		isFirstKey := prev == '{'
		isLeadBrace := isFirstKey && prevIdx == firstNonWS
		j := i + 1
		escaped := false
		closed := false
		for j < len(raw) {
			c := raw[j]
			if escaped {
				escaped = false
				j++
				continue
			}
			if c == '\\' {
				escaped = true
				j++
				continue
			}
			if c == '"' {
				closed = true
				break
			}
			j++
		}
		if !closed {
			decoded, dangling := piDecodeJSONStringContent(raw[i+1:])
			if piStrictControlKeys[decoded] {
				return true
			}
			if isFirstKey {
				for _, key := range piControlEnvelopeFirstKeys {
					if strings.HasPrefix(key, decoded) && (decoded != "" || dangling || isLeadBrace) {
						return true
					}
				}
			}
			return false
		}
		decoded, _ := piDecodeJSONStringContent(raw[i+1 : j])
		k := j + 1
		for k < len(raw) && piIsJSONSpace(raw[k]) {
			k++
		}
		if k < len(raw) && raw[k] == ':' && piStrictControlKeys[decoded] {
			return true
		}
		if isFirstKey {
			for _, candidate := range piControlEnvelopeFirstKeys {
				if decoded == candidate {
					return true
				}
			}
		}
		i = j + 1
	}
	return false
}

// piMarkupFilter strips private reasoning blocks, Harmony channels, and
// control envelopes unconditionally across all contexts, while driving raw
// tool-call markup suppression directly from the single-pass Stage A/B/C
// positive allowlist. Once public output exits Stage B eligibility, tool-call
// suppression disables permanently for the remainder of the turn so Markdown
// documentation examples stream through losslessly in O(1) time per byte.
type piMarkupFilter struct {
	state                      piMarkupState
	held                       []byte
	prefix                     string
	closeTag                   string
	depth                      int
	quoted, escaped, alternate bool
	altMatch                   int

	angleSuppress  bool
	tagLastByte    byte
	tagTool        bool
	channelBuf     []byte
	hasChannel     bool
	channelPrivate bool
	leadDone       bool
	bracket        int
	leadExpectKey  bool
	leadPendingKey bool
	leadKey        string
	leadKeyString  bool
	leadKeyBuf     []byte

	leadJSONControl     bool
	leadOverflow        bool
	leadEmitControl     bool
	leadPassthrough     bool
	toolOverflow        bool
	toolSawPrivate      bool
	privStack           []string
	privPendingName     string
	privMismatch        bool
	privPendingOpen     bool
	channelRuneBuf      []byte
	sawToolTag          bool
	attrQuote           byte
	leadRuneBuf         []byte
	leadInvisiblePrefix []byte

	// Stage A/B positive allowlist state for raw tool-call suppression.
	stageInitialized        bool
	toolSuppressionDisabled bool
	stageInB                bool
	stageInC                bool
	stageClosedByBlank      bool
	stageAtLineIndent       bool
	stageLineSpaces         int
	stageLineHasTab         bool
	stagePendingSign        byte
	stageOrderedDigits      uint8
	stageOrderedDelim       bool
	stagePendingBackslash   bool
	stagePendingUnderscore  bool
	stagePrevWordRune       bool
	stageUTF8Buf            [4]byte
	stageUTF8Len            uint8

	lastWasCR      bool
	lineLeadStart  int
	lineLeadSpaces []byte
	fenceChar      byte
	fenceLen       int
	fenceStage     uint8
	fenceToolIdx   uint8
	fenceExtra     int
	fenceSkipLF    bool
	fenceCloseCR   bool
	fenceCloseSp   int
	fenceCloseCnt  int
	fenceCloseTrl  bool
	fenceCloseBad  bool

	specialToolDepth       int
	specialToolOverflow    bool
	specialToolRawOverflow bool
	specialWaitChannel     bool
	privChannelOpen        bool
	specialRaw             []byte

	toolJSONInString   bool
	toolJSONEscaped    bool
	toolInKeyString    bool
	toolLastStringByte byte
	toolExpectObjKey   bool
	toolObjMask        uint64
	toolPrevIdent      bool
	toolJSONDepth      int
	toolSawJSONToken   bool
	toolAfterColon     bool
	toolColonAngle     bool
	toolUnquotedVal    bool

	ambigPending           bool
	ambigOverflowOrPrivate bool
	ambigTailSawPrivate    bool
	ambigRaw               []byte
	ambigTail              []byte

	setextActive      bool
	setextAborted     bool
	setextOnNewLine   bool
	setextULPhase     uint8
	setextULSpaces    int
	setextULChar      byte
	setextULCount     int
	setextULTrailWS   bool
	setextBlockMarker byte
	setextBlockCount  int
	setextBlockDelim  bool
	setextRaw         []byte
	setextPub         []byte
}

const piLeadJSONLimit = 64 * 1024
const piPrivateMaxDepth = 32
const piPrivateWindowLimit = 64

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

func (f *piMarkupFilter) disableToolSuppression() {
	f.toolSuppressionDisabled = true
}

func (f *piMarkupFilter) beginStageLine() {
	f.ensureStageInit()
	f.stageAtLineIndent = true
	f.stageLineSpaces = 0
	f.stageLineHasTab = false
	f.stagePendingSign = 0
	f.stageOrderedDigits = 0
	f.stageOrderedDelim = false
	f.stagePendingBackslash = false
	f.stagePendingUnderscore = false
	f.stagePrevWordRune = false
	f.stageUTF8Len = 0
}

// onStagePrivateSpan checks whether a leading Stage A private block began on a
// 4-space or tab-indented line, which exits Stage A eligibility while keeping
// private stripping unconditional.
func (f *piMarkupFilter) onStagePrivateSpan() {
	f.ensureStageInit()
	if f.toolSuppressionDisabled {
		return
	}
	if !f.stageInB && !f.stageInC && f.stageAtLineIndent && (f.stageLineHasTab || f.stageLineSpaces >= 4) {
		f.disableToolSuppression()
	}
}

// resolveStageBeforeCandidate resolves pending 1-byte Stage B lookaheads (line
// indent >= 4 / tab, backslash escape, non-intraword underscore, or list marker)
// immediately before inspecting a candidate '<', fence '`'/ '~', or 'c'/'r'.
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
		f.stageUTF8Len = 0
		f.stagePrevWordRune = false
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
			f.stageOrderedDigits = 0
			f.stageOrderedDelim = false
			if c == ' ' || c == '\t' {
				f.disableToolSuppression()
				return
			}
		} else if c < '0' || c > '9' || f.stageOrderedDigits >= 9 {
			if c != '.' && c != ')' {
				f.stageOrderedDigits = 0
			}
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
			return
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
				return
			case '-', '+':
				f.stagePendingSign = c
				f.stagePrevWordRune = false
				return
			case '\\':
				f.stagePendingBackslash = true
				f.stagePrevWordRune = false
				return
			}
			if c >= '0' && c <= '9' {
				f.stageOrderedDigits = 1
				f.stageOrderedDelim = false
				f.stagePrevWordRune = true
				return
			}
			f.stagePrevWordRune = piIsASCIIAlnum(c)
			return
		}
	}

	if c >= 0x80 {
		f.stagePendingSign = 0
		f.stageOrderedDigits = 0
		f.stageOrderedDelim = false
		f.stagePendingBackslash = false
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

	if f.stageUTF8Len > 0 {
		f.stageUTF8Len = 0
		f.stagePrevWordRune = false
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
		if !f.stageOrderedDelim {
			if c >= '0' && c <= '9' && f.stageOrderedDigits < 9 {
				f.stageOrderedDigits++
				f.stagePrevWordRune = true
				return
			}
			if c == '.' || c == ')' {
				f.stageOrderedDelim = true
				f.stagePrevWordRune = false
				return
			}
			f.stageOrderedDigits = 0
		} else {
			f.stageOrderedDigits = 0
			f.stageOrderedDelim = false
			if c == ' ' || c == '\t' {
				f.disableToolSuppression()
				return
			}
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
		if !piIsASCIIAlnum(c) {
			f.disableToolSuppression()
			return
		}
	}

	if piIsDisallowedPreambleInlineByte(c) || c == '<' {
		f.disableToolSuppression()
		return
	}
	if c == '\\' {
		f.stagePendingBackslash = true
		f.stagePrevWordRune = false
		return
	}
	if c == '_' {
		if !f.stagePrevWordRune {
			f.disableToolSuppression()
			return
		}
		f.stagePendingUnderscore = true
		f.stagePrevWordRune = false
		return
	}
	f.stagePrevWordRune = piIsASCIIAlnum(c)
}

func (f *piMarkupFilter) resetLineLeadTracking() {
	f.lineLeadSpaces = f.lineLeadSpaces[:0]
	f.lineLeadStart = len(f.leadInvisiblePrefix)
}

func (f *piMarkupFilter) resetFenceCloseLine() {
	f.fenceCloseSp = 0
	f.fenceCloseCnt = 0
	f.fenceCloseTrl = false
	f.fenceCloseBad = false
}

func (f *piMarkupFilter) resetToolPayloadTracking() {
	f.toolJSONInString = false
	f.toolJSONEscaped = false
	f.toolInKeyString = false
	f.toolLastStringByte = 0
	f.toolExpectObjKey = false
	f.toolObjMask = 0
	f.toolPrevIdent = false
	f.toolJSONDepth = 0
	f.toolSawJSONToken = false
	f.toolAfterColon = false
	f.toolColonAngle = false
	f.toolUnquotedVal = false
	f.toolSawPrivate = false
	f.specialWaitChannel = false
	f.privChannelOpen = false
	f.ambigPending = false
	f.ambigOverflowOrPrivate = false
	f.ambigTailSawPrivate = false
	f.ambigRaw = f.ambigRaw[:0]
	f.ambigTail = f.ambigTail[:0]
}

func (f *piMarkupFilter) clearSetext() {
	f.setextActive = false
	f.setextAborted = false
	f.setextOnNewLine = false
	f.setextULPhase = piSetextULLead
	f.setextULSpaces = 0
	f.setextULChar = 0
	f.setextULCount = 0
	f.setextULTrailWS = false
	f.setextBlockMarker = 0
	f.setextBlockCount = 0
	f.setextBlockDelim = false
	f.setextRaw = f.setextRaw[:0]
	f.setextPub = f.setextPub[:0]
}

func (f *piMarkupFilter) beginSetextNewLine() {
	f.setextOnNewLine = true
	f.setextULPhase = piSetextULLead
	f.setextULSpaces = 0
	f.setextULChar = 0
	f.setextULCount = 0
	f.setextULTrailWS = false
	f.setextBlockMarker = 0
	f.setextBlockCount = 0
	f.setextBlockDelim = false
}

func (f *piMarkupFilter) isConfirmedSetextUnderline() bool {
	return f.setextActive &&
		!f.setextAborted &&
		f.setextOnNewLine &&
		f.setextULPhase == piSetextULChars &&
		f.setextULCount >= 1
}

func (f *piMarkupFilter) observeSetextNewLineByte(c byte) {
	switch f.setextULPhase {
	case piSetextULLead:
		if c == ' ' && f.setextULSpaces < 3 {
			f.setextULSpaces++
			return
		}
		if c == ' ' || c == '\t' {
			f.setextULPhase = piSetextULBlankOrIndent
			return
		}
		if c == '=' || c == '-' {
			f.setextULChar = c
			f.setextULCount = 1
			f.setextULTrailWS = false
			f.setextULPhase = piSetextULChars
			return
		}
		if c == '>' {
			f.setextULPhase = piSetextULAbort
			return
		}
		if c == '#' || c == '*' || c == '+' || c == '_' || c == '1' {
			f.setextBlockMarker = c
			f.setextBlockCount = 1
			f.setextBlockDelim = false
			f.setextULPhase = piSetextULBlockCheck
			return
		}
		f.setextULPhase = piSetextULPara

	case piSetextULBlankOrIndent:
		if c != ' ' && c != '\t' {
			f.setextULPhase = piSetextULPara
		}

	case piSetextULChars:
		if c == f.setextULChar && !f.setextULTrailWS {
			f.setextULCount++
			return
		}
		if c == ' ' || c == '\t' {
			f.setextULTrailWS = true
			return
		}
		if f.setextULChar == '-' && f.setextULTrailWS {
			// Either a spaced thematic break (- - -) or a bullet list item (- item),
			// both of which interrupt a CommonMark paragraph.
			f.setextULPhase = piSetextULAbort
			return
		}
		f.setextULPhase = piSetextULPara

	case piSetextULBlockCheck:
		switch f.setextBlockMarker {
		case '#':
			if c == '#' && f.setextBlockCount < 6 {
				f.setextBlockCount++
				return
			}
			if c == ' ' || c == '\t' {
				f.setextULPhase = piSetextULAbort
				return
			}
			f.setextULPhase = piSetextULPara
		case '+':
			if c == ' ' || c == '\t' {
				f.setextULPhase = piSetextULAbort
				return
			}
			f.setextULPhase = piSetextULPara
		case '*', '_':
			if c == f.setextBlockMarker {
				f.setextBlockCount++
				if f.setextBlockCount >= 3 {
					f.setextULPhase = piSetextULAbort
				}
				return
			}
			if c == ' ' || c == '\t' {
				if f.setextBlockMarker == '*' && f.setextBlockCount == 1 {
					f.setextULPhase = piSetextULAbort
					return
				}
				return
			}
			f.setextULPhase = piSetextULPara
		case '1':
			if !f.setextBlockDelim && (c == '.' || c == ')') {
				f.setextBlockDelim = true
				return
			}
			if f.setextBlockDelim && (c == ' ' || c == '\t') {
				f.setextULPhase = piSetextULAbort
				return
			}
			f.setextULPhase = piSetextULPara
		default:
			f.setextULPhase = piSetextULPara
		}
	}
}

func (f *piMarkupFilter) recordClosedToolBlock(raw []byte, overflowOrPrivate bool) {
	f.stageInC = true
	f.stageAtLineIndent = false
	if !overflowOrPrivate && !f.toolSuppressionDisabled && len(raw) > 0 && len(f.setextRaw)+len(raw) <= 2*piToolBlockLimit {
		if !f.setextActive {
			f.setextActive = true
			f.setextAborted = false
			f.setextOnNewLine = false
			f.setextRaw = f.setextRaw[:0]
			f.setextPub = f.setextPub[:0]
			if !f.leadDone && len(f.leadInvisiblePrefix) > 0 {
				f.setextRaw = append(f.setextRaw, f.leadInvisiblePrefix...)
				f.setextPub = append(f.setextPub, f.leadInvisiblePrefix...)
				f.leadInvisiblePrefix = f.leadInvisiblePrefix[:0]
				f.lineLeadStart = 0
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
	if f.fenceExtra > 0 {
		for range f.fenceExtra {
			out.WriteByte(' ')
		}
		f.fenceExtra = 0
	}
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
			return false
		}
		if c == f.fenceChar {
			f.fenceCloseCnt = 1
			return false
		}
		f.fenceCloseBad = true
		return false
	}
	if !f.fenceCloseTrl && c == f.fenceChar {
		f.fenceCloseCnt++
		return false
	}
	if c == ' ' || c == '\t' {
		f.fenceCloseTrl = true
		return false
	}
	f.fenceCloseBad = true
	return false
}

func (f *piMarkupFilter) advanceToolJSONState(c byte) bool {
	if f.toolJSONInString {
		if f.toolJSONEscaped {
			f.toolJSONEscaped = false
		} else if c == '\\' {
			f.toolJSONEscaped = true
		} else if c == '"' {
			f.toolJSONInString = false
			f.toolPrevIdent = false
			if f.toolInKeyString && f.toolLastStringByte == ':' {
				f.toolAfterColon = true
			}
			f.toolInKeyString = false
			f.toolLastStringByte = 0
		} else {
			f.toolLastStringByte = c
		}
		return true
	}
	if f.toolUnquotedVal {
		if c == '"' {
			f.toolUnquotedVal = false
		}
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	}
	switch c {
	case '"':
		if !f.toolPrevIdent {
			f.toolJSONInString = true
			f.toolJSONEscaped = false
			f.toolInKeyString = f.toolExpectObjKey
			f.toolLastStringByte = 0
			f.toolExpectObjKey = false
			f.toolSawJSONToken = true
			f.toolAfterColon = false
			f.toolColonAngle = false
			f.toolPrevIdent = false
			return true
		}
		f.toolExpectObjKey = false
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	case '{':
		if f.toolJSONDepth >= 0 && f.toolJSONDepth < 64 {
			f.toolObjMask |= uint64(1) << f.toolJSONDepth
		}
		f.toolJSONDepth++
		f.toolExpectObjKey = true
		f.toolSawJSONToken = true
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	case '[':
		if f.toolJSONDepth >= 0 && f.toolJSONDepth < 64 {
			f.toolObjMask &^= uint64(1) << f.toolJSONDepth
		}
		f.toolJSONDepth++
		f.toolExpectObjKey = false
		f.toolSawJSONToken = true
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	case '}', ']':
		topIsObj := f.toolJSONDepth > 0 && f.toolJSONDepth <= 64 &&
			(f.toolObjMask&(uint64(1)<<(f.toolJSONDepth-1))) != 0
		mismatch := f.toolJSONDepth > 0 && f.toolJSONDepth <= 64 &&
			((c == '}' && !topIsObj) || (c == ']' && topIsObj))
		if f.toolAfterColon || mismatch {
			f.toolUnquotedVal = true
			f.toolAfterColon = false
			f.toolColonAngle = false
			f.toolExpectObjKey = false
			f.toolPrevIdent = false
			return false
		}
		if f.toolJSONDepth > 0 {
			f.toolJSONDepth--
		}
		f.toolExpectObjKey = false
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	case ',':
		f.toolExpectObjKey = f.toolJSONDepth > 0 && f.toolJSONDepth <= 64 &&
			(f.toolObjMask&(uint64(1)<<(f.toolJSONDepth-1))) != 0
		f.toolPrevIdent = false
		f.toolAfterColon = false
		f.toolColonAngle = false
		return false
	case ':':
		f.toolAfterColon = f.toolSawJSONToken
		f.toolColonAngle = false
		f.toolExpectObjKey = false
		f.toolPrevIdent = false
		return false
	case '<':
		f.toolColonAngle = f.toolAfterColon
		f.toolAfterColon = false
		f.toolExpectObjKey = false
		f.toolPrevIdent = false
		return false
	case '>':
		f.toolPrevIdent = false
		f.toolAfterColon = false
		return false
	case ' ', '\t', '\n', '\r':
		f.toolPrevIdent = false
		return false
	default:
		f.toolExpectObjKey = false
		f.toolPrevIdent = piNameByte(c)
		f.toolAfterColon = false
		return false
	}
}

func piXMLHeldBodyLooksToolAttempt(held []byte) bool {
	if len(held) == 0 || held[0] != '<' {
		return true
	}
	s := string(held)
	j := 1
	for j < len(s) && piNameByte(s[j]) {
		j++
	}
	endPos, _, closed, _ := piScanTagHeaderClose(s, j, len(s))
	if !closed {
		return true
	}
	return piPayloadLooksToolAttempt(s[endPos:])
}

func piSpecialToolOpenSuffix(held []byte) bool {
	const tag = "<|tool_call|>"
	return len(held) >= len(tag) && strings.EqualFold(string(held[len(held)-len(tag):]), tag)
}

func piSpecialToolCloseKind(held []byte) (matched bool, boundary bool) {
	const closeTag = "<|/tool_call|>"
	if len(held) >= len(closeTag) && strings.EqualFold(string(held[len(held)-len(closeTag):]), closeTag) {
		return true, false
	}
	for _, tag := range []string{"<|end|>", "<|return|>", "<|final|>"} {
		if len(held) >= len(tag) && strings.EqualFold(string(held[len(held)-len(tag):]), tag) {
			return true, true
		}
	}
	return false, false
}

func piHarmonyChannelHeaderSuffix(held []byte) bool {
	const tag = "<|channel|>"
	return len(held) >= len(tag) && strings.EqualFold(string(held[len(held)-len(tag):]), tag)
}

func piHasHarmonyDirectPrivateSuffix(held []byte) bool {
	if len(held) < 4 || held[len(held)-1] != '>' {
		return false
	}
	start := strings.LastIndexByte(string(held), '<')
	if start < 0 || start+2 >= len(held) || held[start+1] != '|' {
		return false
	}
	body := string(held[start+1 : len(held)-1])
	core := strings.Trim(body, "|")
	if core == "" || strings.Contains(core, "|") {
		return false
	}
	lower := strings.ToLower(core)
	return lower != "tool_call" && piPrivateDirectTokens[lower]
}

func piHasHarmonyPrivateSuffix(held []byte) bool {
	return piHarmonyChannelHeaderSuffix(held) || piHasHarmonyDirectPrivateSuffix(held)
}

func (f *piMarkupFilter) hasInnerXMLPrivateScope() bool {
	if f.privMismatch {
		return true
	}
	if f.privPendingOpen && piIsPrivateBlockTag(f.privPendingName) {
		return true
	}
	for _, tag := range f.privStack {
		if piIsPrivateBlockTag(tag) {
			return true
		}
	}
	return false
}

func (f *piMarkupFilter) consumeSpecialInnerPrivateXML(c byte) bool {
	if !f.privPendingOpen && !f.privMismatch && len(f.privStack) == 0 {
		return false
	}
	if f.specialWaitChannel {
		if len(f.channelBuf) == 0 && (len(f.channelRuneBuf) > 0 || c >= 0x80) {
			f.channelRuneBuf = append(f.channelRuneBuf, c)
			if utf8.FullRune(f.channelRuneBuf) {
				r, _ := utf8.DecodeRune(f.channelRuneBuf)
				f.channelRuneBuf = nil
				if !unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r) {
					f.specialWaitChannel = false
					f.privChannelOpen = false
				}
			}
		} else if len(f.channelBuf) == 0 && unicode.IsSpace(rune(c)) {
			// Skip leading ASCII whitespace before channel name.
		} else if piNameByte(c) {
			if len(f.channelBuf) < 128 {
				f.channelBuf = append(f.channelBuf, c)
			}
		} else {
			chName := strings.ToLower(string(f.channelBuf))
			f.channelBuf = f.channelBuf[:0]
			f.specialWaitChannel = false
			f.privChannelOpen = chName != "" && chName != "final"
		}
	}
	if f.privChannelOpen {
		if piHarmonyChannelHeaderSuffix(f.held) {
			f.specialWaitChannel = true
			f.channelBuf = f.channelBuf[:0]
			f.channelRuneBuf = nil
		} else if _, boundary := piSpecialToolCloseKind(f.held); boundary {
			f.privChannelOpen = false
		}
	}
	if f.privPendingOpen {
		if f.attrQuote != 0 {
			if c == f.attrQuote {
				f.attrQuote = 0
				f.tagLastByte = c
			}
			return true
		}
		if c == '\'' || c == '"' {
			f.attrQuote = c
			f.tagLastByte = c
			return true
		}
		if c != '>' {
			f.tagLastByte = c
			return true
		}
		f.privPendingOpen = false
		if piToolTagNames[f.privPendingName] {
			f.sawToolTag = true
		}
		if f.tagLastByte != '/' {
			if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
				f.privMismatch = true
			} else {
				f.privStack = append(f.privStack, f.privPendingName)
			}
		}
		f.privPendingName = ""
		return true
	}
	if name, ok := piPrivateCloseSuffix(f.held); ok {
		if !f.privMismatch {
			if n := len(f.privStack); n > 0 && f.privStack[n-1] == name {
				f.privStack = f.privStack[:n-1]
			} else {
				f.privMismatch = true
			}
		}
		return true
	}
	if name, exact, ok := piPrivateOpenSuffix(f.held); ok {
		if exact {
			if piToolTagNames[name] {
				f.sawToolTag = true
			}
			if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
				f.privMismatch = true
			} else {
				f.privStack = append(f.privStack, name)
			}
		} else {
			f.privPendingOpen = true
			f.privPendingName = name
			f.attrQuote = 0
			f.tagLastByte = c
		}
		return true
	}
	return true
}

func (f *piMarkupFilter) trimAmbigTailWindow() {
	if len(f.ambigTail) >= piToolBlockLimit {
		f.ambigOverflowOrPrivate = true
		f.ambigRaw = f.ambigRaw[:0]
		if len(f.ambigTail) > piPrivateWindowLimit {
			trim := len(f.ambigTail) - piPrivateWindowLimit
			copy(f.ambigTail, f.ambigTail[trim:])
			f.ambigTail = f.ambigTail[:piPrivateWindowLimit]
		}
	}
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

func piBufferEndsWithToolOpen(buf []byte) bool {
	if piSpecialToolOpenSuffix(buf) {
		return true
	}
	if name, _, ok := piPrivateOpenSuffix(buf); ok && piToolTagNames[name] {
		return true
	}
	return false
}

func (f *piMarkupFilter) commitAmbiguousToolClose(out *strings.Builder) {
	ambigRaw := append([]byte(nil), f.ambigRaw...)
	ambigBad := f.ambigOverflowOrPrivate
	tail := append([]byte(nil), f.ambigTail...)

	f.held = f.held[:0]
	f.specialRaw = f.specialRaw[:0]
	f.closeTag = ""
	f.toolOverflow = false
	f.specialToolDepth = 0
	f.specialToolOverflow = false
	f.specialToolRawOverflow = false
	f.privPendingName = ""
	f.privStack = nil
	f.privMismatch = false
	f.privPendingOpen = false
	f.resetToolPayloadTracking()
	f.lastWasCR = false
	f.state = piPlain

	f.recordClosedToolBlock(ambigRaw, ambigBad)
	for _, b := range tail {
		f.step(b, out)
	}
}

func (f *piMarkupFilter) flushStateTail() string {
	switch f.state {
	case piPrivateBlock, piSuppressChannel, piChannelName, piTagAttrs, piLeadJSON, piFenceToolCall, piSpecialToolBlock:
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
		if f.toolOverflow || f.toolSawPrivate || piHasTrailingPartialControlTag(string(f.held)) || piXMLHeldBodyLooksToolAttempt(f.held) {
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
		f.leadInvisiblePrefix = f.leadInvisiblePrefix[:0]
		f.lineLeadStart = 0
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
	case piXMLToolBlock, piSpecialToolBlock, piFenceToolCall, piObject, piPrivateBlock, piSuppressChannel, piLeadJSON, piChannelName, piTagAttrs:
		return true
	case piFenceHeader:
		return !f.toolSuppressionDisabled && f.fenceLen >= 3 && f.fenceStage == piFenceStageAfterToolWord
	case piAngle:
		if f.angleSuppress {
			return true
		}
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
		if strings.HasPrefix("<"+tag, lower) || strings.HasPrefix("</"+tag, lower) {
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

func piNameByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-'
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

	isLineBreak := f.state == piPlain && (c == '\r' || c == '\n')
	if isLineBreak {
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
	if f.setextAborted ||
		f.setextULPhase == piSetextULAbort ||
		len(f.setextRaw) > 2*piToolBlockLimit ||
		f.state == piFenceToolCall ||
		f.state == piLeadJSON {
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
				f.fenceChar = c
				f.fenceLen = 1
				f.fenceStage = piFenceStageTicks
				f.fenceToolIdx = 0
				f.fenceExtra = 0
				f.state = piFenceHeader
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
				f.prefix = "call:"
				f.state = piPrefix
				f.held = append(f.held, c)
				return
			}
		case 'r':
			f.resolveStageBeforeCandidate('r')
			if !f.toolSuppressionDisabled {
				f.prefix = "response:"
				f.state = piPrefix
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
				f.leadInvisiblePrefix = f.leadInvisiblePrefix[:0]
				f.lineLeadStart = 0
				f.leadJSONControl = false
				f.leadOverflow = false
				f.state = piLeadJSON
				f.held = append(f.held[:0], c)
				f.depth = 1
				f.bracket = 0
				f.quoted = false
				f.escaped = false
				f.leadExpectKey = true
				f.leadPendingKey = false
				f.leadKeyString = false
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
			return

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
			if c == '\r' || c == '\n' {
				f.disableToolSuppression()
				f.writeHeldFenceHeader(out)
				f.state = piPlain
				f.consume(c, out)
				return
			}
			if piAsciiLowerByte(c) == toolWord[0] {
				f.held = append(f.held, c)
				f.fenceToolIdx = 1
				f.fenceStage = piFenceStageToolWord
				return
			}
			f.disableToolSuppression()
			f.writeHeldFenceHeader(out)
			f.state = piPlain
			f.consume(c, out)
			return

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
			return

		case piFenceStageAfterToolWord:
			if c == ' ' {
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else {
					f.fenceExtra++
				}
				return
			}
			if c == '\t' {
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
					return
				}
			}
			if c == '\r' || c == '\n' {
				f.held = f.held[:0]
				f.fenceExtra = 0
				f.sawToolTag = true
				f.stageInC = true
				f.fenceSkipLF = (c == '\r')
				f.fenceCloseCR = false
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
			return
		}

	case piFenceToolCall:
		if f.consumeFenceCloseByte(c) {
			f.lastWasCR = f.fenceCloseCR
			f.fenceCloseCR = false
			f.state = piPlain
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
		f.held = f.held[:0]
		f.state = piPlain
		f.consume(c, out)

	case piName:
		if piNameByte(c) {
			f.held = append(f.held, c)
			return
		}
		if c == '{' && len(f.held) > len(f.prefix) {
			f.held = append(f.held, c)
			f.stageInC = true
			f.stageAtLineIndent = false
			f.state = piObject
			f.depth = 1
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
					f.held = append(f.held[:0], prefix...)
					f.prefix = prefix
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
		f.held = f.held[:0]
		f.state = piPlain
		f.consume(c, out)

	case piAngle:
		if len(f.held) < piAngleLimit-1 &&
			(piNameByte(c) || c == '|' ||
				(f.angleSuppress && len(f.held) == 1 && c == '/') ||
				((!f.toolSuppressionDisabled || f.angleSuppress) && len(f.held) == 2 && f.held[1] == '|' && c == '/')) {
			f.held = append(f.held, c)
			return
		}
		body := string(f.held[1:])
		if f.angleSuppress && c == '>' && strings.HasPrefix(body, "/") && len(body) > 1 && body[1] != '|' {
			closeName := strings.ToLower(body[1:])
			if piIsPrivateBlockTag(closeName) || piToolTagNames[closeName] {
				if !f.privMismatch {
					if n := len(f.privStack); n > 0 && f.privStack[n-1] == closeName {
						f.privStack = f.privStack[:n-1]
					} else if len(f.privStack) > 0 {
						f.privMismatch = true
					}
				}
			}
			f.held = f.held[:0]
			f.angleSuppress = false
			f.state = piSuppressChannel
			return
		}
		if c == '>' && strings.EqualFold(body, "|/tool_call|") {
			if f.angleSuppress {
				f.held = f.held[:0]
				f.angleSuppress = false
				f.state = piSuppressChannel
				return
			}
			if !f.toolSuppressionDisabled {
				f.held = f.held[:0]
				f.sawToolTag = true
				if f.setextActive {
					f.setextAborted = true
				}
				f.state = piPlain
				return
			}
		}
		isPrivateTag := piIsPrivateBlockTag(body)
		isAllowedToolTag := !isPrivateTag && !f.toolSuppressionDisabled && piToolBlockCloseTag(strings.ToLower(body)) != ""
		if c != '>' && (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') &&
			(isPrivateTag || isAllowedToolTag) {
			lower := strings.ToLower(body)
			f.tagTool = !isPrivateTag
			f.attrQuote = 0
			if f.tagTool {
				f.closeTag = piToolBlockCloseTag(lower)
				f.held = append(f.held, c)
			} else {
				if !f.angleSuppress {
					f.onStagePrivateSpan()
				}
				f.closeTag = "</" + lower + ">"
				f.held = f.held[:0]
			}
			f.tagLastByte = c
			f.state = piTagAttrs
			return
		}
		core := strings.Trim(body, "|")
		if c == '>' && core != "" && !strings.Contains(core, "|") && (body[0] == '|' || body[len(body)-1] == '|') {
			leadingPipe := body[0] == '|'
			lowerCore := strings.ToLower(core)
			if !f.angleSuppress && leadingPipe && lowerCore == "tool_call" && f.toolSuppressionDisabled {
				// Protected Markdown example of <|tool_call|>: emit verbatim below.
			} else {
				rawAngle := f.held
				f.held = f.held[:0]
				if f.angleSuppress {
					f.angleSuppress = false
					switch lowerCore {
					case "channel":
						f.state = piChannelName
						f.channelBuf = f.channelBuf[:0]
						f.hasChannel = false
						f.channelPrivate = false
					case "end", "return", "final":
						f.lastWasCR = false
						f.hasChannel = false
						f.channelPrivate = false
						if len(f.privStack) > 0 || f.privMismatch {
							f.state = piPrivateBlock
						} else {
							f.state = piPlain
						}
					default:
						f.state = piSuppressChannel
					}
					return
				}
				f.state = piPlain
				if leadingPipe {
					switch lowerCore {
					case "channel":
						f.onStagePrivateSpan()
						f.privStack = nil
						f.privPendingName = ""
						f.privMismatch = false
						f.privPendingOpen = false
						f.state = piChannelName
						f.channelBuf = f.channelBuf[:0]
						f.hasChannel = false
						f.channelPrivate = false
						return
					case "message":
						if f.hasChannel {
							private := f.channelPrivate
							f.hasChannel = false
							f.channelPrivate = false
							if private {
								f.privStack = nil
								f.privPendingName = ""
								f.privMismatch = false
								f.privPendingOpen = false
								f.state = piSuppressChannel
							}
							return
						}
						return
					case "end", "return", "final":
						return
					default:
						if lowerCore == "tool_call" {
							f.specialToolDepth = 1
							f.specialToolOverflow = false
							f.specialToolRawOverflow = false
							f.specialRaw = append(append(f.specialRaw[:0], rawAngle...), '>')
							f.privStack = nil
							f.privPendingName = ""
							f.privMismatch = false
							f.privPendingOpen = false
							f.channelBuf = f.channelBuf[:0]
							f.channelRuneBuf = nil
							f.resetToolPayloadTracking()
							f.state = piSpecialToolBlock
							return
						}
						if piPrivateDirectTokens[lowerCore] {
							f.onStagePrivateSpan()
							f.privStack = nil
							f.privPendingName = ""
							f.privMismatch = false
							f.privPendingOpen = false
							f.state = piSuppressChannel
							f.hasChannel = false
							f.channelPrivate = true
							return
						}
						f.state = piSkipName
					}
				}
				return
			}
		}
		if c == '>' && isPrivateTag {
			f.held = f.held[:0]
			if f.angleSuppress {
				f.angleSuppress = false
				lower := strings.ToLower(body)
				if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
					f.privMismatch = true
				} else {
					f.privStack = append(f.privStack, lower)
				}
				f.state = piSuppressChannel
				return
			}
			f.onStagePrivateSpan()
			f.closeTag = "</" + strings.ToLower(body) + ">"
			f.privStack = []string{strings.ToLower(body)}
			f.privPendingName = ""
			f.privMismatch = false
			f.privPendingOpen = false
			f.state = piPrivateBlock
			return
		}
		if c == '>' && !f.toolSuppressionDisabled {
			if closeTag := piToolBlockCloseTag(strings.ToLower(body)); closeTag != "" {
				if f.angleSuppress {
					f.held = f.held[:0]
					f.angleSuppress = false
					f.state = piSuppressChannel
					return
				}
				f.held = append(f.held, c)
				f.closeTag = closeTag
				f.toolOverflow = false
				f.privStack = []string{strings.ToLower(body)}
				f.privPendingName = ""
				f.privMismatch = false
				f.privPendingOpen = false
				f.resetToolPayloadTracking()
				f.state = piXMLToolBlock
				return
			}
		}
		held := f.held
		f.held = nil
		if f.angleSuppress {
			f.angleSuppress = false
			f.state = piSuppressChannel
			return
		}
		f.observeStagePlainByte('<')
		f.state = piPlain
		f.leadDone = true
		f.emitLeadPrefix(out)
		out.WriteByte('<')
		for _, b := range held[1:] {
			f.consume(b, out)
		}
		f.consume(c, out)

	case piSpecialToolBlock:
		if f.ambigPending {
			f.ambigTail = append(f.ambigTail, c)
			if piBufferEndsWithPrivateMarker(f.ambigTail) {
				f.ambigTailSawPrivate = true
			}
			_ = f.advanceToolJSONState(c)
			if matched, boundary := piSpecialToolCloseKind(f.ambigTail); matched {
				f.toolJSONInString = false
				f.toolJSONEscaped = false
				f.toolInKeyString = false
				f.toolLastStringByte = 0
				f.toolPrevIdent = false
				f.toolAfterColon = false
				f.toolColonAngle = false
				f.toolUnquotedVal = false
				f.toolSawPrivate = f.toolSawPrivate || f.ambigTailSawPrivate
				f.ambigTailSawPrivate = false
				if boundary {
					f.recordClosedToolBlock(nil, true)
					f.held = f.held[:0]
					f.specialRaw = f.specialRaw[:0]
					f.specialToolDepth = 0
					f.specialToolOverflow = false
					f.specialToolRawOverflow = false
					f.resetToolPayloadTracking()
					f.lastWasCR = false
					f.state = piPlain
					return
				}
				if !f.ambigOverflowOrPrivate && !f.toolSawPrivate && len(f.ambigRaw)+len(f.ambigTail) <= piToolBlockLimit {
					f.ambigRaw = append(f.ambigRaw, f.ambigTail...)
				} else {
					f.ambigOverflowOrPrivate = true
					f.ambigRaw = f.ambigRaw[:0]
				}
				f.ambigTail = f.ambigTail[:0]
				if f.toolJSONDepth == 0 {
					f.recordClosedToolBlock(f.ambigRaw, f.ambigOverflowOrPrivate)
					f.held = f.held[:0]
					f.specialRaw = f.specialRaw[:0]
					f.specialToolDepth = 0
					f.specialToolOverflow = false
					f.specialToolRawOverflow = false
					f.resetToolPayloadTracking()
					f.lastWasCR = false
					f.state = piPlain
				}
				return
			}
			if c == '>' {
				f.toolColonAngle = false
			}
			if piBufferEndsWithToolOpen(f.ambigTail) {
				f.commitAmbiguousToolClose(out)
				return
			}
			f.trimAmbigTailWindow()
			return
		}

		f.held = append(f.held, c)
		if !f.specialToolRawOverflow {
			if len(f.specialRaw) < piToolBlockLimit {
				f.specialRaw = append(f.specialRaw, c)
			} else {
				f.specialToolRawOverflow = true
				f.specialRaw = f.specialRaw[:0]
			}
		}
		if piBufferEndsWithPrivateMarker(f.held) {
			f.toolSawPrivate = true
		}
		if f.consumeSpecialInnerPrivateXML(c) {
			f.trimPrivateWindow()
			return
		}
		if f.specialWaitChannel {
			if len(f.channelBuf) == 0 && (len(f.channelRuneBuf) > 0 || c >= 0x80) {
				f.channelRuneBuf = append(f.channelRuneBuf, c)
				if !utf8.FullRune(f.channelRuneBuf) {
					f.trimPrivateWindow()
					return
				}
				r, _ := utf8.DecodeRune(f.channelRuneBuf)
				buf := f.channelRuneBuf
				f.channelRuneBuf = nil
				if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
					f.trimPrivateWindow()
					return
				}
				f.specialWaitChannel = false
				f.privChannelOpen = false
				for _, b := range buf {
					_ = f.advanceToolJSONState(b)
				}
				f.trimPrivateWindow()
				return
			}
			if len(f.channelBuf) == 0 && unicode.IsSpace(rune(c)) {
				f.trimPrivateWindow()
				return
			}
			if piNameByte(c) {
				if len(f.channelBuf) < 128 {
					f.channelBuf = append(f.channelBuf, c)
				}
				f.trimPrivateWindow()
				return
			}
			chName := strings.ToLower(string(f.channelBuf))
			f.channelBuf = f.channelBuf[:0]
			f.specialWaitChannel = false
			f.privChannelOpen = chName != "" && chName != "final"
		}
		if f.privChannelOpen {
			if name, exact, ok := piPrivateOpenSuffix(f.held); ok {
				if piIsPrivateBlockTag(name) {
					f.toolSawPrivate = true
				}
				if exact {
					if piToolTagNames[name] {
						f.sawToolTag = true
					}
					if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
						f.privMismatch = true
					} else {
						f.privStack = append(f.privStack, name)
					}
				} else {
					f.privPendingOpen = true
					f.privPendingName = name
					f.attrQuote = 0
					f.tagLastByte = c
				}
				f.trimPrivateWindow()
				return
			}
			if piHarmonyChannelHeaderSuffix(f.held) {
				f.toolSawPrivate = true
				f.specialWaitChannel = true
				f.channelBuf = f.channelBuf[:0]
				f.channelRuneBuf = nil
				f.trimPrivateWindow()
				return
			}
			if _, boundary := piSpecialToolCloseKind(f.held); boundary {
				f.privChannelOpen = false
			}
			f.trimPrivateWindow()
			return
		}
		inJSONString := f.advanceToolJSONState(c)
		if !inJSONString {
			if name, exact, ok := piPrivateOpenSuffix(f.held); ok && piIsPrivateBlockTag(name) {
				f.toolSawPrivate = true
				if exact {
					f.privStack = append(f.privStack[:0], name)
				} else {
					f.privPendingOpen = true
					f.privPendingName = name
					f.attrQuote = 0
					f.tagLastByte = c
				}
				f.toolColonAngle = false
				f.trimPrivateWindow()
				return
			}
			if piHarmonyChannelHeaderSuffix(f.held) {
				f.toolSawPrivate = true
				f.specialWaitChannel = true
				f.channelBuf = f.channelBuf[:0]
				f.channelRuneBuf = nil
				f.toolColonAngle = false
				f.trimPrivateWindow()
				return
			}
			if piHasHarmonyDirectPrivateSuffix(f.held) {
				f.toolSawPrivate = true
				f.privChannelOpen = true
				f.toolColonAngle = false
				f.trimPrivateWindow()
				return
			}
			if piSpecialToolOpenSuffix(f.held) {
				if f.specialToolDepth >= piPrivateMaxDepth || f.specialToolOverflow {
					f.specialToolOverflow = true
				} else {
					f.specialToolDepth++
				}
				f.toolColonAngle = false
				f.trimPrivateWindow()
				return
			}
			if matched, boundary := piSpecialToolCloseKind(f.held); matched {
				colonAngle := f.toolColonAngle
				f.toolColonAngle = false
				if !f.specialToolOverflow {
					if boundary || f.specialToolDepth <= 1 {
						if !boundary && (f.toolJSONDepth > 0 || f.toolAfterColon || colonAngle || f.toolUnquotedVal) {
							if f.toolAfterColon || colonAngle {
								f.toolUnquotedVal = true
							}
							f.ambigPending = true
							f.ambigOverflowOrPrivate = f.specialToolRawOverflow || f.toolSawPrivate
							if !f.ambigOverflowOrPrivate {
								f.ambigRaw = append(f.ambigRaw[:0], f.specialRaw...)
							} else {
								f.ambigRaw = f.ambigRaw[:0]
							}
							f.ambigTail = f.ambigTail[:0]
							f.ambigTailSawPrivate = false
							f.toolAfterColon = false
							f.toolPrevIdent = false
							f.trimPrivateWindow()
							return
						}
						f.recordClosedToolBlock(f.specialRaw, boundary || f.specialToolRawOverflow || f.toolSawPrivate)
						f.held = f.held[:0]
						f.specialRaw = f.specialRaw[:0]
						f.specialToolDepth = 0
						f.specialToolOverflow = false
						f.specialToolRawOverflow = false
						f.resetToolPayloadTracking()
						f.lastWasCR = false
						f.state = piPlain
						return
					}
					f.specialToolDepth--
				}
			}
			if c == '>' {
				f.toolColonAngle = false
			}
		}
		f.trimPrivateWindow()

	case piXMLToolBlock:
		if f.ambigPending {
			f.ambigTail = append(f.ambigTail, c)
			if piBufferEndsWithPrivateMarker(f.ambigTail) {
				f.ambigTailSawPrivate = true
			}
			_ = f.advanceToolJSONState(c)
			if len(f.closeTag) > 0 && len(f.ambigTail) >= len(f.closeTag) &&
				strings.EqualFold(string(f.ambigTail[len(f.ambigTail)-len(f.closeTag):]), f.closeTag) {
				f.toolJSONInString = false
				f.toolJSONEscaped = false
				f.toolInKeyString = false
				f.toolLastStringByte = 0
				f.toolPrevIdent = false
				f.toolAfterColon = false
				f.toolColonAngle = false
				f.toolUnquotedVal = false
				f.toolSawPrivate = f.toolSawPrivate || f.ambigTailSawPrivate
				f.ambigTailSawPrivate = false
				if !f.ambigOverflowOrPrivate && !f.toolSawPrivate && len(f.ambigRaw)+len(f.ambigTail) <= piToolBlockLimit {
					f.ambigRaw = append(f.ambigRaw, f.ambigTail...)
				} else {
					f.ambigOverflowOrPrivate = true
					f.ambigRaw = f.ambigRaw[:0]
				}
				f.ambigTail = f.ambigTail[:0]
				if f.toolJSONDepth == 0 {
					f.recordClosedToolBlock(f.ambigRaw, f.ambigOverflowOrPrivate)
					f.held = f.held[:0]
					f.closeTag = ""
					f.toolOverflow = false
					f.privPendingName = ""
					f.resetToolPayloadTracking()
					f.lastWasCR = false
					f.state = piPlain
				}
				return
			}
			if c == '>' {
				f.toolColonAngle = false
			}
			if piBufferEndsWithToolOpen(f.ambigTail) {
				f.commitAmbiguousToolClose(out)
				return
			}
			f.trimAmbigTailWindow()
			return
		}

		f.held = append(f.held, c)
		if piBufferEndsWithPrivateMarker(f.held) {
			f.toolSawPrivate = true
		}
		if f.privPendingOpen {
			if f.attrQuote != 0 {
				if c == f.attrQuote {
					f.attrQuote = 0
					f.tagLastByte = c
				}
				f.trimXMLHeld()
				return
			}
			if c == '\'' || c == '"' {
				f.attrQuote = c
				f.tagLastByte = c
				f.trimXMLHeld()
				return
			}
			if c != '>' {
				f.tagLastByte = c
			} else {
				f.privPendingOpen = false
				f.toolColonAngle = false
				if piIsPrivateBlockTag(f.privPendingName) {
					f.toolSawPrivate = true
				}
				if piToolTagNames[f.privPendingName] {
					f.sawToolTag = true
				}
				if f.tagLastByte != '/' {
					if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
						f.privMismatch = true
						f.toolOverflow = true
					} else {
						f.privStack = append(f.privStack, f.privPendingName)
					}
				}
				f.privPendingName = ""
			}
			f.trimXMLHeld()
			return
		}
		inJSONString := false
		if !f.hasInnerXMLPrivateScope() {
			inJSONString = f.advanceToolJSONState(c)
		}
		if inJSONString {
			f.trimXMLHeld()
			return
		}
		if name, ok := piPrivateCloseSuffix(f.held); ok {
			colonAngle := f.toolColonAngle
			f.toolColonAngle = false
			if !f.privMismatch {
				if n := len(f.privStack); n > 0 && f.privStack[n-1] == name {
					f.privStack = f.privStack[:n-1]
					if len(f.privStack) == 0 {
						if f.toolJSONDepth > 0 || f.toolAfterColon || colonAngle || f.toolUnquotedVal {
							if f.toolAfterColon || colonAngle {
								f.toolUnquotedVal = true
							}
							f.ambigPending = true
							f.ambigOverflowOrPrivate = f.toolOverflow || f.toolSawPrivate
							if !f.ambigOverflowOrPrivate {
								f.ambigRaw = append(f.ambigRaw[:0], f.held...)
							} else {
								f.ambigRaw = f.ambigRaw[:0]
							}
							f.ambigTail = f.ambigTail[:0]
							f.ambigTailSawPrivate = false
							f.toolAfterColon = false
							f.toolPrevIdent = false
							f.trimXMLHeld()
							return
						}
						f.recordClosedToolBlock(f.held, f.toolOverflow || f.toolSawPrivate)
						f.held = f.held[:0]
						f.closeTag = ""
						f.toolOverflow = false
						f.privPendingName = ""
						f.resetToolPayloadTracking()
						f.lastWasCR = false
						f.state = piPlain
						return
					}
				} else {
					f.privMismatch = true
					f.toolOverflow = true
				}
			}
			f.trimXMLHeld()
			return
		}
		if name, exact, ok := piPrivateOpenSuffix(f.held); ok {
			f.toolColonAngle = false
			if piIsPrivateBlockTag(name) {
				f.toolSawPrivate = true
			}
			if exact {
				if piToolTagNames[name] {
					f.sawToolTag = true
				}
				if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
					f.privMismatch = true
					f.toolOverflow = true
				} else {
					f.privStack = append(f.privStack, name)
				}
			} else {
				f.privPendingOpen = true
				f.privPendingName = name
				f.attrQuote = 0
				f.tagLastByte = c
			}
			f.trimXMLHeld()
			return
		}
		if c == '>' {
			f.toolColonAngle = false
		}
		if !f.toolOverflow && len(f.held) >= piToolBlockLimit {
			f.toolOverflow = true
		}
		f.trimXMLHeld()

	case piSkipName:
		if !piNameByte(c) {
			f.state = piPlain
			f.consume(c, out)
		}

	case piPrivateBlock:
		f.held = append(f.held, c)
		if f.privPendingOpen {
			if f.attrQuote != 0 {
				if c == f.attrQuote {
					f.attrQuote = 0
					f.tagLastByte = c
				}
				f.trimPrivateWindow()
				return
			}
			if c == '\'' || c == '"' {
				f.attrQuote = c
				f.tagLastByte = c
				f.trimPrivateWindow()
				return
			}
			if c != '>' {
				f.tagLastByte = c
			} else {
				f.privPendingOpen = false
				if piToolTagNames[f.privPendingName] {
					f.sawToolTag = true
				}
				if f.tagLastByte != '/' {
					if len(f.privStack) >= piPrivateMaxDepth {
						f.privMismatch = true
					} else {
						f.privStack = append(f.privStack, f.privPendingName)
					}
				}
				f.privPendingName = ""
			}
			f.trimPrivateWindow()
			return
		}
		if name, ok := piPrivateCloseSuffix(f.held); ok {
			if !f.privMismatch {
				if n := len(f.privStack); n > 0 && f.privStack[n-1] == name {
					f.privStack = f.privStack[:n-1]
					if len(f.privStack) == 0 {
						f.held = f.held[:0]
						f.closeTag = ""
						f.privPendingName = ""
						f.lastWasCR = false
						f.state = piPlain
						return
					}
				} else {
					f.privMismatch = true
				}
			}
			f.trimPrivateWindow()
			return
		}
		if name, exact, ok := piPrivateOpenSuffix(f.held); ok {
			if exact {
				if piToolTagNames[name] {
					f.sawToolTag = true
				}
				if len(f.privStack) >= piPrivateMaxDepth {
					f.privMismatch = true
				} else {
					f.privStack = append(f.privStack, name)
				}
			} else {
				f.privPendingOpen = true
				f.privPendingName = name
				f.attrQuote = 0
				f.tagLastByte = c
			}
			f.trimPrivateWindow()
			return
		}
		f.trimPrivateWindow()

	case piChannelName:
		if len(f.channelBuf) == 0 && (len(f.channelRuneBuf) > 0 || c >= 0x80) {
			f.channelRuneBuf = append(f.channelRuneBuf, c)
			if !utf8.FullRune(f.channelRuneBuf) {
				return
			}
			r, _ := utf8.DecodeRune(f.channelRuneBuf)
			buf := f.channelRuneBuf
			f.channelRuneBuf = nil
			if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
				return
			}
			f.hasChannel = true
			f.channelPrivate = false
			f.lastWasCR = false
			if len(f.privStack) > 0 || f.privMismatch {
				f.held = f.held[:0]
				f.state = piPrivateBlock
				for _, b := range buf {
					f.consume(b, out)
				}
				return
			}
			f.state = piPlain
			for _, b := range buf {
				f.consume(b, out)
			}
			return
		}
		if len(f.channelBuf) == 0 && unicode.IsSpace(rune(c)) {
			return
		}
		if piNameByte(c) {
			if len(f.channelBuf) < 128 {
				f.channelBuf = append(f.channelBuf, c)
			}
			return
		}
		name := strings.ToLower(string(f.channelBuf))
		f.channelBuf = f.channelBuf[:0]
		f.hasChannel = true
		f.channelPrivate = name != "" && name != "final"
		if !f.channelPrivate {
			f.lastWasCR = false
		}
		if !f.channelPrivate && (len(f.privStack) > 0 || f.privMismatch) {
			f.hasChannel = false
			f.held = f.held[:0]
			f.state = piPrivateBlock
			f.consume(c, out)
			return
		}
		if c == '<' {
			f.state = piAngle
			f.angleSuppress = false
			f.held = append(f.held[:0], c)
			return
		}
		if f.channelPrivate {
			f.state = piSuppressChannel
			return
		}
		f.state = piPlain
		f.consume(c, out)

	case piSuppressChannel:
		if c == '<' {
			f.state = piAngle
			f.angleSuppress = true
			f.held = append(f.held[:0], c)
		}

	case piLeadJSON:
		f.consumeLeadJSON(c, out)

	case piTagAttrs:
		if f.tagTool {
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
		}
		if f.attrQuote != 0 {
			if c == f.attrQuote {
				f.attrQuote = 0
				f.tagLastByte = c
			}
			return
		}
		if c == '\'' || c == '"' {
			f.attrQuote = c
			f.tagLastByte = c
			return
		}
		if c == '>' {
			if f.angleSuppress {
				f.angleSuppress = false
				if !f.tagTool && f.tagLastByte != '/' {
					name := strings.TrimSuffix(strings.TrimPrefix(f.closeTag, "</"), ">")
					if name != "" {
						if len(f.privStack) >= piPrivateMaxDepth || f.privMismatch {
							f.privMismatch = true
						} else {
							f.privStack = append(f.privStack, name)
						}
					}
				}
				f.held = f.held[:0]
				f.closeTag = ""
				f.tagTool = false
				f.toolOverflow = false
				f.state = piSuppressChannel
			} else if f.tagLastByte == '/' {
				if f.tagTool {
					f.recordClosedToolBlock(f.held, f.toolOverflow)
				}
				f.held = f.held[:0]
				f.closeTag = ""
				f.tagTool = false
				f.toolOverflow = false
				f.lastWasCR = false
				f.state = piPlain
			} else if f.tagTool {
				f.tagTool = false
				f.privStack = []string{strings.TrimSuffix(strings.TrimPrefix(f.closeTag, "</"), ">")}
				f.privPendingName = ""
				f.privMismatch = false
				f.privPendingOpen = false
				f.resetToolPayloadTracking()
				f.state = piXMLToolBlock
			} else {
				f.held = f.held[:0]
				f.privStack = []string{strings.TrimSuffix(strings.TrimPrefix(f.closeTag, "</"), ">")}
				f.privPendingName = ""
				f.privMismatch = false
				f.privPendingOpen = false
				f.state = piPrivateBlock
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
			f.held = f.held[:0]
			f.state = piPlain
		}
	}
}

var piLeadControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true, "tool_calls": true,
	"tool": true, "tool_name": true, "function_call": true, "function": true,
	"name": true, "arguments": true, "args": true, "type": true,
	"content": true, "input": true, "parameters": true,
}

func piLeadJSONIsControl(raw []byte) bool {
	var envelope map[string]any
	if json.Unmarshal(raw, &envelope) != nil {
		return false
	}
	for _, key := range []string{"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name", "function_call"} {
		if _, ok := envelope[key]; ok {
			return true
		}
	}
	if _, ok := envelope["name"]; ok {
		for _, key := range []string{"arguments", "args", "input", "parameters"} {
			if _, present := envelope[key]; present {
				return true
			}
		}
	}
	if typ, _ := envelope["type"].(string); typ == "tool_call" || typ == "function_call" {
		return true
	}
	return false
}

func (f *piMarkupFilter) completeLeadJSON(out *strings.Builder) {
	held := f.held
	f.held = nil
	f.state = piPlain
	f.depth = 0
	f.bracket = 0
	f.quoted = false
	f.escaped = false
	f.leadKeyString = false
	f.leadPendingKey = false
	control := f.leadJSONControl
	overflow := f.leadOverflow
	f.leadJSONControl = false
	f.leadOverflow = false
	if f.leadEmitControl {
		out.Write(held)
		return
	}
	if control || overflow || piLeadJSONIsControl(held) {
		return
	}
	for _, b := range held {
		f.observeStagePlainByte(b)
	}
	out.Write(held)
}

func (f *piMarkupFilter) consumeLeadJSON(c byte, out *strings.Builder) {
	if !f.leadOverflow {
		f.held = append(f.held, c)
		if len(f.held) > piLeadJSONLimit {
			f.leadOverflow = true
			f.held = nil
			f.leadKeyBuf = nil
			f.leadKey = ""
			f.leadPendingKey = false
			f.leadKeyString = false
		}
	}
	if f.quoted {
		if f.leadKeyString {
			f.leadKeyBuf = append(f.leadKeyBuf, c)
		}
		if f.escaped {
			f.escaped = false
			return
		}
		if c == '\\' {
			f.escaped = true
			return
		}
		if c == '"' {
			f.quoted = false
			if f.leadKeyString {
				f.leadKeyString = false
				if len(f.leadKeyBuf) >= 2 {
					decoded, _ := piDecodeJSONStringContent(string(f.leadKeyBuf[1 : len(f.leadKeyBuf)-1]))
					f.leadKey = decoded
				} else {
					f.leadKey = ""
				}
				f.leadPendingKey = true
				f.leadKeyBuf = f.leadKeyBuf[:0]
			}
		}
		return
	}
	switch c {
	case '"':
		f.quoted = true
		f.escaped = false
		f.leadKeyString = !f.leadOverflow && f.depth == 1 && f.bracket == 0 && f.leadExpectKey
		if f.leadKeyString {
			f.leadKeyBuf = append(f.leadKeyBuf[:0], c)
		}
	case '{':
		f.depth++
	case '}':
		f.depth--
		if f.depth == 0 {
			f.completeLeadJSON(out)
		}
	case '[':
		f.bracket++
	case ']':
		if f.bracket > 0 {
			f.bracket--
		}
	case ',':
		if f.depth == 1 && f.bracket == 0 {
			f.leadExpectKey = true
			f.leadPendingKey = false
		}
	case ':':
		if f.depth == 1 && f.bracket == 0 {
			f.leadExpectKey = false
			if f.leadPendingKey {
				f.leadPendingKey = false
				if piLeadControlKeys[f.leadKey] {
					f.leadJSONControl = true
				}
			}
		}
	}
}

var piToolTagNames = map[string]bool{
	"tool_call": true, "tool_response": true, "function_call": true, "invoke": true,
}

var piUnifiedTagNames = []string{
	"think", "thinking", "scratchpad", "thought", "reasoning", "analysis",
	"tool_call", "tool_response", "function_call", "invoke",
}

func piUnifiedCloseTag(name string) string {
	if piIsPrivateBlockTag(name) {
		return "</" + name + ">"
	}
	return piToolBlockCloseTag(name)
}

func piPrivateCloseSuffix(held []byte) (string, bool) {
	for _, name := range piUnifiedTagNames {
		tag := piUnifiedCloseTag(name)
		if tag != "" && len(held) >= len(tag) && strings.EqualFold(string(held[len(held)-len(tag):]), tag) {
			return name, true
		}
	}
	return "", false
}

func piPrivateOpenSuffix(held []byte) (string, bool, bool) {
	for _, name := range piUnifiedTagNames {
		exact := "<" + name + ">"
		if len(held) >= len(exact) && strings.EqualFold(string(held[len(held)-len(exact):]), exact) {
			return name, true, true
		}
		if len(held) >= len(name)+2 {
			suffix := string(held[len(held)-(len(name)+2):])
			last := suffix[len(suffix)-1]
			if strings.EqualFold(suffix[:len(suffix)-1], "<"+name) &&
				(last == ' ' || last == '\t' || last == '\n' || last == '\r' || last == '/') {
				return name, false, true
			}
		}
	}
	return "", false, false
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
