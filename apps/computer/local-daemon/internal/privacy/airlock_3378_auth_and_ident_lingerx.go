package privacy

import (
	"encoding/base64"
	"strings"
)

// authTokenInspectStrippedTextDeterministic3378 inspects stripped-printable
// projections and shifted JWT signature text using deterministic secret, PII,
// escape-fixpoint, and nested Base64 (standalone, embedded, space-split) checks
// without Shannon high-entropy scoring or opaque-binary rejection on random
// printable noise.
func authTokenInspectStrippedTextDeterministic3378(text string, depth int) bool {
	return authTokenInspectStrippedTextDeterministicMode3378(text, depth, false)
}

func authTokenInspectStrippedTextDeterministicMode3378(text string, depth int, lowPrintableRatio bool) bool {
	if text == "" {
		return false
	}
	seen := make(map[string]struct{}, 16)
	frontier := []string{text}

	hasSecretOrPII := func(s string) bool {
		if !lowPrintableRatio {
			return authTokenHasDirectUnexemptedSecretOrPII3305(s)
		}
		return authTokenHasDirectLowRatioSecretOrPII3378(s)
	}

	inspectOne := func(candidate string) bool {
		if containsDataSchemeASCII(candidate) || hasSecretOrPII(candidate) {
			return true
		}
		if wsNorm, changed := authTokenNormalizeWhitespaceToSpace3338(candidate); changed &&
			hasSecretOrPII(wsNorm) {
			return true
		}
		if depth >= maxBase64DecodeDepth {
			return false
		}
		trimmed := strings.TrimSpace(candidate)
		if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
			if authTokenCheckBase64DeterministicStripped3378(trimmed, depth) {
				return true
			}
		}
		if authTokenCheckEmbeddedBase64Stripped3378(candidate, trimmed, depth) {
			return true
		}
		if authTokenCheckSpaceSplitBase64Stripped3378(candidate, depth) {
			return true
		}
		return authTokenCheckDelimitedAndMultilineBase643386("", candidate, depth, true, true)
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
			if unescaped, changed := unescapeJSONStringEscapes3338(cand); changed && unescaped != cand {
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
		if _, changed := unescapeJSONStringEscapes3338(rem); changed {
			return true
		}
	}
	return false
}

func authTokenCheckBase64DeterministicStripped3378(raw string, depth int) bool {
	if raw == "" || depth >= maxBase64DecodeDepth {
		return false
	}
	decoded, ok := decodeBoundedBase64(raw)
	if !ok {
		return false
	}
	if isValidAuditableTextBytes(decoded) {
		return authTokenInspectStrippedTextDeterministic3378(string(decoded), depth+1)
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(decoded); ok16 {
		if authTokenInspectStrippedTextDeterministic3378(utf16Text, depth+1) {
			return true
		}
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(decoded); ok32 {
		if authTokenInspectStrippedTextDeterministic3378(utf32Text, depth+1) {
			return true
		}
	}
	for _, run := range extractPrintableTextRuns(decoded) {
		if authTokenInspectStrippedTextDeterministic3378(run, depth+1) {
			return true
		}
	}
	return authTokenInspectStrippedPrintableOnly3378(decoded, depth+1)
}

func authTokenInspectStrippedPrintableOnly3378(decoded []byte, depth int) bool {
	if len(decoded) < 6 || len(decoded) > maxPrintableRunTotalBytes {
		return false
	}
	printableCount := 0
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount == len(decoded) || !allowStrippedPrintableCount3386(decoded, printableCount) {
		return false
	}
	var b strings.Builder
	b.Grow(printableCount)
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			b.WriteByte(c)
		}
	}
	return authTokenInspectStrippedTextDeterministicMode3378(b.String(), depth, printableCount*4 < len(decoded)*3)
}

func authTokenHasDirectLowRatioSecretOrPII3378(s string) bool {
	if authTokenMatchDirectLowRatio3378(s) {
		return true
	}
	if needsInvisibleOrFullwidthNormalize(s) {
		if norm := normalizeInvisibleAndFullwidth(s); norm != "" && norm != s {
			if authTokenMatchDirectLowRatio3378(norm) {
				return true
			}
		}
	}
	return false
}

func authTokenMatchDirectLowRatio3378(s string) bool {
	if len(detectPEMPrivateKeys(s)) > 0 ||
		len(detectSSNs(s)) > 0 ||
		len(detectCNResidentIDs(s)) > 0 ||
		len(detectCreditCards(s)) > 0 ||
		len(detectPhones(s)) > 0 ||
		len(detectInternalIPs(s)) > 0 ||
		len(detectTokenAndAssignmentSecrets(s, false, 0, 0)) > 0 {
		return true
	}
	for _, f := range detectEmails(s) {
		if isPlausibleLowRatioEmail3378(f.Value) {
			return true
		}
	}
	return false
}

// isPlausibleLowRatioEmail3378 filters out random 6..9-char mixed-case ASCII
// noise (such as "QY@YE.fun" synthesized by stripping >50% non-printable bytes
// from uniform random cryptographic keys) while preserving real email addresses.
func isPlausibleLowRatioEmail3378(email string) bool {
	return isPlausibleLowRatioEmail3386(email)
}

func authTokenCheckEmbeddedBase64Stripped3378(candidate, trimmed string, depth int) bool {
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
		if authTokenCheckBase64DeterministicStripped3378(tok, depth) {
			return true
		}
	}
	return false
}

func authTokenCheckSpaceSplitBase64Stripped3378(candidate string, depth int) bool {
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
		if !isDecodableBase64Slices3366(run, runLen) {
			return false
		}
		if runsChecked >= maxSpaceSplitB64AuthRuns3366 {
			return true
		}
		runsChecked++
		joined := strings.Join(run, "")
		return authTokenCheckBase64DeterministicStripped3378(joined, depth)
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

// appendCompactShiftedBase64Slots3378 performs bounded 1..3-byte modulo-4
// shift and leading-'=' stripped deterministic Base64 probing on compact
// non-auth request headers (OpenAI-Organization, OpenAI-Project,
// Anthropic-Beta, X-Request-Id, User-Agent, custom headers) and top-level
// compact IDs (model, previous_response_id, etc.). All emitted slots are
// structuredOnly with no opaque-binary tracker to guarantee zero false
// positives on legitimate protocol identifiers.
func appendCompactShiftedBase64Slots3378(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendCompactShiftedBase64Slots3386(raw, trusted, slots)
}
