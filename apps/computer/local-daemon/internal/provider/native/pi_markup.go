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
// unclosed fall back to literal text so memory stays bounded and chunk
// invariance holds across all split boundaries.
const piToolBlockLimit = 16 * 1024

const piAltQuote = `<|"|>`
const piFenceHeaderLimit = 256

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
	piToolPayloadUnknown uint8 = iota
	piToolPayloadJSON
	piToolPayloadOther
)

const (
	piToolInnerNone uint8 = iota
	piToolInnerTicks
	piToolInnerBeforeInfo
	piToolInnerJSONWord
	piToolInnerAfterInfo
)

const (
	piMDContainerQuote uint8 = 1
	piMDContainerList  uint8 = 2
)

const (
	piMDLeafNone uint8 = iota
	piMDLeafParagraph
	piMDLeafIndented
)

const (
	piMDPhaseMatch uint8 = iota
	piMDPhaseAfterQuote
	piMDPhaseOpen
	piMDPhasePendingBullet
	piMDPhasePendingOrdered
	piMDPhaseAfterListMarker
	piMDPhaseThematicOrSetext
	piMDPhaseATX
	piMDPhaseOpaqueClose
	piMDPhaseContent
)

type piMDContainer struct {
	kind       uint8
	contentCol int
}

// piMDLineState tracks CommonMark container context (blockquotes, lazy
// blockquote continuations, list items, indented code lines, and opaque code
// fences) across streamed public bytes without ever disabling private
// reasoning/channel or leading control-JSON filtering.
type piMDLineState struct {
	containers             []piMDContainer
	leaf                   uint8
	inOpaqueFence          bool
	opaqueFenceChar        byte
	opaqueFenceLen         int
	phase                  uint8
	col                    int
	baseCol                int
	matchIdx               int
	lineStartDepth         int
	committedDepth         int
	unmatchedLazyCandidate bool
	afterQuoteMatching     bool
	lineIndentedCode       bool
	lineLazyQuote          bool
	lineSawContent         bool
	bulletChar             byte
	afterMarkerCol         int
	orderedDigits          int
	orderedIsOne           bool
	orderedDelimSeen       bool
	hrChar                 byte
	hrCount                int
	hrSetextOnly           bool
	hrTrailingWS           bool
	atxCount               int
	fenceCloseSpaces       int
	fenceCloseCount        int
	fenceCloseTrail        bool
	fenceCloseBad          bool
}

func (m *piMDLineState) hasBlockquote() bool {
	for _, c := range m.containers {
		if c.kind == piMDContainerQuote {
			return true
		}
	}
	return false
}

func (m *piMDLineState) resetOpaqueCloseLine() {
	m.fenceCloseSpaces = 0
	m.fenceCloseCount = 0
	m.fenceCloseTrail = false
	m.fenceCloseBad = false
}

func (m *piMDLineState) beginLine() {
	m.col = 0
	m.baseCol = 0
	m.matchIdx = 0
	m.lineStartDepth = len(m.containers)
	m.committedDepth = len(m.containers)
	m.unmatchedLazyCandidate = false
	m.afterQuoteMatching = false
	m.lineIndentedCode = false
	m.lineLazyQuote = false
	m.lineSawContent = false
	m.bulletChar = 0
	m.afterMarkerCol = 0
	m.orderedDigits = 0
	m.orderedIsOne = false
	m.orderedDelimSeen = false
	m.hrChar = 0
	m.hrCount = 0
	m.hrSetextOnly = false
	m.hrTrailingWS = false
	m.atxCount = 0
	m.resetOpaqueCloseLine()
	if len(m.containers) > 0 {
		m.phase = piMDPhaseMatch
	} else if m.inOpaqueFence {
		m.phase = piMDPhaseOpaqueClose
	} else {
		m.phase = piMDPhaseOpen
	}
}

func (m *piMDLineState) resolvePendingAsParagraph() {
	if m.unmatchedLazyCandidate {
		m.unmatchedLazyCandidate = false
		m.lineLazyQuote = true
		m.leaf = piMDLeafParagraph
	} else {
		m.leaf = piMDLeafParagraph
	}
	m.lineSawContent = true
	m.phase = piMDPhaseContent
}

func (m *piMDLineState) dropUnmatchedContainers() {
	if m.unmatchedLazyCandidate {
		m.unmatchedLazyCandidate = false
		m.containers = m.containers[:m.committedDepth]
		m.lineStartDepth = len(m.containers)
		m.leaf = piMDLeafNone
	}
}

func (m *piMDLineState) confirmNonFenceContent() {
	if m.inOpaqueFence {
		m.fenceCloseBad = true
		return
	}
	m.resolvePendingAsParagraph()
}

func (m *piMDLineState) confirmFenceOpen(ch byte, length int) (topLevel bool) {
	m.dropUnmatchedContainers()
	m.leaf = piMDLeafNone
	topLevel = !m.inOpaqueFence && len(m.containers) == 0 && !m.lineIndentedCode && !m.lineLazyQuote
	if !topLevel {
		m.inOpaqueFence = true
		m.opaqueFenceChar = ch
		m.opaqueFenceLen = length
	}
	return topLevel
}

func (m *piMDLineState) onPrivateSpanClosed(crossedNewline bool) {
	if crossedNewline {
		m.lineIndentedCode = false
	}
}

func (m *piMDLineState) canStartFenceCandidate(c byte) bool {
	if m.inOpaqueFence || (c != '`' && c != '~') {
		return false
	}
	switch m.phase {
	case piMDPhaseMatch, piMDPhaseOpen, piMDPhaseAfterListMarker, piMDPhaseAfterQuote:
		return true
	default:
		return false
	}
}

// prepareBeforeFenceCandidate advances container-matching state right before a
// potential ` or ~ fence byte without committing the byte as ordinary paragraph
// content yet; returns true when col - baseCol <= 3 so a fence can open here.
func (m *piMDLineState) prepareBeforeFenceCandidate(c byte) bool {
	if m.inOpaqueFence {
		return false
	}
	switch m.phase {
	case piMDPhaseAfterQuote:
		m.baseCol = m.col
		if m.afterQuoteMatching {
			m.afterQuoteMatching = false
			m.matchIdx++
			if m.matchIdx < len(m.containers) {
				m.phase = piMDPhaseMatch
				return m.prepareBeforeFenceCandidate(c)
			}
			m.committedDepth = len(m.containers)
		}
		m.phase = piMDPhaseOpen
		return m.col-m.baseCol <= 3
	case piMDPhaseAfterListMarker:
		m.dropUnmatchedContainers()
		m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.col})
		m.baseCol = m.col
		m.leaf = piMDLeafNone
		m.phase = piMDPhaseOpen
		return true
	case piMDPhaseMatch:
		if m.leaf == piMDLeafParagraph && m.hasBlockquote() {
			m.committedDepth = m.matchIdx
			m.unmatchedLazyCandidate = true
			m.phase = piMDPhaseOpen
			return m.col-m.baseCol <= 3
		}
		m.containers = m.containers[:m.matchIdx]
		m.lineStartDepth = len(m.containers)
		m.committedDepth = len(m.containers)
		m.leaf = piMDLeafNone
		m.phase = piMDPhaseOpen
		return m.col-m.baseCol <= 3
	case piMDPhaseOpen:
		return !m.lineIndentedCode && m.col-m.baseCol <= 3
	default:
		return false
	}
}

func (m *piMDLineState) observeByte(c byte) {
	if c == '\r' {
		return
	}
	if c == '\n' {
		switch m.phase {
		case piMDPhaseOpaqueClose:
			if !m.fenceCloseBad && m.fenceCloseCount >= m.opaqueFenceLen {
				m.inOpaqueFence = false
			}
		case piMDPhaseMatch:
			// Blank line: open list items survive a blank line; unmatched
			// blockquotes close.
			keep := m.matchIdx
			for keep < len(m.containers) && m.containers[keep].kind == piMDContainerList {
				keep++
			}
			m.containers = m.containers[:keep]
			if keep < m.lineStartDepth && m.inOpaqueFence {
				m.inOpaqueFence = false
			}
			if !m.inOpaqueFence {
				m.leaf = piMDLeafNone
			}
		case piMDPhaseAfterQuote:
			m.baseCol = m.col
			if m.afterQuoteMatching {
				m.afterQuoteMatching = false
				m.matchIdx++
				keep := m.matchIdx
				for keep < len(m.containers) && m.containers[keep].kind == piMDContainerList {
					keep++
				}
				m.containers = m.containers[:keep]
				if keep < m.lineStartDepth && m.inOpaqueFence {
					m.inOpaqueFence = false
				}
			}
			if !m.inOpaqueFence {
				m.leaf = piMDLeafNone
			}
		case piMDPhaseOpen:
			if m.unmatchedLazyCandidate {
				m.dropUnmatchedContainers()
			} else if !m.inOpaqueFence && !m.lineSawContent {
				m.leaf = piMDLeafNone
			}
		case piMDPhasePendingBullet:
			if m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
				m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.afterMarkerCol + 1})
				m.leaf = piMDLeafNone
			} else if m.unmatchedLazyCandidate {
				m.lineLazyQuote = true
			}
		case piMDPhasePendingOrdered:
			if m.orderedDelimSeen && m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
				m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.afterMarkerCol + 1})
				m.leaf = piMDLeafNone
			} else {
				m.resolvePendingAsParagraph()
			}
		case piMDPhaseAfterListMarker:
			if m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
				m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.afterMarkerCol + 1})
				m.leaf = piMDLeafNone
			} else {
				m.resolvePendingAsParagraph()
			}
		case piMDPhaseThematicOrSetext:
			isHR := !m.hrSetextOnly && m.hrCount >= 3
			isSetext := (m.hrSetextOnly || m.hrChar == '-') && m.hrCount >= 1 && m.leaf == piMDLeafParagraph && !m.unmatchedLazyCandidate
			if isHR {
				m.dropUnmatchedContainers()
				m.containers = m.containers[:m.lineStartDepth]
				m.leaf = piMDLeafNone
			} else if isSetext {
				m.containers = m.containers[:m.lineStartDepth]
				m.leaf = piMDLeafNone
			} else if m.hrCount == 1 && (m.hrChar == '-' || m.hrChar == '*') && m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
				m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.afterMarkerCol + 1})
				m.leaf = piMDLeafNone
			} else {
				m.resolvePendingAsParagraph()
			}
		case piMDPhaseATX:
			m.dropUnmatchedContainers()
			m.leaf = piMDLeafNone
		}
		m.beginLine()
		return
	}

	switch m.phase {
	case piMDPhaseMatch:
		if m.matchIdx >= len(m.containers) {
			if m.inOpaqueFence {
				m.phase = piMDPhaseOpaqueClose
			} else {
				m.phase = piMDPhaseOpen
			}
			m.observeByte(c)
			return
		}
		target := m.containers[m.matchIdx]
		if target.kind == piMDContainerQuote {
			if c == ' ' || c == '\t' {
				next := piNextCol(m.col, c)
				if next-m.baseCol <= 3 {
					m.col = next
					return
				}
			} else if c == '>' && m.col-m.baseCol <= 3 {
				m.col++
				m.baseCol = m.col
				m.afterQuoteMatching = true
				m.phase = piMDPhaseAfterQuote
				return
			}
		} else {
			if c == ' ' || c == '\t' {
				m.col = piNextCol(m.col, c)
				if m.col >= target.contentCol {
					m.baseCol = target.contentCol
					m.matchIdx++
					if m.matchIdx >= len(m.containers) {
						m.committedDepth = len(m.containers)
						if m.inOpaqueFence {
							m.phase = piMDPhaseOpaqueClose
						} else {
							m.phase = piMDPhaseOpen
						}
					}
				}
				return
			}
		}
		// Container at matchIdx did not match.
		if m.inOpaqueFence {
			m.inOpaqueFence = false
			m.containers = m.containers[:m.matchIdx]
			m.lineStartDepth = len(m.containers)
			m.committedDepth = len(m.containers)
			m.leaf = piMDLeafNone
			m.phase = piMDPhaseOpen
			m.observeByte(c)
			return
		}
		if m.leaf == piMDLeafParagraph && m.hasBlockquote() {
			m.committedDepth = m.matchIdx
			m.unmatchedLazyCandidate = true
			m.phase = piMDPhaseOpen
			m.observeByte(c)
			return
		}
		m.containers = m.containers[:m.matchIdx]
		m.lineStartDepth = len(m.containers)
		m.committedDepth = len(m.containers)
		m.leaf = piMDLeafNone
		m.phase = piMDPhaseOpen
		m.observeByte(c)

	case piMDPhaseAfterQuote:
		if c == ' ' {
			m.col++
			m.baseCol = m.col
			if m.afterQuoteMatching {
				m.afterQuoteMatching = false
				m.matchIdx++
				if m.matchIdx < len(m.containers) {
					m.phase = piMDPhaseMatch
				} else if m.inOpaqueFence {
					m.phase = piMDPhaseOpaqueClose
				} else {
					m.phase = piMDPhaseOpen
				}
			} else {
				m.phase = piMDPhaseOpen
			}
			return
		}
		if c == '\t' {
			m.baseCol = m.col + 1
			m.col = piNextCol(m.col, '\t')
			if m.afterQuoteMatching {
				m.afterQuoteMatching = false
				m.matchIdx++
				if m.matchIdx < len(m.containers) {
					m.phase = piMDPhaseMatch
				} else if m.inOpaqueFence {
					m.phase = piMDPhaseOpaqueClose
				} else {
					m.phase = piMDPhaseOpen
				}
			} else {
				m.phase = piMDPhaseOpen
			}
			return
		}
		m.baseCol = m.col
		if m.afterQuoteMatching {
			m.afterQuoteMatching = false
			m.matchIdx++
			if m.matchIdx < len(m.containers) {
				m.phase = piMDPhaseMatch
			} else if m.inOpaqueFence {
				m.phase = piMDPhaseOpaqueClose
			} else {
				m.phase = piMDPhaseOpen
			}
		} else {
			m.phase = piMDPhaseOpen
		}
		m.observeByte(c)

	case piMDPhaseOpaqueClose:
		if m.fenceCloseBad {
			return
		}
		if m.fenceCloseCount == 0 {
			if c == ' ' || c == '\t' {
				next := piNextCol(m.col, c)
				if next-m.baseCol <= 3 {
					m.col = next
					return
				}
				m.fenceCloseBad = true
				return
			}
			if m.col-m.baseCol <= 3 && c == m.opaqueFenceChar {
				m.fenceCloseCount = 1
				return
			}
			m.fenceCloseBad = true
			return
		}
		if !m.fenceCloseTrail && c == m.opaqueFenceChar {
			m.fenceCloseCount++
			return
		}
		if c == ' ' || c == '\t' {
			m.fenceCloseTrail = true
			return
		}
		m.fenceCloseBad = true

	case piMDPhaseOpen:
		if c == ' ' || c == '\t' {
			m.col = piNextCol(m.col, c)
			if m.col-m.baseCol >= 4 {
				if m.unmatchedLazyCandidate {
					m.resolvePendingAsParagraph()
					return
				}
				m.lineIndentedCode = true
				if m.leaf != piMDLeafParagraph {
					m.leaf = piMDLeafIndented
				}
				m.phase = piMDPhaseContent
			}
			return
		}
		if m.col-m.baseCol >= 4 {
			if m.unmatchedLazyCandidate {
				m.resolvePendingAsParagraph()
				return
			}
			m.lineIndentedCode = true
			if m.leaf != piMDLeafParagraph {
				m.leaf = piMDLeafIndented
			}
			m.phase = piMDPhaseContent
			return
		}
		if c == '>' {
			m.dropUnmatchedContainers()
			m.containers = append(m.containers, piMDContainer{kind: piMDContainerQuote})
			m.leaf = piMDLeafNone
			m.col++
			m.baseCol = m.col
			m.afterQuoteMatching = false
			m.phase = piMDPhaseAfterQuote
			return
		}
		if c == '-' || c == '*' || c == '+' {
			m.bulletChar = c
			m.col++
			m.afterMarkerCol = m.col
			m.phase = piMDPhasePendingBullet
			return
		}
		if c == '_' {
			m.hrChar = '_'
			m.hrCount = 1
			m.hrSetextOnly = false
			m.hrTrailingWS = false
			m.col++
			m.phase = piMDPhaseThematicOrSetext
			return
		}
		if c == '=' && m.leaf == piMDLeafParagraph && !m.unmatchedLazyCandidate {
			m.hrChar = '='
			m.hrCount = 1
			m.hrSetextOnly = true
			m.hrTrailingWS = false
			m.col++
			m.phase = piMDPhaseThematicOrSetext
			return
		}
		if c == '#' {
			m.atxCount = 1
			m.col++
			m.phase = piMDPhaseATX
			return
		}
		if c >= '0' && c <= '9' {
			m.orderedDigits = 1
			m.orderedIsOne = (c == '1')
			m.orderedDelimSeen = false
			m.col++
			m.phase = piMDPhasePendingOrdered
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhasePendingBullet:
		if c == ' ' || c == '\t' {
			m.col = piNextCol(m.col, c)
			if m.bulletChar == '-' || m.bulletChar == '*' {
				m.hrChar = m.bulletChar
				m.hrCount = 1
				m.hrSetextOnly = false
			} else {
				m.hrChar = 0
				m.hrCount = 0
			}
			m.phase = piMDPhaseAfterListMarker
			return
		}
		if (m.bulletChar == '-' || m.bulletChar == '*') && c == m.bulletChar {
			m.hrChar = m.bulletChar
			m.hrCount = 2
			m.hrSetextOnly = false
			m.hrTrailingWS = false
			m.col++
			m.phase = piMDPhaseThematicOrSetext
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhasePendingOrdered:
		if !m.orderedDelimSeen {
			if c >= '0' && c <= '9' && m.orderedDigits < 9 {
				m.orderedDigits++
				m.orderedIsOne = false
				m.col++
				return
			}
			if c == '.' || c == ')' {
				if (m.leaf == piMDLeafParagraph || m.unmatchedLazyCandidate) && !m.orderedIsOne {
					m.resolvePendingAsParagraph()
					return
				}
				m.orderedDelimSeen = true
				m.col++
				m.afterMarkerCol = m.col
				return
			}
			m.resolvePendingAsParagraph()
			return
		}
		if c == ' ' || c == '\t' {
			m.col = piNextCol(m.col, c)
			m.hrChar = 0
			m.hrCount = 0
			m.phase = piMDPhaseAfterListMarker
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhaseAfterListMarker:
		if c == ' ' || c == '\t' {
			m.col = piNextCol(m.col, c)
			if m.col-m.afterMarkerCol > 4 {
				m.dropUnmatchedContainers()
				m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.afterMarkerCol + 1})
				m.baseCol = m.afterMarkerCol + 1
				m.lineIndentedCode = true
				m.leaf = piMDLeafIndented
				m.phase = piMDPhaseContent
			}
			return
		}
		m.dropUnmatchedContainers()
		m.containers = append(m.containers, piMDContainer{kind: piMDContainerList, contentCol: m.col})
		m.baseCol = m.col
		m.leaf = piMDLeafNone
		if m.hrChar != 0 && c == m.hrChar && m.col-m.afterMarkerCol >= 1 {
			m.hrCount++
			m.col++
			m.afterMarkerCol = m.col
			m.bulletChar = c
			m.phase = piMDPhasePendingBullet
			return
		}
		m.hrChar = 0
		m.hrCount = 0
		m.phase = piMDPhaseOpen
		m.observeByte(c)

	case piMDPhaseThematicOrSetext:
		if c == m.hrChar && (!m.hrSetextOnly || !m.hrTrailingWS) {
			m.hrCount++
			m.col++
			return
		}
		if c == ' ' || c == '\t' {
			m.hrTrailingWS = true
			m.col = piNextCol(m.col, c)
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhaseATX:
		if c == '#' && m.atxCount < 6 {
			m.atxCount++
			m.col++
			return
		}
		if c == ' ' || c == '\t' {
			m.dropUnmatchedContainers()
			m.leaf = piMDLeafNone
			m.lineSawContent = true
			m.phase = piMDPhaseContent
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhaseContent:
		m.lineSawContent = true
	}
}

// piPrivateBlockTags are reasoning/scratchpad tags whose contents must never
// stream out as visible text; suppression runs until the matching close tag.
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

// piControlEnvelopeFirstKeys are JSON object keys that structurally begin an
// internal action/tool envelope. A truncated prefix that is still a prefix of
// one of these keys (e.g. {"act) fails closed as well.
var piControlEnvelopeFirstKeys = []string{
	"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name",
	"function_call", "function", "name", "arguments", "args", "type",
	"content", "input", "parameters",
}

// piStrictControlKeys are decoded JSON keys that always signal an internal
// control/tool envelope when they appear as an object key.
var piStrictControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true,
	"tool_calls": true, "tool_name": true, "function_call": true,
}

// piPrivateDirectTokens are harmony-style special tokens that open a private
// channel payload directly, without a preceding <|channel|> header.
var piPrivateDirectTokens = map[string]bool{
	"analysis": true, "commentary": true, "thought": true, "thinking": true,
	"reasoning": true, "scratchpad": true, "internal": true,
	"tool_call": true, "function_call": true,
}

func piIsJSONSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

// piDecodeJSONStringContent decodes JSON string escapes (\uXXXX including
// surrogate pairs, \", \\, \/, \b, \f, \n, \r, \t) in raw string content
// (the bytes between the quotes). dangling reports an incomplete escape at
// EOF, whose decoded prefix could still complete a control key.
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

// piHasControlEnvelope reports whether raw contains a JSON object envelope
// beginning with a control/tool key, complete or truncated mid-JSON. Keys
// are compared after JSON escape decoding, so {"\u0061ction":...} counts as
// "action"; an unterminated first key whose decoded prefix (or dangling
// escape) could still complete a control key fails closed as well.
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
		// Locate the previous non-whitespace byte to tell first object keys
		// (immediately after '{') from ordinary string values.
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

// piMarkupFilter removes model control fragments from assistant text. It is
// byte-oriented; push holds back possible fragment prefixes until more bytes
// arrive, and flush releases anything still incomplete as literal text.
// Only ambiguous bytes are retained. A balanced object or bounded XML tool
// block can be discarded immediately, while an unterminated fragment is
// returned verbatim at EOF.
type piMarkupFilter struct {
	state                      piMarkupState
	held                       []byte
	prefix                     string
	closeTag                   string
	depth                      int
	quoted, escaped, alternate bool
	altMatch                   int

	// Private reasoning blocks keep only a close-tag suffix tail so memory
	// stays bounded while content is suppressed across chunk boundaries.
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

	// Sticky lead-JSON control/overflow flags, emitted-control scan variant,
	// tool-block overflow suppression, nested private tag depth, and held
	// leading invisible (whitespace/Cf) runes.
	leadJSONControl bool
	leadOverflow    bool
	leadEmitControl bool
	// leadPassthrough disables lead-JSON holding for one-shot (background
	// model-call) turns, whose machine-consumed structured output may
	// legitimately carry envelope-like keys (e.g. tool_calls) and must
	// stream progressively. Interactive turns always hold (zero value).
	leadPassthrough     bool
	toolOverflow        bool
	privStack           []string
	privPendingName     string
	privMismatch        bool
	privPendingOpen     bool
	privSawNewline      bool
	channelRuneBuf      []byte
	sawToolTag          bool
	attrQuote           byte
	leadRuneBuf         []byte
	leadInvisiblePrefix []byte

	// CommonMark container/fence protection for tool examples, fenced
	// ```tool_call suppression, and Unicode-whitespace-aware JSON string
	// tracking inside XML/special tool_call blocks.
	md                  piMDLineState
	mdInitialized       bool
	suppressFenceDetect bool
	lineLeadStart       int
	lineLeadSpaces      []byte
	fenceChar           byte
	fenceLen            int
	fenceInfoSeen       bool
	fenceInfoStart      int
	fenceCloseSpaces    int
	fenceCloseCount     int
	fenceCloseTrail     bool
	fenceCloseBad       bool
	specialToolDepth    int
	toolPayloadKind     uint8
	toolInnerStage      uint8
	toolInnerTicks      uint8
	toolInnerJSONIdx    uint8
	toolRuneBuf         []byte
	toolJSONInString    bool
	toolJSONEscaped     bool
}

const piLeadJSONLimit = 64 * 1024
const piPrivateMaxDepth = 32
const piPrivateWindowLimit = 64

func piFilterMarkup(text string) string {
	var f piMarkupFilter
	visible := f.push(text)
	return visible + f.flush()
}

func (f *piMarkupFilter) ensureMDInit() {
	if !f.mdInitialized {
		f.mdInitialized = true
		f.md.beginLine()
	}
}

func (f *piMarkupFilter) isToolExampleProtected() bool {
	f.ensureMDInit()
	return f.md.inOpaqueFence ||
		f.md.lineLazyQuote ||
		f.md.lineIndentedCode ||
		len(f.md.containers) > 0
}

func (f *piMarkupFilter) resetLineLeadTracking() {
	f.lineLeadSpaces = f.lineLeadSpaces[:0]
	f.lineLeadStart = len(f.leadInvisiblePrefix)
}

func (f *piMarkupFilter) resetFenceCloseLine() {
	f.fenceCloseSpaces = 0
	f.fenceCloseCount = 0
	f.fenceCloseTrail = false
	f.fenceCloseBad = false
}

func (f *piMarkupFilter) resetToolPayloadTracking() {
	f.toolPayloadKind = piToolPayloadUnknown
	f.toolInnerStage = piToolInnerNone
	f.toolInnerTicks = 0
	f.toolInnerJSONIdx = 0
	f.toolRuneBuf = f.toolRuneBuf[:0]
	f.toolJSONInString = false
	f.toolJSONEscaped = false
}

func (f *piMarkupFilter) emitLineLeadSpaces(out *strings.Builder) {
	if len(f.lineLeadSpaces) > 0 {
		out.Write(f.lineLeadSpaces)
		f.lineLeadSpaces = f.lineLeadSpaces[:0]
	}
}

func (f *piMarkupFilter) consumeFenceCloseByte(c byte) bool {
	if c == '\n' {
		closed := !f.fenceCloseBad && f.fenceCloseCount >= f.fenceLen
		f.resetFenceCloseLine()
		return closed
	}
	if f.fenceCloseBad {
		return false
	}
	if f.fenceCloseCount == 0 {
		if c == ' ' && f.fenceCloseSpaces < 3 {
			f.fenceCloseSpaces++
			return false
		}
		if c == f.fenceChar {
			f.fenceCloseCount = 1
			return false
		}
		f.fenceCloseBad = true
		return false
	}
	if !f.fenceCloseTrail && c == f.fenceChar {
		f.fenceCloseCount++
		return false
	}
	if c == ' ' || c == '\t' || c == '\r' {
		f.fenceCloseTrail = true
		return false
	}
	f.fenceCloseBad = true
	return false
}

func (f *piMarkupFilter) advanceToolUnknownRune(r rune) {
	const jsonWord = "json"
	switch f.toolInnerStage {
	case piToolInnerNone:
		if piIsTrimSpaceRune(r) {
			return
		}
		switch r {
		case '{', '[':
			f.toolPayloadKind = piToolPayloadJSON
		case '"':
			f.toolPayloadKind = piToolPayloadJSON
			f.toolJSONInString = true
			f.toolJSONEscaped = false
		case '`':
			f.toolInnerStage = piToolInnerTicks
			f.toolInnerTicks = 1
		default:
			f.toolPayloadKind = piToolPayloadOther
		}
	case piToolInnerTicks:
		if r == '`' {
			f.toolInnerTicks++
			if f.toolInnerTicks == 3 {
				f.toolInnerStage = piToolInnerBeforeInfo
			}
			return
		}
		f.toolPayloadKind = piToolPayloadOther
		f.toolInnerStage = piToolInnerNone
	case piToolInnerBeforeInfo:
		if r == '\n' {
			f.toolInnerStage = piToolInnerNone
			f.toolInnerTicks = 0
			return
		}
		if piIsTrimSpaceRune(r) {
			return
		}
		if r == 'j' || r == 'J' {
			f.toolInnerStage = piToolInnerJSONWord
			f.toolInnerJSONIdx = 1
			return
		}
		f.toolPayloadKind = piToolPayloadOther
		f.toolInnerStage = piToolInnerNone
	case piToolInnerJSONWord:
		want := rune(jsonWord[f.toolInnerJSONIdx])
		if unicode.ToLower(r) == want {
			f.toolInnerJSONIdx++
			if int(f.toolInnerJSONIdx) == len(jsonWord) {
				f.toolInnerStage = piToolInnerAfterInfo
			}
			return
		}
		f.toolPayloadKind = piToolPayloadOther
		f.toolInnerStage = piToolInnerNone
	case piToolInnerAfterInfo:
		if r == '\n' {
			f.toolInnerStage = piToolInnerNone
			f.toolInnerTicks = 0
			f.toolInnerJSONIdx = 0
			return
		}
		if piIsTrimSpaceRune(r) {
			return
		}
		f.toolPayloadKind = piToolPayloadOther
		f.toolInnerStage = piToolInnerNone
	}
}

func (f *piMarkupFilter) advanceToolJSONState(c byte) bool {
	switch f.toolPayloadKind {
	case piToolPayloadUnknown:
		if len(f.toolRuneBuf) > 0 || c >= 0x80 {
			f.toolRuneBuf = append(f.toolRuneBuf, c)
			if !utf8.FullRune(f.toolRuneBuf) {
				return false
			}
			r, width := utf8.DecodeRune(f.toolRuneBuf)
			if r == utf8.RuneError && width == 1 {
				f.toolRuneBuf = f.toolRuneBuf[:0]
				f.toolPayloadKind = piToolPayloadOther
				return false
			}
			f.toolRuneBuf = f.toolRuneBuf[:0]
			f.advanceToolUnknownRune(r)
			return f.toolPayloadKind == piToolPayloadJSON && f.toolJSONInString
		}
		f.advanceToolUnknownRune(rune(c))
		return f.toolPayloadKind == piToolPayloadJSON && f.toolJSONInString
	case piToolPayloadJSON:
		if f.toolJSONInString {
			if f.toolJSONEscaped {
				f.toolJSONEscaped = false
			} else if c == '\\' {
				f.toolJSONEscaped = true
			} else if c == '"' {
				f.toolJSONInString = false
			}
			return true
		}
		if c == '"' {
			f.toolJSONInString = true
			f.toolJSONEscaped = false
			return true
		}
		return false
	default:
		return false
	}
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

func (f *piMarkupFilter) flush() string {
	// Unclosed private reasoning/channel content, fenced tool_call blocks,
	// special tool_call blocks, JSON-like or empty/unfinished XML tool_call
	// blocks, and unresolved lead JSON are dropped at EOF rather than released
	// as literal text, so truncated private/control/tool payloads never reach
	// visible output through the flush path.
	switch f.state {
	case piPrivateBlock, piSuppressChannel, piChannelName, piTagAttrs, piLeadJSON, piFenceToolCall, piSpecialToolBlock:
		*f = piMarkupFilter{}
		return ""
	case piFenceHeader:
		if f.fenceLen >= 3 && f.fenceInfoSeen {
			info := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(string(f.held[f.fenceInfoStart:]), "\r")))
			if info == "tool_call" && !f.isToolExampleProtected() {
				*f = piMarkupFilter{}
				return ""
			}
		}
		if f.fenceInfoSeen && strings.IndexByte(string(f.held[f.fenceInfoStart:]), '<') >= 0 {
			var out strings.Builder
			held := append([]byte(nil), f.held...)
			infoStart := f.fenceInfoStart
			f.held = f.held[:0]
			f.state = piPlain
			f.md.confirmNonFenceContent()
			f.emitLeadPrefix(&out)
			f.leadDone = true
			out.Write(held[:infoStart])
			f.replayFenceInfoBytes(held[infoStart:], &out)
			out.WriteString(f.flush())
			return out.String()
		}
	case piXMLToolBlock:
		if f.toolOverflow || f.toolPayloadKind != piToolPayloadOther {
			*f = piMarkupFilter{}
			return ""
		}
	}
	literal := string(f.leadInvisiblePrefix) + string(f.lineLeadSpaces) + string(f.leadRuneBuf) + string(f.held)
	*f = piMarkupFilter{}
	return literal
}

// emitLeadPrefix releases held leading invisible bytes (whitespace/Cf)
// immediately before the first visible public byte.
func (f *piMarkupFilter) emitLeadPrefix(out *strings.Builder) {
	if len(f.leadInvisiblePrefix) > 0 {
		out.Write(f.leadInvisiblePrefix)
		f.leadInvisiblePrefix = f.leadInvisiblePrefix[:0]
		f.lineLeadStart = 0
	}
}

// consumeLeadRune buffers a leading multi-byte UTF-8 rune across chunk
// boundaries. Invisible runes (whitespace or unicode.Cf, matching
// piHasVisibleText) join the held prefix; the first visible rune emits the
// prefix and itself and clears lead-pending state.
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
	f.ensureMDInit()
	for _, b := range buf {
		f.md.observeByte(b)
	}
	f.emitLeadPrefix(out)
	out.Write(buf)
	f.leadDone = true
}

// hasUnclosedControl reports whether the filter is currently holding an
// unterminated model control fragment (<tool_call>, <tool_response>,
// ```tool_call, <|tool_call|>, call:name{..., response:name{..., or <|... /
// truncated control tag) at EOF.
func (f *piMarkupFilter) hasUnclosedControl() bool {
	switch f.state {
	case piXMLToolBlock, piSpecialToolBlock, piFenceToolCall, piObject, piPrivateBlock, piSuppressChannel, piLeadJSON, piChannelName, piTagAttrs:
		return true
	case piFenceHeader:
		if f.fenceLen >= 3 && f.fenceInfoSeen {
			rawInfo := string(f.held[f.fenceInfoStart:])
			info := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(rawInfo, "\r")))
			if info == "tool_call" && !f.isToolExampleProtected() {
				return true
			}
			if piHasTrailingPartialControlTag(rawInfo) || piTextHasUnsafeTruncatedControl(rawInfo) {
				return true
			}
		}
		return false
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

// piTextHasUnsafeTruncatedControl reports whether raw assistant text contains
// control/thinking/tool markup or an unclosed tool-call/control fragment that
// must fail closed when a response hits stopReason=length/max_tokens.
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

// piTextHasUnclosedTruncatedControl is the parser-state gate for Pi
// max_tokens preservation: raw is unsafe only when a control/tool envelope
// is present (keys compared after JSON escape decoding) or the streaming
// markup parser ends inside an unclosed private tag/channel, tool block,
// inline call object, leading JSON object, or partial control tag. Closed
// private blocks followed by public prose are safe and preserve cleanly
// (their sanitized public text is what gets delivered).
func piTextHasUnclosedTruncatedControl(raw string) bool {
	if raw == "" {
		return false
	}
	// Envelope scanning runs on sanitized public text only, so JSON inside
	// closed private spans cannot taint the preserved public prose, while
	// public envelopes (retained/emitted by the scan variant) fail closed.
	if piHasControlEnvelope(piSanitizedPublicText(raw)) {
		return true
	}
	var f piMarkupFilter
	_ = f.push(raw)
	// Any XML tool tag ever opened fails closed for max_tokens preservation:
	// raw tool payloads must never be stamped or delivered as prose.
	if f.sawToolTag {
		return true
	}
	return f.hasUnclosedControl()
}

// piSanitizedPublicText returns the public text with private spans removed
// but complete lead JSON retained verbatim (even control envelopes), for
// envelope scanning outside closed private spans.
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
		f.consume(chunk[i], &out)
	}
	return out.String()
}

func (f *piMarkupFilter) replayFenceInfoBytes(infoBytes []byte, out *strings.Builder) {
	prev := f.suppressFenceDetect
	f.suppressFenceDetect = true
	for _, b := range infoBytes {
		f.consume(b, out)
	}
	f.suppressFenceDetect = prev
}

func (f *piMarkupFilter) replayPlainByte(c byte, out *strings.Builder) {
	f.ensureMDInit()
	f.md.observeByte(c)
	out.WriteByte(c)
	if c == '\n' {
		f.resetLineLeadTracking()
	}
}

func (f *piMarkupFilter) consume(c byte, out *strings.Builder) {
	f.ensureMDInit()
	switch f.state {
	case piPlain:
		// leadDone tracks whether any *visible* public byte has been
		// emitted yet. Silently consumed private blocks, channels, tokens,
		// and leading invisible runes (whitespace/unicode.Cf buffered across
		// chunks) do not clear it, so a candidate JSON object is still
		// buffered when "{" is the first visible token after them.
		if !f.leadDone && (len(f.leadRuneBuf) > 0 || c >= 0x80) {
			f.consumeLeadRune(c, out)
			return
		}

		// Hold 0..3 leading spaces on a top-level non-fenced line only so a
		// following top-level ```tool_call fence can drop its own indent;
		// private tags, channels, and lead control JSON remain unaffected.
		canHoldTopFenceIndent := !f.md.inOpaqueFence &&
			len(f.md.containers) == 0 &&
			!f.md.lineIndentedCode &&
			!f.md.lineLazyQuote &&
			f.md.phase == piMDPhaseOpen

		if canHoldTopFenceIndent && c == ' ' && f.md.col < 3 {
			f.md.observeByte(' ')
			if !f.leadDone {
				f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, ' ')
			} else {
				f.lineLeadSpaces = append(f.lineLeadSpaces, ' ')
			}
			return
		}

		if !f.suppressFenceDetect && (c == '`' || c == '~') && f.md.canStartFenceCandidate(c) && f.md.prepareBeforeFenceCandidate(c) {
			f.held = f.held[:0]
			if len(f.md.containers) == 0 && !f.md.lineLazyQuote && !f.md.lineIndentedCode {
				if !f.leadDone {
					if f.lineLeadStart < len(f.leadInvisiblePrefix) {
						f.held = append(f.held, f.leadInvisiblePrefix[f.lineLeadStart:]...)
						f.leadInvisiblePrefix = f.leadInvisiblePrefix[:f.lineLeadStart]
					}
				} else if len(f.lineLeadSpaces) > 0 {
					f.held = append(f.held, f.lineLeadSpaces...)
					f.lineLeadSpaces = f.lineLeadSpaces[:0]
				}
			} else if f.leadDone {
				f.emitLineLeadSpaces(out)
			}
			f.held = append(f.held, c)
			f.fenceChar = c
			f.fenceLen = 1
			f.fenceInfoSeen = false
			f.fenceInfoStart = 0
			f.state = piFenceHeader
			return
		}

		if c == '\n' {
			f.md.observeByte('\n')
			if !f.leadDone {
				f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, '\n')
			} else {
				f.emitLineLeadSpaces(out)
				out.WriteByte('\n')
			}
			f.resetLineLeadTracking()
			return
		}

		if !f.leadDone && unicode.IsSpace(rune(c)) {
			f.md.observeByte(c)
			f.leadInvisiblePrefix = append(f.leadInvisiblePrefix, c)
			return
		}

		if f.leadDone && len(f.lineLeadSpaces) > 0 {
			f.emitLineLeadSpaces(out)
		}

		f.md.observeByte(c)

		switch c {
		case '<':
			f.state = piAngle
			f.held = append(f.held, c)
			return
		case 'c':
			if !f.isToolExampleProtected() {
				f.prefix = "call:"
				f.state = piPrefix
				f.held = append(f.held, c)
				return
			}
		case 'r':
			if !f.isToolExampleProtected() {
				f.prefix = "response:"
				f.state = piPrefix
				f.held = append(f.held, c)
				return
			}
		case '{':
			if !f.leadDone && f.leadPassthrough {
				f.emitLeadPrefix(out)
				f.leadDone = true
				out.WriteByte(c)
				return
			}
			if !f.leadDone {
				// A leading JSON object may be an internal control/tool
				// envelope. Hold it in full until it closes (verified
				// against the sticky control-key flag) or EOF; truncated
				// envelopes never stream out. The held invisible prefix
				// is dropped with the candidate object.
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
			out.WriteByte(c)
			return
		}

		if !f.leadDone {
			f.emitLeadPrefix(out)
			f.leadDone = true
		}
		out.WriteByte(c)

	case piFenceHeader:
		if !f.fenceInfoSeen && c == f.fenceChar {
			f.fenceLen++
			f.held = append(f.held, c)
			if len(f.held) >= piFenceHeaderLimit {
				f.md.confirmNonFenceContent()
				f.emitLeadPrefix(out)
				f.leadDone = true
				out.Write(f.held)
				f.held = f.held[:0]
				f.state = piPlain
			}
			return
		}
		if f.fenceLen < 3 {
			held := f.held
			f.held = nil
			f.md.confirmNonFenceContent()
			f.emitLeadPrefix(out)
			f.leadDone = true
			out.Write(held)
			f.state = piPlain
			f.consume(c, out)
			return
		}
		if !f.fenceInfoSeen {
			f.fenceInfoSeen = true
			f.fenceInfoStart = len(f.held)
		}
		if c == '\n' {
			info := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(string(f.held[f.fenceInfoStart:]), "\r")))
			topLevel := f.md.confirmFenceOpen(f.fenceChar, f.fenceLen)
			f.md.beginLine()
			f.resetLineLeadTracking()
			if info == "tool_call" && topLevel {
				f.held = f.held[:0]
				f.sawToolTag = true
				f.resetFenceCloseLine()
				f.state = piFenceToolCall
				return
			}
			if topLevel {
				f.md.inOpaqueFence = true
				f.md.opaqueFenceChar = f.fenceChar
				f.md.opaqueFenceLen = f.fenceLen
				f.md.beginLine()
			}
			held := append([]byte(nil), f.held...)
			infoStart := f.fenceInfoStart
			f.held = f.held[:0]
			f.state = piPlain
			f.emitLeadPrefix(out)
			f.leadDone = true
			out.Write(held[:infoStart])
			if strings.IndexByte(string(held[infoStart:]), '<') >= 0 {
				f.replayFenceInfoBytes(held[infoStart:], out)
				f.consume('\n', out)
			} else {
				out.Write(held[infoStart:])
				out.WriteByte('\n')
			}
			return
		}
		if f.fenceChar == '`' && c == '`' {
			// CommonMark: backtick fence info strings cannot contain '`'.
			held := append([]byte(nil), f.held...)
			infoStart := f.fenceInfoStart
			f.held = f.held[:0]
			f.state = piPlain
			f.md.confirmNonFenceContent()
			f.emitLeadPrefix(out)
			f.leadDone = true
			out.Write(held[:infoStart])
			if strings.IndexByte(string(held[infoStart:]), '<') >= 0 {
				f.replayFenceInfoBytes(held[infoStart:], out)
				f.consume(c, out)
			} else {
				out.Write(held[infoStart:])
				out.WriteByte(c)
			}
			return
		}
		f.held = append(f.held, c)
		if len(f.held) >= piFenceHeaderLimit {
			held := append([]byte(nil), f.held...)
			infoStart := f.fenceInfoStart
			f.held = f.held[:0]
			f.state = piPlain
			f.md.confirmNonFenceContent()
			f.emitLeadPrefix(out)
			f.leadDone = true
			out.Write(held[:infoStart])
			if strings.IndexByte(string(held[infoStart:]), '<') >= 0 {
				f.replayFenceInfoBytes(held[infoStart:], out)
			} else {
				out.Write(held[infoStart:])
			}
		}

	case piFenceToolCall:
		if f.consumeFenceCloseByte(c) {
			f.state = piPlain
			f.md.beginLine()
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
			f.state = piObject
			f.depth = 1
			return
		}
		// A malformed name can itself end with the start of a new call.
		if c == ':' {
			name := f.held[len(f.prefix):]
			for _, prefix := range []string{"call:", "response:"} {
				n := len(prefix) - 1
				if len(name) >= n && string(name[len(name)-n:]) == prefix[:n] {
					f.leadDone = true
					f.emitLeadPrefix(out)
					out.Write(f.held[:len(f.held)-n])
					f.held = append(f.held[:0], prefix...)
					f.prefix = prefix
					return
				}
			}
		}
		f.leadDone = true
		f.emitLeadPrefix(out)
		out.Write(f.held)
		f.held = f.held[:0]
		f.state = piPlain
		f.consume(c, out)

	case piAngle:
		if len(f.held) < piAngleLimit-1 && (piNameByte(c) || c == '|') {
			f.held = append(f.held, c)
			return
		}
		body := string(f.held[1:])
		isPrivateTag := piIsPrivateBlockTag(body)
		isAllowedToolTag := !isPrivateTag && !f.isToolExampleProtected() && piToolBlockCloseTag(strings.ToLower(body)) != ""
		if c != '>' && (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') &&
			(isPrivateTag || isAllowedToolTag) {
			lower := strings.ToLower(body)
			f.tagTool = !isPrivateTag
			if f.tagTool {
				f.sawToolTag = true
			}
			f.attrQuote = 0
			f.privSawNewline = (c == '\n')
			if f.tagTool {
				f.closeTag = piToolBlockCloseTag(lower)
				f.held = append(f.held, c)
			} else {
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
			if !f.angleSuppress && leadingPipe && lowerCore == "tool_call" && f.isToolExampleProtected() {
				// Protected Markdown example of <|tool_call|>: emit verbatim.
			} else {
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
						f.state = piPlain
						f.hasChannel = false
						f.channelPrivate = false
						f.md.onPrivateSpanClosed(f.privSawNewline)
						f.privSawNewline = false
					default:
						f.state = piSuppressChannel
					}
					return
				}
				f.state = piPlain
				if leadingPipe {
					switch lowerCore {
					case "channel":
						f.privSawNewline = false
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
								f.state = piSuppressChannel
							}
							return
						}
						return
					case "end", "return", "final":
						return
					default:
						if lowerCore == "tool_call" {
							f.sawToolTag = true
							f.specialToolDepth = 1
							f.resetToolPayloadTracking()
							f.state = piSpecialToolBlock
							return
						}
						if piPrivateDirectTokens[lowerCore] {
							f.privSawNewline = false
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
				f.state = piSuppressChannel
				return
			}
			f.closeTag = "</" + strings.ToLower(body) + ">"
			f.privStack = []string{strings.ToLower(body)}
			f.privPendingName = ""
			f.privMismatch = false
			f.privPendingOpen = false
			f.privSawNewline = false
			f.state = piPrivateBlock
			return
		}
		if c == '>' && !f.isToolExampleProtected() {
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
				f.sawToolTag = true
				f.privStack = []string{strings.ToLower(body)}
				f.privPendingName = ""
				f.privMismatch = false
				f.privPendingOpen = false
				f.resetToolPayloadTracking()
				f.state = piXMLToolBlock
				return
			}
		}
		// The bounded angle candidate may contain a trailing call prefix.
		held := f.held
		f.held = nil
		if f.angleSuppress {
			if c == '\n' {
				f.privSawNewline = true
			}
			f.angleSuppress = false
			f.state = piSuppressChannel
			return
		}
		f.state = piPlain
		f.leadDone = true
		f.emitLeadPrefix(out)
		out.WriteByte('<')
		if f.isToolExampleProtected() {
			for _, b := range held[1:] {
				f.replayPlainByte(b, out)
			}
			f.consume(c, out)
			return
		}
		for _, b := range held[1:] {
			f.consume(b, out)
		}
		f.consume(c, out)

	case piSpecialToolBlock:
		f.held = append(f.held, c)
		inJSONString := f.advanceToolJSONState(c)
		if !inJSONString {
			if piSpecialToolOpenSuffix(f.held) {
				if f.specialToolDepth < piPrivateMaxDepth {
					f.specialToolDepth++
				}
				f.trimPrivateWindow()
				return
			}
			if matched, boundary := piSpecialToolCloseKind(f.held); matched {
				if boundary || f.specialToolDepth <= 1 {
					f.held = f.held[:0]
					f.specialToolDepth = 0
					f.resetToolPayloadTracking()
					f.state = piPlain
					return
				}
				f.specialToolDepth--
			}
		}
		f.trimPrivateWindow()

	case piXMLToolBlock:
		f.held = append(f.held, c)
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
		inJSONString := f.advanceToolJSONState(c)
		if inJSONString {
			f.trimXMLHeld()
			return
		}
		if name, ok := piPrivateCloseSuffix(f.held); ok {
			if !f.privMismatch {
				if n := len(f.privStack); n > 0 && f.privStack[n-1] == name {
					f.privStack = f.privStack[:n-1]
					if len(f.privStack) == 0 {
						f.held = f.held[:0]
						f.closeTag = ""
						f.toolOverflow = false
						f.privPendingName = ""
						f.resetToolPayloadTracking()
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
		if c == '\n' {
			f.privSawNewline = true
		}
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
						f.md.onPrivateSpanClosed(f.privSawNewline)
						f.privSawNewline = false
						f.state = piPlain
						return
					}
				} else {
					// Mismatched close: sticky fail-closed suppression
					// through EOF (never resume public output).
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
		if c == '\n' {
			f.privSawNewline = true
		}
		if len(f.channelBuf) == 0 && (len(f.channelRuneBuf) > 0 || c >= 0x80) {
			// Buffer complete UTF-8 runes across chunks and skip ALL
			// whitespace/Cf runes (U+0085, U+200B, U+00A0, U+3000, ...)
			// before the channel name, reusing the chunk-safe decoder.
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
			// First visible rune: finalize an empty channel name and
			// replay the rune bytes as public plain text.
			f.hasChannel = true
			f.channelPrivate = false
			f.md.onPrivateSpanClosed(f.privSawNewline)
			f.privSawNewline = false
			f.state = piPlain
			for _, b := range buf {
				f.consume(b, out)
			}
			return
		}
		if len(f.channelBuf) == 0 && unicode.IsSpace(rune(c)) {
			// Skip whitespace between <|channel|> and the channel name so
			// "<|channel|> analysis<|message|>" is the private channel.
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
			f.md.onPrivateSpanClosed(f.privSawNewline)
			f.privSawNewline = false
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
		if c == '\n' {
			f.privSawNewline = true
		}
		if c == '<' {
			f.state = piAngle
			f.angleSuppress = true
			f.held = append(f.held[:0], c)
		}

	case piLeadJSON:
		f.consumeLeadJSON(c, out)

	case piTagAttrs:
		if c == '\n' {
			f.privSawNewline = true
		}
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
		// Track single/double quotes across chunks: '>' and '/>' are only
		// recognized outside quotes; an unclosed quote stays in piTagAttrs.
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
				f.held = f.held[:0]
				f.tagTool = false
				f.toolOverflow = false
				f.state = piSuppressChannel
			} else if f.tagLastByte == '/' {
				f.held = f.held[:0]
				f.closeTag = ""
				f.tagTool = false
				f.toolOverflow = false
				f.md.onPrivateSpanClosed(f.privSawNewline)
				f.privSawNewline = false
				f.state = piPlain
			} else if f.tagTool {
				f.tagTool = false
				f.sawToolTag = true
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
	out.Write(held)
}

// consumeLeadJSON holds a leading candidate JSON object in full until its
// closing brace returns depth to zero or EOF. A sticky flag records any
// decoded top-level control key at any position; objects exceeding the
// safe cap switch to bounded suppression (bytes dropped, fail closed)
// instead of ever flushing unresolved JSON.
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

// piToolTagNames are XML tool tags sharing the unified suppression stack
// with private reasoning tags (one case-insensitive depth-32 stack).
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
