package privacy

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

type multilinePassCtx3502 struct {
	raw         string
	maxEncoded  int
	depth       int
	trusted     opaqueTokenChecker
	slots       *[]textSlot
	runsChecked int
	stopped     bool
}

func (c *multilinePassCtx3502) inspectLines(lines []string, totalLen int, hadBlank bool) {
	if c.stopped || len(lines) < 2 || totalLen < 12 {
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
	if totalLen > c.maxEncoded {
		if !allWordOrSnake {
			recordStrictFastAbort3464(c.trusted, strictOversizedBase64RecordKind, "oversized_base64", len(c.raw))
			c.stopped = true
		}
		return
	}
	if allSimpleLowerWordDigit {
		if totalLen < 4 || totalLen%4 == 1 {
			return
		}
		if !hasPadOrStdSym && !narrow && totalLen <= 4096 &&
			inspectSimpleLowerWordDigitB643502(lines, totalLen, c.depth, c.slots) {
			return
		}
	} else if !isDecodableBase64Slices3366(lines, totalLen) {
		return
	}
	precheckBenign := (allWordOrSnake || allBenignStructured) && !hasPadOrStdSym
	if !precheckBenign {
		if c.runsChecked >= 64 {
			recordStrictFastAbort3464(c.trusted, strictOversizedBase64RecordKind, "oversized_base64", len(c.raw))
			c.stopped = true
			return
		}
		c.runsChecked++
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
				inspectDecodedBase64Bytes(joined, decoded, c.depth, nil, c.slots)
			} else if allSimpleLowerWordDigit {
				appendStrippedPrintableDirectOnly3502(decoded, c.slots)
			} else {
				appendStrippedPrintableBase64Slot3378(decoded, c.depth, c.slots)
			}
			return
		}
		if c.runsChecked >= 64 {
			recordStrictFastAbort3464(c.trusted, strictOversizedBase64RecordKind, "oversized_base64", len(c.raw))
			c.stopped = true
			return
		}
		c.runsChecked++
	}
	if isAuditable || isUTF16 || isUTF32 {
		inspectDecodedBase64Bytes(joined, decoded, c.depth, c.trusted, c.slots)
		if c.trusted != nil && c.trusted(strictDoSAbortedQueryKind, "") {
			c.stopped = true
		}
		return
	}
	if hadBlank && len(lines) == 2 && !hasPadOrStdSym && isOrdinaryProseWord(lines[1]) {
		return
	}
	if trustBin && c.trusted != nil {
		if recordStrictFastAbort3464(c.trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(c.raw)) {
			c.stopped = true
			return
		}
	}
	inspectDecodedBase64Bytes(joined, decoded, c.depth, nil, c.slots)
}

func (c *multilinePassCtx3502) flushLines(lines []string, totalLen int, hadBlank bool) {
	if len(lines) < 2 || totalLen < 12 {
		return
	}
	if isFastBenignLowercaseNarrowStack3432(lines) {
		return
	}
	c.inspectLines(lines, totalLen, hadBlank)
	if c.stopped {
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
		c.inspectLines(lines[trimStart:], trimmedLen, hadBlank)
	}
	if c.stopped {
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
		for idx := 0; idx < pCount && !c.stopped; idx++ {
			sub := lines[pSpans[idx].start:pSpans[idx].end]
			c.inspectLines(sub, sumTokenLens3432(sub), hadBlank)
		}
	}
}

func scanMultilineWrappedBase64Pass3502(raw string, allowBlankLines bool, depth int, trusted opaqueTokenChecker, slots *[]textSlot) bool {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var ctx *multilinePassCtx3502
	var run []string
	var pendingPlain string
	hasPendingPlain := false
	runBytes := 0
	bridgedBlank := false
	sawBlank := false
	runHasPrefix := false
	stopped := false

	var tableTracker multilineTableTracker3464
	var tableCells [maxMultilineTableCols3464]string
	var flushTableCol func([]string, int)
	var onTableOverflow func()
	var skipTableTok func(string) bool

	hasCR := strings.IndexByte(raw, '\r') >= 0
	hasPipe := strings.IndexByte(raw, '|') >= 0
	hasTab := strings.IndexByte(raw, '\t') >= 0
	sameUnwrapped := ""
	sameUnwrappedStreak := 0
	sameUnwrappedSkipped := 0
	lastKVKeyPfx := ""
	lastKVKeyLen := 0

	rawLen := len(raw)
	start := 0
	for start < rawLen && !stopped {
		lineStart := start
		var line string
		if !hasCR {
			if rel := strings.IndexByte(raw[start:], '\n'); rel >= 0 {
				line = raw[start : start+rel]
				start = start + rel + 1
			} else {
				line = raw[start:rawLen]
				start = rawLen + 1
			}
		} else {
			// Fast inline short-line scan (<= 16 bytes) avoids 2x IndexByte calls
			// per short line on CRLF-bearing multiline punctuation streams.
			scanLim := start + 16
			if scanLim > rawLen {
				scanLim = rawLen
			}
			lbPos := -1
			for p := start; p < scanLim; p++ {
				ch := raw[p]
				if ch == '\n' || ch == '\r' {
					lbPos = p
					break
				}
			}
			if lbPos >= 0 {
				line = raw[start:lbPos]
				if raw[lbPos] == '\r' && lbPos+1 < rawLen && raw[lbPos+1] == '\n' {
					start = lbPos + 2
				} else {
					start = lbPos + 1
				}
			} else if scanLim == rawLen {
				line = raw[start:rawLen]
				start = rawLen + 1
			} else {
				line, start = nextLineBreak3432(raw, start, true)
			}
		}

		// Ultra-fast path for repeated "key = <sameUnwrapped>" lines once a
		// homogeneous RHS streak exceeds 64 lines (e.g. multiline_kv_500k).
		if sameUnwrappedStreak > 64 && !tableTracker.active && runHasPrefix && !strings.HasSuffix(sameUnwrapped, "=") &&
			isFastRepeatedYAMLKVLine3502(line, sameUnwrapped, &lastKVKeyPfx, &lastKVKeyLen) {
			sameUnwrappedSkipped++
			if runBytes+sameUnwrappedSkipped*len(sameUnwrapped) > maxEncoded && !isSpaceSplitBenignWordOrIdent3366(sameUnwrapped) {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
				stopped = true
			}
			continue
		}

		if !tableTracker.active && isPlainShortAlnumLine3502(line, allowBlankLines) {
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
			if runHasPrefix && len(run) > 0 {
				if len(run) >= 2 {
					if ctx == nil {
						ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
					}
					ctx.flushLines(run, runBytes, bridgedBlank)
					stopped = ctx.stopped
				}
				run = run[:0]
				runBytes = 0
				bridgedBlank = false
				runHasPrefix = false
			}
			if len(run) == 0 {
				if !hasPendingPlain {
					pendingPlain = line
					hasPendingPlain = true
					runHasPrefix = false
					continue
				}
				run = append(run, pendingPlain, line)
				runBytes = len(pendingPlain) + len(line)
				hasPendingPlain = false
				pendingPlain = ""
			} else {
				run = append(run, line)
				runBytes += len(line)
			}
			if len(run) == 16 && len(line) <= 4 && start <= rawLen && raw[lineStart:start] != "" {
				pat := raw[lineStart:start]
				if reps, nextPos := countRepeatingShortLine3445(raw, pat, start); reps >= 64 {
					logicalTotal := runBytes + reps*len(line)
					if logicalTotal > maxEncoded {
						recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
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
				hasPendingPlain = false
				pendingPlain = ""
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
				if len(run) >= 2 {
					if ctx == nil {
						ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
					}
					ctx.flushLines(run, runBytes, bridgedBlank)
					stopped = ctx.stopped
				}
				if len(run) > 0 {
					run = run[:0]
					runBytes = 0
					bridgedBlank = false
				}
				continue
			}
		}

		// Promote pending 1-line plain run before entering general table/prefix logic.
		if hasPendingPlain {
			run = append(run, pendingPlain)
			runBytes = len(pendingPlain)
			hasPendingPlain = false
			pendingPlain = ""
		}

		if tableTracker.active && tableTracker.mode == 1 && isASCIIGridBorderLine3502(line) {
			continue
		}
		if (hasPipe || hasTab) && flushTableCol == nil {
			if ctx == nil {
				ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
			}
			flushTableCol = func(col []string, colLen int) {
				ctx.flushLines(col, colLen, false)
			}
			onTableOverflow = func() {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
				ctx.stopped = true
			}
			skipTableTok = func(tok string) bool {
				return isUUIDShapeStrict(tok) || isGitSHAShape(tok) || isPureHexString(tok) || isDatedProtocolTag(tok) ||
					(allowBlankLines && (isKnownProviderIDPrefixToken(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) || isCamelCaseCodeIdentifier(tok)))
			}
		}
		if hasPipe && !isASCIIGridBorderLine3502(line) {
			if nCells, isTable, ovfB64 := splitMultilineTableCells3464(line, &tableCells); isTable {
				if sameUnwrappedSkipped > 0 {
					keepExtra := sameUnwrappedSkipped & 3
					for k := 0; k < keepExtra; k++ {
						run = append(run, sameUnwrapped)
						runBytes += len(sameUnwrapped)
					}
					sameUnwrappedSkipped = 0
				}
				sameUnwrapped, sameUnwrappedStreak = "", 0
				if len(run) >= 2 {
					ctx.flushLines(run, runBytes, bridgedBlank)
				}
				run, runBytes, bridgedBlank = run[:0], 0, false
				if tableTracker.active && tableTracker.mode != 1 {
					tableTracker.flushAll(&ctx.stopped, flushTableCol)
				}
				tableTracker.mode = 1
				tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, maxEncoded, &ctx.stopped, skipTableTok, flushTableCol, onTableOverflow)
				if !ctx.stopped && start <= rawLen {
					rowPat := raw[lineStart:start]
					if rowPat == tableTracker.lastRow {
						tableTracker.sameRowStreak++
						if tableTracker.sameRowStreak == 16 {
							start = tableTracker.collapseRepeatingTableRow3464(raw, rowPat, start, maxEncoded, &ctx.stopped, onTableOverflow)
						}
					} else {
						tableTracker.lastRow = rowPat
						tableTracker.sameRowStreak = 1
					}
				}
				stopped = ctx.stopped
				continue
			}
		}
		if hasTab {
			if nCells, isTable, ovfB64 := splitMultilineTSVCells3502(line, &tableCells); isTable {
				if sameUnwrappedSkipped > 0 {
					keepExtra := sameUnwrappedSkipped & 3
					for k := 0; k < keepExtra; k++ {
						run = append(run, sameUnwrapped)
						runBytes += len(sameUnwrapped)
					}
					sameUnwrappedSkipped = 0
				}
				sameUnwrapped, sameUnwrappedStreak = "", 0
				if len(run) >= 2 {
					ctx.flushLines(run, runBytes, bridgedBlank)
				}
				run, runBytes, bridgedBlank = run[:0], 0, false
				if tableTracker.active && tableTracker.mode != 2 {
					tableTracker.flushAll(&ctx.stopped, flushTableCol)
				}
				tableTracker.mode = 2
				tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, maxEncoded, &ctx.stopped, skipTableTok, flushTableCol, onTableOverflow)
				if !ctx.stopped && start <= rawLen {
					rowPat := raw[lineStart:start]
					if rowPat == tableTracker.lastRow {
						tableTracker.sameRowStreak++
						if tableTracker.sameRowStreak == 16 {
							start = tableTracker.collapseRepeatingTableRow3464(raw, rowPat, start, maxEncoded, &ctx.stopped, onTableOverflow)
						}
					} else {
						tableTracker.lastRow = rowPat
						tableTracker.sameRowStreak = 1
					}
				}
				stopped = ctx.stopped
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
			tableTracker.flushAll(&ctx.stopped, flushTableCol)
			stopped = ctx.stopped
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
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
			continue
		}
		if len(run) > 0 && lineHasPrefix != runHasPrefix {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
		}
		unwrapped := stripMultilineLineWrapperFast3432(trimmed)
		if sameUnwrappedStreak > 64 && unwrapped == sameUnwrapped && !strings.HasSuffix(unwrapped, "=") {
			sameUnwrappedSkipped++
			if runBytes+sameUnwrappedSkipped*len(unwrapped) > maxEncoded && !isSpaceSplitBenignWordOrIdent3366(unwrapped) {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
				stopped = true
			}
			continue
		}
		if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
			if !stopped && start <= rawLen {
				start = skipRepeatedNoOpUnit3464(raw, lineStart, start)
			}
			continue
		}
		if strings.IndexByte(unwrapped, '/') >= 0 && (isFastLowerSlashPath3502(unwrapped) || isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped)) {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
			continue
		}
		if isUUIDShapeStrict(unwrapped) || isGitSHAShape(unwrapped) || isPureHexString(unwrapped) || isDatedProtocolTag(unwrapped) ||
			(allowBlankLines && (isKnownProviderIDPrefixToken(unwrapped) || isSafeSnakeCaseCodeIdentifier3305(unwrapped) || isCamelCaseCodeIdentifier(unwrapped))) {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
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
					recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
					stopped = true
				}
				continue
			}
		} else {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped = unwrapped
			sameUnwrappedStreak = 1
		}
		run = append(run, unwrapped)
		runBytes += len(unwrapped)
		if strings.HasSuffix(unwrapped, "=") {
			if sameUnwrappedSkipped > 0 {
				keepExtra := sameUnwrappedSkipped & 3
				for k := 0; k < keepExtra; k++ {
					run = append(run, sameUnwrapped)
					runBytes += len(sameUnwrapped)
				}
				sameUnwrappedSkipped = 0
			}
			sameUnwrapped, sameUnwrappedStreak = "", 0
			if len(run) >= 2 {
				if ctx == nil {
					ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
				}
				ctx.flushLines(run, runBytes, bridgedBlank)
				stopped = ctx.stopped
			}
			run, runBytes, bridgedBlank = run[:0], 0, false
		}
	}
	if !stopped {
		if sameUnwrappedSkipped > 0 {
			keepExtra := sameUnwrappedSkipped & 3
			for k := 0; k < keepExtra; k++ {
				run = append(run, sameUnwrapped)
				runBytes += len(sameUnwrapped)
			}
		}
		if tableTracker.active && flushTableCol != nil {
			tableTracker.flushAll(&ctx.stopped, flushTableCol)
			stopped = ctx.stopped
		}
		if !stopped && len(run) >= 2 {
			if ctx == nil {
				ctx = &multilinePassCtx3502{raw: raw, maxEncoded: maxEncoded, depth: depth, trusted: trusted, slots: slots}
			}
			ctx.flushLines(run, runBytes, bridgedBlank)
		}
	}
	return sawBlank
}

// Compile-time 256-byte table mapping mixed-delimiter separator bytes to bit index 0..15.
const mixedSepBitIdx3502 = "" +
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x01\x02\x02\x02\x02\x0f\x0f" + // 0x00..0x0f (\t:1, \n\v\f\r:2)
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0x10..0x1f
	"\x00\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x06\x0b\x03\x07\x04" + // 0x20..0x2f (' ':0,+:6,,:11,-:3,.:7,/:4)
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x08\x09\x0c\x0e\x0d\x0f" + // 0x30..0x3f (::8,;:9,<:12,=:14,>:13)
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0x40..0x4f
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x05" + // 0x50..0x5f (_:5)
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0x60..0x6f
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0a\x0f\x0f\x0f" + // 0x70..0x7f (|:10)
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0x80..0x8f
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0x90..0x9f
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0xa0..0xaf
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0xb0..0xbf
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0xc0..0xcf
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0xd0..0xdf
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" + // 0xe0..0xef
	"\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f\x0f" // 0xf0..0xff

func shiftRight128(lo, hi uint64, drop uint) (uint64, uint64) {
	if drop == 0 {
		return lo, hi
	}
	if drop == 64 {
		return hi, 0
	}
	if drop < 64 {
		return (lo >> drop) | (hi << (64 - drop)), hi >> drop
	}
	if drop < 128 {
		return hi >> (drop - 64), 0
	}
	return 0, 0
}

func recomputeMixedSepKindMask3502(raw string, spans []uint64) uint32 {
	var mask uint32
	for k := 0; k+1 < len(spans); k++ {
		gapStart := int(uint32(spans[k]))
		gapEnd := int(spans[k+1] >> 32)
		for p := gapStart; p < gapEnd; p++ {
			mask |= uint32(1) << mixedSepBitIdx3502[raw[p]]
		}
	}
	return mask
}

func inspectMixedAlnumRange3502(
	raw string,
	spans []uint64,
	startIdx, endIdx int,
	allLowerNoEq bool,
	isBenignStructured bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
	chargedBenign *bool,
	chargedNonBenign *bool,
) bool {
	if st.stopped || endIdx-startIdx < 2 {
		return false
	}
	candBytes := 0
	for k := startIdx; k < endIdx; k++ {
		sp := spans[k]
		candBytes += int(uint32(sp)) - int(sp>>32)
	}
	if candBytes < 12 || candBytes > maxMixedDelimRunBytes3502 || candBytes%4 == 1 {
		return false
	}
	var stripStack [maxMixedDelimRunBytes3502]byte
	dst := stripStack[:0]
	for k := startIdx; k < endIdx; k++ {
		sp := spans[k]
		dst = append(dst, raw[int(sp>>32):int(uint32(sp))]...)
	}
	n := len(dst)
	if n > 12 && n%4 == 3 && dst[n-1] == '=' && dst[n-2] != '=' {
		n--
		dst = dst[:n]
	}
	if n < 12 || n%4 == 1 {
		return false
	}
	padLen := 0
	if dst[n-1] == '=' {
		padLen = 1
		if n >= 2 && dst[n-2] == '=' {
			padLen = 2
		}
		if n%4 != 0 {
			return false
		}
	}
	dataLen := n - padLen
	if dataLen < 4 {
		return false
	}
	if allLowerNoEq && isLowerBytesBase64DecodeSkip3502(dst) {
		return false
	}

	// Single-pass stack-local RFC 4648 validation + decode using const
	// b64ValConst3502 so benign probes incur zero heap allocations and zero
	// per-byte TSAN instrumentation under Go -race.
	var decStack [maxMixedDelimRunBytes3502*3/4 + 4]byte
	var printStack [maxMixedDelimRunBytes3502*3/4 + 4]byte
	written := 0
	zeroCnt := 0
	printCnt := 0
	hasAt := false
	dotCnt := 0
	hasStdSym := false
	hasURLSym := false
	di := 0
	for ; di+4 <= dataLen; di += 4 {
		c0, c1, c2, c3 := dst[di], dst[di+1], dst[di+2], dst[di+3]
		v0, v1, v2, v3 := b64ValConst3502[c0], b64ValConst3502[c1], b64ValConst3502[c2], b64ValConst3502[c3]
		comb := v0 | v1 | v2 | v3
		if comb >= 64 {
			return false
		}
		if comb >= 62 {
			if c0 == '+' || c0 == '/' || c1 == '+' || c1 == '/' || c2 == '+' || c2 == '/' || c3 == '+' || c3 == '/' {
				hasStdSym = true
			}
			if c0 == '-' || c0 == '_' || c1 == '-' || c1 == '_' || c2 == '-' || c2 == '_' || c3 == '-' || c3 == '_' {
				hasURLSym = true
			}
		}
		b0 := (v0 << 2) | (v1 >> 4)
		b1 := ((v1 & 0x0f) << 4) | (v2 >> 2)
		b2 := ((v2 & 0x03) << 6) | v3
		decStack[written] = b0
		decStack[written+1] = b1
		decStack[written+2] = b2
		written += 3
		if b0 == 0 {
			zeroCnt++
		} else if !allLowerNoEq && ((b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r') {
			printStack[printCnt] = b0
			printCnt++
			if b0 == '@' {
				hasAt = true
			} else if b0 == '.' {
				dotCnt++
			}
		}
		if b1 == 0 {
			zeroCnt++
		} else if !allLowerNoEq && ((b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r') {
			printStack[printCnt] = b1
			printCnt++
			if b1 == '@' {
				hasAt = true
			} else if b1 == '.' {
				dotCnt++
			}
		}
		if b2 == 0 {
			zeroCnt++
		} else if !allLowerNoEq && ((b2 >= 0x20 && b2 <= 0x7e) || b2 == '\t' || b2 == '\n' || b2 == '\r') {
			printStack[printCnt] = b2
			printCnt++
			if b2 == '@' {
				hasAt = true
			} else if b2 == '.' {
				dotCnt++
			}
		}
	}
	if rem := dataLen - di; rem > 0 {
		if rem == 1 {
			return false
		}
		c0, c1 := dst[di], dst[di+1]
		v0, v1 := b64ValConst3502[c0], b64ValConst3502[c1]
		if (v0 | v1) >= 64 {
			return false
		}
		if c0 == '+' || c0 == '/' || c1 == '+' || c1 == '/' {
			hasStdSym = true
		}
		if c0 == '-' || c0 == '_' || c1 == '-' || c1 == '_' {
			hasURLSym = true
		}
		b0 := (v0 << 2) | (v1 >> 4)
		decStack[written] = b0
		written++
		if b0 == 0 {
			zeroCnt++
		} else if !allLowerNoEq && ((b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r') {
			printStack[printCnt] = b0
			printCnt++
			if b0 == '@' {
				hasAt = true
			} else if b0 == '.' {
				dotCnt++
			}
		}
		if rem == 3 {
			c2 := dst[di+2]
			v2 := b64ValConst3502[c2]
			if v2 >= 64 {
				return false
			}
			if c2 == '+' || c2 == '/' {
				hasStdSym = true
			}
			if c2 == '-' || c2 == '_' {
				hasURLSym = true
			}
			b1 := ((v1 & 0x0f) << 4) | (v2 >> 2)
			decStack[written] = b1
			written++
			if b1 == 0 {
				zeroCnt++
			} else if !allLowerNoEq && ((b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r') {
				printStack[printCnt] = b1
				printCnt++
				if b1 == '@' {
					hasAt = true
				} else if b1 == '.' {
					dotCnt++
				}
			}
		}
	}
	if (hasStdSym && hasURLSym) || written == 0 {
		return false
	}

	if isBenignStructured {
		if !*chargedBenign {
			if st.benignProbes >= maxMixedDelimBenignProbes3502 {
				return false
			}
			st.benignProbes++
			*chargedBenign = true
		}
	} else if !*chargedNonBenign {
		st.nonBenignProbes++
		*chargedNonBenign = true
		if st.nonBenignProbes > maxMixedDelimProbes3502 {
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			st.stopped = true
			return false
		}
	}
	if !isBenignStructured {
		st.totalDecoded += written
		if st.totalDecoded > maxMixedDelimDecodedBytes3502 {
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			st.stopped = true
			return false
		}
	}
	dec := decStack[:written]
	if zeroCnt == 0 && utf8.Valid(dec) {
		copy(st.decBuf[:written], dec)
		if isValidAuditableTextBytes(st.decBuf[:written]) {
			decCopy := append([]byte(nil), dec...)
			inspectDecodedBase64Bytes(string(dst), decCopy, depth, trusted, slots)
			return true
		}
	}
	if !allLowerNoEq && (zeroCnt*4 >= written || (written >= 10 && ((dec[0] == 0xff && dec[1] == 0xfe) || (dec[0] == 0xfe && dec[1] == 0xff) || (dec[0] == 0x00 && dec[1] == 0x00)))) {
		copy(st.decBuf[:written], dec)
		if _, ok16 := decodeUTF16TextIfLikely(st.decBuf[:written]); ok16 {
			decCopy := append([]byte(nil), dec...)
			inspectDecodedBase64Bytes(string(dst), decCopy, depth, trusted, slots)
			return true
		}
		if _, ok32 := decodeUTF32TextIfLikely(st.decBuf[:written]); ok32 {
			decCopy := append([]byte(nil), dec...)
			inspectDecodedBase64Bytes(string(dst), decCopy, depth, trusted, slots)
			return true
		}
	}
	mLen := min(written, 16)
	copy(st.decBuf[:mLen], dec[:mLen])
	if hasBinaryFileMagic(st.decBuf[:mLen]) {
		if trusted != nil {
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw))
		}
		decCopy := append([]byte(nil), dec...)
		inspectDecodedBase64Bytes(string(dst), decCopy, depth, trusted, slots)
		return true
	}
	if !allLowerNoEq && written >= 6 && written <= maxPrintableRunTotalBytes && printCnt < written &&
		(printCnt >= 11 || (printCnt >= 6 && hasAt) || (printCnt >= 8 && (printCnt*4 >= written*3 || dotCnt >= 3))) {
		stripped := string(printStack[:printCnt])
		if authTokenHasDirectLowRatioSecretOrPII3378(stripped) {
			appendReadOnlyTextSlot(stripped, true, slots)
		}
	}
	return false
}
