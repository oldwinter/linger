package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	authInnerFixpointMaxIters3305  = 4
	authInnerFixpointMaxStates3305 = 64
	authDelimMaxSuffixProbes3305   = 12
	jsonNumberMaxDistinctEmit3305  = 16
	jsonNumberMaxStreamingPII3305  = 16
	maxSpaceSplitB64TokensAuth3305 = 256
)

// authTokenInspectSubCandidates3305 inspects delimiter-prefixed, multi-'=',
// single-delimiter-preserving, and modulo-4-shifted Base64/secret sub-slices
// of an auth header token so RFC-6750 punctuation prefixes (-, _, /, +, ==,
// a=b=) and len%4==1 length shifts cannot evade scanning while preserving
// benign provider keys and magpie-lingerx-<shortAgentID> slugs.
func authTokenInspectSubCandidates3305(lowerName, cand string, allowOpaque bool) bool {
	seen := make(map[string]struct{}, 16)
	checkSub := func(sub string, subAllowOpaque bool) bool {
		if len(sub) < 12 || sub == cand {
			return false
		}
		if _, dup := seen[sub]; dup {
			return false
		}
		seen[sub] = struct{}{}
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, sub) {
			return true
		}
		return authTokenCheckBase64Layers3265(lowerName, sub, subAllowOpaque, 0)
	}

	// 1. Trim leading RFC-6750 / Base64 delimiter prefixes (-, _, +, /, =, :, .).
	if trimmed := strings.TrimLeft(cand, "-_+/=:."); trimmed != cand && checkSub(trimmed, false) {
		return true
	}
	if trimmedRight := strings.TrimRight(cand, ":."); trimmedRight != cand && checkSub(trimmedRight, false) {
		return true
	}

	// 2. Scan contiguous embedded Base64 runs across non-Base64 punctuation
	// and split on EVERY '=' run (covering ==<b64>, a=b=<b64>, and <b64>=tail).
	n := len(cand)
	for i := 0; i < n; {
		if !isEmbeddedBase64Byte(cand[i]) {
			i++
			continue
		}
		start := i
		for i < n && isEmbeddedBase64Byte(cand[i]) {
			i++
		}
		run := cand[start:i]
		if len(run) >= 12 {
			if checkSub(run, false) {
				return true
			}
			if trimmedRun := strings.TrimLeft(run, "-_+/="); trimmedRun != run && checkSub(trimmedRun, false) {
				return true
			}
		}
		for k := 0; k < len(run); {
			if run[k] != '=' {
				k++
				continue
			}
			kEnd := k
			for kEnd < len(run) && run[kEnd] == '=' {
				kEnd++
			}
			if kEnd-k <= 2 && kEnd >= 12 && checkSub(run[:kEnd], false) {
				return true
			}
			if kEnd < len(run) {
				tail := run[kEnd:]
				if checkSub(tail, false) {
					return true
				}
				if trimmedTail := strings.TrimLeft(tail, "-_+/="); trimmedTail != tail && checkSub(trimmedTail, false) {
					return true
				}
			}
			k = kEnd
		}
	}

	// 3. Single-delimiter splits and bounded suffixes across -, _, +, /, :, .
	// Splitting on '-' alone preserves RawURL '_' (e.g. magpie-lingerx-a-<20x gYK_>);
	// splitting on '_' alone preserves RawURL '-'; suffixes handle payloads
	// containing the delimiter itself (e.g. magpie-lingerx-a-<20x gYK->).
	for _, delim := range []byte{'-', '_', '+', '/', ':', '.'} {
		if strings.IndexByte(cand, delim) < 0 {
			continue
		}
		segAllowOpaque := allowOpaque && (delim == '-' || delim == '_')
		segStart := 0
		suffixProbes := 0
		for i := 0; i <= n; i++ {
			if i < n && cand[i] != delim {
				continue
			}
			seg := cand[segStart:i]
			if len(seg) >= 12 && checkSub(seg, segAllowOpaque) {
				return true
			}
			if i < n && suffixProbes < authDelimMaxSuffixProbes3305 {
				suffixProbes++
				suffix := cand[i+1:]
				if len(suffix) >= 12 {
					// Avoid creating synthetic leading '-'/'_' on benign slugs
					// (delimiter splitting already inspects the clean segment).
					if suffix[0] != '-' && suffix[0] != '_' {
						if checkSub(suffix, segAllowOpaque) {
							return true
						}
					}
				}
			}
			segStart = i + 1
		}
	}

	// 4. O(1) modulo-4 alignment shifts (1..3 byte prefix) and len%4==1
	// trailing-byte trim so 1..3-char prefixes like "aQUtJ...=" cannot dodge
	// Base64 alignment.
	for offset := 1; offset <= 3 && n-offset >= 12; offset++ {
		sub := cand[offset:]
		if sub[0] == '-' || sub[0] == '_' {
			continue
		}
		if checkSub(sub, allowOpaque) {
			return true
		}
	}
	if n >= 13 && n%4 == 1 {
		sub := cand[:n-1]
		if last := sub[len(sub)-1]; last != '-' && last != '_' {
			if checkSub(sub, allowOpaque) {
				return true
			}
		}
	}

	return false
}

// authTokenInspectProviderSuffixShifts3305 checks 1..3-byte alignment shifts
// on provider-key suffixes (after sk-/sk-proj-/sk-ant-/pk-/rk-) while
// respecting allowOpaque so real provider credentials stay allowed.
func authTokenInspectProviderSuffixShifts3305(lowerName, suffix string, allowOpaque bool) bool {
	for offset := 1; offset <= 3 && len(suffix)-offset >= 12; offset++ {
		sub := suffix[offset:]
		if sub[0] == '-' || sub[0] == '_' {
			continue
		}
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, sub) {
			return true
		}
		if authTokenCheckBase64Layers3265(lowerName, sub, allowOpaque, 0) {
			return true
		}
	}
	return false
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

// authTokenInspectJWT3305 strictly validates all 3 RFC 7515 JWT segments:
// header and payload must be valid unpadded Base64URL JSON objects free of
// secrets/PII/covert encodings, and the signature segment must strictly decode
// as RFC 7515 RawURL Base64 (failing closed on ':', '=', '+', '/', or invalid
// lengths/decodes) and pass full unexempted direct secret/PII checks plus
// decoded-byte inspection.
func authTokenInspectJWT3305(lowerName, tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return true
	}
	for i := range 2 {
		seg := parts[i]
		if seg == "" || len(seg)%4 == 1 || !isBase64URLStr3290(seg) {
			return true
		}
		dec, err := base64.RawURLEncoding.DecodeString(seg)
		if err != nil || len(dec) == 0 || len(dec) > maxMultimodalBase64InspectBytes {
			return true
		}
		if !isValidAuditableTextBytes(dec) {
			return true
		}
		trimmed := strings.TrimSpace(string(dec))
		if len(trimmed) < 2 || trimmed[0] != '{' || trimmed[len(trimmed)-1] != '}' {
			return true
		}
		if authTokenInspectDecodedText3305(lowerName, trimmed, 1) {
			return true
		}
	}

	sig := parts[2]
	if sig == "" || len(sig)%4 == 1 || !isBase64URLStr3290(sig) {
		return true
	}
	dec, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(dec) == 0 || len(dec) > maxMultimodalBase64InspectBytes {
		return true
	}
	if authTokenHasDirectUnexemptedSecretOrPII3305(sig) {
		return true
	}
	if hasBinaryFileMagic(dec) {
		return true
	}
	if isValidAuditableTextBytes(dec) && authTokenInspectDecodedText3305(lowerName, string(dec), 1) {
		return true
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 && authTokenInspectDecodedText3305(lowerName, utf16Text, 1) {
		return true
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 && authTokenInspectDecodedText3305(lowerName, utf32Text, 1) {
		return true
	}
	for _, run := range extractPrintableTextRuns(dec) {
		if authTokenInspectDecodedText3305(lowerName, run, 1) {
			return true
		}
	}
	return false
}

// unescapeJSONSlashAndUnicode3305 decodes both JSON \uXXXX escapes (including
// UTF-16 surrogate pairs) and JSON \/ forward-slash escapes so Base64 strings
// containing escaped slashes (e.g. "\/\/\/\/...") are inspected cleanly.
func unescapeJSONSlashAndUnicode3305(s string) (string, bool) {
	cur := s
	changed := false
	if u, ok := unescapeJSONUnicodeEscapes(cur); ok && u != cur {
		cur = u
		changed = true
	}
	if strings.Contains(cur, `\/`) {
		replaced := strings.ReplaceAll(cur, `\/`, `/`)
		if replaced != cur {
			cur = replaced
			changed = true
		}
	}
	return cur, changed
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
		trimmed := strings.TrimSpace(candidate)
		if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
			if authTokenCheckBase64Layers3265(lowerName, trimmed, false, depth) {
				return true
			}
		}
		if authTokenCheckEmbeddedBase64InDecoded3305(lowerName, candidate, trimmed, depth) {
			return true
		}
		return authTokenCheckSpaceSplitBase643305(lowerName, candidate, depth)
	}

	for iter := 0; iter < authInnerFixpointMaxIters3305 && len(frontier) > 0; iter++ {
		nextFrontier := make([]string, 0, len(frontier))
		queuedNext := make(map[string]struct{}, len(frontier))
		enqueue := func(s string) {
			if s == "" || len(seen)+len(queuedNext) >= authInnerFixpointMaxStates3305 {
				return
			}
			if _, ok := seen[s]; ok {
				return
			}
			if _, ok := queuedNext[s]; ok {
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
		if _, changed := unescapeJSONUnicodeEscapes(rem); changed {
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
		for _, pr := range extractPrintableTextRuns(dec) {
			if authTokenHasInnerDisallowedSecretOrPII3290(pr) {
				return true
			}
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
		if len(toks) < maxSpaceSplitB64TokensAuth3305 {
			toks = append(toks, tok)
			totalLen += len(tok)
		}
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

// emitJSONNumberInspectionStrings3305 scans BOTH mantissa (integer + fraction)
// and scientific-notation exponent digit streams in a single O(N) streaming
// pass with zero middle-chunk eviction: the first 16 distinct zero-separated
// digit chunks are emitted directly and every subsequent chunk is checked
// inline with isPureDigitsNumericPII3305 in O(1) memory.
func emitJSONNumberInspectionStrings3305(raw string, emit func(string)) {
	if raw == "" {
		return
	}
	seen := make(map[string]struct{}, 8)
	distinctEmitted := 0
	piiEmitted := 0

	emitUnique := func(s string) {
		if len(s) < jsonNumberMinChunkDigits {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		distinctEmitted++
		emit(s)
	}

	emitStreamChunk := func(s string) {
		if len(s) < jsonNumberMinChunkDigits {
			return
		}
		if distinctEmitted < jsonNumberMaxDistinctEmit3305 {
			emitUnique(s)
			return
		}
		if piiEmitted < jsonNumberMaxStreamingPII3305 && isPureDigitsNumericPII3305(s) {
			if _, dup := seen[s]; dup {
				return
			}
			seen[s] = struct{}{}
			piiEmitted++
			emit(s)
		}
	}

	if len(raw) >= jsonNumberMinChunkDigits && len(raw) <= maxRawJSONNumberScanLen {
		emitUnique(raw)
	}

	s := strings.TrimSpace(raw)
	if s == "" {
		return
	}
	if s[0] == '-' || s[0] == '+' {
		s = s[1:]
	}
	mantissa := s
	expPart := ""
	hasExp := false
	if eIdx := strings.IndexAny(s, "eE"); eIdx >= 0 {
		mantissa = s[:eIdx]
		expPart = s[eIdx+1:]
		if len(expPart) > 0 && (expPart[0] == '+' || expPart[0] == '-') {
			expPart = expPart[1:]
		}
		hasExp = true
	}
	if hasExp || len(raw) <= maxRawJSONNumberScanLen {
		if normalized, ok := normalizeJSONNumberForInspection(raw); ok {
			emitUnique(normalized)
		}
	}
	intPart, fracPart, hasDot := strings.Cut(mantissa, ".")
	if len(raw) <= maxRawJSONNumberScanLen && !hasDot && !hasExp {
		return
	}

	streamZeroSeparatedSinglePart3305(intPart, emitStreamChunk)
	if hasDot {
		streamZeroSeparatedSinglePart3305(fracPart, emitStreamChunk)
	}
	if hasExp && hasDot {
		streamZeroSeparatedDigitChunks3305(intPart, fracPart, emitStreamChunk)
	}
	if hasExp && len(expPart) >= jsonNumberMinChunkDigits {
		streamZeroSeparatedSinglePart3305(expPart, emitStreamChunk)
	}
}

func streamZeroSeparatedSinglePart3305(part string, emit func(string)) {
	n := len(part)
	if n < jsonNumberMinChunkDigits {
		return
	}
	record := func(start, end int) {
		for start < end && part[start] == '0' {
			start++
		}
		for end > start && part[end-1] == '0' {
			end--
		}
		ln := end - start
		if ln < jsonNumberMinChunkDigits {
			return
		}
		if ln <= jsonNumberMaxChunkLen {
			emit(part[start:end])
			return
		}
		emit(part[start : start+jsonNumberMaxChunkLen])
		emit(part[end-jsonNumberMaxChunkLen : end])
	}

	chunkStart := -1
	lastNonZero := -1
	for i := 0; i < n; {
		c := part[i]
		if c == '0' {
			zStart := i
			i++
			for i < n && part[i] == '0' {
				i++
			}
			if chunkStart >= 0 && i-zStart >= jsonNumberMinZeroGapSplit {
				record(chunkStart, lastNonZero+1)
				chunkStart = -1
				lastNonZero = -1
			}
			continue
		}
		if c < '1' || c > '9' {
			return
		}
		if chunkStart < 0 {
			chunkStart = i
		}
		lastNonZero = i
		i++
	}
	if chunkStart >= 0 && lastNonZero >= chunkStart {
		record(chunkStart, lastNonZero+1)
	}
}

func streamZeroSeparatedDigitChunks3305(partA, partB string, emit func(string)) {
	totalLen := len(partA) + len(partB)
	if totalLen < jsonNumberMinChunkDigits {
		return
	}
	byteAt := func(idx int) byte {
		if idx < len(partA) {
			return partA[idx]
		}
		return partB[idx-len(partA)]
	}
	sliceSpan := func(start, end int) string {
		if end <= len(partA) {
			return partA[start:end]
		}
		if start >= len(partA) {
			return partB[start-len(partA) : end-len(partA)]
		}
		return partA[start:] + partB[:end-len(partA)]
	}

	recordChunk := func(start, end int) {
		for start < end && byteAt(start) == '0' {
			start++
		}
		for end > start && byteAt(end-1) == '0' {
			end--
		}
		n := end - start
		if n < jsonNumberMinChunkDigits {
			return
		}
		if n <= jsonNumberMaxChunkLen {
			emit(sliceSpan(start, end))
			return
		}
		emit(sliceSpan(start, start+jsonNumberMaxChunkLen))
		emit(sliceSpan(end-jsonNumberMaxChunkLen, end))
	}

	chunkStart := -1
	lastNonZero := -1
	zeroRun := 0
	for i := 0; i < totalLen; i++ {
		c := byteAt(i)
		if c < '0' || c > '9' {
			return
		}
		if c == '0' {
			if chunkStart >= 0 {
				zeroRun++
				if zeroRun >= jsonNumberMinZeroGapSplit {
					recordChunk(chunkStart, lastNonZero+1)
					chunkStart = -1
					lastNonZero = -1
					zeroRun = 0
				}
			}
			continue
		}
		if chunkStart < 0 {
			chunkStart = i
		}
		lastNonZero = i
		zeroRun = 0
	}
	if chunkStart >= 0 && lastNonZero >= chunkStart {
		recordChunk(chunkStart, lastNonZero+1)
	}
}
