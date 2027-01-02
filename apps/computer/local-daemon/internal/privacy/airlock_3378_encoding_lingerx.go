package privacy

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

const (
	maxSlashProbesLeft3378     = 8
	maxSlashProbesRight3378    = 16
	maxNonBenignSlashCount3378 = maxSlashProbesLeft3378 + maxSlashProbesRight3378

	multilinePrefixNone3378  uint16 = 0
	multilinePrefixQuote3378 uint16 = 1
	multilinePrefixList3378  uint16 = 2
	multilinePrefixSlash3378 uint16 = 3
	multilinePrefixHash3378  uint16 = 4
	multilinePrefixPipe3378  uint16 = 5
)

// isSyntacticallyDecodableBase643378 reports in O(len) and zero allocations
// whether s is a syntactically valid compact Base64 or Base64URL string.
func isSyntacticallyDecodableBase643378(s string) bool {
	n := len(s)
	if n < 4 || n%4 == 1 {
		return false
	}
	var hasStdSym, hasURLSym, sawPad bool
	padCount := 0
	for i := 0; i < n; i++ {
		c := s[i]
		if c == '=' {
			sawPad = true
			padCount++
			if padCount > 2 {
				return false
			}
			continue
		}
		if sawPad || base64ValTable3305[c] == -1 {
			return false
		}
		switch c {
		case '+', '/':
			hasStdSym = true
		case '-', '_':
			hasURLSym = true
		}
	}
	if hasStdSym && hasURLSym {
		return false
	}
	if sawPad && n%4 != 0 {
		return false
	}
	return true
}

// appendStrippedPrintableBase64Slot3378 emits a deterministic-only
// (structuredOnly: true) stripped-printable projection for decoded non-auditable
// Base64 bytes with >= 11 printable ASCII bytes (zero allocations when < 11).
func appendStrippedPrintableBase64Slot3378(decoded []byte, depth int, slots *[]textSlot) {
	if len(decoded) < 6 || len(decoded) > maxPrintableRunTotalBytes {
		return
	}
	printableCount := 0
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount == len(decoded) || !allowStrippedPrintableCount3386(decoded, printableCount) {
		return
	}
	var b strings.Builder
	b.Grow(printableCount)
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			b.WriteByte(c)
		}
	}
	stripped := b.String()
	if printableCount*4 < len(decoded)*3 {
		if len(decoded) > 4096 {
			// Defense-in-depth bound on large low-printable binary blobs: check
			// head and tail windows directly without running multi-pass percent
			// fixpoint and recursive scanners over tens of KiB of random noise.
			head := stripped
			tail := ""
			if len(stripped) > 4096 {
				head = stripped[:2048]
				tail = stripped[len(stripped)-2048:]
			}
			if !authTokenHasDirectLowRatioSecretOrPII3378(head) && (tail == "" || !authTokenHasDirectLowRatioSecretOrPII3378(tail)) {
				return
			}
			appendReadOnlyTextSlot(head, true, slots)
			if tail != "" {
				appendReadOnlyTextSlot(tail, true, slots)
			}
			return
		}
		if !authTokenInspectStrippedTextDeterministicMode3378(stripped, depth, true) {
			return
		}
	}
	appendReadOnlyTextSlot(stripped, true, slots)
	if depth >= maxBase64DecodeDepth {
		return
	}
	if strings.IndexByte(stripped, '%') >= 0 {
		appendBoundedPercentDecodedSlots(stripped, true, nil, slots)
	}
	if len(stripped) >= 12 {
		if looksLikeStandaloneBase64(stripped) {
			appendStandaloneBase64InspectionSlotsDepth(stripped, depth+1, nil, slots)
		}
		appendEmbeddedBase64InspectionSlots(stripped, depth+1, nil, slots)
		appendMultilineWrappedBase64Slots(stripped, depth+1, nil, slots)
		appendSpaceSplitBase64Slots3366(stripped, depth+1, nil, slots)
		appendDelimitedOrQuotedBase64Slots3378(stripped, depth+1, nil, slots)
	}
}

// shouldTrustNarrowMultilineBinary3378 extends width 1..4 narrow binary
// detection to uniform width 5..8 TitleCase stacks (catching 20x "Aovza",
// 15x "Aovzab", 12x "Aovzabc", 10x "Aovzabcd", and non-repeating crafted
// width 5..8 TitleCase binary) while keeping ordinary English TitleCase name
// and word lists free of false positives.
func shouldTrustNarrowMultilineBinary3378(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	maxLen := 0
	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > 8 {
			return false
		}
		if len(ln) > maxLen {
			maxLen = len(ln)
		}
	}
	if maxLen <= 4 {
		return shouldTrustNarrowMultilineBinary3366(lines, decoded)
	}
	if len(decoded) < 48 {
		return false
	}
	firstLen := len(lines[0])
	var hasDigitOrSym bool
	allUpperOnly := true
	allDigitsOnly := true
	strictVowelLines := 0
	badPrefix4Lines := 0
	var pfx4 [3]byte

	for idx, ln := range lines {
		if (idx < len(lines)-1 && len(ln) != firstLen) || (idx == len(lines)-1 && len(ln) > firstLen) {
			return false
		}
		hasStrictVowel := false
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			switch {
			case c >= 'A' && c <= 'Z':
				allDigitsOnly = false
			case c >= 'a' && c <= 'z':
				allUpperOnly = false
				allDigitsOnly = false
			case c >= '0' && c <= '9':
				hasDigitOrSym = true
				allUpperOnly = false
			default:
				hasDigitOrSym = true
				allUpperOnly = false
				allDigitsOnly = false
			}
			switch c {
			case 'a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U':
				hasStrictVowel = true
			}
		}
		if hasStrictVowel {
			strictVowelLines++
		}
		if len(ln) >= 4 {
			v0 := base64ValTable3305[ln[0]]
			v1 := base64ValTable3305[ln[1]]
			v2 := base64ValTable3305[ln[2]]
			v3 := base64ValTable3305[ln[3]]
			if v0 >= 0 && v1 >= 0 && v2 >= 0 && v3 >= 0 {
				pfx4[0] = byte((v0 << 2) | (v1 >> 4))
				pfx4[1] = byte(((v1 & 0x0f) << 4) | (v2 >> 2))
				pfx4[2] = byte(((v2 & 0x03) << 6) | v3)
				nonp4 := 0
				for _, b := range pfx4 {
					if b != '\t' && b != '\n' && b != '\r' && (b < 0x20 || b > 0x7e) {
						nonp4++
					}
				}
				if nonp4 == 3 {
					badPrefix4Lines++
				}
			}
		}
	}
	if allDigitsOnly || allUpperOnly {
		return false
	}
	if hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return true
	}
	if utf8.Valid(decoded) {
		return false
	}
	nulCount := 0
	ctrlCount := 0
	nonPrintable := 0
	for _, c := range decoded {
		if c == 0 {
			nulCount++
			ctrlCount++
			nonPrintable++
			continue
		}
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
		if c < 0x20 || c == 0x7f {
			ctrlCount++
		}
	}
	if nulCount >= 4 && nulCount*5 >= len(decoded) {
		return true
	}
	invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
	if hasDigitOrSym {
		return invalidUTF8*3 >= len(decoded)*2 && nonPrintable*4 >= len(decoded)*3
	}
	if invalidUTF8*5 >= len(decoded)*3 && nonPrintable*5 >= len(decoded)*4 {
		return true
	}
	if invalidUTF8*20 >= len(decoded)*9 && nonPrintable*3 >= len(decoded)*2 {
		if badPrefix4Lines*5 >= len(lines)*4 {
			return true
		}
		if strictVowelLines*2 < len(lines) {
			return true
		}
		if ctrlCount*4 >= len(decoded) && nonPrintable*4 >= len(decoded)*3 && invalidUTF8*2 >= len(decoded) {
			return true
		}
	}
	return false
}

// isSimpleLowerWordDigitToken3378 matches lowercase table/CSV/version labels
// (e.g. v1, v2, p0, col1, row02, val02, ok02) without word lists.
func isSimpleLowerWordDigitToken3378(tok string) bool {
	n := len(tok)
	if n < 2 || n > 20 || tok[0] < 'a' || tok[0] > 'z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		i++
	}
	digits := n - i
	return i >= 1 && i <= 16 && digits >= 1 && digits <= 4 && allASCIIBase10(tok[i:])
}

// isSingleCaseWordDigitToken3378 recognizes single-case alphanumeric IDs and
// acronym/ticket tags (e.g. v1, row02, SKU001, SKU-001, SKU_001, WHI-1234,
// PR123, REQ042) while rejecting mixed-case Base64 chunks (Abc123, QUtJ, aB3d).
func isSingleCaseWordDigitToken3378(tok string) bool {
	if isSimpleLowerWordDigitToken3378(tok) || isBenignAcronymVersionTag3338(tok) {
		return true
	}
	n := len(tok)
	if n < 3 || n > 14 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'A' && tok[i] <= 'Z' {
		i++
	}
	if i < 1 || i > 8 || i >= n-1 || (tok[i] != '-' && tok[i] != '_') {
		return false
	}
	digits := n - (i + 1)
	return digits >= 1 && digits <= 5 && allASCIIBase10(tok[i+1:])
}

// isSimpleStructuredIdentToken3378 extends isSingleCaseWordDigitToken3378 with
// TitleCase+digit identifiers (e.g. Task001, Task-001, Issue001, Issue_001)
// and short numeric unit/ordinal tags (e.g. 500ms, 64GB, 1st) without word lists.
func isSimpleStructuredIdentToken3378(tok string) bool {
	if isSingleCaseWordDigitToken3378(tok) {
		return true
	}
	n := len(tok)
	if n >= 2 && n <= 8 && tok[0] >= '0' && tok[0] <= '9' {
		i := 0
		for i < n && tok[i] >= '0' && tok[i] <= '9' {
			i++
		}
		if i >= 1 && i <= 5 && n-i >= 1 && n-i <= 4 {
			unit := tok[i:]
			return isOrdinaryProseWord(unit) || isAllUpperASCIIWord(unit) || (len(unit) == 1 && unit[0] >= 'A' && unit[0] <= 'Z')
		}
		return false
	}
	if n < 3 || n > 21 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 1
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		i++
	}
	if i < 2 || i > 16 || i == n {
		return false
	}
	if tok[i] == '-' || tok[i] == '_' {
		i++
	}
	digits := n - i
	return digits >= 1 && digits <= 4 && allASCIIBase10(tok[i:])
}

// appendDelimitedOrQuotedBase64Slots3378 reassembles single-line Base64
// sequences separated by single-char delimiters or wrapped in matching quotes/
// brackets/markdown delimiters in two single linear passes, keeping ordinary
// CSV, code, URLs, timestamps, logs, Markdown tables, inline code, and English
// contractions/possessives zero-FP and incurring zero allocations when none of
// those delimiters appear.
func appendDelimitedOrQuotedBase64Slots3378(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot, masks ...*bytePresenceMask3668) {
	if len(raw) < 13 {
		return
	}
	mask := firstByteMask3668(masks)
	if mask != nil {
		if !mask.hasAnyDelimOrWrap() && !mask.hasNonASCIIWrapOrPunct() {
			return
		}
	} else if !containsAnyASCIIByteSIMD3432(raw, delimOrWrapPrefilter3502) && !hasNonASCIIWrapOrPunctByte3595(raw) {
		return
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var rawScratch []byte
	var decodeScratch []byte
	runsChecked := 0
	totalDecoded := 0
	budgetExhausted := false
	runCharged := false
	runTrustBinHit := false
	runDecodedBytes := 0

	inspectRun := func(sub []string, subLen int, forcePrecheck bool) {
		if len(sub) < 2 || subLen < 12 || budgetExhausted {
			return
		}
		allOrdinaryProse := true
		allWordOrIdent := true
		allSingleCaseOrBenign := true
		allBenignOrSimpleIdent := true
		allSimpleLowerWordDigit := true
		wordOrIdentCount := 0
		hasPadOrStdSym := false
		for _, tok := range sub {
			if allSimpleLowerWordDigit && !isSimpleLowerWordDigitToken3378(tok) {
				allSimpleLowerWordDigit = false
			}
			if allSimpleLowerWordDigit {
				allOrdinaryProse = false
				allWordOrIdent = false
				continue
			}
			needClassify := allOrdinaryProse || allWordOrIdent || allSingleCaseOrBenign || allBenignOrSimpleIdent
			if !needClassify {
				if !hasPadOrStdSym && hasBase64PadOrStdSym3502(tok) {
					hasPadOrStdSym = true
				}
				if hasPadOrStdSym {
					break
				}
				continue
			}
			if allOrdinaryProse && !isOrdinaryProseWord(tok) {
				allOrdinaryProse = false
			}
			wordOrIdent := isSpaceSplitBenignWordOrIdent3366(tok)
			if wordOrIdent {
				wordOrIdentCount++
			} else if allBenignOrSimpleIdent && isBenignStructuredAlphaWord3378(tok) {
				allWordOrIdent = false
				wordOrIdentCount++
			} else {
				allWordOrIdent = false
				if allSingleCaseOrBenign && !isSingleCaseWordDigitToken3378(tok) {
					allSingleCaseOrBenign = false
				}
				if allBenignOrSimpleIdent && !isSimpleStructuredIdentToken3378(tok) && !isBenignStructuredCSVToken3502(tok) {
					allBenignOrSimpleIdent = false
				}
			}
			if !hasPadOrStdSym && hasBase64PadOrStdSym3502(tok) {
				hasPadOrStdSym = true
			}
		}
		narrow := isNarrowBase64Stack3386(sub, subLen)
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
		if allSimpleLowerWordDigit {
			if subLen < 4 || subLen%4 == 1 {
				return
			}
			if !hasPadOrStdSym && inspectSimpleLowerWordDigitStream3595(sub, subLen, depth, slots) {
				return
			}
		} else if !isDecodableBase64Slices3366(sub, subLen) {
			return
		}
		benignStructuredRun := !hasPadOrStdSym && !narrow &&
			(allSingleCaseOrBenign || (allBenignOrSimpleIdent && wordOrIdentCount > 0))
		precheckBenign := forcePrecheck || allOrdinaryProse || benignStructuredRun || isBenignPlusCodeRun3366(sub) ||
			isBenignKeywordLedPlusCodeRun3445(sub) || isBenignURLDelimRun3432(sub) ||
			isISO8601TimestampRun3432(sub) || isBenignHTTPHeaderDelimRun3445(sub) ||
			isBenignRootSlashDirectiveRun3464(sub) || isBenignStandaloneSlashRun3502(sub) ||
			(allWordOrIdent && !hasPadOrStdSym && !narrow)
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
				trustBin = (forcePrecheck && (hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) ||
					(!hasPadOrStdSym && shouldTrustNarrowMultilineBinary3386(sub, decoded)))) ||
					(!forcePrecheck && shouldTrustSpaceSplitBinary3366(sub, 0, decoded, hasPadOrStdSym, allWordOrIdent || benignStructuredRun, allOrdinaryProse))
			}
		}
		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin {
				if hasPrintableTextRun3366(decoded) {
					inspectDecodedBase64Bytes(string(rawScratch), decoded, depth, nil, slots)
				} else if allSimpleLowerWordDigit {
					appendStrippedPrintableDirectOnly3502(decoded, slots)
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

	flushWithTrim := func(full []string, fullLen int) bool {
		if len(full) < 2 || fullLen < 12 || budgetExhausted {
			return false
		}
		if isFastBenignLowercaseNarrowStack3432(full) {
			return true
		}
		slotsBefore := len(*slots)
		runsBefore := runsChecked
		decBefore := totalDecoded
		runCharged = false
		runTrustBinHit = false
		runDecodedBytes = 0
		stopRetries := func() bool {
			return budgetExhausted || (fullLen >= 4096 && (runTrustBinHit || runDecodedBytes >= fullLen*2))
		}
		trimStart := 0
		for trimStart < len(full) && !hasBase64PadOrStdSym3502(full[trimStart]) && isSpaceSplitBenignWordOrIdent3366(full[trimStart]) {
			trimStart++
		}
		trimStartExt := trimStart
		allSimpleLower := trimStart == 0
		for trimStartExt < len(full) && !hasBase64PadOrStdSym3502(full[trimStartExt]) {
			tok := full[trimStartExt]
			if isSimpleLowerWordDigitToken3378(tok) {
				trimStartExt++
				continue
			}
			allSimpleLower = false
			if isShortUpperDigitBase64Chunk3595(tok) {
				break
			}
			if isSpaceSplitBenignWordOrIdent3366(tok) ||
				isBenignStructuredAlphaWord3378(tok) ||
				isSimpleStructuredIdentToken3378(tok) {
				trimStartExt++
				continue
			}
			break
		}
		if trimStartExt == len(full) {
			inspectRun(full, fullLen, false)
			if allSimpleLower {
				return !budgetExhausted && len(*slots) == slotsBefore && runsChecked == runsBefore && totalDecoded == decBefore
			}
			hasUpperFirst := false
			for _, tok := range full {
				if len(tok) > 0 && tok[0] >= 'A' && tok[0] <= 'Z' {
					hasUpperFirst = true
					break
				}
			}
			if !budgetExhausted && hasUpperFirst {
				if tStart, tEnd, ok := findTitle4Subspan3464(full); ok && (tStart > 0 || tEnd < len(full) || len(full) < 8) {
					inspectRun(full[tStart:tEnd], (tEnd-tStart)*4, true)
				}
			}
			if !budgetExhausted && hasUpperFirst {
				if leadEnd, tailLen, pascalCount := findPascalSuffix3502(full); pascalCount > 0 {
					if leadEnd > 0 && tailLen >= 12 {
						inspectRun(full[leadEnd:], tailLen, true)
					}
					if pascalCount >= 2 && !budgetExhausted {
						if filt, filtLen, ok := filterPascalInterleaved3502(full, leadEnd); ok {
							inspectRun(filt, filtLen, true)
						}
					}
				}
			}
			if !budgetExhausted {
				if pStart, pEnd, ok := findProseTrimBounds3386(full); ok {
					spans, nSpans := buildTrimmedSubSliceSpans3386(full, pStart, pStart, pStart, pEnd)
					for idx := 0; idx < nSpans && !budgetExhausted; idx++ {
						sub := full[spans[idx].start:spans[idx].end]
						subLen := 0
						for _, tok := range sub {
							subLen += len(tok)
						}
						inspectRun(sub, subLen, false)
					}
				}
			}
			if !budgetExhausted && fullLen <= 4096 {
				probeDelimRunMixedB64Seps3502(full, fullLen, depth, trusted, slots)
			}
			return !budgetExhausted && len(*slots) == slotsBefore && runsChecked == runsBefore && totalDecoded == decBefore
		}
		trimStartAfterWord := trimStartExt
		for trimStartAfterWord > trimStart &&
			!isSpaceSplitBenignWordOrIdent3366(full[trimStartAfterWord-1]) &&
			!isBenignStructuredAlphaWord3378(full[trimStartAfterWord-1]) {
			trimStartAfterWord--
		}
		trimEnd := len(full)
		if trimEnd > trimStart && !strings.HasSuffix(full[trimEnd-1], "=") {
			for trimEnd > trimStart && !hasBase64PadOrStdSym3502(full[trimEnd-1]) && isSpaceSplitBenignWordOrIdent3366(full[trimEnd-1]) {
				trimEnd--
			}
		}
		if trimStart > 0 || trimStartExt > 0 || trimEnd < len(full) {
			spans, nSpans := buildTrimmedSubSliceSpans3386(full, trimStart, trimStartAfterWord, trimStartExt, trimEnd)
			for idx := 0; idx < nSpans && !stopRetries(); idx++ {
				sub := full[spans[idx].start:spans[idx].end]
				subLen := 0
				for _, tok := range sub {
					subLen += len(tok)
				}
				inspectRun(sub, subLen, false)
			}
			if !stopRetries() {
				inspectRun(full, fullLen, false)
			}
		} else {
			inspectRun(full, fullLen, false)
		}
		if !budgetExhausted && len(full) >= 3 && isBenignHTTPHeaderDelimRun3445(full) {
			inspectRun(full[1:], fullLen-len(full[0]), true)
		}
		if !stopRetries() {
			if leadEnd, tailLen, pascalCount := findPascalSuffix3502(full); pascalCount > 0 {
				if leadEnd > 0 && tailLen >= 12 {
					inspectRun(full[leadEnd:], tailLen, true)
				}
				if pascalCount >= 2 && !stopRetries() {
					if filt, filtLen, ok := filterPascalInterleaved3502(full, leadEnd); ok {
						inspectRun(filt, filtLen, true)
					}
				}
			}
		}
		if !stopRetries() {
			if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, 0); pCount > 0 {
				for idx := 0; idx < pCount && !stopRetries(); idx++ {
					sub := full[pSpans[idx].start:pSpans[idx].end]
					inspectRun(sub, sumTokenLens3432(sub), false)
				}
			}
		}
		if !stopRetries() && fullLen <= 4096 {
			probeDelimRunMixedB64Seps3502(full, fullLen, depth, trusted, slots)
		}
		return !budgetExhausted && len(*slots) == slotsBefore && runsChecked == runsBefore && totalDecoded == decBefore
	}

	onWrapDepthExceeded := func() {
		budgetExhausted = true
		recordStrictFastAbort3464(trusted, strictEncodingDepthRecordKind, "encoding_depth_exceeded", len(raw))
	}
	scanUnifiedWrappedRuns3464(raw, &budgetExhausted, flushWithTrim, onWrapDepthExceeded, mask, slots)
	if !budgetExhausted && (trusted == nil || !trusted(strictDoSAbortedQueryKind, "")) {
		scanUnifiedDelimitedRuns3464(raw, &budgetExhausted, trusted, flushWithTrim, mask, slots)
	}
}
