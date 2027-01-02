package privacy

import (
	"encoding/base64"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	maxBase64DecodeDepth        = 4
	maxEmbeddedBase64Candidates = 256
)

type inspectionDataURICandidate struct {
	raw               string
	strictWrapperKind byte
	oversizedBase64   bool
}

// appendStringEncodedInspectionSlots inspects all data: URI headers/bodies
// (standalone, embedded, multi-URI, or separator-prefixed), standalone base64
// strings, and embedded base64 runs on any prompt text slot.
func appendStringEncodedInspectionSlots(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendStringEncodedInspectionSlotsDepth(raw, 0, trusted, slots)
}

func appendStringEncodedInspectionSlotsDepth(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot, masks ...*bytePresenceMask3668) {
	if raw == "" || (trusted != nil && trusted(strictDoSAbortedQueryKind, "")) {
		return
	}
	var maskBuf bytePresenceMask3668
	mask := resolveByteMask3668(raw, masks, &maskBuf)
	if depth <= maxBase64DecodeDepth && (mask == nil || !mask.isAllCleanASCIIAndWS()) && hasZeroWidthFormatRune(raw) {
		stripped, allZWAdjWS := normalizeInvisibleAndFullwidthTracked3595(raw)
		if stripped != "" && stripped != raw {
			var strippedBuf bytePresenceMask3668
			appendStringEncodedInspectionSlotsNormalized(stripped, depth, trusted, slots, resolveByteMask3668(stripped, nil, &strippedBuf))
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				return
			}
			if allZWAdjWS {
				return
			}
		}
		if nlNorm, hasLineSep := normalizeUnicodeLineSeparatorsToNewline3305(raw); hasLineSep && nlNorm != "" && nlNorm != raw {
			appendStringEncodedInspectionSlotsNormalized(nlNorm, depth, trusted, slots)
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				return
			}
		}
	}
	appendStringEncodedInspectionSlotsNormalized(raw, depth, trusted, slots, mask)
}

func appendStringEncodedInspectionSlotsNormalized(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot, masks ...*bytePresenceMask3668) {
	var maskBuf bytePresenceMask3668
	mask := resolveByteMask3668(raw, masks, &maskBuf)
	if hasDataSchemeWithMask3668(raw, mask) {
		cands := findInspectionDataURICandidates(raw)
		if trusted != nil && len(cands) > 0 && cands[len(cands)-1].oversizedBase64 {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
			if trusted(strictFastAbortEligibleQueryKind, "") {
				trusted(strictDoSAbortedRecordKind, "oversized_base64")
			}
			return
		}
		for _, cand := range cands {
			if trusted != nil && (mask == nil || mask.hasByte('%')) && exceedsDoublePercentAmplification3338(cand.raw) {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
				if trusted(strictFastAbortEligibleQueryKind, "") {
					trusted(strictDoSAbortedRecordKind, "encoding_depth_exceeded")
				}
				return
			}
			inspectSingleDataURISlotDepthMode3464(cand, depth, trusted, slots, true)
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				return
			}
		}
		inspectSpacedPlainDataURICandidates3386(raw, depth, trusted, slots)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
	}
	appendStandaloneBase64InspectionSlotsDepth(raw, depth, trusted, slots)
	if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
		return
	}
	appendEmbeddedBase64InspectionSlots(raw, depth, trusted, slots)
	if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
		return
	}
	if mask == nil || mask.hasNewline() {
		appendMultilineWrappedBase64Slots(raw, depth, trusted, slots, mask)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
	}
	if mask == nil || mask.hasSpaceOrTab() {
		appendSpaceSplitBase64Slots3366(raw, depth, trusted, slots, mask)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
	}
	if mask == nil || mask.hasAnyDelimOrWrap() || mask.hasNonASCIIWrapOrPunct() {
		appendDelimitedOrQuotedBase64Slots3378(raw, depth, trusted, slots, mask)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
	}
	if mask == nil || mask.hasAnyMixedDelim() {
		scanMixedAlnumShortChunkRuns3502(raw, depth, trusted, slots)
	}
}

func inspectSingleDataURISlotDepth(cand inspectionDataURICandidate, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	inspectSingleDataURISlotDepthMode3464(cand, depth, trusted, slots, false)
}

func inspectSingleDataURISlotDepthMode3464(cand inspectionDataURICandidate, depth int, trusted opaqueTokenChecker, slots *[]textSlot, outerScanned bool) {
	if cand.oversizedBase64 {
		if trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
		}
		return
	}
	raw := cand.raw
	if trusted != nil && exceedsDoublePercentAmplification3338(raw) {
		trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		return
	}
	collectDataURIParameterSlots(raw, trusted, slots)
	if beforeFrag, frag, hasFrag := strings.Cut(raw, "#"); hasFrag && frag != "" {
		appendReadOnlyTextSlot(frag, false, slots)
		if depth < maxBase64DecodeDepth {
			appendStringEncodedInspectionSlotsDepth(frag, depth+1, trusted, slots)
		}
		if beforeFrag != "" {
			raw = beforeFrag
		}
	}
	if payload, verbatim := verbatimPlainDataURIPayload(raw); verbatim {
		if depth < maxBase64DecodeDepth {
			if outerScanned && len(payload) > largeFastAbortRawThresh3464 &&
				strings.IndexByte(payload, '\n') < 0 && strings.IndexByte(payload, '\r') < 0 &&
				findNextDataSchemeASCII3338(payload, 0) < 0 && !hasZeroWidthFormatRune(payload) &&
				!looksLikeStandaloneBase64(payload) {
				appendDelimitedOrQuotedBase64Slots3378(payload[:min(len(payload), 256)], depth+1, trusted, slots)
				return
			}
			appendStringEncodedInspectionSlotsDepth(payload, depth+1, trusted, slots)
		}
		return
	}
	var decodedText string
	var decodedBytes []byte
	var decodedOK bool
	if len(raw) > largeDecodedPercentFixpointThresh3338 {
		if text, ok, handled := decodeLargePlainDataURI3338(raw); handled {
			decodedText, decodedOK = text, ok
		} else if dec, ok, handledB64 := decodeLargeBase64DataURI3386(raw); handledB64 {
			if ok && !isValidAuditableTextBytes(dec) && fastAbortLargeMalformedDataURI3386(raw, trusted) {
				return
			}
			decodedBytes, decodedOK = dec, ok
		} else if _, dec, ok := decodeDataURI(raw); ok {
			decodedBytes, decodedOK = dec, true
		}
	} else if _, dec, ok := decodeDataURI(raw); ok {
		decodedBytes, decodedOK = dec, true
	}
	if decodedOK {
		if depth >= maxBase64DecodeDepth {
			if decodedBytes == nil {
				decodedBytes = []byte(decodedText)
			}
			if isValidAuditableTextBytes(decodedBytes) && trusted != nil {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		if decodedText == "" {
			decodedText = string(decodedBytes)
		}
		appendReadOnlyTextSlot(decodedText, false, slots)
		appendDecodedTextInspectionSlots(decodedText, depth+1, trusted, slots)
		return
	}
	if fastAbortLargeMalformedDataURI3386(raw, trusted) {
		return
	}
	// Fallback inspection for malformed headers (e.g. duplicate ;base64 or
	// non-standard params) so secrets inside the payload still get decoded.
	if !isDataURI(raw) {
		return
	}
	header, payload, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found || payload == "" {
		return
	}
	if headerHasBase64Token(header) {
		if cand.strictWrapperKind == 0 {
			payload = strings.TrimRight(payload, ".!?;,:")
		}
		unescaped := decodePercentBestEffort(payload)
		appendStandaloneBase64InspectionSlotsDepth(unescaped, depth+1, trusted, slots)
		emitInvalidPercentBreakVariants3290(payload, false, func(broken string) {
			if broken != unescaped {
				appendStandaloneBase64InspectionSlotsDepth(broken, depth+1, trusted, slots)
				appendEmbeddedBase64InspectionSlots(broken, depth+1, trusted, slots)
			}
		})
		return
	}
	unescaped := decodePercentBestEffort(payload)
	if unescaped != payload {
		appendReadOnlyTextSlot(unescaped, false, slots)
		appendDecodedTextInspectionSlots(unescaped, depth+1, trusted, slots)
	}
	emitInvalidPercentBreakVariants3290(payload, false, func(broken string) {
		if broken != payload && broken != unescaped {
			appendReadOnlyTextSlot(broken, false, slots)
			appendDecodedTextInspectionSlots(broken, depth+1, trusted, slots)
		}
	})
	appendStandaloneBase64InspectionSlotsDepth(unescaped, depth+1, trusted, slots)
}

func headerHasBase64Token(header string) bool {
	for _, part := range strings.Split(header, ";") {
		if equalFoldASCII(strings.TrimSpace(part), "base64") {
			return true
		}
	}
	return false
}

func decodePercentBestEffort(s string) string {
	if strings.IndexByte(s, '%') < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' {
			if dec, ok := decodePercentOctet(s, i); ok {
				b.WriteByte(dec)
				i += 2
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func appendDecodedTextInspectionSlots(decodedText string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendDecodedTextFixpointSlots3338(decodedText, depth, trusted, slots)
}

func recordStrictOpaqueReason(trusted opaqueTokenChecker, reason string) {
	if trusted == nil {
		return
	}
	switch reason {
	case "oversized_base64":
		trusted(strictOversizedBase64RecordKind, reason)
	case "nested_json_depth_exceeded":
		trusted(strictNestedDepthRecordKind, reason)
	case "encoding_depth_exceeded":
		trusted(strictEncodingDepthRecordKind, reason)
	case "opaque_binary_base64":
		trusted(strictBinaryBase64RecordKind, reason)
	default:
		trusted(strictDataURIRecordKind, reason)
	}
}

func appendStandaloneBase64InspectionSlots(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendStandaloneBase64InspectionSlotsDepth(raw, 0, trusted, slots)
}

func appendStandaloneBase64InspectionSlotsDepth(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if !looksLikeStandaloneBase64(raw) {
		return
	}
	if exceedsStandaloneBase64InspectBudget(raw) {
		if trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
		}
		return
	}
	trimmed := strings.TrimSpace(raw)
	decoded, ok := decodeBoundedBase64(raw)
	if ok {
		tokTrusted := trusted
		if shouldRelaxStandaloneSingleEqTrust3386(trimmed, decoded) {
			tokTrusted = nil
		}
		inspectDecodedBase64Bytes(raw, decoded, depth, tokTrusted, slots)
	}
	if strings.HasPrefix(trimmed, "/") {
		if noLead := strings.TrimLeft(trimmed, "/"); len(noLead) >= 12 {
			if dec2, ok2 := decodeBoundedBase64(noLead); ok2 {
				inspectDecodedBase64Bytes(noLead, dec2, depth, trusted, slots)
			}
		}
	}
}

const (
	embeddedB64LoMask3445 uint64 = delimTokLoMask3432 | (uint64(1) << '=')
	embeddedB64HiMask3445 uint64 = delimTokHiMask3432
)

func isEmbeddedBase64Byte(c byte) bool {
	if c < 64 {
		return (embeddedB64LoMask3445 & (uint64(1) << c)) != 0
	}
	if c < 128 {
		return (embeddedB64HiMask3445 & (uint64(1) << (c - 64))) != 0
	}
	return false
}

// appendEmbeddedBase64InspectionSlots scans raw in a single O(N) pass for
// embedded base64 runs (including runs after "://", runs with leading "/",
// slash-delimited sub-tokens, and tokens longer than 256 chars) bounded by
// maxMultimodalBase64InspectBytes total decoded bytes. Ordinary English words
// never consume the candidate budget, oversized (>2 MiB) checks remain
// decoupled from candidate exhaustion, and Strict mode fails closed when the
// genuine base64 candidate budget is exceeded.
func appendEmbeddedBase64InspectionSlots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	totalDecoded := 0
	candidates := 0
	budgetExhausted := false
	plusBudget := maxPlusAffixProbesPerString3464
	var benignTokCache benignRunCache3464
	benignTokCacheCount := 0

	tryCandidateWithTracker := func(cand string, candTrusted opaqueTokenChecker) bool {
		if len(cand) < 12 {
			return false
		}
		if len(cand) > maxEncoded {
			recordStrictFastAbort3464(candTrusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			return false
		}
		if budgetExhausted {
			return false
		}
		if isOrdinaryProseWord(cand) || isUUIDShape(cand) || isGitSHAShape(cand) ||
			isBenignModelPathSegment(cand) || isDatedProtocolTag(cand) ||
			isCamelCaseCodeIdentifier(cand) || isSafeSnakeCaseCodeIdentifier3305(cand) ||
			isBenignLowerKebabBEMSlug3502(cand) || isBenignCLIFlagToken3366(cand) ||
			isISO8601DateHourPrefix3432(cand) || isBenignKeyValueToken3432(cand) {
			return false
		}
		if !isSyntacticallyDecodableBase643378(cand) {
			return false
		}
		benignSlash := (!strings.ContainsAny(cand, "+=") && strings.IndexByte(cand, '/') >= 0 && looksLikeBenignSlashToken(cand)) ||
			isHyphenatedTitleCaseHeaderName3445(cand) || isBenignPlusGluedToken3445(cand)
		if !benignSlash {
			candidates++
			if candidates > maxEmbeddedBase64Candidates {
				budgetExhausted = true
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				return false
			}
		}
		decoded, ok := decodeBoundedBase64(cand)
		if !ok {
			return false
		}
		effTrusted := candTrusted
		if benignSlash {
			isAud := isValidAuditableTextBytes(decoded)
			hasBin := hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded)
			if !isAud && !hasBin && !hasPrintableTextRun3366(decoded) {
				return false
			}
			if !isAud && !hasBin {
				effTrusted = nil
			}
			candidates++
			if candidates > maxEmbeddedBase64Candidates {
				budgetExhausted = true
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				return false
			}
		}
		totalDecoded += len(decoded)
		if totalDecoded > maxMultimodalBase64InspectBytes {
			budgetExhausted = true
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			return false
		}
		inspectDecodedBase64Bytes(cand, decoded, depth, effTrusted, slots)
		return true
	}
	tryCandidate := func(cand string) bool {
		return tryCandidateWithTracker(cand, trusted)
	}

	prevLongEnd := 0
	localExhausted := false
	nextAbortCheck := 4096
	lastSafeSnakePfx := ""
	lastSafeSnakeLen := 0
	lastSafeSnakeNoProbe := false
	n := len(raw)
	// Stride-12 run finder: if raw[i+11] is ebOther3502, no maximal embedded
	// Base64 run of length >=12 can start in [i, i+11], so advance straight to
	// i+12 in one lookup while visiting the exact same >=12-byte runs.
	for i := 0; i+12 <= n; {
		if i >= nextAbortCheck {
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				return
			}
			nextAbortCheck = i + 4096
		}
		p := i + 11
		if embB64Class3502[raw[p]] == ebOther3502 {
			i = p + 1
			continue
		}
		start := p
		for start > i && embB64Class3502[raw[start-1]] != ebOther3502 {
			start--
		}
		tokEnd := p + 1
		for tokEnd < n && embB64Class3502[raw[tokEnd]] != ebOther3502 {
			tokEnd++
		}
		if tokEnd-start < 12 {
			i = tokEnd + 1
			continue
		}
		prevEnd := prevLongEnd
		prevLongEnd = tokEnd + 1
		i = tokEnd + 1

		slashCnt, dashCnt, underCnt := 0, 0, 0
		hasPlus := false
		hasEq := false
		hasUpper := false
		segStart := start
		maxSlashSegLen := 0
		lastURLSym := -1
		for k := start; k < tokEnd; k++ {
			cls := embB64Class3502[raw[k]]
			if cls > ebLowerDigit3502 {
				switch cls {
				case ebUpper3502:
					hasUpper = true
				case ebSlash3502:
					if k-segStart > maxSlashSegLen {
						maxSlashSegLen = k - segStart
					}
					segStart = k + 1
					slashCnt++
				case ebDash3502:
					dashCnt++
					lastURLSym = k - start
				case ebUnder3502:
					underCnt++
					lastURLSym = k - start
				case ebPlus3502:
					hasPlus = true
				case ebEq3502:
					hasEq = true
				}
			}
		}
		if tokEnd-segStart > maxSlashSegLen {
			maxSlashSegLen = tokEnd - segStart
		}
		hasSlash := slashCnt > 0
		hasDash := dashCnt > 0
		hasUnder := underCnt > 0
		tok := raw[start:tokEnd]
		// FP-1: skip pure Markdown/ASCII horizontal rule separators ("---...", "___...").
		if (dashCnt == len(tok) || underCnt == len(tok)) && len(tok) <= 4096 {
			continue
		}
		// FP-3: skip benign HTML/React JSX closing tags wrapped in <...>.
		if hasSlash && start > 0 && raw[start-1] == '<' && tokEnd < n && raw[tokEnd] == '>' && isBenignHTMLOrJSXCloseTag3595(tok) {
			continue
		}
		// Skip verified W3C SRI / npm integrity digests (sha256-/sha384-/sha512-)
		// after decoding confirms no auditable text, magic, or printable secrets.
		if hasDash && (len(tok) == 51 || len(tok) == 71 || len(tok) == 95) &&
			(start == 0 || raw[start-1] != '=') && isBenignSRIDigestToken3595(tok) {
			continue
		}
		if len(tok) > maxEncoded {
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			continue
		}
		if localExhausted {
			continue
		}
		nextByte := byte(0)
		if tokEnd < len(raw) {
			nextByte = raw[tokEnd]
		}
		if benignTokCacheCount > 0 && benignTokCache.contains(tok, nextByte) {
			if nextByte == '\n' {
				if nextI := trySkipRepeatedLongLine3668(raw, start, tokEnd, prevEnd); nextI > i {
					i, prevLongEnd = nextI, nextI
				}
			}
			continue
		}
		// Fast path for consecutive identical-prefix numeric-suffix lowercase
		// snake_case identifiers where both short-seg prefilter and snake_case
		// verification were proven strictly inside tok[:len(prefix)].
		if lastSafeSnakeNoProbe && !hasSlash && !hasPlus && !hasEq && !hasDash && !hasUpper && hasUnder &&
			matchesSafeSnakeDigitSuffix3502(tok, lastSafeSnakePfx, lastSafeSnakeLen) {
			continue
		}
		// P0-6: BEFORE path/identifier whitelists exempt short '-', '_', or
		// '/'-delimited tokens (including mixed/multi-char separators such as
		// "-/", "/-", "_-", "_/", and alternating -/_//), strip delimiters and
		// decode for known secrets and binary magic.
		tokDirty := false
		shortSegMaxRead := len(tok)
		if slashCnt+dashCnt+underCnt >= 2 || (hasEq && (hasSlash || hasDash || hasUnder)) {
			var needProbe bool
			if !hasSlash && !hasDash && !hasUpper && !hasPlus && !hasEq && underCnt >= 2 {
				needProbe, shortSegMaxRead = needsSingleSepShortSegProbeTracked3502(tok, '_', underCnt-1)
			} else if !hasDash && !hasUpper && !hasPlus && !hasEq && slashCnt >= 2 && underCnt >= 1 {
				needProbe = needsLowerSlashUnderProbe3595(tok, slashCnt, underCnt)
			} else {
				needProbe = needsShortSegProbe3502(tok, slashCnt, dashCnt, underCnt, hasUpper, hasPlus, hasEq)
			}
			if needProbe {
				slotsPre := len(*slots)
				if probeDelimitedShortSegSecretsFast3502(tok, slashCnt, dashCnt, underCnt, hasUpper, hasPlus, hasEq, depth, trusted, slots) {
					tokDirty = true
					if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
						return
					}
				}
				if len(*slots) != slotsPre {
					tokDirty = true
				}
			}
		}
		// Fast path for pure lowercase snake_case identifiers with no '=', '+',
		// '/', or '-' (e.g. 16,000 unique config_section_key_NNNNN keys).
		if !hasSlash && !hasPlus && !hasEq && !hasDash && !hasUpper && hasUnder {
			if matchesSafeSnakeDigitSuffix3502(tok, lastSafeSnakePfx, lastSafeSnakeLen) {
				continue
			}
			if isSafeLowerSnakeCaseFast3502(tok) {
				if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(tok); ok {
					lastSafeSnakePfx, lastSafeSnakeLen = pfx, tl
					lastSafeSnakeNoProbe = shortSegMaxRead < len(pfx)
				}
				continue
			}
			if isSafeSnakeCaseCodeIdentifier3305(tok) {
				continue
			}
		}
		mixedBase64Alphabet := hasSlash && (hasDash || hasUnder) && !hasPlus && !hasEq
		benignSlash := false
		if hasSlash && !hasPlus && !hasEq {
			if !hasUpper && maxSlashSegLen < 20 && slashCnt >= 2 && len(tok) <= 256 && len(tok)-slashCnt >= 2 {
				benignSlash = true
			} else {
				benignSlash = isFastLowerSlashPath3502(tok) || looksLikeBenignSlashToken3502(tok)
			}
		}
		if benignSlash && mixedBase64Alphabet && maxSlashSegLen < 12 && len(tok)-1-lastURLSym < 12 {
			continue
		}
		slotsBefore := len(*slots)
		candsBefore := candidates
		decBefore := totalDecoded
		plusBefore := plusBudget
		wholeDecoded := false
		if !mixedBase64Alphabet && len(tok) != len(raw) {
			if isBenignTrailingPlusIdent3595(tok, nextByte) || isBenignTemplateKebabAffix3595(tok, nextByte) || isBenignLeadingDashIdent3595(tok) {
				if isSyntacticallyDecodableBase643378(tok) {
					if dec, ok := decodeBoundedBase64(tok); ok && (isValidAuditableTextBytes(dec) || hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec)) {
						wholeDecoded = tryCandidate(tok)
					}
				}
			} else {
				wholeDecoded = tryEmbeddedBase64Token3386(tok, nextByte, tryCandidate)
			}
		}
		if !hasSlash && (hasDash || hasUnder) && isKnownProviderIDPrefixToken(tok) && !isKnownPureHexProviderID3290(tok) {
			suffixTrusted := trusted
			if len(tok) <= 64 && !hasPlus && !hasEq && !hasProviderIDExplicitBinarySuffix3290(tok) {
				suffixTrusted = nil
			}
			overflow := visitProviderIDShiftedCandidates3366(tok, func(cand string, _ int) {
				tryCandidateWithTracker(cand, suffixTrusted)
			})
			if overflow {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			}
		}
		if !benignSlash && (hasEq || hasDash || hasUnder || hasPlus) {
			probeGluedEmbeddedBase64Budgeted3464(tok, nextByte, tryCandidate, trusted, &plusBudget, len(raw))
		}
		localExhausted = budgetExhausted
		if !hasSlash {
			if !localExhausted && !tokDirty && len(*slots) == slotsBefore && candidates == candsBefore && totalDecoded == decBefore && plusBudget == plusBefore {
				benignTokCache.record(tok, nextByte)
				benignTokCacheCount++
				if nextByte == '\n' {
					if nextI := trySkipRepeatedLongLine3668(raw, start, tokEnd, prevEnd); nextI > i {
						i, prevLongEnd = nextI, nextI
					}
				}
			}
			continue
		}
		if !mixedBase64Alphabet && strings.HasPrefix(tok, "/") {
			if noLead := strings.TrimLeft(tok, "/"); len(noLead) >= 12 && noLead != tok {
				if tryCandidate(noLead) {
					wholeDecoded = true
				}
			}
		}
		if !(benignSlash && maxSlashSegLen < 12 && (wholeDecoded || ((hasDash || hasUnder) && len(tok)-1-lastURLSym < 12))) {
			probeEmbeddedSlashBase64WithHint3502(tok, wholeDecoded, true, benignSlash, tryCandidate, trusted)
		}
		localExhausted = budgetExhausted
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
		if !localExhausted && !tokDirty && len(*slots) == slotsBefore && candidates == candsBefore && totalDecoded == decBefore && plusBudget == plusBefore {
			benignTokCache.record(tok, nextByte)
			benignTokCacheCount++
			if nextByte == '\n' {
				if nextI := trySkipRepeatedLongLine3668(raw, start, tokEnd, prevEnd); nextI > i {
					i, prevLongEnd = nextI, nextI
				}
			}
		}
	}
}

func findStrictOpaqueStringTree(v any, structDepth, encodedJSONDepth int) (string, bool) {
	if structDepth > maxStrictJSONDepth || v == nil {
		return "", false
	}
	switch typed := v.(type) {
	case string:
		if stringHasStrictOpaqueDataURI(typed) {
			return "data_uri", true
		}
		if exceedsStandaloneBase64InspectBudget(typed) {
			return "oversized_base64", true
		}
		if looksLikeJSONContainerOrString(typed) && !isBenignFlatJSONStringArrayForOpaqueTree3595(typed) {
			if stream, ok := decodeNestedJSONForStrict(typed, encodedJSONDepth); ok {
				if encodedJSONDepth >= maxNestedJSONStringDepth {
					return "nested_json_depth_exceeded", true
				}
				for _, seg := range stream.segments {
					if reason, opaque := findStrictOpaqueStringTree(seg.value, structDepth+1, encodedJSONDepth+1); opaque {
						return reason, true
					}
				}
			}
		}
	case map[string]any:
		for _, val := range typed {
			if reason, opaque := findStrictOpaqueStringTree(val, structDepth+1, encodedJSONDepth); opaque {
				return reason, true
			}
		}
	case []any:
		for _, item := range typed {
			if reason, opaque := findStrictOpaqueStringTree(item, structDepth+1, encodedJSONDepth); opaque {
				return reason, true
			}
		}
	}
	return "", false
}

func decodeNestedJSONForStrict(raw string, encodedJSONDepth int) (strictJSONStream, bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 2 {
		return strictJSONStream{}, false
	}
	first := trimmed[0]
	if first != '{' && first != '[' && first != '"' {
		return strictJSONStream{}, false
	}
	stream := decodeStrictJSONStream(trimmed)
	if len(stream.segments) == 0 {
		return strictJSONStream{}, false
	}
	if first == '"' {
		if _, isStr := stream.segments[0].value.(string); !isStr {
			return strictJSONStream{}, false
		}
		if encodedJSONDepth == 0 && (len(stream.segments) != 1 || stream.hasTrailing || stream.tail != "") {
			return strictJSONStream{}, false
		}
		return stream, true
	}
	for _, seg := range stream.segments {
		switch seg.value.(type) {
		case map[string]any, []any:
			return stream, true
		}
	}
	return strictJSONStream{}, false
}

// findInspectionDataURICandidates extracts every data: URI occurrence for
// security inspection (handling separator prefixes like '=' or '[', multiple
// URIs in one string, and trailing single quotes) without affecting RFC 2397
// wire rewriting.
func findInspectionDataURICandidates(s string) []inspectionDataURICandidate {
	var out []inspectionDataURICandidate
	n := len(s)
	for i := 0; i+5 < n; {
		next := findNextDataSchemeASCII3338(s, i)
		if next < 0 || next+5 >= n {
			break
		}
		i = next
		if i > 0 && isAlphaNum(s[i-1]) {
			i++
			continue
		}
		var prev byte
		var prevRune rune
		if i > 0 {
			prev = s[i-1]
			if prev < 0x80 {
				prevRune = rune(prev)
			} else {
				prevRune, _ = utf8.DecodeLastRuneInString(s[:i])
			}
		}
		closeDelim := matchingClosingWrapper(prev)
		switch prev {
		case '[':
			closeDelim = ']'
		case '{':
			closeDelim = '}'
		case '|':
			closeDelim = '|'
		case '^':
			closeDelim = '^'
		}
		closeRune := rune(0)
		if closeDelim == 0 && prevRune >= 0x80 {
			closeRune = matchingClosingUnicodeWrapper3290(prevRune)
		}
		j := i + 5
		strictWrap := byte(0)
		oversized := false
		if closeDelim != 0 {
			var commaIdx int
			var seenComma bool
			if n-j > 4096 {
				j, commaIdx, seenComma, strictWrap = scanClosedDelimDataURILarge3502(s, j, n, prev, closeDelim)
			} else {
				j, commaIdx, seenComma, strictWrap = scanClosedDelimDataURI3464(s, j, n, prev, closeDelim)
			}
			if !seenComma && j < n && (s[j] == ' ' || s[j] == '\t') {
				if hdrComma, ok := findDataURIHeaderCommaWithOWS3432(s, i+5); ok && hdrComma > j &&
					shouldInspectOWSDataURIHeader3432(s, i+5, hdrComma) {
					closedBefore, hdrDepth := scanDataURIHeaderOWSClosedBefore3445(s, i+5, hdrComma, prev, closeDelim)
					if !closedBefore {
						seenComma = true
						commaIdx = hdrComma
						j, strictWrap = scanClosedDelimDataURIPayload3464(s, hdrComma+1, n, prev, closeDelim, hdrDepth)
					}
				}
			}
			if seenComma && j < n && isASCIIWhitespace(s[j]) && headerHasBase64Token(s[i+5:commaIdx]) {
				j, oversized = scanBase64DataURIPayloadEnd(s, commaIdx+1, n, closeDelim, prev)
				if (prev == '[' || prev == '{' || prev == '`' || prev == '|' || prev == '^') && j < n && s[j] == closeDelim {
					strictWrap = prev
				}
			}
			cand := trimRightDataURIWrapperRunes3290(s[i:j], false)
			if len(cand) > 5 {
				if len(out) >= maxDataURICandidatesPerString3338 {
					out = append(out, inspectionDataURICandidate{oversizedBase64: true})
					return out
				}
				out = append(out, inspectionDataURICandidate{raw: cand, strictWrapperKind: strictWrap, oversizedBase64: oversized})
				if oversized {
					return out
				}
			}
			i = j
			if i < n && s[i] == closeDelim {
				i++
			}
			continue
		}
		commaIdx := -1
		if closeRune == 0 && prev != '=' {
			j = findFirstASCIIWhitespaceSIMD3338(s, j)
			if rel := strings.IndexByte(s[i+5:j], ','); rel >= 0 {
				commaIdx = i + 5 + rel
			}
		} else {
			for j < n && !isASCIIWhitespace(s[j]) {
				if closeRune != 0 && s[j] >= 0x80 {
					if r, _ := utf8.DecodeRuneInString(s[j:]); r == closeRune {
						strictWrap = 1
						break
					}
				}
				if s[j] == ',' && commaIdx < 0 {
					commaIdx = j
				}
				if prev == '=' && (s[j] == ']' || s[j] == ')' || s[j] == '>' || s[j] == '}' || s[j] == '"' || s[j] == '\'') {
					break
				}
				j++
			}
		}
		if commaIdx < 0 && j < n && (s[j] == ' ' || s[j] == '\t') {
			if hdrComma, ok := findDataURIHeaderCommaWithOWS3432(s, i+5); ok && hdrComma > j &&
				shouldInspectOWSDataURIHeader3432(s, i+5, hdrComma) {
				commaIdx = hdrComma
				if closeRune == 0 && prev != '=' {
					j = findFirstASCIIWhitespaceSIMD3338(s, hdrComma+1)
				} else {
					j = hdrComma + 1
					for j < n && !isASCIIWhitespace(s[j]) {
						if closeRune != 0 && s[j] >= 0x80 {
							if r, _ := utf8.DecodeRuneInString(s[j:]); r == closeRune {
								strictWrap = 1
								break
							}
						}
						if prev == '=' && (s[j] == ']' || s[j] == ')' || s[j] == '>' || s[j] == '}' || s[j] == '"' || s[j] == '\'') {
							break
						}
						j++
					}
				}
			}
		}
		if commaIdx >= 0 && j < n && isASCIIWhitespace(s[j]) && headerHasBase64Token(s[i+5:commaIdx]) {
			j, oversized = scanBase64DataURIPayloadEnd(s, commaIdx+1, n, 0, prev)
		}
		cand := s[i:j]
		if isStrictDataURIDelimiterPrefixRune3290(prevRune) {
			if prev != 0 && prev < 0x80 {
				strictWrap = prev
			} else {
				strictWrap = 1
			}
		}
		if prev != '=' {
			cand = trimRightDataURIWrapperRunes3290(cand, false)
		}
		if len(cand) > 5 {
			if len(out) >= maxDataURICandidatesPerString3338 {
				out = append(out, inspectionDataURICandidate{oversizedBase64: true})
				return out
			}
			out = append(out, inspectionDataURICandidate{raw: cand, strictWrapperKind: strictWrap, oversizedBase64: oversized})
			if oversized {
				return out
			}
		}
		i = j
		if closeRune != 0 && i < n && s[i] >= 0x80 {
			if r, size := utf8.DecodeRuneInString(s[i:]); r == closeRune {
				i += size
			}
		}
	}
	return out
}

func stringHasStrictOpaqueDataURI(s string) bool {
	if !mayContainDataSchemeAfterNormalize3305(s) {
		return false
	}
	if rawStrictOpaqueDataURI(s) {
		return true
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(s); changed && rawStrictOpaqueDataURI(unescaped) {
		return true
	}
	if needsInvisibleOrFullwidthNormalize(s) {
		if normalized := normalizeInvisibleAndFullwidth(s); normalized != s && rawStrictOpaqueDataURI(normalized) {
			return true
		}
	}
	return false
}

func rawStrictOpaqueDataURI(s string) bool {
	if !containsDataSchemeASCII(s) {
		return false
	}
	// Check bounded inspection candidates first so excessive (>256) data: URI
	// fan-out payloads fail closed immediately without walking all 30k-125k
	// URIs in findDataURICandidates.
	for _, cand := range findInspectionDataURICandidates(s) {
		if isStrictOpaqueInspectionDataURI(cand) {
			return true
		}
	}
	for _, cand := range findDataURICandidates(s) {
		parsed, ok := parseRFC2397DataURI(s[cand.start:cand.end], nil)
		if ok && isStrictOpaqueParsedDataURI(parsed) {
			return true
		}
	}
	return false
}

func isStrictOpaqueInspectionDataURI(cand inspectionDataURICandidate) bool {
	if cand.oversizedBase64 {
		return true
	}
	header, payload, found := strings.Cut(cand.raw[5:], ",")
	if !found {
		return false
	}
	if hasStrictDisallowedDataURIHeaderParams3305(header) {
		return true
	}
	cleanedHdr, _, _ := stripRFC2045Comments3464(header)
	parts := strings.Split(cleanedHdr, ";")
	base := strings.TrimSpace(parts[0])
	hasBase64 := equalFoldASCII(base, "base64")
	if hasBase64 {
		base = ""
	}
	for _, part := range parts[1:] {
		if equalFoldASCII(strings.TrimSpace(part), "base64") {
			hasBase64 = true
		}
	}
	if base != "" && isMediaTypeShape(base) && !isAuditableTextMediaType(base) {
		return true
	}
	if hasBase64 {
		b64Payload := payload
		if cand.strictWrapperKind == 0 {
			b64Payload = strings.TrimRight(b64Payload, ".!?;,:")
		}
		unescaped, err := url.PathUnescape(b64Payload)
		if err != nil {
			return true
		}
		decoded, ok := decodeBoundedBase64(unescaped)
		if !ok || !isValidAuditableTextBytes(decoded) {
			return true
		}
	}
	if cand.strictWrapperKind != 0 {
		if parsed, ok := parseRFC2397DataURI(cand.raw, nil); ok && isStrictOpaqueParsedDataURI(parsed) {
			return true
		}
	}
	return false
}

func isMediaTypeShape(s string) bool {
	major, minor, ok := strings.Cut(s, "/")
	if !ok || major == "" || minor == "" || strings.ContainsRune(minor, '/') {
		return false
	}
	for i := 0; i < len(major); i++ {
		if !isRFC2045TokenByte(major[i]) {
			return false
		}
	}
	for i := 0; i < len(minor); i++ {
		if !isRFC2045TokenByte(minor[i]) {
			return false
		}
	}
	return true
}
