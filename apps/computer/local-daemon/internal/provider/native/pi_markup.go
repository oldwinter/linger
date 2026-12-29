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
	kind           uint8
	contentCol     int
	quoteCountUpTo int
}

func piMarkupNextCol(col int, b byte) int {
	if b == '\t' {
		return col + (4 - (col % 4))
	}
	return col + 1
}

// piMDLineState tracks Markdown documentation context (blockquotes, lazy
// continuations, list items, ATX/setext headings, indented code lines, opaque
// code fences, and inline code spans) across streamed public bytes in strictly
// O(1) amortized time per byte without disabling private or control filtering.
type piMDLineState struct {
	containers             []piMDContainer
	leaf                   uint8
	inOpaqueFence          bool
	opaqueFenceChar        byte
	opaqueFenceLen         int
	pendingFenceChar       byte
	pendingFenceLen        int
	inlineCodeTicks        int
	pendingInlineTicks     int
	inlineEscaped          bool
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
	lineATXHeading         bool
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
	hrHadInternalSpace     bool
	atxCount               int
	fenceCloseSpaces       int
	fenceCloseCount        int
	fenceCloseTrail        bool
	fenceCloseBad          bool
}

func (m *piMDLineState) pushContainer(kind uint8, contentCol int) {
	quotes := 0
	if len(m.containers) > 0 {
		quotes = m.containers[len(m.containers)-1].quoteCountUpTo
	}
	if kind == piMDContainerQuote {
		quotes++
	}
	m.containers = append(m.containers, piMDContainer{
		kind:           kind,
		contentCol:     contentCol,
		quoteCountUpTo: quotes,
	})
}

func (m *piMDLineState) truncateAtFirstUnmatchedQuote(fromIdx int) int {
	n := len(m.containers)
	if fromIdx >= n {
		return n
	}
	totalQuotes := m.containers[n-1].quoteCountUpTo
	beforeQuotes := 0
	if fromIdx > 0 {
		beforeQuotes = m.containers[fromIdx-1].quoteCountUpTo
	}
	if totalQuotes == beforeQuotes {
		return n
	}
	keep := fromIdx
	for keep < n && m.containers[keep].kind == piMDContainerList {
		keep++
	}
	m.containers = m.containers[:keep]
	return keep
}

func (m *piMDLineState) finalizePendingInlineTicks() {
	if m.pendingInlineTicks == 0 {
		return
	}
	run := m.pendingInlineTicks
	m.pendingInlineTicks = 0
	if m.inlineCodeTicks == 0 {
		m.inlineCodeTicks = run
	} else if m.inlineCodeTicks == run {
		m.inlineCodeTicks = 0
	}
}

func (m *piMDLineState) applyBacktickRun(run int) {
	if run <= 0 {
		return
	}
	if m.inlineCodeTicks == 0 {
		m.inlineCodeTicks = run
	} else if m.inlineCodeTicks == run {
		m.inlineCodeTicks = 0
	}
}

func (m *piMDLineState) beginNonToolFenceHeaderLine(ch byte, length int) {
	m.dropUnmatchedContainers()
	m.leaf = piMDLeafNone
	m.pendingFenceChar = ch
	m.pendingFenceLen = length
	m.phase = piMDPhaseContent
}

func (m *piMDLineState) cancelPendingFenceHeader() {
	m.pendingFenceChar = 0
	m.pendingFenceLen = 0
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
	m.lineATXHeading = false
	m.lineSawContent = false
	m.inlineEscaped = false
	m.pendingFenceChar = 0
	m.pendingFenceLen = 0
	m.bulletChar = 0
	m.afterMarkerCol = 0
	m.orderedDigits = 0
	m.orderedIsOne = false
	m.orderedDelimSeen = false
	m.hrChar = 0
	m.hrCount = 0
	m.hrSetextOnly = false
	m.hrTrailingWS = false
	m.hrHadInternalSpace = false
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
	}
	m.leaf = piMDLeafParagraph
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
	m.inlineCodeTicks = 0
	m.pendingInlineTicks = 0
	m.pendingFenceChar = 0
	m.pendingFenceLen = 0
	topLevel = !m.inOpaqueFence && !m.lineATXHeading && len(m.containers) == 0 && !m.lineIndentedCode && !m.lineLazyQuote
	if !topLevel && !m.inOpaqueFence {
		m.inOpaqueFence = true
		m.opaqueFenceChar = ch
		m.opaqueFenceLen = length
	}
	return topLevel
}

func (m *piMDLineState) canStartFenceCandidate(c byte) bool {
	if m.inOpaqueFence || m.inlineEscaped || (c != '`' && c != '~') {
		return false
	}
	switch m.phase {
	case piMDPhaseMatch, piMDPhaseOpen, piMDPhaseAfterListMarker, piMDPhaseAfterQuote:
		return true
	default:
		return false
	}
}

func (m *piMDLineState) prepareBeforeFenceCandidate(c byte) bool {
	if m.inOpaqueFence || m.inlineEscaped {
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
		m.pushContainer(piMDContainerList, m.col)
		m.baseCol = m.col
		m.leaf = piMDLeafNone
		m.inlineCodeTicks = 0
		m.phase = piMDPhaseOpen
		return true
	case piMDPhaseMatch:
		if m.leaf == piMDLeafParagraph && len(m.containers) > m.matchIdx {
			m.committedDepth = m.matchIdx
			m.unmatchedLazyCandidate = true
			m.phase = piMDPhaseOpen
			return m.col-m.baseCol <= 3
		}
		m.containers = m.containers[:m.matchIdx]
		m.lineStartDepth = len(m.containers)
		m.committedDepth = len(m.containers)
		m.leaf = piMDLeafNone
		m.inlineCodeTicks = 0
		m.phase = piMDPhaseOpen
		return m.col-m.baseCol <= 3
	case piMDPhaseOpen:
		return !m.lineIndentedCode && m.col-m.baseCol <= 3
	default:
		return false
	}
}

func (m *piMDLineState) isSetextUnderlineLine() bool {
	if m.leaf != piMDLeafParagraph || m.unmatchedLazyCandidate || m.inOpaqueFence || m.pendingFenceChar != 0 || m.hrHadInternalSpace {
		return false
	}
	switch m.phase {
	case piMDPhaseThematicOrSetext:
		return (m.hrChar == '=' || m.hrChar == '-') && m.hrCount >= 1
	case piMDPhasePendingBullet:
		return m.bulletChar == '-' && m.hrCount == 0
	case piMDPhaseAfterListMarker:
		return m.bulletChar == '-' && m.hrChar == '-' && m.hrCount == 1
	default:
		return false
	}
}

func (m *piMDLineState) protectsToolExample() bool {
	if m.pendingFenceChar != 0 || m.lineATXHeading || m.lineLazyQuote || m.lineIndentedCode {
		return true
	}
	switch m.phase {
	case piMDPhaseMatch:
		if m.matchIdx > 0 {
			return true
		}
		if m.inOpaqueFence {
			return m.col-m.baseCol >= 4
		}
		if m.leaf == piMDLeafParagraph && len(m.containers) > 0 {
			return true
		}
		return m.col-m.baseCol >= 4
	case piMDPhaseAfterQuote, piMDPhaseAfterListMarker, piMDPhaseOpaqueClose:
		return true
	case piMDPhaseOpen:
		if m.col-m.baseCol >= 4 {
			return true
		}
		return m.inOpaqueFence || m.unmatchedLazyCandidate || len(m.containers) > 0 || m.inlineCodeTicks > 0
	default:
		return m.inOpaqueFence || m.unmatchedLazyCandidate || len(m.containers) > 0 || m.inlineCodeTicks > 0
	}
}

func (m *piMDLineState) observeNewline() {
	m.finalizePendingInlineTicks()
	if m.pendingFenceChar != 0 {
		m.inOpaqueFence = true
		m.opaqueFenceChar = m.pendingFenceChar
		m.opaqueFenceLen = m.pendingFenceLen
		m.inlineCodeTicks = 0
		m.pendingFenceChar = 0
		m.pendingFenceLen = 0
		m.beginLine()
		return
	}
	if m.isSetextUnderlineLine() {
		m.containers = m.containers[:m.lineStartDepth]
		m.leaf = piMDLeafNone
		m.inlineCodeTicks = 0
		m.beginLine()
		return
	}
	switch m.phase {
	case piMDPhaseOpaqueClose:
		if !m.fenceCloseBad && m.fenceCloseCount >= m.opaqueFenceLen {
			m.inOpaqueFence = false
		}
	case piMDPhaseMatch:
		keep := m.truncateAtFirstUnmatchedQuote(m.matchIdx)
		if keep < m.lineStartDepth && m.inOpaqueFence {
			m.inOpaqueFence = false
		}
		if !m.inOpaqueFence {
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		}
	case piMDPhaseAfterQuote:
		m.baseCol = m.col
		if m.afterQuoteMatching {
			m.afterQuoteMatching = false
			m.matchIdx++
			keep := m.truncateAtFirstUnmatchedQuote(m.matchIdx)
			if keep < m.lineStartDepth && m.inOpaqueFence {
				m.inOpaqueFence = false
			}
		}
		if !m.inOpaqueFence {
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		}
	case piMDPhaseOpen:
		if m.unmatchedLazyCandidate {
			m.dropUnmatchedContainers()
			m.inlineCodeTicks = 0
		} else if !m.inOpaqueFence && !m.lineSawContent {
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		}
	case piMDPhasePendingBullet:
		if m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
			m.pushContainer(piMDContainerList, m.afterMarkerCol+1)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		} else if m.unmatchedLazyCandidate {
			m.lineLazyQuote = true
		}
	case piMDPhasePendingOrdered:
		if m.orderedDelimSeen && m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
			m.pushContainer(piMDContainerList, m.afterMarkerCol+1)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		} else {
			m.resolvePendingAsParagraph()
		}
	case piMDPhaseAfterListMarker:
		if m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
			m.pushContainer(piMDContainerList, m.afterMarkerCol+1)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		} else {
			m.resolvePendingAsParagraph()
		}
	case piMDPhaseThematicOrSetext:
		isHR := !m.hrSetextOnly && m.hrCount >= 3
		if isHR {
			m.dropUnmatchedContainers()
			m.containers = m.containers[:m.lineStartDepth]
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		} else if m.hrCount == 1 && (m.hrChar == '-' || m.hrChar == '*') && m.leaf != piMDLeafParagraph && !m.unmatchedLazyCandidate {
			m.pushContainer(piMDContainerList, m.afterMarkerCol+1)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
		} else {
			m.resolvePendingAsParagraph()
		}
	case piMDPhaseATX:
		m.dropUnmatchedContainers()
		m.leaf = piMDLeafNone
		m.inlineCodeTicks = 0
	}
	if m.lineATXHeading {
		m.inlineCodeTicks = 0
	}
	m.beginLine()
}

func (m *piMDLineState) observeByte(c byte) {
	if c == '\r' || c == '\n' {
		m.observeNewline()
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
				next := piMarkupNextCol(m.col, c)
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
				m.col = piMarkupNextCol(m.col, c)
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
		if m.inOpaqueFence {
			m.inOpaqueFence = false
			m.containers = m.containers[:m.matchIdx]
			m.lineStartDepth = len(m.containers)
			m.committedDepth = len(m.containers)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
			m.phase = piMDPhaseOpen
			m.observeByte(c)
			return
		}
		if m.leaf == piMDLeafParagraph && len(m.containers) > m.matchIdx {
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
		m.inlineCodeTicks = 0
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
			m.col = piMarkupNextCol(m.col, '\t')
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
				next := piMarkupNextCol(m.col, c)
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
			m.col = piMarkupNextCol(m.col, c)
			if m.col-m.baseCol >= 4 {
				if m.unmatchedLazyCandidate {
					m.resolvePendingAsParagraph()
					return
				}
				m.lineIndentedCode = true
				if m.leaf != piMDLeafParagraph {
					m.leaf = piMDLeafIndented
					m.inlineCodeTicks = 0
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
				m.inlineCodeTicks = 0
			}
			m.phase = piMDPhaseContent
			return
		}
		// Active multiline inline code continues unless a block construct below
		// interrupts the paragraph; line-start markers like '>', '#', thematic
		// breaks, lists, and setext underlines still interrupt.
		if c == '>' {
			m.dropUnmatchedContainers()
			m.pushContainer(piMDContainerQuote, 0)
			m.leaf = piMDLeafNone
			m.inlineCodeTicks = 0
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
			m.col = piMarkupNextCol(m.col, c)
			if m.bulletChar == '-' || m.bulletChar == '*' {
				if m.hrCount == 0 {
					m.hrChar = m.bulletChar
					m.hrCount = 1
					m.hrSetextOnly = false
				}
			} else {
				m.hrChar = 0
				m.hrCount = 0
			}
			m.phase = piMDPhaseAfterListMarker
			return
		}
		if (m.bulletChar == '-' || m.bulletChar == '*') && c == m.bulletChar {
			if m.hrCount == 0 {
				m.hrChar = m.bulletChar
				m.hrCount = 2
				m.hrSetextOnly = false
				m.hrTrailingWS = false
			} else {
				m.hrCount++
				m.hrTrailingWS = false
				m.hrHadInternalSpace = true
			}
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
			m.col = piMarkupNextCol(m.col, c)
			m.hrChar = 0
			m.hrCount = 0
			m.phase = piMDPhaseAfterListMarker
			return
		}
		m.resolvePendingAsParagraph()

	case piMDPhaseAfterListMarker:
		if c == ' ' || c == '\t' {
			m.col = piMarkupNextCol(m.col, c)
			if m.col-m.afterMarkerCol > 4 && !m.isSetextUnderlineLine() {
				m.dropUnmatchedContainers()
				m.pushContainer(piMDContainerList, m.afterMarkerCol+1)
				m.baseCol = m.afterMarkerCol + 1
				m.lineIndentedCode = true
				m.leaf = piMDLeafIndented
				m.inlineCodeTicks = 0
				m.phase = piMDPhaseContent
			}
			return
		}
		m.dropUnmatchedContainers()
		m.pushContainer(piMDContainerList, m.col)
		m.baseCol = m.col
		m.leaf = piMDLeafNone
		m.inlineCodeTicks = 0
		if m.hrChar != 0 && c == m.hrChar && m.col-m.afterMarkerCol >= 1 {
			m.hrCount++
			m.hrHadInternalSpace = true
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
			if m.hrTrailingWS {
				m.hrHadInternalSpace = true
				m.hrTrailingWS = false
			}
			m.hrCount++
			m.col++
			return
		}
		if c == ' ' || c == '\t' {
			m.hrTrailingWS = true
			m.col = piMarkupNextCol(m.col, c)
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
			m.inlineCodeTicks = 0
			m.lineATXHeading = true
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
	privSawNewline      bool
	channelRuneBuf      []byte
	sawToolTag          bool
	attrQuote           byte
	leadRuneBuf         []byte
	leadInvisiblePrefix []byte

	md                     piMDLineState
	mdInitialized          bool
	lastWasCR              bool
	escapedAngle           bool
	lineLeadStart          int
	lineLeadSpaces         []byte
	fenceChar              byte
	fenceLen               int
	fenceStage             uint8
	fenceToolIdx           uint8
	fenceExtraSpaces       int
	fenceSkipLF            bool
	fenceCloseLastCR       bool
	fenceCloseSpaces       int
	fenceCloseCount        int
	fenceCloseTrail        bool
	fenceCloseBad          bool
	specialToolDepth       int
	specialToolOverflow    bool
	specialToolRawOverflow bool
	specialRaw             []byte
	toolJSONInString       bool
	toolJSONEscaped        bool
	toolPrevIdent          bool
	toolSawAttempt         bool
	setextActive           bool
	setextAborted          bool
	setextRaw              []byte
	setextPub              []byte
	setextLeadSnap         []byte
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
	return f.escapedAngle || f.md.protectsToolExample()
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
	f.toolJSONInString = false
	f.toolJSONEscaped = false
	f.toolPrevIdent = false
	f.toolSawAttempt = false
	f.toolSawPrivate = false
}

func (f *piMarkupFilter) clearSetext() {
	f.setextActive = false
	f.setextAborted = false
	f.setextRaw = f.setextRaw[:0]
	f.setextPub = f.setextPub[:0]
	f.setextLeadSnap = f.setextLeadSnap[:0]
}

func (f *piMarkupFilter) canBufferForSetext(rawLen int) bool {
	f.ensureMDInit()
	return rawLen > 0 &&
		len(f.setextRaw)+rawLen <= 2*piToolBlockLimit &&
		!f.md.inOpaqueFence &&
		f.md.pendingFenceChar == 0 &&
		!f.md.lineATXHeading &&
		!f.md.lineIndentedCode &&
		!f.md.lineLazyQuote &&
		len(f.md.containers) == 0
}

func (f *piMarkupFilter) recordClosedToolBlock(raw []byte, overflowOrPrivate bool) {
	if !overflowOrPrivate && f.canBufferForSetext(len(raw)) {
		if !f.setextActive {
			f.setextActive = true
			f.setextAborted = false
			f.setextRaw = f.setextRaw[:0]
			f.setextPub = f.setextPub[:0]
			if !f.leadDone {
				f.setextLeadSnap = append(f.setextLeadSnap[:0], f.leadInvisiblePrefix...)
			} else {
				f.setextLeadSnap = f.setextLeadSnap[:0]
			}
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
	if f.fenceExtraSpaces > 0 {
		for range f.fenceExtraSpaces {
			out.WriteByte(' ')
		}
		f.fenceExtraSpaces = 0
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
	if c == '\n' && f.fenceCloseLastCR {
		f.fenceCloseLastCR = false
		return false
	}
	if c == '\r' || c == '\n' {
		f.fenceCloseLastCR = (c == '\r')
		closed := !f.fenceCloseBad && f.fenceCloseCount >= f.fenceLen
		f.resetFenceCloseLine()
		return closed
	}
	f.fenceCloseLastCR = false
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
	if c == ' ' || c == '\t' {
		f.fenceCloseTrail = true
		return false
	}
	f.fenceCloseBad = true
	return false
}

func (f *piMarkupFilter) advanceToolJSONState(c byte) bool {
	switch c {
	case '{', '}', '[', ']', '"', '<', '`', '~':
		f.toolSawAttempt = true
	}
	if f.toolJSONInString {
		if f.toolJSONEscaped {
			f.toolJSONEscaped = false
		} else if c == '\\' {
			f.toolJSONEscaped = true
		} else if c == '"' {
			f.toolJSONInString = false
			f.toolPrevIdent = false
		}
		return true
	}
	if c == '"' {
		if !f.toolPrevIdent {
			f.toolJSONInString = true
			f.toolJSONEscaped = false
			return true
		}
		f.toolPrevIdent = false
		return false
	}
	f.toolPrevIdent = piNameByte(c)
	return false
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
	trimmed := piTrimToolPayloadSpace(s[endPos:])
	return trimmed == "" || json.Valid([]byte(trimmed))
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

func piHasHarmonyPrivateSuffix(held []byte) bool {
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
	return lower == "channel" || (lower != "tool_call" && piPrivateDirectTokens[lower])
}

func (f *piMarkupFilter) flushStateTail() string {
	switch f.state {
	case piPrivateBlock, piSuppressChannel, piChannelName, piTagAttrs, piLeadJSON, piFenceToolCall, piSpecialToolBlock:
		return ""
	case piFenceHeader:
		if f.fenceLen >= 3 && f.fenceStage == piFenceStageAfterToolWord && !f.isToolExampleProtected() {
			return ""
		}
		var out strings.Builder
		out.Write(f.leadInvisiblePrefix)
		out.Write(f.lineLeadSpaces)
		out.Write(f.leadRuneBuf)
		out.Write(f.held)
		for range f.fenceExtraSpaces {
			out.WriteByte(' ')
		}
		return out.String()
	case piXMLToolBlock:
		if f.toolOverflow || f.toolSawPrivate || f.toolSawAttempt || piXMLHeldBodyLooksToolAttempt(f.held) {
			return ""
		}
	}
	return string(f.leadInvisiblePrefix) + string(f.lineLeadSpaces) + string(f.leadRuneBuf) + string(f.held)
}

func (f *piMarkupFilter) flush() string {
	prefix := ""
	if f.setextActive {
		if f.state == piPlain && !f.setextAborted && f.md.isSetextUnderlineLine() {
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
	f.ensureMDInit()
	f.md.finalizePendingInlineTicks()
	f.md.inlineEscaped = false
	for _, b := range buf {
		f.md.observeByte(b)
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
		return f.fenceLen >= 3 && f.fenceStage == piFenceStageAfterToolWord && !f.isToolExampleProtected()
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
	if f.sawToolTag || (f.setextActive && !(f.state == piPlain && !f.setextAborted && f.md.isSetextUnderlineLine())) {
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
	isNewline := f.state == piPlain && (c == '\r' || c == '\n') && !(c == '\n' && f.lastWasCR)
	if isNewline && !f.setextAborted && f.md.isSetextUnderlineLine() {
		var stage strings.Builder
		f.consume(c, &stage)
		if stage.Len() > 0 {
			f.setextRaw = append(f.setextRaw, stage.String()...)
		}
		out.Write(f.setextRaw)
		f.clearSetext()
		return
	}
	wasLeadDone := f.leadDone
	var stage strings.Builder
	f.consume(c, &stage)
	if stage.Len() > 0 {
		emitted := stage.String()
		f.setextPub = append(f.setextPub, emitted...)
		if !wasLeadDone && f.leadDone && len(f.setextLeadSnap) > 0 && strings.HasPrefix(emitted, string(f.setextLeadSnap)) {
			rest := emitted[len(f.setextLeadSnap):]
			combined := make([]byte, 0, len(f.setextLeadSnap)+len(f.setextRaw)+len(rest))
			combined = append(combined, f.setextLeadSnap...)
			combined = append(combined, f.setextRaw...)
			combined = append(combined, rest...)
			f.setextRaw = combined
			f.setextLeadSnap = f.setextLeadSnap[:0]
		} else {
			f.setextRaw = append(f.setextRaw, emitted...)
		}
	}
	if f.setextAborted ||
		len(f.setextRaw) > 2*piToolBlockLimit ||
		f.state == piFenceToolCall ||
		f.state == piLeadJSON ||
		(isNewline && (f.md.leaf != piMDLeafParagraph || f.md.inOpaqueFence || len(f.md.containers) > 0)) ||
		(f.state == piPlain && (f.md.inOpaqueFence || f.md.pendingFenceChar != 0 || f.md.lineATXHeading || f.md.lineIndentedCode || len(f.md.containers) > 0)) {
		out.Write(f.setextPub)
		f.sawToolTag = true
		f.clearSetext()
	}
}

func (f *piMarkupFilter) replayPlainByte(c byte, out *strings.Builder) {
	f.ensureMDInit()
	if c == '\n' && f.lastWasCR {
		f.lastWasCR = false
		out.WriteByte('\n')
		f.resetLineLeadTracking()
		return
	}
	if c == '\r' || c == '\n' {
		f.lastWasCR = (c == '\r')
		f.md.observeNewline()
		out.WriteByte(c)
		f.resetLineLeadTracking()
		return
	}
	f.lastWasCR = false
	if c != '`' && f.md.pendingInlineTicks > 0 {
		f.md.finalizePendingInlineTicks()
	}
	f.md.observeByte(c)
	out.WriteByte(c)
}

func (f *piMarkupFilter) consume(c byte, out *strings.Builder) {
	f.ensureMDInit()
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
			f.escapedAngle = false
			f.md.observeNewline()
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

		if c != '`' && f.md.pendingInlineTicks > 0 {
			f.md.finalizePendingInlineTicks()
		}

		wasEscaped := false
		if !f.md.inOpaqueFence && f.md.inlineCodeTicks == 0 && f.md.inlineEscaped {
			f.md.inlineEscaped = false
			if piIsASCIIPunct(c) {
				wasEscaped = true
			}
		}

		canHoldTopFenceIndent := !f.md.inOpaqueFence &&
			f.md.pendingFenceChar == 0 &&
			len(f.md.containers) == 0 &&
			!f.md.lineIndentedCode &&
			!f.md.lineLazyQuote &&
			!f.md.lineATXHeading &&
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

		if !wasEscaped && (c == '`' || c == '~') && f.md.canStartFenceCandidate(c) && f.md.prepareBeforeFenceCandidate(c) {
			f.held = f.held[:0]
			if len(f.md.containers) == 0 && !f.md.lineLazyQuote && !f.md.lineIndentedCode && !f.md.lineATXHeading {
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
			f.fenceStage = piFenceStageTicks
			f.fenceToolIdx = 0
			f.fenceExtraSpaces = 0
			f.state = piFenceHeader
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

		if wasEscaped {
			f.md.confirmNonFenceContent()
			if c == '<' {
				f.escapedAngle = true
				f.state = piAngle
				f.held = append(f.held, '<')
				return
			}
			if !f.leadDone {
				f.emitLeadPrefix(out)
				f.leadDone = true
			}
			out.WriteByte(c)
			return
		}

		if c == '<' {
			f.escapedAngle = false
			f.state = piAngle
			f.held = append(f.held, '<')
			return
		}

		f.md.observeByte(c)

		if !f.md.inOpaqueFence && c == '`' {
			if f.md.pendingFenceChar == '`' {
				// Backtick info strings cannot contain '`'; opening fence run
				// was an inline code span opener.
				f.md.inlineCodeTicks = f.md.pendingFenceLen
				f.md.pendingFenceChar = 0
				f.md.pendingFenceLen = 0
			}
			f.md.pendingInlineTicks++
			if !f.leadDone {
				f.emitLeadPrefix(out)
				f.leadDone = true
			}
			out.WriteByte('`')
			return
		}

		if !f.md.inOpaqueFence && f.md.inlineCodeTicks == 0 && c == '\\' {
			f.md.inlineEscaped = true
			if !f.leadDone {
				f.emitLeadPrefix(out)
				f.leadDone = true
			}
			out.WriteByte('\\')
			return
		}

		switch c {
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
		const toolWord = "tool_call"
		switch f.fenceStage {
		case piFenceStageTicks:
			if c == f.fenceChar {
				f.fenceLen++
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else {
					f.writeHeldFenceHeader(out)
					out.WriteByte(c)
					f.md.confirmNonFenceContent()
					f.state = piPlain
				}
				return
			}
			if f.fenceLen < 3 {
				f.writeHeldFenceHeader(out)
				f.md.confirmNonFenceContent()
				if f.fenceChar == '`' {
					f.md.applyBacktickRun(f.fenceLen)
				}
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
					f.fenceExtraSpaces++
				} else {
					f.writeHeldFenceHeader(out)
					f.md.beginNonToolFenceHeaderLine(f.fenceChar, f.fenceLen)
					f.state = piPlain
					f.consume(c, out)
				}
				return
			}
			if c == '\r' || c == '\n' {
				// Empty info string fence (not tool_call).
				f.writeHeldFenceHeader(out)
				f.md.beginNonToolFenceHeaderLine(f.fenceChar, f.fenceLen)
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
			f.writeHeldFenceHeader(out)
			f.md.beginNonToolFenceHeaderLine(f.fenceChar, f.fenceLen)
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
			f.writeHeldFenceHeader(out)
			f.md.beginNonToolFenceHeaderLine(f.fenceChar, f.fenceLen)
			f.state = piPlain
			f.consume(c, out)
			return

		case piFenceStageAfterToolWord:
			if c == ' ' {
				if len(f.held) < piToolBlockLimit {
					f.held = append(f.held, c)
				} else {
					f.fenceExtraSpaces++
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
				topLevel := f.md.confirmFenceOpen(f.fenceChar, f.fenceLen)
				if topLevel {
					f.held = f.held[:0]
					f.fenceExtraSpaces = 0
					f.sawToolTag = true
					f.fenceSkipLF = (c == '\r')
					f.fenceCloseLastCR = false
					f.resetFenceCloseLine()
					f.md.beginLine()
					f.resetLineLeadTracking()
					f.state = piFenceToolCall
					return
				}
				f.writeHeldFenceHeader(out)
				f.state = piPlain
				f.consume(c, out)
				return
			}
			f.writeHeldFenceHeader(out)
			f.md.beginNonToolFenceHeaderLine(f.fenceChar, f.fenceLen)
			f.state = piPlain
			f.consume(c, out)
			return
		}

	case piFenceToolCall:
		if f.consumeFenceCloseByte(c) {
			f.lastWasCR = f.fenceCloseLastCR
			f.fenceCloseLastCR = false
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
			f.escapedAngle = false
			lower := strings.ToLower(body)
			f.tagTool = !isPrivateTag
			f.attrQuote = 0
			f.privSawNewline = (c == '\n' || c == '\r')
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
				// Protected Markdown example of <|tool_call|>: emit verbatim below.
			} else {
				rawAngle := f.held
				f.escapedAngle = false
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
						if f.privSawNewline {
							f.md.cancelPendingFenceHeader()
						}
						f.privSawNewline = false
						f.lastWasCR = false
						f.state = piPlain
						f.hasChannel = false
						f.channelPrivate = false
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
							f.specialToolDepth = 1
							f.specialToolOverflow = false
							f.specialToolRawOverflow = false
							f.specialRaw = append(append(f.specialRaw[:0], rawAngle...), '>')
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
			f.escapedAngle = false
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
				f.escapedAngle = false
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
			if c == '\n' || c == '\r' {
				f.privSawNewline = true
			}
			f.angleSuppress = false
			f.state = piSuppressChannel
			return
		}
		if !f.escapedAngle {
			f.md.observeByte('<')
		}
		protected := f.isToolExampleProtected()
		f.escapedAngle = false
		f.state = piPlain
		f.leadDone = true
		f.emitLeadPrefix(out)
		out.WriteByte('<')
		if protected {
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
		if !f.specialToolRawOverflow {
			if len(f.specialRaw) < piToolBlockLimit {
				f.specialRaw = append(f.specialRaw, c)
			} else {
				f.specialToolRawOverflow = true
				f.specialRaw = f.specialRaw[:0]
			}
		}
		inJSONString := f.advanceToolJSONState(c)
		if !inJSONString {
			if piSpecialToolOpenSuffix(f.held) {
				if f.specialToolDepth >= piPrivateMaxDepth || f.specialToolOverflow {
					f.specialToolOverflow = true
				} else {
					f.specialToolDepth++
				}
				f.trimPrivateWindow()
				return
			}
			if matched, boundary := piSpecialToolCloseKind(f.held); matched {
				if !f.specialToolOverflow {
					if boundary || f.specialToolDepth <= 1 {
						f.recordClosedToolBlock(f.specialRaw, boundary || f.specialToolRawOverflow)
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
		inJSONString := f.advanceToolJSONState(c)
		if inJSONString {
			f.trimXMLHeld()
			return
		}
		if piHasHarmonyPrivateSuffix(f.held) {
			f.toolSawPrivate = true
		}
		if name, ok := piPrivateCloseSuffix(f.held); ok {
			if !f.privMismatch {
				if n := len(f.privStack); n > 0 && f.privStack[n-1] == name {
					f.privStack = f.privStack[:n-1]
					if len(f.privStack) == 0 {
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
		if c == '\n' || c == '\r' {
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
						if f.privSawNewline {
							f.md.cancelPendingFenceHeader()
						}
						f.privSawNewline = false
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
		if c == '\n' || c == '\r' {
			f.privSawNewline = true
		}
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
			if f.privSawNewline {
				f.md.cancelPendingFenceHeader()
			}
			f.privSawNewline = false
			f.lastWasCR = false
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
			if f.privSawNewline {
				f.md.cancelPendingFenceHeader()
			}
			f.privSawNewline = false
			f.lastWasCR = false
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
		if c == '\n' || c == '\r' {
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
		if c == '\n' || c == '\r' {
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
				if f.tagTool {
					f.recordClosedToolBlock(f.held, f.toolOverflow)
				}
				f.held = f.held[:0]
				f.closeTag = ""
				f.tagTool = false
				f.toolOverflow = false
				if f.privSawNewline {
					f.md.cancelPendingFenceHeader()
				}
				f.privSawNewline = false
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
