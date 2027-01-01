package privacy

import (
	"encoding/base64"
	"mime"
	"strings"
)

const (
	// maxDataURICandidatesPerString3338 caps extracted data: URI candidates
	// per string so adversarial 30k-125k URI fan-out payloads fail closed in
	// Strict mode in single-digit milliseconds instead of >1s.
	maxDataURICandidatesPerString3338 = 256

	// maxUnwrappedHorizSpaceB64Tokens3338 caps horizontal-space-separated
	// tokens inside a single unwrapped data:...;base64, URI (>10,000 so
	// large benign 2-char lookahead controls stay 200 OK while 160k-200k
	// adversarial lookahead bombs fail closed in O(N) well under 30ms).
	maxUnwrappedHorizSpaceB64Tokens3338 = 16384

	// maxSpeculativeInvalidLineTokens3338 bounds newline-separated speculative
	// invalid-UTF-8 prose lookahead after a clean complete base64 chunk.
	maxSpeculativeInvalidLineTokens3338 = 1024

	strictFastAbortEligibleQueryKind opaqueTokenKind = "strict_fast_abort_eligible_query"
	strictDoSAbortedRecordKind       opaqueTokenKind = "strict_dos_aborted_record"
	strictDoSAbortedQueryKind        opaqueTokenKind = "strict_dos_aborted_query"

	maxDecodedTextFixpointIters3338       = 4
	maxDecodedTextFixpointStates3338      = 32
	largeDecodedPercentFixpointThresh3338 = 8192
	maxDoublePercentAmplifyEscapes3338    = 4096
)

// canStrictFastAbortDoS3338 reports whether an airlockCore may short-circuit
// full Detector.Detect scanning once a Strict-mode DoS cap (>256 data: URIs,
// >16384 unwrapped base64 tokens, or >4096 double-percent escapes) trips,
// while leaving Standard/Permissive modes, DecisionResolver flows, and live
// LocalClassifier hooks (including formal trace verification) untouched.
func canStrictFastAbortDoS3338(c *airlockCore) bool {
	if c == nil || c.policy == nil || c.policy.Config().Mode != PolicyModeStrict {
		return false
	}
	if c.decisionResolver != nil {
		return false
	}
	return c.detector == nil || c.detector.LocalClassifier() == nil
}

// exceedsDoublePercentAmplification3338 reports in O(cap) time and zero heap
// allocations whether a large data: URI payload contains more than
// maxDoublePercentAmplifyEscapes3338 double-percent (%25HH or %25u/%5Cu)
// escapes so Strict mode fails closed in <30ms instead of materializing
// multiple 200-600 KiB decoded intermediate buffers.
func exceedsDoublePercentAmplification3338(raw string) bool {
	if len(raw) <= largeDecodedPercentFixpointThresh3338 {
		return false
	}
	comma := strings.IndexByte(raw, ',')
	if comma < 0 || comma+1 >= len(raw) {
		return false
	}
	payload := raw[comma+1:]
	count := 0
	for i := 0; i+4 < len(payload); {
		rel := strings.IndexByte(payload[i:], '%')
		if rel < 0 {
			break
		}
		i += rel
		if i+4 >= len(payload) {
			break
		}
		if payload[i+1] == '2' && payload[i+2] == '5' {
			if _, ok := decodePercentOctet("%"+payload[i+3:i+5], 0); ok {
				count++
				if count > maxDoublePercentAmplifyEscapes3338 {
					return true
				}
				i += 5
				continue
			}
			if payload[i+3] == '2' && payload[i+4] == '5' {
				count++
				if count > maxDoublePercentAmplifyEscapes3338 {
					return true
				}
				i += 5
				continue
			}
		}
		i++
	}
	return false
}

// isBenignAcronymVersionTag3338 structurally matches uppercase technical
// acronym/version tags such as SHA256, AES256, or HTTP200 while rejecting
// short [A-Z]{1,4}[0-9]+ Base64 chunks (e.g. NDE1, LTU1, LTY3, QTA0, E1)
// in lockstep with isMixedChunkBenignToken3502.
func isBenignAcronymVersionTag3338(tok string) bool {
	if isShortUpperDigitBase64Chunk3595(tok) {
		return false
	}
	n := len(tok)
	if n < 2 || n > 12 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'A' && tok[i] <= 'Z' {
		i++
	}
	if i == 0 || i > 8 || i == n {
		return false
	}
	dStart := i
	for i < n && tok[i] >= '0' && tok[i] <= '9' {
		i++
	}
	return i == n && i-dStart <= 4
}

// isTitleCasePlusAcronym3338 structurally matches a TitleCase vowel-bearing
// word immediately followed by a short uppercase acronym (e.g. OpenAI, CoreML,
// FastAPI) without word lists.
func isTitleCasePlusAcronym3338(tok string) bool {
	n := len(tok)
	if n < 5 || n > 24 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 1
	hasVowel := isASCIIVowelOrY3290(tok[0])
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		if isASCIIVowelOrY3290(tok[i]) {
			hasVowel = true
		}
		i++
	}
	if i-1 < 2 || !hasVowel || i == n {
		return false
	}
	uStart := i
	for i < n && tok[i] >= 'A' && tok[i] <= 'Z' {
		i++
	}
	return i == n && i-uStart >= 1 && i-uStart <= 4
}

// isBenignDataURITrailingWord3338 reports whether tok is shaped like ordinary
// trailing prose, an acronym, a version/encoding tag (UTF8), a CamelCase/
// TitleCase+Acronym identifier (OpenAI), a benign media type (application/json),
// or a clean code/path identifier rather than a covert Base64 continuation.
func isBenignDataURITrailingWord3338(tok, unesc string) bool {
	if isOrdinaryProseWord(tok) || isAllUpperASCIIWord(tok) ||
		isBenignAcronymVersionTag3338(tok) || isTitleCasePlusAcronym3338(tok) ||
		isCamelCaseCodeIdentifier(tok) || isUpperSnakeCaseIdentifier(tok) ||
		isSafeSnakeCaseCodeIdentifier3305(tok) ||
		(isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok)) ||
		isUUIDShape(tok) || isPureHexString(tok) || allASCIIBase10(tok) {
		return true
	}
	// Preserve short encoding/version tags like UTF8, UTF16, TLS13 as trailing
	// words after a complete data: URI (when Base64-decoded bytes carry no
	// NUL/control bytes) while keeping isBenignAcronymVersionTag3338 strict
	// for space-split Base64 scanning (P0-2).
	if len(tok) >= 4 && isShortUpperDigitBase64Chunk3595(tok) {
		if dec, ok := decodeBoundedBase64(tok); ok && isValidAuditableTextBytes(dec) {
			return true
		}
	}
	if strings.IndexByte(unesc, '/') >= 0 && strings.IndexByte(unesc, '+') < 0 {
		if isMediaTypeShape(unesc) || isAllLowerSlashPath(unesc) || looksLikeBenignSlashToken(unesc) {
			return true
		}
	}
	return false
}

// isNonProseBase64BinaryContinuation3338 identifies an unmistakable non-prose
// Base64 binary/secret continuation token (e.g. /wAA, +wAA, gYKD, QUtJ) after
// a clean UTF-8 first chunk so scanBase64DataURIPayloadEnd3338 commits it and
// Strict mode fails closed instead of silently truncating back to the first chunk.
func isNonProseBase64BinaryContinuation3338(tok, unesc string, qLen uint8) bool {
	if len(unesc) < 4 {
		return false
	}
	if strings.ContainsAny(unesc, "+/") {
		if isMediaTypeShape(unesc) {
			return false
		}
		if strings.IndexByte(unesc, '/') >= 0 && strings.IndexByte(unesc, '+') < 0 &&
			(isAllLowerSlashPath(unesc) || looksLikeBenignSlashToken(unesc)) {
			return false
		}
		return true
	}
	if qLen != 0 || len(unesc)%4 != 0 {
		return false
	}
	return !isBenignDataURITrailingWord3338(tok, unesc)
}

// classifyFastBase64Token3338 trims wrapper/sentence punctuation and validates
// Base64/percent alphabet plus simple prose/upper classification in one ASCII
// fast path to minimize per-token overhead on 10k+ token inputs under -race.
func classifyFastBase64Token3338(raw string) (tok string, trimmedRight, valid, isProse, isAllUpper, hasPct bool) {
	end := len(raw)
	for end > 0 {
		last := raw[end-1]
		if last < 0x80 {
			switch last {
			case '\'', '"', '<', '>', ')', ']', '}', '`', '|', '^', '.', '!', '?', ';', ',', ':':
				end--
				continue
			}
			break
		}
		tok = trimRightDataURIWrapperRunes3290(raw[:end], true)
		trimmedRight = len(tok) < len(raw)
		if tok == "" || !isBase64OrPercentToken(tok) {
			return "", trimmedRight, false, false, false, false
		}
		return tok, trimmedRight, true, isOrdinaryProseWord(tok), isAllUpperASCIIWord(tok), strings.IndexByte(tok, '%') >= 0
	}
	tok = raw[:end]
	trimmedRight = end < len(raw)
	n := len(tok)
	if n == 0 {
		return "", trimmedRight, false, false, false, false
	}
	isProse = n <= 64
	isAllUpper = n >= 2 && n <= 16
	for i := 0; i < n; i++ {
		c := tok[i]
		if c >= 'a' && c <= 'z' {
			isAllUpper = false
			continue
		}
		if c >= 'A' && c <= 'Z' {
			if i > 0 {
				isProse = false
			}
			continue
		}
		isProse = false
		isAllUpper = false
		if (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '=' || c == '-' || c == '_' {
			continue
		}
		if c == '%' {
			if _, ok := decodePercentOctet(tok, i); ok {
				hasPct = true
				i += 2
				continue
			}
		}
		return "", trimmedRight, false, false, false, false
	}
	return tok, trimmedRight, true, isProse, isAllUpper, hasPct
}

// scanBase64DataURIPayloadEnd3338 locates the end of a data:...;base64,
// payload in a single O(N) linear pass. It fixes P0-6 (never silently dropping
// same-line non-prose binary/secret tails like "SGVs /wAA", "SGVs gYKD ...=",
// or "SGVs <8x Data> QUtJ ...=" after a clean UTF-8 first chunk) while keeping
// all benign trailing prose/acronyms/media-types intact and cutting CPU time
// on 960 KiB-1 MiB stress inputs.
func scanBase64DataURIPayloadEnd3338(s string, payloadStart, limit int, closeDelim, prev byte) (int, bool) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	if closeDelim != 0 {
		j := payloadStart
		accB64Len := 0
		sawPad := false
		for j < limit {
			if s[j] == closeDelim {
				break
			}
			if !isASCIIWhitespace(s[j]) {
				if isEmbeddedBase64Byte(s[j]) {
					accB64Len++
					if accB64Len > maxEncoded {
						return j, true
					}
					if s[j] == '=' {
						sawPad = true
					}
				}
				j++
				continue
			}
			if sawPad {
				break
			}
			wsEnd := j
			newlines := 0
			for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
				if s[wsEnd] == '\n' || (s[wsEnd] == '\r' && (wsEnd+1 >= limit || s[wsEnd+1] != '\n')) {
					newlines++
				}
				wsEnd++
			}
			if newlines >= 2 || wsEnd >= limit || s[wsEnd] == closeDelim {
				break
			}
			j = wsEnd
		}
		return j, false
	}

	j := payloadStart
	for j < limit && !isUnwrappedDataURITokenStop3305(s[j], 0, prev) {
		j++
	}
	rawFirst := s[payloadStart:j]
	firstTok := trimRightDataURIWrapperRunes3290(rawFirst, true)
	if firstTok == "" {
		return j, false
	}
	var accepted streamingBase643305
	accB64Len := accepted.feedToken(firstTok)
	if accB64Len > maxEncoded {
		return payloadStart + len(firstTok), true
	}
	lastAcceptedEnd := payloadStart + len(firstTok)
	if len(firstTok) < len(rawFirst) || accepted.padSeen {
		return lastAcceptedEnd, false
	}

	lineStart := payloadStart
	lineContiguous := true
	prefixNonText := accepted.utf8.invalid
	committedProseRun := false
	horizSpaceTokens := 0

	specActive := false
	specState := accepted
	specTokens := 0
	specInvalidLineTokens := 0
	specHasNonProse := false
	specSingleCharCount := 0
	specQuantaBase := accepted.quanta
	specB64Added := 0

	commitSpec := func(endPos int, hasLineBreak bool, tokStart int) {
		lastAcceptedEnd = endPos
		accepted = specState
		accB64Len += specB64Added
		if accepted.utf8.invalid {
			prefixNonText = true
		}
		specActive = false
		specTokens = 0
		specInvalidLineTokens = 0
		specHasNonProse = false
		specSingleCharCount = 0
		specQuantaBase = accepted.quanta
		specB64Added = 0
		if hasLineBreak {
			lineStart = tokStart
			lineContiguous = true
		} else {
			lineContiguous = false
		}
	}

	for j < limit {
		wsEnd := j
		newlines := 0
		hasLineBreak := false
		for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
			if s[wsEnd] == '\n' {
				newlines++
				hasLineBreak = true
			} else if s[wsEnd] == '\r' {
				if wsEnd+1 >= limit || s[wsEnd+1] != '\n' {
					newlines++
				}
				hasLineBreak = true
			}
			wsEnd++
		}
		if newlines >= 2 || wsEnd >= limit {
			break
		}
		if prev == '=' && isUnwrappedDataURITokenStop3305(s[wsEnd], 0, prev) {
			break
		}
		tokEnd := wsEnd
		for tokEnd < limit && !isUnwrappedDataURITokenStop3305(s[tokEnd], 0, prev) {
			tokEnd++
		}
		nextTok, trimmedRight, valid, isProse, isAllUpper, hasPct := classifyFastBase64Token3338(s[wsEnd:tokEnd])
		if !valid {
			break
		}

		if !hasLineBreak {
			horizSpaceTokens++
			if horizSpaceTokens > maxUnwrappedHorizSpaceB64Tokens3338 {
				return wsEnd, true
			}
		}

		if !specActive {
			specState = accepted
			specQuantaBase = accepted.quanta
			specB64Added = 0
			specTokens = 0
			specInvalidLineTokens = 0
			specHasNonProse = false
			specSingleCharCount = 0
			specActive = true
		}

		var added int
		if !hasPct {
			for k := 0; k < len(nextTok); k++ {
				specState.feedChar(nextTok[k])
			}
			added = len(nextTok)
		} else {
			added = specState.feedToken(nextTok)
		}
		specB64Added += added
		if accB64Len+specB64Added > maxEncoded {
			return wsEnd, true
		}
		specTokens++
		nextEndPos := wsEnd + len(nextTok)

		if !isProse && !isAllUpper {
			specHasNonProse = true
		}
		if len(nextTok) == 1 {
			specSingleCharCount++
			if specSingleCharCount >= 4 {
				specHasNonProse = true
			}
		}

		// Completed padded Base64 terminator: always commit and finish.
		if specState.padSeen && !specState.badB64 && specState.qLen == 0 {
			commitSpec(nextEndPos, hasLineBreak, wsEnd)
			break
		}

		// Incomplete accepted quantum (len%4 != 0): continue until aligned or padded.
		if accepted.qLen != 0 && !specState.badB64 {
			commitSpec(nextEndPos, hasLineBreak, wsEnd)
			if trimmedRight || accepted.padSeen {
				break
			}
			j = tokEnd
			continue
		}
		if prefixNonText {
			if !isProse || strings.IndexByte(nextTok, '=') >= 0 || hasLineBreak {
				commitSpec(nextEndPos, hasLineBreak, wsEnd)
				if trimmedRight || accepted.padSeen {
					break
				}
				j = tokEnd
				continue
			}
			if trimmedRight {
				break
			}
			j = tokEnd
			continue
		}

		// Prefix is clean complete auditable text. If speculative tokens also
		// decode to clean auditable UTF-8 text, commit linearly in O(1).
		if !specState.badB64 && !specState.utf8.invalid {
			quantaDelta := specState.quanta - specQuantaBase
			if specState.qLen == 0 && specState.utf8.utf8Rem == 0 {
				if specHasNonProse || quantaDelta >= 2 || (committedProseRun && quantaDelta >= 1) {
					if !specHasNonProse {
						committedProseRun = true
					}
					commitSpec(nextEndPos, hasLineBreak, wsEnd)
				}
			}
			if trimmedRight {
				break
			}
			j = tokEnd
			continue
		}

		// Speculative token introduced or sustained invalid UTF-8 after a clean
		// text prefix. Commit immediately on unmistakable non-prose Base64
		// binary/secret continuations (e.g. "/wAA", "gYKD", "QUtJ") rather than
		// truncating back to the clean first chunk.
		if !specState.badB64 {
			nextUnesc := nextTok
			if hasPct {
				nextUnesc = unescapePercentIfNeeded(nextTok)
			}
			if nextUnesc != "" && isNonProseBase64BinaryContinuation3338(nextTok, nextUnesc, specState.qLen) {
				prefixNonText = true
				commitSpec(nextEndPos, hasLineBreak, wsEnd)
				if trimmedRight || accepted.padSeen {
					break
				}
				j = tokEnd
				continue
			}
			if specTokens == 1 && hasLineBreak && nextUnesc != "" {
				nextDec, nextDecOK := decodeBoundedBase64(nextUnesc)
				if isStructuralMIMEWrappedContinuation(
					s, lineStart, lastAcceptedEnd, wsEnd, limit, prev,
					lineContiguous, nextTok, nextUnesc, nextDec, nextDecOK,
				) {
					prefixNonText = true
					commitSpec(nextEndPos, hasLineBreak, wsEnd)
					if trimmedRight || accepted.padSeen {
						break
					}
					j = tokEnd
					continue
				}
			}
			if specSingleCharCount >= 4 && specState.qLen == 0 && specTokens <= maxSpeculativeInvalidB64Tokens3305 {
				prefixNonText = true
				commitSpec(nextEndPos, hasLineBreak, wsEnd)
				if trimmedRight || accepted.padSeen {
					break
				}
				j = tokEnd
				continue
			}
		}

		// Keep scanning speculatively across prose-shaped invalid-UTF-8 tokens
		// (e.g. "SGVs <8x Data> QUtJ ... OTk=") in one O(N) pass until either
		// a '=' terminator, a non-prose Base64 continuation, punctuation, or
		// the bounded cap terminates the lookahead.
		if trimmedRight {
			break
		}
		if hasLineBreak {
			specInvalidLineTokens++
			if specInvalidLineTokens >= maxSpeculativeInvalidLineTokens3338 {
				return wsEnd, true
			}
		}
		j = tokEnd
	}

	return lastAcceptedEnd, false
}

// pathUnescapeFast3338 matches url.PathUnescape semantics while jumping between
// '%' escapes via SIMD strings.IndexByte to avoid per-byte Go loops under -race.
func pathUnescapeFast3338(s string) (string, bool) {
	first := strings.IndexByte(s, '%')
	if first < 0 {
		return s, true
	}
	var b strings.Builder
	b.Grow(len(s))
	written := 0
	for i := first; i < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			break
		}
		pos := i + rel
		oct, ok := decodePercentOctet(s, pos)
		if !ok {
			return "", false
		}
		b.WriteString(s[written:pos])
		b.WriteByte(oct)
		written = pos + 3
		i = written
	}
	b.WriteString(s[written:])
	return b.String(), true
}

// decodeLargePlainDataURI3338 decodes non-base64 data: URIs larger than
// largeDecodedPercentFixpointThresh3338 with exact decodeDataURI header
// validation parity and SIMD-accelerated percent unescaping, avoiding double
// byte/string copies on 600 KiB+ payloads.
func decodeLargePlainDataURI3338(raw string) (text string, ok bool, handled bool) {
	if !isDataURI(raw) {
		return "", false, false
	}
	trimmed := strings.TrimSpace(raw)
	header, payload, found := strings.Cut(trimmed[5:], ",")
	if !found {
		return "", false, true
	}
	parts := strings.Split(header, ";")
	mediaType := strings.TrimSpace(parts[0])
	if equalFoldASCII(mediaType, "base64") {
		return "", false, false
	}
	params := []string{mediaType}
	for _, part := range parts[1:] {
		token := strings.TrimSpace(part)
		if equalFoldASCII(token, "base64") {
			return "", false, false
		}
		if token == "" || !strings.Contains(token, "=") {
			return "", false, true
		}
		params = append(params, token)
	}
	if mediaType != "" {
		if _, _, err := mime.ParseMediaType(strings.Join(params, ";")); err != nil {
			return "", false, true
		}
	}
	unescaped, validPct := pathUnescapeFast3338(payload)
	if !validPct || len(unescaped) > maxMultimodalBase64InspectBytes {
		return "", false, true
	}
	return unescaped, true, true
}

func inspectPercentOctetsFast3338(s string) (hasValid bool, hasInvalid bool) {
	for i := 0; i < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			return false, hasInvalid
		}
		pos := i + rel
		if _, ok := decodePercentOctet(s, pos); ok {
			return true, hasInvalid
		}
		hasInvalid = true
		i = pos + 1
	}
	return false, hasInvalid
}

func hasDecodableJSONEscape3338(s string) bool {
	for i := 0; i+1 < len(s); {
		rel := strings.IndexByte(s[i:], '\\')
		if rel < 0 {
			return false
		}
		pos := i + rel
		if pos+1 >= len(s) {
			return false
		}
		switch s[pos+1] {
		case '/', 'b', 'f', 'n', 't', 'r', '\\':
			return true
		case 'u':
			if pos+5 < len(s) {
				if _, ok := parseHex4(s[pos+2 : pos+6]); ok {
					return true
				}
			}
		}
		i = pos + 1
	}
	return false
}

// lenientPercentDecodeCheckInvalid3338 decodes valid %HH octets in one
// SIMD-accelerated pass using strings.IndexByte and reports whether any
// malformed % sequence existed, eliminating redundant full-string break-variant
// scans when all %HH escapes are well-formed.
func lenientPercentDecodeCheckInvalid3338(s string) (decoded string, pctChanged bool, sawInvalid bool) {
	first := strings.IndexByte(s, '%')
	if first < 0 {
		return s, false, false
	}
	var b strings.Builder
	written := 0
	for i := first; i < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			break
		}
		pos := i + rel
		if oct, ok := decodePercentOctet(s, pos); ok {
			if !pctChanged {
				b.Grow(len(s))
				pctChanged = true
			}
			b.WriteString(s[written:pos])
			b.WriteByte(oct)
			written = pos + 3
			i = written
			continue
		}
		sawInvalid = true
		i = pos + 1
	}
	if !pctChanged {
		return s, false, sawInvalid
	}
	b.WriteString(s[written:])
	return b.String(), true, sawInvalid
}

// appendDecodedTextFixpointSlots3338 replaces the one-way unicode->percent
// sequence in appendDecodedTextInspectionSlots with a deduplicated 4-iteration
// alternating % <-> \u/\/ fixpoint loop. It closes P0-7 (%5Cu002531... and
// %255Cu002531...) while eliminating P1-13(b) double-% CPU amplification on
// large (200k-token / 1 MiB) data:text/plain, payloads.
func appendDecodedTextFixpointSlots3338(decodedText string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if decodedText == "" {
		return
	}
	if trusted != nil {
		if reason, opaque := findStrictOpaqueStringTree(decodedText, 0, 0); opaque {
			recordStrictOpaqueReason(trusted, reason)
		}
	}

	hasPct := strings.IndexByte(decodedText, '%') >= 0
	hasBackslash := strings.IndexByte(decodedText, '\\') >= 0
	if !hasPct && !hasBackslash {
		appendStringEncodedInspectionSlotsDepth(decodedText, depth, trusted, slots)
		appendNestedJSONReadOnlySlots(decodedText, 0, trusted, slots)
		return
	}

	if depth >= maxBase64DecodeDepth {
		if _, pctChanged, _ := lenientPercentDecodeCheckInvalid3338(decodedText); pctChanged && trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		} else if _, uChanged := unescapeJSONSlashAndUnicode3305(decodedText); uChanged && trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
		return
	}

	// Fast converged in-place path for large (>8 KiB) payloads avoids pushing
	// multiple redundant 200-600 KiB intermediate copies into regex/Base64 scans.
	if len(decodedText) > largeDecodedPercentFixpointThresh3338 {
		appendLargeDecodedTextFixpoint3338(decodedText, depth, trusted, slots)
		return
	}

	seen := map[string]struct{}{decodedText: {}}
	frontier := []string{decodedText}
	emitted := make([]string, 0, 4)

	enqueue := func(nextFrontier *[]string, queued map[string]struct{}, s string) {
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		if _, ok := queued[s]; ok {
			return
		}
		if len(seen)+len(queued) >= maxDecodedTextFixpointStates3338 {
			if trusted != nil {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		queued[s] = struct{}{}
		*nextFrontier = append(*nextFrontier, s)
	}

	for iter := 0; iter < maxDecodedTextFixpointIters3338 && len(frontier) > 0; iter++ {
		nextFrontier := make([]string, 0, len(frontier))
		queued := make(map[string]struct{}, len(frontier))
		for _, cand := range frontier {
			if iter > 0 {
				if _, dup := seen[cand]; dup {
					continue
				}
				seen[cand] = struct{}{}
				emitted = append(emitted, cand)
			}
			if strings.IndexByte(cand, '\\') >= 0 {
				if u, changed := unescapeJSONSlashAndUnicode3305(cand); changed && u != cand {
					enqueue(&nextFrontier, queued, u)
				}
			}
			if strings.IndexByte(cand, '%') >= 0 {
				dec, pctChanged, sawInvalid := lenientPercentDecodeCheckInvalid3338(cand)
				if pctChanged && dec != cand {
					enqueue(&nextFrontier, queued, dec)
				}
				if sawInvalid {
					emitInvalidPercentBreakVariants3290(cand, false, func(broken string) {
						if broken != cand {
							enqueue(&nextFrontier, queued, broken)
						}
					})
				}
			}
		}
		frontier = nextFrontier
	}

	// Inspect remaining boundary states after the 4th iteration and fail closed
	// if decodable %HH or \uXXXX nesting still persists.
	for _, rem := range frontier {
		if _, dup := seen[rem]; dup {
			continue
		}
		seen[rem] = struct{}{}
		emitted = append(emitted, rem)
		if trusted != nil {
			if _, pctChanged, _ := lenientPercentDecodeCheckInvalid3338(rem); pctChanged {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			} else if _, uChanged := unescapeJSONSlashAndUnicode3305(rem); uChanged {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
		}
	}

	for _, variant := range emitted {
		appendReadOnlyTextSlot(variant, false, slots)
		appendStringEncodedInspectionSlotsDepth(variant, depth+1, trusted, slots)
		appendNestedJSONReadOnlySlots(variant, depth+1, trusted, slots)
	}
	appendStringEncodedInspectionSlotsDepth(decodedText, depth, trusted, slots)
	appendNestedJSONReadOnlySlots(decodedText, 0, trusted, slots)
}

// appendLargeDecodedTextFixpoint3338 converges large (>8 KiB) decoded
// data:text/plain, payloads in-place without materializing redundant multi-
// hundred-KiB intermediate copies into Detector.Detect and Base64 scans.
func appendLargeDecodedTextFixpoint3338(decodedText string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	cur := decodedText
	var invalidSample string
	var intermediates []string
	decodeSteps := 0
	failClosedLargeDepth := func() {
		if trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			if trusted(strictFastAbortEligibleQueryKind, "") {
				trusted(strictDoSAbortedRecordKind, "encoding_depth_exceeded")
			}
		}
	}
	for iter := 0; iter < maxDecodedTextFixpointIters3338; iter++ {
		advanced := false
		if strings.IndexByte(cur, '\\') >= 0 {
			if trusted != nil && decodeSteps >= 1 {
				if hasDecodableJSONEscape3338(cur) {
					failClosedLargeDepth()
					return
				}
			} else if u, changed := unescapeJSONSlashAndUnicode3305(cur); changed && u != cur {
				cur = u
				advanced = true
				decodeSteps++
				if decodeSteps == 1 && trusted == nil {
					intermediates = append(intermediates, cur)
				}
			}
		}
		if strings.IndexByte(cur, '%') >= 0 {
			if trusted != nil && decodeSteps >= 1 {
				hasValid, hasInvalid := inspectPercentOctetsFast3338(cur)
				if hasValid {
					failClosedLargeDepth()
					return
				}
				if hasInvalid && invalidSample == "" {
					invalidSample = cur
				}
			} else {
				dec, pctChanged, sawInvalid := lenientPercentDecodeCheckInvalid3338(cur)
				if sawInvalid && invalidSample == "" {
					invalidSample = cur
				}
				if pctChanged && dec != cur {
					cur = dec
					advanced = true
					decodeSteps++
					if decodeSteps == 1 && trusted == nil {
						intermediates = append(intermediates, cur)
					}
				}
			}
		}
		if !advanced {
			break
		}
	}
	if trusted != nil {
		hasValidPct, _ := inspectPercentOctetsFast3338(cur)
		if hasValidPct || hasDecodableJSONEscape3338(cur) {
			failClosedLargeDepth()
			if trusted(strictDoSAbortedQueryKind, "") {
				return
			}
		}
	}
	if invalidSample != "" && trusted != nil && hasMalformedPercentAlnum3386(invalidSample) {
		failClosedLargeDepth()
		if trusted(strictDoSAbortedQueryKind, "") {
			return
		}
	}
	for _, mid := range intermediates {
		if mid != decodedText && mid != cur {
			appendReadOnlyTextSlot(mid, true, slots)
		}
	}
	if cur != decodedText {
		appendReadOnlyTextSlot(cur, false, slots)
		appendStringEncodedInspectionSlotsDepth(cur, depth+1, trusted, slots)
		appendNestedJSONReadOnlySlots(cur, depth+1, trusted, slots)
	} else {
		appendStringEncodedInspectionSlotsDepth(decodedText, depth, trusted, slots)
		appendNestedJSONReadOnlySlots(decodedText, 0, trusted, slots)
	}
	if invalidSample != "" {
		seen := map[string]struct{}{decodedText: {}, cur: {}}
		emitInvalidPercentBreakVariants3290(invalidSample, false, func(broken string) {
			if _, dup := seen[broken]; dup {
				return
			}
			seen[broken] = struct{}{}
			appendReadOnlyTextSlot(broken, false, slots)
			appendStringEncodedInspectionSlotsDepth(broken, depth+1, trusted, slots)
		})
	}
}
