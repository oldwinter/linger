package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	authInnerFixpointMaxIters3305  = 4
	authInnerFixpointMaxStates3305 = 64
	jsonNumberMaxDistinctEmit3305  = 16
	jsonNumberMaxStreamingPII3305  = 16
	maxSpaceSplitB64TokensAuth3305 = 256
)

// authTokenInspectSubCandidates3305 delegates to the 3338 sub-candidate
// inspector covering O(1) modulo-4 alignment shifts across delimited segments.
func authTokenInspectSubCandidates3305(lowerName, cand string, allowOpaque bool) bool {
	return authTokenInspectSubCandidates3338(lowerName, cand, allowOpaque)
}

// authTokenInspectProviderSuffixShifts3305 checks 1..3-byte alignment shifts
// on provider-key suffixes (after sk-/sk-proj-/sk-ant-/pk-/rk-) while
// respecting allowOpaque so real provider credentials stay allowed.
func authTokenInspectProviderSuffixShifts3305(lowerName, suffix string, allowOpaque bool) bool {
	return visitMod4ShiftTrims3386(suffix, false, true, func(sub string, _ int) bool {
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, sub) {
			return true
		}
		return authTokenCheckBase64Layers3265(lowerName, sub, allowOpaque, 0)
	})
}

// authTokenHasDirectUnexemptedSecretOrPII3305 runs all deterministic secret
// and PII detectors (without Shannon high-entropy heuristics and without any
// API_KEY/JWT exemptions) so plaintext secrets smuggled in a JWT signature
// segment are always caught while random cryptographic signatures stay allowed.
func authTokenHasDirectUnexemptedSecretOrPII3305(s string) bool {
	if authTokenMatchDirectUnexempted3305(s) {
		return true
	}
	if needsInvisibleOrFullwidthNormalize(s) {
		if norm := normalizeInvisibleAndFullwidth(s); norm != "" && norm != s {
			if authTokenMatchDirectUnexempted3305(norm) {
				return true
			}
		}
	}
	return false
}

func authTokenMatchDirectUnexempted3305(s string) bool {
	return len(detectPEMPrivateKeys(s)) > 0 ||
		len(detectEmails(s)) > 0 ||
		len(detectSSNs(s)) > 0 ||
		len(detectCNResidentIDs(s)) > 0 ||
		len(detectCreditCards(s)) > 0 ||
		len(detectPhones(s)) > 0 ||
		len(detectInternalIPs(s)) > 0 ||
		len(detectTokenAndAssignmentSecrets(s, false, 0, 0)) > 0
}

// authTokenInspectJWT3305 delegates to the 3338 JWT inspector with real
// strict JSON object parsing and unescaping of header and payload claims.
func authTokenInspectJWT3305(lowerName, tok string) bool {
	return authTokenInspectJWT3338(lowerName, tok)
}

// unescapeJSONSlashAndUnicode3305 delegates to the 3338 single-pass JSON
// string unescaper covering \uXXXX, \/, \n, \t, \r, and \\.
func unescapeJSONSlashAndUnicode3305(s string) (string, bool) {
	return unescapeJSONStringEscapes3338(s)
}

// authTokenInspectDecodedText3305 runs a unified bounded fixpoint loop (max 4
// iterations) alternating percent-decoding (with %Z break variants), JSON
// \uXXXX and \/ unescaping, Unicode normalization, space-split Base64
// reassembly, embedded/standalone Base64 decoding, and full inner secret/PII
// detection, failing closed when decodable %HH or \uXXXX remains after the
// iteration cap.
func authTokenInspectDecodedText3305(lowerName, text string, depth int) bool {
	if text == "" {
		return false
	}
	seen := make(map[string]struct{}, 16)
	frontier := []string{text}

	inspectOne := func(candidate string) bool {
		if containsDataSchemeASCII(candidate) {
			return true
		}
		if authTokenHasInnerDisallowedSecretOrPII3290(candidate) {
			return true
		}
		if wsNorm, changed := authTokenNormalizeWhitespaceToSpace3338(candidate); changed &&
			authTokenHasInnerDisallowedSecretOrPII3290(wsNorm) {
			return true
		}
		trimmed := strings.TrimSpace(candidate)
		if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
			if authTokenCheckBase64Layers3265(lowerName, trimmed, false, depth) {
				return true
			}
		}
		if authTokenCheckEmbeddedBase64InDecoded3305(lowerName, candidate, trimmed, depth) {
			return true
		}
		if authTokenCheckSpaceSplitBase643305(lowerName, candidate, depth) {
			return true
		}
		return authTokenCheckDelimitedAndMultilineBase643386(lowerName, candidate, depth, false, false)
	}

	stateOverflow := false
	for iter := 0; iter < authInnerFixpointMaxIters3305 && len(frontier) > 0; iter++ {
		nextFrontier := make([]string, 0, len(frontier))
		queuedNext := make(map[string]struct{}, len(frontier))
		enqueue := func(s string) {
			if s == "" {
				return
			}
			if _, ok := seen[s]; ok {
				return
			}
			if _, ok := queuedNext[s]; ok {
				return
			}
			if len(seen)+len(queuedNext) >= authInnerFixpointMaxStates3305 {
				stateOverflow = true
				return
			}
			queuedNext[s] = struct{}{}
			nextFrontier = append(nextFrontier, s)
		}

		for _, cand := range frontier {
			if _, dup := seen[cand]; dup {
				continue
			}
			seen[cand] = struct{}{}
			if inspectOne(cand) {
				return true
			}
			if needsInvisibleOrFullwidthNormalize(cand) {
				if norm := normalizeInvisibleAndFullwidth(cand); norm != "" && norm != cand {
					enqueue(norm)
				}
			}
			if unescaped, changed := unescapeJSONSlashAndUnicode3305(cand); changed && unescaped != cand {
				enqueue(unescaped)
			}
			if strings.IndexByte(cand, '%') >= 0 {
				emitInvalidPercentBreakVariants3290(cand, false, func(broken string) {
					if broken != cand {
						enqueue(broken)
					}
				})
				if dec, pctChanged, _ := lenientPercentDecode(cand, false); pctChanged && dec != cand {
					enqueue(dec)
				}
			}
			if stateOverflow {
				return true
			}
		}
		frontier = nextFrontier
	}

	// Inspect the final boundary states produced on the last iteration and fail
	// closed if decodable %HH or \uXXXX nesting still persists past the bound.
	for _, rem := range frontier {
		if _, dup := seen[rem]; dup {
			continue
		}
		seen[rem] = struct{}{}
		if inspectOne(rem) {
			return true
		}
		if strings.IndexByte(rem, '%') >= 0 {
			hit := false
			emitInvalidPercentBreakVariants3290(rem, false, func(broken string) {
				if !hit && broken != rem && inspectOne(broken) {
					hit = true
				}
			})
			if hit {
				return true
			}
			if _, pctChanged, _ := lenientPercentDecode(rem, false); pctChanged {
				return true
			}
		}
		if _, changed := unescapeJSONSlashAndUnicode3305(rem); changed {
			return true
		}
	}
	return false
}

func authTokenCheckEmbeddedBase64InDecoded3305(lowerName, candidate, trimmed string, depth int) bool {
	for i := 0; i < len(candidate); {
		if !isEmbeddedBase64Byte(candidate[i]) {
			i++
			continue
		}
		start := i
		for i < len(candidate) && isEmbeddedBase64Byte(candidate[i]) {
			i++
		}
		tok := candidate[start:i]
		if len(tok) < 12 || tok == trimmed {
			continue
		}
		if isOrdinaryProseWord(tok) || isUUIDShape(tok) || isGitSHAShape(tok) ||
			isPureHexString(tok) || isBenignModelPathSegment(tok) || isDatedProtocolTag(tok) ||
			isCamelCaseCodeIdentifier(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) {
			continue
		}
		if authTokenCheckBase64Layers3265(lowerName, tok, false, depth) {
			return true
		}
	}
	return false
}

// authTokenCheckSpaceSplitBase643305 reassembles contiguous runs of
// whitespace-separated Base64 chunks (including 2..12-char runs such as
// "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=") inside decoded auth/JWT text without
// false-positiving on ordinary lowercase JSON scope strings ("read write").
func authTokenCheckSpaceSplitBase643305(lowerName, candidate string, depth int) bool {
	if !strings.ContainsAny(candidate, " \t\r\n") {
		return false
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var toks []string
	totalLen := 0
	runsChecked := 0

	flushRun := func() bool {
		if len(toks) < 2 || totalLen < 12 {
			toks = toks[:0]
			totalLen = 0
			return false
		}
		run := toks
		runLen := totalLen
		toks = toks[:0]
		totalLen = 0

		if runLen > maxEncoded {
			return true
		}
		if runsChecked >= maxSpaceSplitB64AuthRuns3366 {
			return true
		}
		runsChecked++
		allOrdinaryProse := true
		allWordOrSnake := true
		hasPadOrStdSym := false
		for _, tok := range run {
			if !isOrdinaryProseWord(tok) {
				allOrdinaryProse = false
			}
			if !isOrdinaryProseWord(tok) && !isAllUpperASCIIWord(tok) &&
				!isUpperSnakeCaseIdentifier(tok) &&
				!(isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok)) &&
				!isCamelCaseCodeIdentifier(tok) {
				allWordOrSnake = false
			}
			if strings.ContainsAny(tok, "+/=") {
				hasPadOrStdSym = true
			}
		}
		joined := strings.Join(run, "")
		if depth >= maxBase64DecodeDepth {
			if !allOrdinaryProse || hasPadOrStdSym {
				return authTokenCheckBase64AtDepthLimit3290(joined)
			}
			return false
		}
		dec, ok := decodeBoundedBase64(joined)
		if !ok {
			return false
		}
		if hasBinaryFileMagic(dec) {
			return true
		}
		if isValidAuditableTextBytes(dec) {
			return authTokenInspectDecodedText3305(lowerName, string(dec), depth+1)
		}
		if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
			if authTokenInspectDecodedText3305(lowerName, utf16Text, depth+1) {
				return true
			}
		}
		if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
			if authTokenInspectDecodedText3305(lowerName, utf32Text, depth+1) {
				return true
			}
		}
		if authTokenInspectPrintableBytes3338(lowerName, dec, depth+1) {
			return true
		}
		if hasExplicitControlHeavyBinary3265(dec) {
			return true
		}
		if hasPadOrStdSym {
			return isStrictOpaqueBinaryBase64(joined, dec)
		}
		if shouldTrustMultilineWrappedBinary3305(run, dec, hasPadOrStdSym, allWordOrSnake, allOrdinaryProse) {
			return isStrictOpaqueBinaryBase64(joined, dec)
		}
		return false
	}

	n := len(candidate)
	for i := 0; i < n; {
		if isASCIIWhitespace(candidate[i]) {
			i++
			continue
		}
		if !isEmbeddedBase64Byte(candidate[i]) {
			if flushRun() {
				return true
			}
			i++
			continue
		}
		start := i
		for i < n && isEmbeddedBase64Byte(candidate[i]) {
			i++
		}
		tok := candidate[start:i]
		// A token directly glued to non-whitespace non-Base64 text (e.g. a
		// key name followed by ':' or '"' before a space) still ends at i;
		// trailing '"' ends the JSON string value so flush right after adding.
		if !isCompactBase64Token(tok) {
			if flushRun() {
				return true
			}
			continue
		}
		if len(toks) >= maxSpaceSplitB64TokensAuth3305 {
			if flushRun() {
				return true
			}
		}
		toks = append(toks, tok)
		totalLen += len(tok)
		if strings.HasSuffix(tok, "=") || (i < n && !isASCIIWhitespace(candidate[i])) {
			if flushRun() {
				return true
			}
		}
	}
	return flushRun()
}

// isPureDigitsNumericPII3305 checks whether a pure ASCII base-10 digit chunk
// matches any deterministic numeric PII detector (payment card IIN + Luhn,
// 18-digit CN resident ID with valid date/checksum, or 11/13-digit CN mobile)
// in O(len) time and zero heap allocations.
func isPureDigitsNumericPII3305(chunk string) bool {
	n := len(chunk)
	if n < 11 || n > 19 {
		return false
	}
	if n == 11 && chunk[0] == '1' && chunk[1] >= '3' && chunk[1] <= '9' {
		return true
	}
	if n == 13 && chunk[0] == '8' && chunk[1] == '6' && chunk[2] == '1' && chunk[3] >= '3' && chunk[3] <= '9' {
		return true
	}
	if n == 18 && isValidCNResidentID(chunk) {
		return true
	}
	if n >= 13 && isValidPaymentCardIIN(chunk) && passesLuhn(chunk) {
		return true
	}
	return false
}

// emitJSONNumberInspectionStrings3305 delegates to the 3338 streaming
// mantissa + exponent inspector preserving meaningful trailing '0' digits.
func emitJSONNumberInspectionStrings3305(raw string, emit func(string)) {
	emitJSONNumberInspectionStrings3338(raw, emit)
}
