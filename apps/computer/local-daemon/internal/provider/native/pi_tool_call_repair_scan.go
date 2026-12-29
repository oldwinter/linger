package native

import (
	"unicode"
	"unicode/utf8"
)

func piMatchToolCallTagOpenAt(text string, pos, limit int) (openLower, closeLower, kind string) {
	if pos >= limit || text[pos] != '<' {
		return "", "", ""
	}
	sub := text[:limit]
	if piMatchesASCIICaseInsensitiveAt(sub, pos, piRawToolCallOpenTag) {
		return piRawToolCallOpenTag, piRawToolCallCloseTag, "xml_tool_call"
	}
	if piMatchesASCIICaseInsensitiveAt(sub, pos, piRawSpecialToolCallOpenTag) {
		return piRawSpecialToolCallOpenTag, piRawSpecialToolCallClose, "special_tool_call"
	}
	return "", "", ""
}

type piToolCallFenceHeader struct {
	fenceChar    byte
	fenceLen     int
	contentStart int
	hasNewline   bool
}

func piMatchToolCallFenceOpenAt(text string, pos, limit int) (piToolCallFenceHeader, int, bool) {
	if pos >= limit || (text[pos] != '`' && text[pos] != '~') {
		return piToolCallFenceHeader{}, 0, false
	}
	ch := text[pos]
	steps, fenceLen := 0, 0
	for pos+fenceLen < limit && text[pos+fenceLen] == ch {
		steps++
		fenceLen++
	}
	if fenceLen < 3 {
		return piToolCallFenceHeader{}, steps, false
	}
	k := pos + fenceLen
	for k < limit && (text[k] == ' ' || text[k] == '\t') {
		steps++
		k++
	}
	const word = "tool_call"
	if k+len(word) > limit {
		return piToolCallFenceHeader{}, steps, false
	}
	for idx := 0; idx < len(word); idx++ {
		steps++
		if piAsciiLowerByte(text[k+idx]) != word[idx] {
			return piToolCallFenceHeader{}, steps, false
		}
	}
	k += len(word)
	for k < limit && (text[k] == ' ' || text[k] == '\t') {
		steps++
		k++
	}
	if k == limit {
		return piToolCallFenceHeader{fenceChar: ch, fenceLen: fenceLen, contentStart: limit}, steps, true
	}
	if w := piLineBreakWidth(text, k, limit); w > 0 {
		return piToolCallFenceHeader{fenceChar: ch, fenceLen: fenceLen, contentStart: k + w, hasNewline: true}, steps + w, true
	}
	return piToolCallFenceHeader{}, steps, false
}

func piIsASCIIAlnum(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func piHasWordRuneBefore(text string, pos, minStart int) bool {
	if pos <= minStart {
		return false
	}
	prev := text[pos-1]
	if piIsASCIIAlnum(prev) {
		return true
	}
	if prev < 0x80 {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(text[minStart:pos])
	return r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsNumber(r))
}

func piHasWordRuneAfter(text string, pos, limit int) bool {
	if pos >= limit {
		return false
	}
	next := text[pos]
	if piIsASCIIAlnum(next) {
		return true
	}
	if next < 0x80 {
		return false
	}
	r, _ := utf8.DecodeRuneInString(text[pos:min(limit, pos+utf8.UTFMax)])
	return r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsNumber(r))
}

func piIsDisallowedPreambleLineStart(text string, pos, limit int) (bool, int) {
	if pos >= limit {
		return true, 0
	}
	b := text[pos]
	switch b {
	case '>', '#', '`', '~', '<', '{', '}', '[', ']', '|', '=', '*', '_':
		return true, 1
	case '-', '+':
		if pos+1 >= limit {
			return true, 1
		}
		next := text[pos+1]
		return next == ' ' || next == '\t' || next == '\r' || next == '\n' || next == b, 2
	}
	if b >= '0' && b <= '9' {
		steps, d := 0, pos
		for d < limit && text[d] >= '0' && text[d] <= '9' && d-pos < 9 {
			steps++
			d++
		}
		if d > pos && d < limit && (text[d] == '.' || text[d] == ')') {
			steps++
			if d+1 >= limit || text[d+1] == ' ' || text[d+1] == '\t' || text[d+1] == '\r' || text[d+1] == '\n' {
				return true, steps
			}
		}
		return false, steps
	}
	return false, 1
}

func piIsDisallowedPreambleInlineByte(b byte) bool {
	switch b {
	case '`', '~', '>', '{', '}', '[', ']', '|', '*':
		return true
	default:
		return false
	}
}

func piIsAllTurnSpace(s string) bool {
	for i := 0; i < len(s); {
		if piIsJSONSpace(s[i]) {
			i++
			continue
		}
		r, w := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError || (!unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r)) {
			return false
		}
		i += w
	}
	return true
}

func piFindTagBlockClose(text string, contentStart, textLimit int, openLower, closeLower string, maxBlockBytes int) (closePos int, nested bool, steps int) {
	limit := min(textLimit, contentStart+maxBlockBytes+len(closeLower))
	sub := text[:limit]
	var jm piToolJSONMachine
	ambiguousClose, fallbackClose := -1, -1

	for i := contentStart; i < limit; i++ {
		steps++
		ch := text[i]
		if ch == '<' {
			if !jm.inString {
				if piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
					if ambiguousClose == -1 && !jm.needsAmbiguousClose() {
						return i, false, steps
					}
					if ambiguousClose == -1 {
						jm.onEnteredAmbiguousClose()
					} else {
						jm.clearAfterAmbiguousCloseMatch()
						if jm.core.depth == 0 {
							return i, false, steps
						}
					}
					ambiguousClose = i
					steps += len(closeLower) - 1
					i += len(closeLower) - 1
					continue
				}
				if piMatchesASCIICaseInsensitiveAt(sub, i, openLower) {
					if ambiguousClose != -1 && piIsAllTurnSpace(text[ambiguousClose+len(closeLower):i]) {
						return ambiguousClose, false, steps
					}
					return -1, true, steps
				}
				if endPos, privSteps, ok := piSkipLeadingPrivateSpanAt(text, i, limit); ok {
					steps += privSteps
					if endPos-contentStart > maxBlockBytes {
						return -1, false, steps
					}
					i = endPos - 1
					continue
				}
			} else if ambiguousClose != -1 {
				if piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
					ambiguousClose = i
					jm.clearAfterAmbiguousCloseMatch()
					if jm.core.depth == 0 {
						return i, false, steps
					}
					steps += len(closeLower) - 1
					i += len(closeLower) - 1
					continue
				}
				if piMatchesASCIICaseInsensitiveAt(sub, i, openLower) {
					if piIsAllTurnSpace(text[ambiguousClose+len(closeLower) : i]) {
						return ambiguousClose, false, steps
					}
					return -1, true, steps
				}
			} else if fallbackClose == -1 && piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
				fallbackClose = i
			}
		}
		if i-contentStart > maxBlockBytes {
			return -1, false, steps
		}
		_ = jm.advance(ch)
	}
	if fallbackClose != -1 && ambiguousClose == -1 {
		attempt, attemptSteps := piPayloadLooksToolAttemptCounted(text[contentStart:fallbackClose])
		steps += attemptSteps
		if !attempt {
			return fallbackClose, false, steps
		}
	}
	return -1, false, steps
}

func piFindToolCallFenceClose(text string, contentStart, limit int, fenceChar byte, fenceLen int, maxBlockBytes int) (closeLineStart, closeEnd int, exceeded bool, steps int) {
	for lineCursor := contentStart; lineCursor < limit; {
		p, spaces, hasTab := lineCursor, 0, false
		for p < limit && (text[p] == ' ' || text[p] == '\t') {
			steps++
			if text[p] == '\t' {
				hasTab = true
			} else {
				spaces++
			}
			p++
		}
		if !hasTab && spaces <= 3 && p < limit && text[p] == fenceChar {
			count := 0
			for p+count < limit && text[p+count] == fenceChar {
				steps++
				count++
			}
			if count >= fenceLen {
				k := p + count
				for k < limit && (text[k] == ' ' || text[k] == '\t') {
					steps++
					k++
				}
				if k == limit {
					return lineCursor, limit, lineCursor-contentStart > maxBlockBytes, steps
				}
				if w := piLineBreakWidth(text, k, limit); w > 0 {
					return lineCursor, k + w, lineCursor-contentStart > maxBlockBytes, steps + w
				}
			}
		}
		if lineCursor-contentStart > maxBlockBytes {
			return -1, -1, true, steps
		}
		for p < limit {
			steps++
			if w := piLineBreakWidth(text, p, limit); w > 0 {
				p += w
				break
			}
			p++
		}
		lineCursor = p
		if lineCursor-contentStart > maxBlockBytes {
			return -1, -1, true, steps
		}
	}
	return -1, -1, limit-contentStart > maxBlockBytes, steps
}

func piReadLineIndent(text string, pos, limit int) (nextPos, spaces int, hasTab bool, steps int) {
	i := pos
	for i < limit && (text[i] == ' ' || text[i] == '\t') {
		steps++
		if text[i] == '\t' {
			hasTab = true
		} else {
			spaces++
		}
		i++
	}
	return i, spaces, hasTab, steps
}

// piExtractRawToolCallBlocks validates text against the single-pass linear O(n)
// positive allowlist grammar for raw local-model tool-call turns:
//   - Stage A: optional unindented (0..3 spaces, no tabs) leading private blocks
//   - Stage B: optional brief single-paragraph plain non-Markdown preamble
//   - Stage C: one or more top-level <tool_call>, <|tool_call|>, or ```tool_call
//     blocks separated only by whitespace through end-of-message.
func piExtractRawToolCallBlocks(text string) piRawToolCallScan {
	if len(text) == 0 {
		return piRawToolCallScan{}
	}
	var res piRawToolCallScan
	if len(text) > piRawToolCallMaxScanBytes {
		res.ExceededBounds = true
	}
	scanLimit := min(len(text), piRawToolCallMaxDetectBytes)

	steps, i, lineSpaces, lineHasTab := 0, 0, 0, false

	// Stage A: Optional unindented leading private reasoning/channel blocks.
	for i < scanLimit {
		nextPos, sp, tab, indSteps := piReadLineIndent(text, i, scanLimit)
		i, lineSpaces, lineHasTab, steps = nextPos, lineSpaces+sp, lineHasTab || tab, steps+indSteps
		if i >= scanLimit {
			res.scanSteps = steps
			return res
		}
		if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
			steps, i, lineSpaces, lineHasTab = steps+w, i+w, 0, false
			continue
		}
		if lineHasTab || lineSpaces >= 4 {
			res.scanSteps = steps
			return res
		}
		if text[i] == '<' {
			if endPos, privSteps, ok := piSkipLeadingPrivateSpanAt(text, i, scanLimit); ok {
				steps, i = steps+privSteps, endPos
				if i >= scanLimit {
					res.scanSteps = steps
					return res
				}
				continue
			}
		}
		break
	}
	if i >= scanLimit {
		res.scanSteps = steps
		return res
	}

	isStageCLineOpener := func(pos int) bool {
		if _, _, kind := piMatchToolCallTagOpenAt(text, pos, scanLimit); kind != "" {
			return true
		}
		_, fenceSteps, ok := piMatchToolCallFenceOpenAt(text, pos, scanLimit)
		steps += fenceSteps
		return ok
	}

	stageCAtLineStart := true
	enterStageC := isStageCLineOpener(i)

	// Stage B: Optional single-paragraph plain non-Markdown preamble.
	if !enterStageC {
		preambleClosedByBlank := false
		for i < scanLimit {
			if preambleClosedByBlank {
				res.scanSteps = steps
				return res
			}
			badStart, startSteps := piIsDisallowedPreambleLineStart(text, i, scanLimit)
			steps += startSteps
			if badStart {
				res.scanSteps = steps
				return res
			}
			lineContentStart := i
			for i < scanLimit {
				if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
					steps, i = steps+w, i+w
					break
				}
				steps++
				ch := text[i]
				if piIsDisallowedPreambleInlineByte(ch) {
					res.scanSteps = steps
					return res
				}
				if ch == '\\' {
					if i+1 >= scanLimit || text[i+1] == '\n' || text[i+1] == '\r' || piIsASCIIPunct(text[i+1]) {
						res.scanSteps = steps
						return res
					}
				} else if ch == '_' {
					if !piHasWordRuneBefore(text, i, lineContentStart) || !piHasWordRuneAfter(text, i+1, scanLimit) {
						res.scanSteps = steps
						return res
					}
				}
				if ch == '<' {
					if _, _, kind := piMatchToolCallTagOpenAt(text, i, scanLimit); kind != "" {
						stageCAtLineStart, enterStageC = false, true
						break
					}
					res.scanSteps = steps
					return res
				}
				i++
			}
			if enterStageC || i >= scanLimit {
				break
			}
			for {
				nextPos, sp, tab, indSteps := piReadLineIndent(text, i, scanLimit)
				i, lineSpaces, lineHasTab, steps = nextPos, sp, tab, steps+indSteps
				if i >= scanLimit {
					res.scanSteps = steps
					return res
				}
				if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
					steps, i, preambleClosedByBlank = steps+w, i+w, true
					continue
				}
				break
			}
			if lineHasTab || lineSpaces >= 4 {
				res.scanSteps = steps
				return res
			}
			if isStageCLineOpener(i) {
				stageCAtLineStart, enterStageC = true, true
				break
			}
		}
	}
	if !enterStageC {
		res.scanSteps = steps
		return res
	}

	// Stage C: Strictly one or more top-level raw tool-call blocks to EOF.
	canOpenFence := stageCAtLineStart
	for i < scanLimit {
		if openLower, closeLower, kind := piMatchToolCallTagOpenAt(text, i, scanLimit); kind != "" {
			steps += len(openLower)
			contentStart := i + len(openLower)
			closePos, nested, tagSteps := piFindTagBlockClose(text, contentStart, scanLimit, openLower, closeLower, piRawToolCallMaxBlockBytes)
			steps += tagSteps
			if nested || closePos == -1 {
				res.UnrecoveredCandidate = true
				jsonLike, jlSteps := piPayloadLooksJSONLikeCounted(text[contentStart:min(scanLimit, contentStart+piRawToolCallMaxBlockBytes)])
				steps += jlSteps
				if !nested && len(text)-contentStart > piRawToolCallMaxBlockBytes {
					res.ExceededBounds = true
				} else {
					res.Malformed, res.UnclosedJSONLike = true, jsonLike
				}
				break
			}
			raw := text[contentStart:closePos]
			if len(raw) > piRawToolCallMaxBlockBytes {
				res.ExceededBounds, res.UnrecoveredCandidate = true, true
				break
			}
			res.Blocks = append(res.Blocks, piRawToolCallBlock{Kind: kind, Raw: raw})
			i = closePos + len(closeLower)
		} else if canOpenFence {
			fence, fenceSteps, ok := piMatchToolCallFenceOpenAt(text, i, scanLimit)
			steps += fenceSteps
			if !ok {
				res.Blocks, res.scanSteps = nil, steps
				return res
			}
			if !fence.hasNewline {
				res.UnrecoveredCandidate, res.Malformed = true, true
				break
			}
			closeLineStart, closeEnd, exceeded, bodySteps := piFindToolCallFenceClose(
				text, fence.contentStart, scanLimit, fence.fenceChar, fence.fenceLen, piRawToolCallMaxBlockBytes,
			)
			steps += bodySteps
			if exceeded {
				res.UnrecoveredCandidate, res.ExceededBounds = true, true
				break
			}
			if closeEnd == -1 {
				res.UnrecoveredCandidate, res.Malformed = true, true
				jsonLike, jlSteps := piPayloadLooksJSONLikeCounted(text[fence.contentStart:min(scanLimit, fence.contentStart+piRawToolCallMaxBlockBytes)])
				steps += jlSteps
				res.UnclosedJSONLike = jsonLike
				break
			}
			res.Blocks = append(res.Blocks, piRawToolCallBlock{Kind: "fenced_tool_call", Raw: text[fence.contentStart:closeLineStart]})
			i = closeEnd
		} else {
			res.Blocks, res.scanSteps = nil, steps
			return res
		}

		crossedLine := i > 0 && (text[i-1] == '\n' || text[i-1] == '\r')
		indentSpaces, hasTabIndent := 0, false
		for i < scanLimit {
			if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
				steps, i, crossedLine, indentSpaces, hasTabIndent = steps+w, i+w, true, 0, false
				continue
			}
			if text[i] == ' ' || text[i] == '\t' {
				steps++
				if crossedLine {
					if text[i] == '\t' {
						hasTabIndent = true
					} else {
						indentSpaces++
					}
				}
				i++
				continue
			}
			r, width := utf8.DecodeRuneInString(text[i:min(scanLimit, i+utf8.UTFMax)])
			if r != utf8.RuneError && (unicode.IsSpace(r) || unicode.Is(unicode.Cf, r)) {
				steps += width
				i += width
				if r == '\u0085' || r == '\u2028' || r == '\u2029' {
					crossedLine, indentSpaces, hasTabIndent = true, 0, false
				}
				continue
			}
			break
		}
		if i >= scanLimit {
			break
		}
		if text[i] == '<' {
			end := min(scanLimit, i+piAngleLimit)
			matchedBoundary := false
			for k := i + 1; k < end; k++ {
				if text[k] == '>' {
					if core, _, ok := piParsePipeToken(text[i+1 : k]); ok && (core == "end" || core == "return") {
						steps += k + 1 - i
						i = k + 1
						matchedBoundary = true
					}
					break
				}
				if !piNameByte(text[k]) && text[k] != '|' {
					break
				}
			}
			if matchedBoundary {
				for i < scanLimit {
					if piIsJSONSpace(text[i]) {
						steps++
						i++
						continue
					}
					r, width := utf8.DecodeRuneInString(text[i:min(scanLimit, i+utf8.UTFMax)])
					if r != utf8.RuneError && (unicode.IsSpace(r) || unicode.Is(unicode.Cf, r)) {
						steps += width
						i += width
						continue
					}
					break
				}
				if i < scanLimit {
					res.Blocks, res.scanSteps = nil, steps
					return res
				}
				break
			}
		}
		if i >= scanLimit {
			break
		}
		if crossedLine && (hasTabIndent || indentSpaces >= 4) {
			res.Blocks, res.scanSteps = nil, steps
			return res
		}
		canOpenFence = crossedLine
		if _, _, nextKind := piMatchToolCallTagOpenAt(text, i, scanLimit); nextKind != "" {
			continue
		}
		if canOpenFence {
			if _, _, ok := piMatchToolCallFenceOpenAt(text, i, scanLimit); ok {
				continue
			}
		}
		res.Blocks, res.scanSteps = nil, steps
		return res
	}

	if !res.Malformed && !res.UnclosedJSONLike {
		for _, blk := range res.Blocks {
			if blk.Kind != "xml_tool_call" {
				res.UnrecoveredCandidate = true
				break
			}
			attempt, attemptSteps := piPayloadLooksToolAttemptCounted(blk.Raw)
			steps += attemptSteps
			if attempt {
				res.UnrecoveredCandidate = true
				break
			}
		}
	}
	if res.ExceededBounds {
		res.Blocks = nil
	}
	res.scanSteps = steps
	return res
}

// piHasUnrecoveredRawToolCall reports whether raw assistant text matches the
// positive raw tool-call turn grammar and contains an unrecovered top-level raw
// <tool_call>, <|tool_call|>, or ```tool_call attempt (closed, empty, unclosed,
// malformed, or oversized).
func piHasUnrecoveredRawToolCall(text string) bool {
	scan := piExtractRawToolCallBlocks(text)
	return scan.UnrecoveredCandidate || scan.UnclosedJSONLike || scan.Malformed
}
