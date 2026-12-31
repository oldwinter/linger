package privacy

import (
	"encoding/base64"
	"strings"
)

// appendSpaceSplitBase64Slots3464 implements single-line horizontal-space
// Base64 reassembly with leading-word trimming on benign '+' chains, trailing
// assignment token stripping (x="1"), HTTP header tail inspection, fast-abort
// on large DoS payloads, and zero-allocation benign run memoization.
func appendSpaceSplitBase64Slots3464(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(raw) < 13 || (strings.IndexByte(raw, ' ') < 0 && strings.IndexByte(raw, '\t') < 0) {
		return
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var runBacking [16]string
	run := runBacking[:0]
	var noPlusBacking [16]string
	noPlusScratch := noPlusBacking[:0]
	var benignCache benignRunCache3464
	var rawScratch []byte
	var decodeScratch []byte
	runBytes := 0
	runStartPos := -1
	runEndPos := 0
	runNextByte := byte(0)
	runHasPlus := false
	runsChecked := 0
	totalDecoded := 0
	budgetExhausted := false
	runCharged := false

	inspectCandidateSlice := func(sub []string, subLen int, nextByte byte, forcePrecheck bool) {
		if len(sub) < 2 || subLen < 12 || budgetExhausted {
			return
		}
		allOrdinaryProse := true
		allWordOrIdent := true
		leadBullet := len(sub) >= 2 && (sub[0] == "-" || sub[0] == "+")
		allWordOrIdentAfterLeadBullet := leadBullet
		allSingleCaseOrBenign := true
		allBenignOrSimpleIdent := true
		wordOrIdentCount := 0
		hasPadOrStdSym := false
		hasPadOrStdSymAfterLeadBullet := false
		var prevTok string
		var prevOrd, prevWord, prevPad, prevStruct, prevSingle, prevSimple bool
		for idx, tok := range sub {
			var ord, wordOrIdent, tokHasPadOrStd, structAlpha, singleCase, simpleIdent bool
			if idx > 1 && tok == prevTok {
				ord, wordOrIdent, tokHasPadOrStd = prevOrd, prevWord, prevPad
				structAlpha, singleCase, simpleIdent = prevStruct, prevSingle, prevSimple
			} else {
				ord = isOrdinaryProseWord(tok)
				wordOrIdent = isSpaceSplitBenignWordOrIdent3366(tok)
				tokHasPadOrStd = strings.ContainsAny(tok, "+/=")
				if !wordOrIdent {
					structAlpha = isBenignStructuredAlphaWord3386(tok)
					if !structAlpha {
						singleCase = isSingleCaseWordDigitToken3378(tok)
						simpleIdent = isSimpleStructuredIdentToken3378(tok)
					}
				}
				prevTok = tok
				prevOrd, prevWord, prevPad = ord, wordOrIdent, tokHasPadOrStd
				prevStruct, prevSingle, prevSimple = structAlpha, singleCase, simpleIdent
			}
			if !ord {
				allOrdinaryProse = false
			}
			if !wordOrIdent {
				allWordOrIdent = false
			}
			if tokHasPadOrStd {
				hasPadOrStdSym = true
			}
			if idx == 0 && leadBullet {
				continue
			}
			if tokHasPadOrStd {
				hasPadOrStdSymAfterLeadBullet = true
			}
			if wordOrIdent {
				wordOrIdentCount++
			} else if structAlpha {
				allWordOrIdentAfterLeadBullet = false
				wordOrIdentCount++
			} else {
				allWordOrIdentAfterLeadBullet = false
				if !singleCase {
					allSingleCaseOrBenign = false
				}
				if !simpleIdent {
					allBenignOrSimpleIdent = false
				}
			}
		}
		narrow := isNarrowBase64Stack3366(sub, subLen)
		if !forcePrecheck && allOrdinaryProse && !narrow {
			return
		}
		if !forcePrecheck && allWordOrIdent && !hasPadOrStdSym && !narrow && !shouldPrecheckWordOrIdentRun3386(sub) {
			return
		}
		if subLen > maxEncoded {
			budgetExhausted = true
			if !allWordOrIdent {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			}
			return
		}
		if !isDecodableBase64Slices3366(sub, subLen) {
			return
		}

		benignStructuredRun := !hasPadOrStdSymAfterLeadBullet && !narrow &&
			(allSingleCaseOrBenign || (allBenignOrSimpleIdent && wordOrIdentCount > 0))
		precheckBenign := forcePrecheck || allOrdinaryProse || isBenignPlusCodeRun3366(sub) ||
			isBenignKeywordLedPlusCodeRun3445(sub) ||
			isBenignSpaceSplitTrailingEqRunShape3445(sub, nextByte) ||
			isBenignHTTPHeaderDelimRun3445(sub) || isBenignRootSlashDirectiveRun3464(sub) ||
			(allWordOrIdent && !hasPadOrStdSym && !narrow) ||
			(allWordOrIdentAfterLeadBullet && !hasPadOrStdSymAfterLeadBullet && !narrow) || benignStructuredRun
		if !precheckBenign && !runCharged {
			if runsChecked >= maxSpaceSplitB64Runs3366 {
				budgetExhausted = true
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				return
			}
			runsChecked++
			runCharged = true
		}

		var decoded []byte
		var ok bool
		rawScratch, decoded, ok = decodeBase64SlicesInto3366(sub, subLen, rawScratch, decodeScratch)
		decodeScratch = decoded
		if !ok {
			return
		}

		isAuditable := isValidAuditableTextBytes(decoded)
		isUTF16 := false
		if !isAuditable {
			_, isUTF16 = decodeUTF16TextIfLikely(decoded)
		}
		isUTF32 := false
		if !isAuditable && !isUTF16 {
			_, isUTF32 = decodeUTF32TextIfLikely(decoded)
		}
		trustBin := !isAuditable && !isUTF16 && !isUTF32 &&
			((forcePrecheck && (hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded))) ||
				(!forcePrecheck && shouldTrustSpaceSplitBinary3366(sub, nextByte, decoded, hasPadOrStdSym, allWordOrIdent, allOrdinaryProse)))

		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin && !hasPrintableTextRun3366(decoded) {
				appendStrippedPrintableBase64Slot3378(decoded, depth, slots)
				return
			}
			if !runCharged {
				if runsChecked >= maxSpaceSplitB64Runs3366 {
					budgetExhausted = true
					recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
					return
				}
				runsChecked++
				runCharged = true
			}
		}

		totalDecoded += len(decoded)
		if totalDecoded > maxMultimodalBase64InspectBytes {
			budgetExhausted = true
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			return
		}

		runTrusted := opaqueTokenChecker(nil)
		if trustBin && trusted != nil {
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw))
		} else if isAuditable || isUTF16 || isUTF32 {
			runTrusted = trusted
		}
		inspectDecodedBase64Bytes(string(rawScratch), decoded, depth, runTrusted, slots)
	}

	flushSlice := func(full []string, fullLen int, nextByte byte) {
		if len(full) < 2 || fullLen < 12 || budgetExhausted {
			return
		}
		if isFastBenignLowercaseNarrowStack3432(full) {
			return
		}
		runCharged = false
		if isBenignPlusCodeRun3366(full) || isBenignKeywordLedPlusCodeRun3445(full) {
			inspectCandidateSlice(full, fullLen, nextByte, false)
			return
		}

		hasNonProse := false
		allNarrow4 := len(full) >= 8
		firstLen := len(full[0])
		uniformW58 := len(full) >= 8 && fullLen >= 60 && firstLen >= 5 && firstLen <= maxWideTitleCaseStackWidth3386
		for idx, tok := range full {
			if len(tok) > 4 {
				allNarrow4 = false
			}
			if uniformW58 && ((idx < len(full)-1 && len(tok) != firstLen) || (idx == len(full)-1 && len(tok) > firstLen)) {
				uniformW58 = false
			}
			if !isOrdinaryProseWord(tok) {
				hasNonProse = true
				break
			}
		}
		if !hasNonProse && !allNarrow4 && !uniformW58 {
			if _, _, okTitle := findTitle4Subspan3464(full); !okTitle {
				return
			}
		}

		trimStart := 0
		for trimStart < len(full) && ((isSpaceSplitBenignWordOrIdent3366(full[trimStart]) && !strings.ContainsAny(full[trimStart], "+/=")) ||
			(trimStart == 0 && (full[0] == "-" || full[0] == "+"))) {
			trimStart++
		}
		if trimStart > 0 && trimStart < len(full) {
			if full[trimStart] == "+" && isBenignPlusCodeRun3366(full[trimStart-1:]) {
				sub := full[trimStart-1:]
				inspectCandidateSlice(sub, sumTokenLens3432(sub), nextByte, false)
				return
			}
			if isBenignPlusCodeRun3366(full[trimStart:]) {
				sub := full[trimStart:]
				inspectCandidateSlice(sub, sumTokenLens3432(sub), nextByte, false)
				return
			}
		}
		trimStartExt := trimStart
		for trimStartExt < len(full) &&
			(isSpaceSplitBenignWordOrIdent3366(full[trimStartExt]) ||
				isBenignStructuredAlphaWord3378(full[trimStartExt]) ||
				isSimpleStructuredIdentToken3378(full[trimStartExt])) &&
			!strings.ContainsAny(full[trimStartExt], "+/=") {
			trimStartExt++
		}
		if trimStartExt == len(full) {
			if (full[0] == "-" || full[0] == "+") && len(full) >= 3 {
				inspectCandidateSlice(full[1:], fullLen-len(full[0]), nextByte, false)
			}
			if isDecodableBase64Slices3366(full, fullLen) {
				inspectCandidateSlice(full, fullLen, nextByte, false)
			}
			if !budgetExhausted {
				if tStart, tEnd, ok := findTitle4Subspan3464(full); ok && (tStart > 0 || tEnd < len(full) || len(full) < 8) {
					subNext := byte(0)
					if tEnd == len(full) {
						subNext = nextByte
					}
					inspectCandidateSlice(full[tStart:tEnd], (tEnd-tStart)*4, subNext, true)
				}
			}
			if !budgetExhausted {
				if pStart, pEnd, ok := findProseTrimBounds3386(full); ok {
					spans, nSpans := buildTrimmedSubSliceSpans3386(full, pStart, pStart, pStart, pEnd)
					for idx := 0; idx < nSpans && !budgetExhausted; idx++ {
						sub := full[spans[idx].start:spans[idx].end]
						subNext := byte(0)
						if spans[idx].end == len(full) {
							subNext = nextByte
						}
						inspectCandidateSlice(sub, sumTokenLens3432(sub), subNext, false)
					}
				}
			}
			return
		}
		trimStartAfterWord := trimStartExt
		for trimStartAfterWord > trimStart &&
			!isSpaceSplitBenignWordOrIdent3366(full[trimStartAfterWord-1]) &&
			!isBenignStructuredAlphaWord3378(full[trimStartAfterWord-1]) {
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
			for idx := 0; idx < nSpans && !budgetExhausted; idx++ {
				sub := full[spans[idx].start:spans[idx].end]
				subNext := byte(0)
				if spans[idx].end == len(full) {
					subNext = nextByte
				}
				inspectCandidateSlice(sub, sumTokenLens3432(sub), subNext, false)
			}
			if isDecodableBase64Slices3366(full, fullLen) {
				inspectCandidateSlice(full, fullLen, nextByte, false)
			}
		} else {
			inspectCandidateSlice(full, fullLen, nextByte, false)
		}
		if !budgetExhausted && len(full) >= 3 && isBenignHTTPHeaderDelimRun3445(full) {
			inspectCandidateSlice(full[1:], fullLen-len(full[0]), nextByte, true)
		}
		if !budgetExhausted {
			if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, nextByte); pCount > 0 {
				for idx := 0; idx < pCount && !budgetExhausted; idx++ {
					sub := full[pSpans[idx].start:pSpans[idx].end]
					subNext := byte(0)
					if pSpans[idx].end == len(full) {
						subNext = nextByte
					}
					inspectCandidateSlice(sub, sumTokenLens3432(sub), subNext, false)
				}
			}
		}
	}

	flushPlusChain := func(seq []string, nextByte byte) {
		if budgetExhausted {
			return
		}
		var noPlusLen int
		noPlusScratch, noPlusLen = stripStandalonePlusInto3464(seq, noPlusScratch)
		if len(noPlusScratch) < 2 || noPlusLen < 12 {
			return
		}
		if !isBenignPlusCodeRun3366(seq) && !isBenignKeywordLedPlusCodeRun3445(seq) {
			flushSlice(noPlusScratch, noPlusLen, nextByte)
			return
		}
		if shouldPrecheckWordOrIdentRun3386(noPlusScratch) {
			inspectCandidateSlice(noPlusScratch, noPlusLen, nextByte, true)
			trimLen := noPlusLen
			limit := min(3, len(noPlusScratch)-2)
			for k := 1; k <= limit && !budgetExhausted; k++ {
				trimLen -= len(noPlusScratch[k-1])
				if trimLen < 12 {
					break
				}
				inspectCandidateSlice(noPlusScratch[k:], trimLen, nextByte, true)
			}
		}
	}

	flushRun := func() {
		nextByte := runNextByte
		hasPlus := runHasPlus
		rStart := runStartPos
		rEnd := runEndPos
		runNextByte = 0
		runHasPlus = false
		runStartPos = -1
		runEndPos = 0
		if len(run) < 2 || runBytes < 12 {
			run = run[:0]
			runBytes = 0
			return
		}
		full := run
		fullLen := runBytes
		run = run[:0]
		runBytes = 0
		var rawRun string
		if rStart >= 0 && rEnd > rStart && rEnd <= len(raw) {
			rawRun = raw[rStart:rEnd]
			if benignCache.contains(rawRun, nextByte) {
				return
			}
		}
		slotsBefore := len(*slots)
		runsBefore := runsChecked
		decBefore := totalDecoded
		flushSlice(full, fullLen, nextByte)
		trimmedAssign := len(full) >= 3 && isBenignTrailingEqAssignToken3464(full[len(full)-1], nextByte)
		if trimmedAssign && !budgetExhausted {
			prefix := full[:len(full)-1]
			flushSlice(prefix, fullLen-len(full[len(full)-1]), 0)
		}
		if hasPlus && !budgetExhausted {
			flushPlusChain(full, nextByte)
			if trimmedAssign && !budgetExhausted {
				flushPlusChain(full[:len(full)-1], 0)
			}
		}
		if rawRun != "" && !budgetExhausted && len(*slots) == slotsBefore && runsChecked == runsBefore && totalDecoded == decBefore {
			benignCache.record(rawRun, nextByte)
		}
	}

	var chunk [4096]byte
	chunkStart, chunkEnd := 0, 0
	lineStart := 0
	lineSlotsBefore := len(*slots)
	lineRunsBefore := runsChecked
	lineDecBefore := totalDecoded
	n := len(raw)
	for i := 0; i < n && !budgetExhausted; {
		if i >= chunkEnd {
			chunkStart = i
			chunkEnd = i + copy(chunk[:], raw[i:])
		}
		c := chunk[i-chunkStart]
		if c == ' ' || c == '\t' {
			i++
			continue
		}
		if c == '\n' || c == '\r' || !isEmbeddedBase64Byte(c) {
			if len(run) >= 2 && runBytes >= 12 {
				flushRun()
			} else {
				run, runBytes, runNextByte, runHasPlus, runStartPos, runEndPos = run[:0], 0, 0, false, -1, 0
			}
			i++
			if c == '\n' {
				if !budgetExhausted && len(*slots) == lineSlotsBefore && runsChecked == lineRunsBefore && totalDecoded == lineDecBefore {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
						chunkStart, chunkEnd = 0, 0
					}
				}
				lineStart = i
				lineSlotsBefore = len(*slots)
				lineRunsBefore = runsChecked
				lineDecBefore = totalDecoded
			}
			continue
		}
		start := i
		hasSlash := false
		for i < n {
			if i >= chunkEnd {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			}
			ch := chunk[i-chunkStart]
			if !isEmbeddedBase64Byte(ch) {
				break
			}
			if ch == '/' {
				hasSlash = true
			}
			i++
		}
		tok := raw[start:i]
		var afterCh byte
		if i < n {
			if i >= chunkEnd {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			}
			afterCh = chunk[i-chunkStart]
		}
		if i < n && afterCh != ' ' && afterCh != '\t' && afterCh != '\n' && afterCh != '\r' {
			if tok[len(tok)-1] == '=' && isCompactBase64Token(tok) && len(tok) > strings.Count(tok, "=") {
				if len(run) == 0 {
					runStartPos = start
				}
				runEndPos = i
				run = append(run, tok)
				runBytes += len(tok)
				runNextByte = afterCh
			}
			if len(run) >= 2 && runBytes >= 12 {
				flushRun()
			} else {
				run, runBytes, runNextByte, runHasPlus, runStartPos, runEndPos = run[:0], 0, 0, false, -1, 0
			}
			continue
		}
		if !isCompactBase64Token(tok) || (!isAlphaNum(tok[0]) && (isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok))) ||
			(hasSlash && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
			if len(run) >= 2 && runBytes >= 12 {
				flushRun()
			} else {
				run, runBytes, runNextByte, runHasPlus, runStartPos, runEndPos = run[:0], 0, 0, false, -1, 0
			}
			continue
		}
		if tok == "+" {
			runHasPlus = true
		}
		if len(run) == 0 {
			runStartPos = start
		}
		runEndPos = i
		run = append(run, tok)
		runBytes += len(tok)
		if tok[len(tok)-1] == '=' {
			if len(run) >= 2 && runBytes >= 12 {
				flushRun()
			} else {
				run, runBytes, runNextByte, runHasPlus, runStartPos, runEndPos = run[:0], 0, 0, false, -1, 0
			}
		} else if len(run) == 16 && len(tok) <= 64 && run[0] == tok && (afterCh == ' ' || afterCh == '\t') {
			allSame := true
			for k := 1; k < 16; k++ {
				if run[k] != tok {
					allSame = false
					break
				}
			}
			if allSame {
				patEnd := i
				for patEnd < n && (raw[patEnd] == ' ' || raw[patEnd] == '\t') {
					patEnd++
				}
				pat := raw[start:patEnd]
				if len(pat) <= 80 && patEnd+len(pat) <= n {
					reps := 0
					pos := patEnd
					for pos+len(pat) <= n && raw[pos:pos+len(pat)] == pat {
						reps++
						pos += len(pat)
					}
					if reps >= 16 {
						logicalTotal := runBytes + reps*len(tok)
						if logicalTotal > maxEncoded {
							if !isSpaceSplitBenignWordOrIdent3366(tok) &&
								!isBenignPlusCodeToken3366(tok) &&
								!isBenignPlusGluedTokenFast3464(tok) {
								budgetExhausted = true
								recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
								break
							}
						}
						keep := 16 + (reps % 4)
						if len(tok) <= 4 {
							keep = 48 + (reps % 4)
						}
						for k := 0; k < keep; k++ {
							run = append(run, tok)
						}
						runBytes += keep * len(tok)
						runEndPos = pos
						i = pos
						chunkStart, chunkEnd = 0, 0
					}
				}
			}
		}
	}
	if len(run) >= 2 && runBytes >= 12 && !budgetExhausted {
		flushRun()
	}
}
