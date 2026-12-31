package privacy

import (
	"encoding/base64"
	"strings"
)

func isPlainShortAlnumLine3502(line string, allowBlankLines bool) bool {
	n := len(line)
	maxLen := 15
	if allowBlankLines {
		maxLen = 7
	}
	if n == 0 || n > maxLen {
		return false
	}
	for i := 0; i < n; i++ {
		if mixedChunkByteClass3502[line[i]] != mcAlnum3502 {
			return false
		}
	}
	return true
}

func scanMultilineWrappedBase64Pass3502(raw string, allowBlankLines bool, depth int, trusted opaqueTokenChecker, slots *[]textSlot) bool {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var run []string
	runBytes := 0
	runsChecked := 0
	bridgedBlank := false
	sawBlank := false
	runHasPrefix := false
	stopped := false

	inspectLines := func(lines []string, totalLen int, hadBlank bool) {
		if stopped || len(lines) < 2 || totalLen < 12 {
			return
		}
		allOrdinaryProse := true
		allWordOrSnake := true
		allBenignStructured := true
		allSimpleLowerWordDigit := true
		hasPadOrStdSym := false
		for _, ln := range lines {
			if allSimpleLowerWordDigit && !isSimpleLowerWordDigitToken3378(ln) {
				allSimpleLowerWordDigit = false
			}
			if allSimpleLowerWordDigit {
				allOrdinaryProse = false
				allWordOrSnake = false
				continue
			}
			if !isOrdinaryProseWord(ln) {
				allOrdinaryProse = false
			}
			wordOrSnake := isOrdinaryProseWord(ln) || isAllUpperASCIIWord(ln) ||
				(allASCIIBase10(ln) && len(ln) <= 10) ||
				isUpperSnakeCaseIdentifier(ln) ||
				isSafeSnakeCaseCodeIdentifier3305(ln) ||
				(isLowercaseBenignPathSlug(ln) && !hasEdgeOrConsecutiveSlugSep(ln)) ||
				isCamelCaseCodeIdentifier(ln)
			if !wordOrSnake {
				allWordOrSnake = false
				if !isBenignStructuredAlphaWord3386(ln) && !isSimpleStructuredIdentToken3378(ln) && !isBenignStructuredCSVToken3502(ln) {
					allBenignStructured = false
				}
			}
			if !hasPadOrStdSym && hasBase64PadOrStdSym3502(ln) {
				hasPadOrStdSym = true
			}
		}
		narrow := isNarrowBase64Stack3386(lines, totalLen)
		if allOrdinaryProse && !narrow {
			return
		}
		if totalLen > maxEncoded {
			if !allWordOrSnake {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
			}
			return
		}
		if allSimpleLowerWordDigit {
			if totalLen < 4 || totalLen%4 == 1 {
				return
			}
		} else if !isDecodableBase64Slices3366(lines, totalLen) {
			return
		}
		precheckBenign := (allWordOrSnake || allBenignStructured) && !hasPadOrStdSym
		if !precheckBenign {
			if runsChecked >= 64 {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
				return
			}
			runsChecked++
		}
		joined := strings.Join(lines, "")
		decoded, ok := decodeBoundedBase64(joined)
		if !ok {
			return
		}
		isAuditable := isValidAuditableTextBytes(decoded)
		isUTF16 := false
		if !isAuditable && !allSimpleLowerWordDigit {
			_, isUTF16 = decodeUTF16TextIfLikely(decoded)
		}
		isUTF32 := false
		if !isAuditable && !isUTF16 && !allSimpleLowerWordDigit {
			_, isUTF32 = decodeUTF32TextIfLikely(decoded)
		}
		trustBin := false
		if !isAuditable && !isUTF16 && !isUTF32 {
			if allSimpleLowerWordDigit && !hasPadOrStdSym && !narrow {
				trustBin = hasBinaryFileMagic(decoded)
			} else {
				trustBin = !(hadBlank && len(lines) == 2 && !hasPadOrStdSym && isOrdinaryProseWord(lines[1])) &&
					shouldTrustMultilineWrappedBinary3290(lines, decoded, hasPadOrStdSym, allWordOrSnake || allBenignStructured, allOrdinaryProse)
			}
		}

		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin {
				if hasPrintableTextRun3366(decoded) {
					inspectDecodedBase64Bytes(joined, decoded, depth, nil, slots)
				} else if allSimpleLowerWordDigit {
					appendStrippedPrintableDirectOnly3502(decoded, slots)
				} else {
					appendStrippedPrintableBase64Slot3378(decoded, depth, slots)
				}
				return
			}
			if runsChecked >= 64 {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
				return
			}
			runsChecked++
		}
		if isAuditable || isUTF16 || isUTF32 {
			inspectDecodedBase64Bytes(joined, decoded, depth, trusted, slots)
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				stopped = true
			}
			return
		}
		if hadBlank && len(lines) == 2 && !hasPadOrStdSym && isOrdinaryProseWord(lines[1]) {
			return
		}
		if trustBin && trusted != nil {
			if recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw)) {
				stopped = true
				return
			}
		}
		inspectDecodedBase64Bytes(joined, decoded, depth, nil, slots)
	}

	flushLines := func(lines []string, totalLen int, hadBlank bool) {
		if len(lines) < 2 || totalLen < 12 {
			return
		}
		if isFastBenignLowercaseNarrowStack3432(lines) {
			return
		}
		inspectLines(lines, totalLen, hadBlank)
		if stopped {
			return
		}
		// If a prefixed run started with leading prose heading lines (e.g. "# Note\n> QUtJ\n- QTAw..."),
		// also inspect the sub-slice after stripping leading prose lines.
		trimStart := 0
		trimmedLen := totalLen
		for trimStart < len(lines) && !hasBase64PadOrStdSym3502(lines[trimStart]) && isOrdinaryProseWord(lines[trimStart]) {
			trimmedLen -= len(lines[trimStart])
			trimStart++
		}
		if trimStart > 0 && len(lines)-trimStart >= 2 && trimmedLen >= 12 {
			inspectLines(lines[trimStart:], trimmedLen, hadBlank)
		}
		if stopped {
			return
		}
		allSimpleLower := true
		for _, ln := range lines {
			if !isSimpleLowerWordDigitToken3378(ln) {
				allSimpleLower = false
				break
			}
		}
		if allSimpleLower {
			return
		}
		if pSpans, pCount := findPrefixAdvanceSpans3445(lines, totalLen, trimStart, trimStart, len(lines), 0); pCount > 0 {
			for idx := 0; idx < pCount && !stopped; idx++ {
				sub := lines[pSpans[idx].start:pSpans[idx].end]
				inspectLines(sub, sumTokenLens3432(sub), hadBlank)
			}
		}
	}

	flushRun := func() {
		if len(run) < 2 {
			run = run[:0]
			runBytes = 0
			bridgedBlank = false
			return
		}
		lines := run
		totalLen := runBytes
		hadBlank := bridgedBlank
		run = run[:0]
		runBytes = 0
		bridgedBlank = false
		flushLines(lines, totalLen, hadBlank)
	}

	var tableTracker multilineTableTracker3464
	var tableCells [maxMultilineTableCols3464]string
	flushTableCol := func(col []string, colLen int) {
		flushLines(col, colLen, false)
	}
	onTableOverflow := func() {
		recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
		stopped = true
	}
	skipTableTok := func(tok string) bool {
		return isUUIDShapeStrict(tok) || isGitSHAShape(tok) || isPureHexString(tok) || isDatedProtocolTag(tok) ||
			(allowBlankLines && (isKnownProviderIDPrefixToken(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) || isCamelCaseCodeIdentifier(tok)))
	}

	hasCR := strings.IndexByte(raw, '\r') >= 0
	hasPipe := strings.IndexByte(raw, '|') >= 0
	hasTab := strings.IndexByte(raw, '\t') >= 0
	sameUnwrapped := ""
	sameUnwrappedStreak := 0
	sameUnwrappedSkipped := 0
	flushSameUnwrappedTail := func() {
		if sameUnwrappedSkipped > 0 {
			keepExtra := sameUnwrappedSkipped & 3
			for k := 0; k < keepExtra; k++ {
				run = append(run, sameUnwrapped)
				runBytes += len(sameUnwrapped)
			}
			sameUnwrappedSkipped = 0
		}
		sameUnwrapped = ""
		sameUnwrappedStreak = 0
	}
	start := 0
	for start < len(raw) && !stopped {
		lineStart := start
		var line string
		line, start = nextLineBreak3432(raw, start, hasCR)
		if !tableTracker.active && isPlainShortAlnumLine3502(line, allowBlankLines) {
			flushSameUnwrappedTail()
			if len(run) > 0 && runHasPrefix {
				flushRun()
			}
			if len(run) == 0 {
				runHasPrefix = false
			}
			run = append(run, line)
			runBytes += len(line)
			if len(run) == 16 && len(line) <= 4 && start <= len(raw) && raw[lineStart:start] != "" {
				pat := raw[lineStart:start]
				if reps, nextPos := countRepeatingShortLine3445(raw, pat, start); reps >= 64 {
					logicalTotal := runBytes + reps*len(line)
					if logicalTotal > maxEncoded {
						recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
						stopped = true
						run = run[:0]
						runBytes = 0
						start = nextPos
						continue
					}
					keep := 48 + (reps % 4)
					for k := 0; k < keep; k++ {
						run = append(run, line)
					}
					runBytes += keep * len(line)
					start = nextPos
				}
			}
			continue
		}
		if !tableTracker.active && !runHasPrefix && len(line) == 1 {
			switch line[0] {
			case '.', ':', '|', ',', ';', '=', '!', '?', '<', '>', '~', '@', '$', '&', '^', '\\':
				flushSameUnwrappedTail()
				flushRun()
				continue
			}
		}
		if tableTracker.active && tableTracker.mode == 1 && isASCIIGridBorderLine3502(line) {
			continue
		}
		if hasPipe && !isASCIIGridBorderLine3502(line) {
			if nCells, isTable, ovfB64 := splitMultilineTableCells3464(line, &tableCells); isTable {
				flushSameUnwrappedTail()
				flushRun()
				if tableTracker.active && tableTracker.mode != 1 {
					tableTracker.flushAll(&stopped, flushTableCol)
				}
				tableTracker.mode = 1
				tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, maxEncoded, &stopped, skipTableTok, flushTableCol, onTableOverflow)
				if !stopped && start <= len(raw) {
					rowPat := raw[lineStart:start]
					if rowPat == tableTracker.lastRow {
						tableTracker.sameRowStreak++
						if tableTracker.sameRowStreak == 16 {
							start = tableTracker.collapseRepeatingTableRow3464(raw, rowPat, start, maxEncoded, &stopped, onTableOverflow)
						}
					} else {
						tableTracker.lastRow = rowPat
						tableTracker.sameRowStreak = 1
					}
				}
				continue
			}
		}
		if hasTab {
			if nCells, isTable, ovfB64 := splitMultilineTSVCells3502(line, &tableCells); isTable {
				flushSameUnwrappedTail()
				flushRun()
				if tableTracker.active && tableTracker.mode != 2 {
					tableTracker.flushAll(&stopped, flushTableCol)
				}
				tableTracker.mode = 2
				tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, maxEncoded, &stopped, skipTableTok, flushTableCol, onTableOverflow)
				if !stopped && start <= len(raw) {
					rowPat := raw[lineStart:start]
					if rowPat == tableTracker.lastRow {
						tableTracker.sameRowStreak++
						if tableTracker.sameRowStreak == 16 {
							start = tableTracker.collapseRepeatingTableRow3464(raw, rowPat, start, maxEncoded, &stopped, onTableOverflow)
						}
					} else {
						tableTracker.lastRow = rowPat
						tableTracker.sameRowStreak = 1
					}
				}
				continue
			}
		}
		if tableTracker.active {
			if strings.Trim(line, " \t\r") == "" {
				sawBlank = true
				if allowBlankLines {
					continue
				}
			}
			tableTracker.flushAll(&stopped, flushTableCol)
		}
		trimmed, lineHasPrefix := stripMultilinePrefix3432(line, len(run) > 0 && runHasPrefix)
		if trimmed == "" {
			if !lineHasPrefix || runHasPrefix {
				sawBlank = true
			}
			if allowBlankLines && len(run) > 0 && (!lineHasPrefix || runHasPrefix) {
				bridgedBlank = true
				continue
			}
			flushSameUnwrappedTail()
			flushRun()
			continue
		}
		if len(run) > 0 && lineHasPrefix != runHasPrefix {
			flushSameUnwrappedTail()
			flushRun()
		}
		unwrapped := stripMultilineLineWrapperFast3432(trimmed)
		if sameUnwrappedStreak > 64 && unwrapped == sameUnwrapped && !strings.HasSuffix(unwrapped, "=") {
			sameUnwrappedSkipped++
			if runBytes+sameUnwrappedSkipped*len(unwrapped) > maxEncoded && !isSpaceSplitBenignWordOrIdent3366(unwrapped) {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
			}
			continue
		}
		if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) {
			flushSameUnwrappedTail()
			flushRun()
			if !stopped && start <= len(raw) {
				start = skipRepeatedNoOpUnit3464(raw, lineStart, start)
			}
			continue
		}
		if strings.IndexByte(unwrapped, '/') >= 0 && (isFastLowerSlashPath3502(unwrapped) || isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped)) {
			flushSameUnwrappedTail()
			flushRun()
			continue
		}
		if isUUIDShapeStrict(unwrapped) || isGitSHAShape(unwrapped) || isPureHexString(unwrapped) || isDatedProtocolTag(unwrapped) ||
			(allowBlankLines && (isKnownProviderIDPrefixToken(unwrapped) || isSafeSnakeCaseCodeIdentifier3305(unwrapped) || isCamelCaseCodeIdentifier(unwrapped))) {
			flushSameUnwrappedTail()
			flushRun()
			continue
		}
		if len(run) == 0 {
			runHasPrefix = lineHasPrefix
		}
		if unwrapped == sameUnwrapped && !strings.HasSuffix(unwrapped, "=") {
			sameUnwrappedStreak++
			if sameUnwrappedStreak > 64 {
				sameUnwrappedSkipped++
				if runBytes+sameUnwrappedSkipped*len(unwrapped) > maxEncoded && !isSpaceSplitBenignWordOrIdent3366(unwrapped) {
					recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
					stopped = true
				}
				continue
			}
		} else {
			flushSameUnwrappedTail()
			sameUnwrapped = unwrapped
			sameUnwrappedStreak = 1
		}
		run = append(run, unwrapped)
		runBytes += len(unwrapped)
		if strings.HasSuffix(unwrapped, "=") {
			flushSameUnwrappedTail()
			flushRun()
		}
	}
	if !stopped {
		flushSameUnwrappedTail()
		tableTracker.flushAll(&stopped, flushTableCol)
		flushRun()
	}
	return sawBlank
}
