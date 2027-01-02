package privacy

import (
	"encoding/base64"
	"strings"
)

// appendSpaceSplitBase64Slots3464 implements single-line horizontal-space
// Base64 reassembly with leading-word trimming on benign '+' chains, trailing
// assignment token stripping (x="1"), HTTP header tail inspection, fast-abort
// on large DoS payloads, and zero-allocation benign run memoization.
func appendSpaceSplitBase64Slots3464(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot, masks ...*bytePresenceMask3668) {
	if len(raw) < 13 {
		return
	}
	mask := firstByteMask3668(masks)
	var hasSpace, hasTab bool
	if mask != nil {
		hasSpace = mask.hasByte(' ')
		hasTab = mask.hasByte('\t')
	} else {
		hasSpace = strings.IndexByte(raw, ' ') >= 0
		hasTab = strings.IndexByte(raw, '\t') >= 0
	}
	if !hasSpace && !hasTab {
		return
	}
	singleSep := byte(0)
	if hasSpace && !hasTab {
		singleSep = ' '
	} else if hasTab && !hasSpace {
		singleSep = '\t'
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var runBacking [16]string
	run := runBacking[:0]
	var noPlusBacking [16]string
	noPlusScratch := noPlusBacking[:0]
	var benignCache benignRunCache3464
	var pCollapse *periodicCollapse3502
	var simpleStream *simpleLowerWordDigitStream3595
	var rawScratch []byte
	var decodeScratch []byte
	runBytes := 0
	runStartPos := -1
	runEndPos := 0
	runNextByte := byte(0)
	runHasPlus := false
	runHasSepTok := false
	runAllSimple := true
	runsChecked := 0
	totalDecoded := 0
	budgetExhausted := false
	runCharged := false
	runTrustBinHit := false
	runDecodedBytes := 0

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
			needClassify := allOrdinaryProse || allWordOrIdent || allWordOrIdentAfterLeadBullet ||
				allSingleCaseOrBenign || allBenignOrSimpleIdent
			if !needClassify {
				if !hasPadOrStdSym || (idx > 0 && !hasPadOrStdSymAfterLeadBullet) {
					if hasBase64PadOrStdSym3502(tok) {
						hasPadOrStdSym = true
						if idx > 0 || !leadBullet {
							hasPadOrStdSymAfterLeadBullet = true
						}
					}
				}
				if hasPadOrStdSym && (!leadBullet || hasPadOrStdSymAfterLeadBullet) {
					break
				}
				continue
			}
			var ord, wordOrIdent, tokHasPadOrStd, structAlpha, singleCase, simpleIdent bool
			if idx > 1 && tok == prevTok {
				ord, wordOrIdent, tokHasPadOrStd = prevOrd, prevWord, prevPad
				structAlpha, singleCase, simpleIdent = prevStruct, prevSingle, prevSimple
			} else {
				if allOrdinaryProse {
					ord = isOrdinaryProseWord(tok)
				}
				wordOrIdent = isSpaceSplitBenignWordOrIdent3366(tok)
				tokHasPadOrStd = hasBase64PadOrStdSym3502(tok)
				if !wordOrIdent {
					if allBenignOrSimpleIdent {
						structAlpha = isBenignStructuredAlphaWord3386(tok)
					}
					if !structAlpha {
						if allSingleCaseOrBenign {
							singleCase = isSingleCaseWordDigitToken3378(tok)
						}
						if allBenignOrSimpleIdent {
							simpleIdent = isSimpleStructuredIdentToken3378(tok) || isBenignStructuredCSVToken3502(tok)
						}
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
			isBenignStandaloneSlashRun3502(sub) ||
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
		effectiveHasPadOrStd := hasPadOrStdSym
		effectiveAllWordOrIdent := allWordOrIdent || benignStructuredRun
		if leadBullet && allWordOrIdentAfterLeadBullet && !hasPadOrStdSymAfterLeadBullet && !narrow {
			effectiveHasPadOrStd = false
			effectiveAllWordOrIdent = true
		}
		trustBin := !isAuditable && !isUTF16 && !isUTF32 &&
			((forcePrecheck && (hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded))) ||
				(!forcePrecheck && shouldTrustSpaceSplitBinary3366(sub, nextByte, decoded, effectiveHasPadOrStd, effectiveAllWordOrIdent, allOrdinaryProse)))

		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin {
				if hasPrintableTextRun3366(decoded) {
					inspectDecodedBase64Bytes(string(rawScratch), decoded, depth, nil, slots)
				} else {
					appendStrippedPrintableBase64Slot3378(decoded, depth, slots)
				}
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

		runDecodedBytes += len(decoded)
		totalDecoded += len(decoded)
		if totalDecoded > maxMultimodalBase64InspectBytes {
			budgetExhausted = true
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			return
		}

		runTrusted := opaqueTokenChecker(nil)
		if trustBin && trusted != nil {
			runTrustBinHit = true
			if recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw)) {
				budgetExhausted = true
				return
			}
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
		runTrustBinHit = false
		runDecodedBytes = 0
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
			!isShortUpperDigitBase64Chunk3595(full[trimStartExt]) &&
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
				if leadEnd, tailLen, pascalCount := findPascalSuffix3502(full); pascalCount > 0 {
					if leadEnd > 0 && tailLen >= 12 {
						inspectCandidateSlice(full[leadEnd:], tailLen, nextByte, true)
					}
					if pascalCount >= 2 && !budgetExhausted {
						if filt, filtLen, ok := filterPascalInterleaved3502(full, leadEnd); ok {
							inspectCandidateSlice(filt, filtLen, nextByte, true)
						}
					}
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
			if !budgetExhausted && fullLen <= 4096 {
				probeDelimRunMixedB64Seps3502(full, fullLen, depth, trusted, slots)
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
			// Never leave a dangling standalone "+" operator at the end after
			// trimming its right-hand prose word (e.g. "... image + prompt").
			for trimEnd < len(full) && trimEnd > trimStart && full[trimEnd-1] == "+" {
				trimEnd--
			}
		}
		stopRetries := func() bool {
			return budgetExhausted || (fullLen >= 4096 && (runTrustBinHit || runDecodedBytes >= fullLen*2))
		}
		if trimStart > 0 || trimStartExt > 0 || trimEnd < len(full) {
			spans, nSpans := buildTrimmedSubSliceSpans3386(full, trimStart, trimStartAfterWord, trimStartExt, trimEnd)
			for idx := 0; idx < nSpans && !stopRetries(); idx++ {
				sub := full[spans[idx].start:spans[idx].end]
				subNext := byte(0)
				if spans[idx].end == len(full) {
					subNext = nextByte
				}
				inspectCandidateSlice(sub, sumTokenLens3432(sub), subNext, false)
			}
			if !stopRetries() && isDecodableBase64Slices3366(full, fullLen) {
				inspectCandidateSlice(full, fullLen, nextByte, false)
			}
		} else {
			inspectCandidateSlice(full, fullLen, nextByte, false)
		}
		if !budgetExhausted && len(full) >= 3 && isBenignHTTPHeaderDelimRun3445(full) {
			inspectCandidateSlice(full[1:], fullLen-len(full[0]), nextByte, true)
		}
		if !stopRetries() {
			if leadEnd, tailLen, pascalCount := findPascalSuffix3502(full); pascalCount > 0 {
				if leadEnd > 0 && tailLen >= 12 {
					inspectCandidateSlice(full[leadEnd:], tailLen, nextByte, true)
				}
				if pascalCount >= 2 && !stopRetries() {
					if filt, filtLen, ok := filterPascalInterleaved3502(full, leadEnd); ok {
						inspectCandidateSlice(filt, filtLen, nextByte, true)
					}
				}
			}
		}
		if !stopRetries() {
			if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, nextByte); pCount > 0 {
				for idx := 0; idx < pCount && !stopRetries(); idx++ {
					sub := full[pSpans[idx].start:pSpans[idx].end]
					subNext := byte(0)
					if pSpans[idx].end == len(full) {
						subNext = nextByte
					}
					inspectCandidateSlice(sub, sumTokenLens3432(sub), subNext, false)
				}
			}
		}
		if !stopRetries() && fullLen <= 4096 {
			probeDelimRunMixedB64Seps3502(full, fullLen, depth, trusted, slots)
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
		if pCollapse != nil {
			pCollapse.reset()
		}
		if simpleStream != nil && simpleStream.active {
			simpleStream.finish(slots)
			run = run[:0]
			runBytes = 0
			runNextByte = 0
			runHasPlus = false
			runHasSepTok = false
			runAllSimple = true
			runStartPos = -1
			runEndPos = 0
			return
		}
		nextByte := runNextByte
		hasPlus := runHasPlus
		hasSepTok := runHasSepTok
		allSimple := runAllSimple
		rStart := runStartPos
		rEnd := runEndPos
		runNextByte = 0
		runHasPlus = false
		runHasSepTok = false
		runAllSimple = true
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
		if allSimple && !hasPlus && !hasSepTok && nextByte == 0 && fullLen <= 4096 {
			if inspectSimpleLowerWordDigitSliceFast3595(full, fullLen, slots) {
				return
			}
		}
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
		sepTokCount := 0
		firstSepIdx := -1
		hasMultiCharSepTok := false
		hasMultiCharNonSep := false
		noSepLen := 0
		if hasSepTok {
			noPlusScratch = noPlusScratch[:0]
			for idx, tok := range full {
				if isPureB64SepToken3502(tok) {
					sepTokCount++
					if firstSepIdx < 0 {
						firstSepIdx = idx
					}
					if len(tok) >= 2 {
						hasMultiCharSepTok = true
					}
					continue
				}
				if len(tok) >= 2 {
					hasMultiCharNonSep = true
				}
				noPlusScratch = append(noPlusScratch, tok)
				noSepLen += len(tok)
			}
		}
		skipRawFull := hasMultiCharSepTok || (sepTokCount >= 2 && hasMultiCharNonSep)
		if !skipRawFull {
			flushSlice(full, fullLen, nextByte)
		}
		trimmedAssign := len(full) >= 3 && isBenignTrailingEqAssignToken3464(full[len(full)-1], nextByte)
		if !skipRawFull && trimmedAssign && !budgetExhausted {
			prefix := full[:len(full)-1]
			flushSlice(prefix, fullLen-len(full[len(full)-1]), 0)
		}
		if hasPlus && !skipRawFull && !budgetExhausted {
			flushPlusChain(full, nextByte)
			if trimmedAssign && !budgetExhausted {
				flushPlusChain(full[:len(full)-1], 0)
			}
		}
		if hasSepTok && !budgetExhausted {
			if sepTokCount >= 2 {
				if len(noPlusScratch) >= 2 && noSepLen >= 12 {
					flushSlice(noPlusScratch, noSepLen, nextByte)
					if len(noPlusScratch) >= 3 && !budgetExhausted && isBenignTrailingEqAssignToken3464(noPlusScratch[len(noPlusScratch)-1], nextByte) {
						flushSlice(noPlusScratch[:len(noPlusScratch)-1], noSepLen-len(noPlusScratch[len(noPlusScratch)-1]), 0)
					}
				}
			} else if sepTokCount == 1 {
				if firstSepIdx >= 2 {
					pre := full[:firstSepIdx]
					if preLen := sumTokenLens3432(pre); preLen >= 12 {
						flushSlice(pre, preLen, 0)
					}
				}
				if !budgetExhausted && len(full)-(firstSepIdx+1) >= 2 {
					post := full[firstSepIdx+1:]
					if postLen := sumTokenLens3432(post); postLen >= 12 {
						flushSlice(post, postLen, nextByte)
					}
				}
				if !budgetExhausted && len(noPlusScratch) >= 2 && noSepLen >= 12 {
					inspectCandidateSlice(noPlusScratch, noSepLen, nextByte, true)
				}
			}
		}
		if rawRun != "" && !budgetExhausted && len(*slots) == slotsBefore && runsChecked == runsBefore && totalDecoded == decBefore {
			benignCache.record(rawRun, nextByte)
		}
	}

	lineStart := 0
	lineDirty := false
	localExhausted := false
	hasPendingTok := false
	pendingTok := ""
	pendingStart := -1
	pendingEnd := 0
	pendingHasPlus := false
	pendingSimple := false
	n := len(raw)
	for i := 0; i < n && !localExhausted; {
		if singleSep != 0 && !hasPendingTok && len(run) == 0 && (simpleStream == nil || !simpleStream.active) {
			nextI, found := fastAdvanceIdleSpaceSplit3668(raw, i, singleSep)
			if !found {
				break
			}
			if nextI > i {
				lineDirty = true
				i = nextI
			}
		}
		c := raw[i]
		if c == ' ' || c == '\t' {
			i++
			continue
		}
		cCls := embB64Class3502[c]
		if c == '\n' || c == '\r' || cCls == ebOther3502 || cCls == ebEq3502 {
			hasPendingTok = false
			pendingTok = ""
			if simpleStream != nil && simpleStream.active {
				flushRun()
			} else if len(run) >= 2 && runBytes >= 12 {
				slotsPre := len(*slots)
				runsPre := runsChecked
				decPre := totalDecoded
				flushRun()
				localExhausted = budgetExhausted
				if localExhausted || len(*slots) != slotsPre || runsChecked != runsPre || totalDecoded != decPre {
					lineDirty = true
				}
			} else if len(run) > 0 {
				run, runBytes, runNextByte, runHasPlus, runHasSepTok, runAllSimple, runStartPos, runEndPos = run[:0], 0, 0, false, false, true, -1, 0
			}
			i++
			if c == '\n' {
				if !localExhausted && !lineDirty {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
			}
			continue
		}
		start := i
		hasSlash := cCls == ebSlash3502
		eqCount := 0
		badEq := false
		tokSimple := c >= 'a' && c <= 'z'
		tokDigits := 0
		i++
		for i < n {
			ch := raw[i]
			cls := embB64Class3502[ch]
			if cls == ebOther3502 {
				break
			}
			if cls == ebSlash3502 {
				hasSlash = true
				tokSimple = false
			} else if cls == ebEq3502 {
				eqCount++
				tokSimple = false
			} else {
				if eqCount > 0 {
					badEq = true
				}
				if tokSimple {
					if ch >= 'a' && ch <= 'z' {
						if tokDigits > 0 {
							tokSimple = false
						}
					} else if ch >= '0' && ch <= '9' {
						tokDigits++
					} else {
						tokSimple = false
					}
				}
			}
			i++
		}
		tok := raw[start:i]
		tokSimple = tokSimple && tokDigits >= 1 && tokDigits <= 4 && len(tok)-tokDigits <= 16
		var afterCh byte
		if i < n {
			afterCh = raw[i]
		}
		if i < n && afterCh != ' ' && afterCh != '\t' && afterCh != '\n' && afterCh != '\r' {
			if eqCount > 0 && eqCount <= 2 && !badEq && len(tok) > eqCount {
				if simpleStream != nil && simpleStream.active {
					simpleStream.finish(slots)
					run, runBytes = simpleStream.copyTail4(run[:0])
				}
				if hasPendingTok {
					runStartPos = pendingStart
					run = append(run, pendingTok)
					runBytes = len(pendingTok)
					runHasPlus = pendingHasPlus
				} else if len(run) == 0 {
					runStartPos = start
				}
				runEndPos = i
				run = append(run, tok)
				runBytes += len(tok)
				runNextByte = afterCh
			}
			hasPendingTok = false
			pendingTok = ""
			if simpleStream != nil && simpleStream.active {
				flushRun()
			} else if len(run) >= 2 && runBytes >= 12 {
				slotsPre := len(*slots)
				runsPre := runsChecked
				decPre := totalDecoded
				flushRun()
				localExhausted = budgetExhausted
				if localExhausted || len(*slots) != slotsPre || runsChecked != runsPre || totalDecoded != decPre {
					lineDirty = true
				}
			} else if len(run) > 0 {
				run, runBytes, runNextByte, runHasPlus, runHasSepTok, runAllSimple, runStartPos, runEndPos = run[:0], 0, 0, false, false, true, -1, 0
			}
			i++
			continue
		}
		inRun := hasPendingTok || len(run) > 0 || (simpleStream != nil && simpleStream.active)
		isPureSep := inRun && isPureB64SepToken3502(tok)
		if !isPureSep && (badEq || eqCount > 2 || (!isAlphaNum(tok[0]) && (isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok))) ||
			(hasSlash && (isFastLowerSlashPath3502(tok) || isBenignSlashMediaType3502(tok) || looksLikeBenignSlashToken(tok)))) {
			hasPendingTok = false
			pendingTok = ""
			if simpleStream != nil && simpleStream.active {
				flushRun()
			} else if len(run) >= 2 && runBytes >= 12 {
				slotsPre := len(*slots)
				runsPre := runsChecked
				decPre := totalDecoded
				flushRun()
				localExhausted = budgetExhausted
				if localExhausted || len(*slots) != slotsPre || runsChecked != runsPre || totalDecoded != decPre {
					lineDirty = true
				}
			} else if len(run) > 0 {
				run, runBytes, runNextByte, runHasPlus, runHasSepTok, runAllSimple, runStartPos, runEndPos = run[:0], 0, 0, false, false, true, -1, 0
			}
			continue
		}
		if simpleStream != nil && simpleStream.active {
			if tokSimple {
				simpleStream.feed(tok, slots)
				continue
			}
			simpleStream.finish(slots)
			run, runBytes = simpleStream.copyTail4(run[:0])
			runStartPos = -1
		}
		if !hasPendingTok && len(run) == 0 {
			if eqCount > 0 {
				continue
			}
			hasPendingTok = true
			pendingTok = tok
			pendingStart = start
			pendingEnd = i
			pendingHasPlus = tok == "+"
			pendingSimple = tokSimple
			continue
		}
		if hasPendingTok {
			runStartPos = pendingStart
			runEndPos = pendingEnd
			run = append(run, pendingTok)
			runBytes = len(pendingTok)
			runHasPlus = pendingHasPlus
			runAllSimple = pendingSimple
			hasPendingTok = false
			pendingTok = ""
		}
		if tok == "+" {
			runHasPlus = true
			runAllSimple = false
		} else if isPureSep {
			runHasSepTok = true
			runAllSimple = false
		} else if runAllSimple && !tokSimple {
			runAllSimple = false
		}
		runEndPos = i
		run = append(run, tok)
		runBytes += len(tok)
		if eqCount > 0 {
			if len(run) >= 2 && runBytes >= 12 {
				slotsPre := len(*slots)
				runsPre := runsChecked
				decPre := totalDecoded
				flushRun()
				localExhausted = budgetExhausted
				if localExhausted || len(*slots) != slotsPre || runsChecked != runsPre || totalDecoded != decPre {
					lineDirty = true
				}
			} else if len(run) > 0 {
				run, runBytes, runNextByte, runHasPlus, runHasSepTok, runAllSimple, runStartPos, runEndPos = run[:0], 0, 0, false, false, true, -1, 0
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
					}
				}
			}
		} else if len(run) == 128 && runAllSimple && !runHasPlus && !runHasSepTok {
			if simpleStream == nil {
				simpleStream = &simpleLowerWordDigitStream3595{}
			}
			if simpleStream.enter(run, slots) {
				run = run[:0]
				runBytes = 0
				runAllSimple = true
				runStartPos = -1
				if pCollapse != nil {
					pCollapse.reset()
				}
				continue
			}
			runAllSimple = false
			if pCollapse == nil {
				pCollapse = &periodicCollapse3502{}
			}
			pCollapse.record(start, tok)
		} else if len(run) == 128 && runBytes >= 512 && n > 32768 && !runHasPlus && !runHasSepTok &&
			trusted != nil && trusted(strictFastAbortEligibleQueryKind, "") {
			// Early peek at 128 tokens for large (>32 KiB) heavily non-benign
			// space-split streams (e.g. random_b64ish_words_64k_space) so Strict
			// opaque_binary_base64 fast-aborts at ~1 KiB instead of buffering
			// and decoding 64 KiB first.
			if shouldEarlyAbortNonBenignBinary3502(run, runBytes, true) &&
				recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", n) {
				budgetExhausted = true
				break
			}
			if pCollapse == nil {
				pCollapse = &periodicCollapse3502{}
			}
			pCollapse.record(start, tok)
		} else if !runAllSimple && len(run) >= 32 && (afterCh == ' ' || afterCh == '\t') {
			if pCollapse == nil {
				pCollapse = &periodicCollapse3502{}
			}
			if nextSkip, pStart, pLen, keepReps, skippedBytes, collapsed := pCollapse.tryCollapse(raw, start, tok); collapsed {
				if runBytes+skippedBytes > maxEncoded && !pCollapse.periodAllBenignWordOrIdent(pStart, pLen) {
					budgetExhausted = true
					recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
					break
				}
				run = run[:len(run)-1]
				runBytes -= len(tok)
				var added int
				run, added = pCollapse.appendKeptTokens(run, pStart, pLen, keepReps)
				runBytes += added
				runEndPos = nextSkip
				pCollapse.reset()
				i = nextSkip
				continue
			}
			pCollapse.record(start, tok)
		}
	}
	if (len(run) >= 2 && runBytes >= 12 || (simpleStream != nil && simpleStream.active)) && !budgetExhausted {
		flushRun()
	}
}
