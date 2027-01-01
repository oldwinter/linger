package privacy

import (
	"encoding/base64"
	"strings"
)

// authTokenCheckDelimitedAndMultilineBase643386 scans decoded Auth/JWT text
// and stripped-printable projections for bounded single-line delimited/quoted/
// wrapped Base64 AND multiline Base64 (including numbered/bulleted/quoted/comma
// lines), failing closed on cap overflow while preserving random JWT/API keys.
func authTokenCheckDelimitedAndMultilineBase643386(
	lowerName, candidate string,
	depth int,
	deterministicOnly bool,
	strippedOnly bool,
) bool {
	if len(candidate) < 13 {
		return false
	}
	hasLineBreak := strings.ContainsAny(candidate, "\r\n")
	hasDelimOrWrap := strings.ContainsAny(candidate, ",;|.`\"':\\=([<*{~&!@#$?^>") ||
		strings.Contains(candidate, "\u201c") || strings.Contains(candidate, "\u2018")
	if !hasLineBreak && !hasDelimOrWrap {
		return false
	}

	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	runsChecked := 0
	found := false

	inspectJoinedRun := func(sub []string, subLen int) {
		if found || len(sub) < 2 || subLen < 12 {
			return
		}
		allOrdinaryProse := true
		allWordOrIdent := true
		allSingleCaseOrBenign := true
		allBenignOrSimpleIdent := true
		wordOrIdentCount := 0
		hasPadOrStdSym := false
		for _, tok := range sub {
			if !isOrdinaryProseWord(tok) {
				allOrdinaryProse = false
			}
			wordOrIdent := isSpaceSplitBenignWordOrIdent3366(tok)
			if wordOrIdent {
				wordOrIdentCount++
			} else if isBenignStructuredAlphaWord3386(tok) {
				allWordOrIdent = false
				wordOrIdentCount++
			} else {
				allWordOrIdent = false
				if !isSingleCaseWordDigitToken3378(tok) {
					allSingleCaseOrBenign = false
				}
				if !isSimpleStructuredIdentToken3378(tok) {
					allBenignOrSimpleIdent = false
				}
			}
			if strings.ContainsAny(tok, "+/=") {
				hasPadOrStdSym = true
			}
		}
		narrow := isNarrowBase64Stack3386(sub, subLen)
		if allOrdinaryProse && !narrow {
			return
		}
		if allWordOrIdent && !hasPadOrStdSym && !narrow && !shouldPrecheckWordOrIdentRun3386(sub) {
			return
		}
		if subLen > maxEncoded {
			if !allWordOrIdent {
				found = true
			}
			return
		}
		if !isDecodableBase64Slices3366(sub, subLen) {
			return
		}
		precheckBenign := allOrdinaryProse || isBenignPlusCodeRun3366(sub) ||
			(allWordOrIdent && !hasPadOrStdSym && !narrow) ||
			(!hasPadOrStdSym && !narrow && (allSingleCaseOrBenign || (allBenignOrSimpleIdent && wordOrIdentCount > 0)))
		if !precheckBenign {
			if runsChecked >= maxSpaceSplitB64AuthRuns3366 {
				found = true
				return
			}
			runsChecked++
		}

		joined := strings.Join(sub, "")
		if depth >= maxBase64DecodeDepth {
			if !deterministicOnly && (!allOrdinaryProse || hasPadOrStdSym) {
				if authTokenCheckBase64AtDepthLimit3290(joined) {
					found = true
				}
			}
			return
		}
		dec, ok := decodeBoundedBase64(joined)
		if !ok || len(dec) == 0 {
			return
		}
		if hasBinaryFileMagic(dec) {
			found = true
			return
		}
		checkText := func(text string) bool {
			if strippedOnly {
				return authTokenInspectStrippedTextDeterministic3378(text, depth+1)
			}
			if deterministicOnly {
				return authTokenInspectDecodedTextDeterministic3366(lowerName, text, depth+1)
			}
			return authTokenInspectDecodedText3305(lowerName, text, depth+1)
		}
		if isValidAuditableTextBytes(dec) {
			if checkText(string(dec)) {
				found = true
			}
			return
		}
		if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
			if checkText(utf16Text) {
				found = true
				return
			}
		}
		if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
			if checkText(utf32Text) {
				found = true
				return
			}
		}
		if strippedOnly {
			for _, run := range extractPrintableTextRuns(dec) {
				if authTokenInspectStrippedTextDeterministic3378(run, depth+1) {
					found = true
					return
				}
			}
			if authTokenInspectStrippedPrintableOnly3378(dec, depth+1) {
				found = true
			}
			return
		}
		if deterministicOnly {
			if authTokenInspectPrintableBytesDeterministic3366(lowerName, dec, depth+1) {
				found = true
				return
			}
			if hasOpaqueProviderKeyExplicitBinary3366(dec) {
				found = true
				return
			}
			if hasPadOrStdSym && !allWordOrIdent && !allOrdinaryProse && isStrictOpaqueBinaryBase64(joined, dec) {
				found = true
			}
			return
		}
		if authTokenInspectPrintableBytes3338(lowerName, dec, depth+1) {
			found = true
			return
		}
		if hasExplicitControlHeavyBinary3265(dec) {
			found = true
			return
		}
		if !allOrdinaryProse && !allWordOrIdent &&
			shouldTrustSpaceSplitBinary3366(sub, 0, dec, hasPadOrStdSym, allWordOrIdent, allOrdinaryProse) {
			found = true
		}
	}

	flushTrimmed := func(full []string, fullLen int) {
		if found || len(full) < 2 || fullLen < 12 {
			return
		}
		trimStart := 0
		for trimStart < len(full) && isSpaceSplitBenignWordOrIdent3366(full[trimStart]) && !strings.ContainsAny(full[trimStart], "+/=") {
			trimStart++
		}
		trimStartExt := trimStart
		for trimStartExt < len(full) &&
			(isSpaceSplitBenignWordOrIdent3366(full[trimStartExt]) ||
				isBenignStructuredAlphaWord3386(full[trimStartExt]) ||
				isSimpleStructuredIdentToken3378(full[trimStartExt])) &&
			!strings.ContainsAny(full[trimStartExt], "+/=") {
			trimStartExt++
		}
		if trimStartExt == len(full) {
			if (full[0] == "-" || full[0] == "+") && len(full) >= 3 {
				inspectJoinedRun(full[1:], fullLen-len(full[0]))
			}
			if !found && isDecodableBase64Slices3366(full, fullLen) {
				inspectJoinedRun(full, fullLen)
			}
			if !found {
				if pStart, pEnd, ok := findProseTrimBounds3386(full); ok {
					spans, nSpans := buildTrimmedSubSliceSpans3386(full, pStart, pStart, pStart, pEnd)
					for idx := 0; idx < nSpans && !found; idx++ {
						sub := full[spans[idx].start:spans[idx].end]
						subLen := 0
						for _, tok := range sub {
							subLen += len(tok)
						}
						inspectJoinedRun(sub, subLen)
					}
				}
			}
			return
		}
		trimStartAfterWord := trimStartExt
		for trimStartAfterWord > trimStart &&
			!isSpaceSplitBenignWordOrIdent3366(full[trimStartAfterWord-1]) &&
			!isBenignStructuredAlphaWord3386(full[trimStartAfterWord-1]) {
			trimStartAfterWord--
		}
		trimEnd := len(full)
		if trimEnd > trimStart && !strings.HasSuffix(full[trimEnd-1], "=") {
			for trimEnd > trimStart && isSpaceSplitBenignWordOrIdent3366(full[trimEnd-1]) && !strings.ContainsAny(full[trimEnd-1], "+/=") {
				trimEnd--
			}
		}
		if trimStart > 0 || trimStartExt > 0 || trimEnd < len(full) {
			spans, nSpans := buildTrimmedSubSliceSpans3386(full, trimStart, trimStartAfterWord, trimStartExt, trimEnd)
			for idx := 0; idx < nSpans && !found; idx++ {
				sub := full[spans[idx].start:spans[idx].end]
				subLen := 0
				for _, tok := range sub {
					subLen += len(tok)
				}
				inspectJoinedRun(sub, subLen)
			}
			if !found && isDecodableBase64Slices3366(full, fullLen) {
				inspectJoinedRun(full, fullLen)
			}
			if !found && len(full) >= 3 && isBenignHTTPHeaderDelimRun3445(full) {
				inspectJoinedRun(full[1:], fullLen-len(full[0]))
			}
			if !found {
				if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, 0); pCount > 0 {
					for idx := 0; idx < pCount && !found; idx++ {
						sub := full[pSpans[idx].start:pSpans[idx].end]
						inspectJoinedRun(sub, sumTokenLens3432(sub))
					}
				}
			}
			return
		}
		inspectJoinedRun(full, fullLen)
		if !found && len(full) >= 3 && isBenignHTTPHeaderDelimRun3445(full) {
			inspectJoinedRun(full[1:], fullLen-len(full[0]))
		}
		if !found {
			if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, 0); pCount > 0 {
				for idx := 0; idx < pCount && !found; idx++ {
					sub := full[pSpans[idx].start:pSpans[idx].end]
					inspectJoinedRun(sub, sumTokenLens3432(sub))
				}
			}
		}
	}

	if hasDelimOrWrap {
		onWrapDepthExceeded := func() {
			if !deterministicOnly && !strippedOnly {
				found = true
			}
		}
		scanUnifiedWrappedRuns3432(candidate, &found, flushTrimmed, onWrapDepthExceeded)
		if found {
			return true
		}
		scanUnifiedDelimitedRuns3432(candidate, &found, flushTrimmed)
		if found {
			return true
		}
	}

	if hasLineBreak {
		if sawBlank := authScanMultilineBase643386(candidate, false, &found, flushTrimmed); sawBlank && !found {
			authScanMultilineBase643386(candidate, true, &found, flushTrimmed)
		}
	}
	return found
}

func authScanMultilineBase643386(raw string, allowBlankLines bool, stop *bool, flushWithTrim func([]string, int)) bool {
	var run []string
	runBytes := 0
	runHasPrefix := false
	sawBlank := false
	flush := func() {
		if len(run) >= 2 && runBytes >= 12 {
			flushWithTrim(run, runBytes)
		}
		run = run[:0]
		runBytes = 0
	}
	var tableTracker multilineTableTracker3464
	var tableCells [maxMultilineTableCols3464]string
	flushTableCol := func(col []string, colLen int) {
		if !*stop {
			flushWithTrim(col, colLen)
		}
	}
	onOverflow := func() {
		*stop = true
	}
	hasCR := strings.IndexByte(raw, '\r') >= 0
	start := 0
	for start < len(raw) && !*stop {
		var line string
		line, start = nextLineBreak3432(raw, start, hasCR)
		if nCells, isTable, ovfB64 := splitMultilineTableCells3464(line, &tableCells); isTable {
			flush()
			tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, 0, stop, nil, flushTableCol, onOverflow)
			continue
		}
		if tableTracker.active {
			if strings.Trim(line, " \t\r") == "" {
				sawBlank = true
				if allowBlankLines {
					continue
				}
			}
			tableTracker.flushAll(stop, flushTableCol)
		}
		trimmed, lineHasPrefix := stripMultilinePrefix3432(line, len(run) > 0 && runHasPrefix)
		if trimmed == "" {
			sawBlank = true
			if allowBlankLines && len(run) > 0 && (!lineHasPrefix || runHasPrefix) {
				continue
			}
			flush()
			continue
		}
		if len(run) > 0 && lineHasPrefix != runHasPrefix {
			flush()
		}
		unwrapped := stripMultilineLineWrapperFast3432(trimmed)
		if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) {
			flush()
			continue
		}
		if strings.ContainsRune(unwrapped, '/') && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped)) {
			flush()
			continue
		}
		if len(run) == 0 {
			runHasPrefix = lineHasPrefix
		}
		run = append(run, unwrapped)
		runBytes += len(unwrapped)
		if strings.HasSuffix(unwrapped, "=") {
			flush()
		}
	}
	if !*stop {
		tableTracker.flushAll(stop, flushTableCol)
		flush()
	}
	return sawBlank
}
