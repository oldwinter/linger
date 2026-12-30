package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	maxCompactShiftedTokens3378 = 32
	maxCompactShiftedProbes3378 = 64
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
		return authTokenCheckSpaceSplitBase64Stripped3378(candidate, depth)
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
	if len(decoded) < 8 || len(decoded) > maxPrintableRunTotalBytes {
		return false
	}
	printableCount := 0
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount == len(decoded) {
		return false
	}
	if printableCount < 11 && !(printableCount >= 8 && printableCount*4 >= len(decoded)*3) {
		return false
	}
	var b strings.Builder
	b.Grow(printableCount)
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			b.WriteByte(c)
		}
	}
	return authTokenInspectStrippedTextDeterministicMode3378(b.String(), depth, printableCount*2 < len(decoded))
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
	if len(email) < 10 {
		return false
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || len(local) < 2 || !isAlphaNum(local[0]) || !isAlphaNum(local[len(local)-1]) {
		return false
	}
	dot := strings.LastIndexByte(domain, '.')
	if dot < 3 || dot+2 >= len(domain) {
		return false
	}
	host := domain[:dot]
	tld := domain[dot+1:]
	if len(tld) < 2 || len(tld) > 12 {
		return false
	}
	allLowerTLD := true
	allUpperTLD := true
	for i := 0; i < len(tld); i++ {
		c := tld[i]
		if c < 'a' || c > 'z' {
			allLowerTLD = false
		}
		if c < 'A' || c > 'Z' {
			allUpperTLD = false
		}
	}
	if !allLowerTLD && !allUpperTLD {
		return false
	}
	if allLowerTLD {
		if host[0] < 'a' || host[0] > 'z' || !isAlphaNum(host[len(host)-1]) {
			return false
		}
		for i := 0; i < len(host); i++ {
			c := host[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-') {
				return false
			}
		}
		for i := 0; i < len(local); i++ {
			c := local[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '+' || c == '-') {
				return false
			}
		}
		return true
	}
	if host[0] < 'A' || host[0] > 'Z' || !isAlphaNum(host[len(host)-1]) {
		return false
	}
	for i := 0; i < len(host); i++ {
		c := host[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-') {
			return false
		}
	}
	for i := 0; i < len(local); i++ {
		c := local[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '+' || c == '-') {
			return false
		}
	}
	return true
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

		if runLen > maxEncoded || !isDecodableBase64Slices3366(run, runLen) {
			return false
		}
		if runsChecked >= maxSpaceSplitB64AuthRuns3366 {
			return false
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
func appendCompactShiftedBase64Slots3378(raw string, slots *[]textSlot) {
	if len(raw) < 12 || len(raw) > 8192 {
		return
	}
	seenTok := make(map[string]struct{}, 12)
	tokens := make([]string, 0, 8)
	addTok := func(s string) {
		s = strings.TrimSpace(s)
		if len(s) < 12 || len(tokens) >= maxCompactShiftedTokens3378 {
			return
		}
		if _, dup := seenTok[s]; dup {
			return
		}
		seenTok[s] = struct{}{}
		tokens = append(tokens, s)
	}

	addTok(raw)
	if strings.ContainsAny(raw, " \t,;") {
		for _, field := range strings.FieldsFunc(raw, func(r rune) bool {
			return r == ' ' || r == '\t' || r == ',' || r == ';'
		}) {
			addTok(field)
		}
	}
	segStart := 0
	for i := 0; i <= len(raw); i++ {
		if i == len(raw) || raw[i] == '_' || raw[i] == '-' || raw[i] == '.' ||
			raw[i] == '/' || raw[i] == ':' || raw[i] == '=' ||
			raw[i] == ' ' || raw[i] == '\t' || raw[i] == ',' || raw[i] == ';' {
			if i-segStart >= 12 {
				addTok(raw[segStart:i])
			}
			if i < len(raw) && raw[i] == '=' && i+1 < len(raw) {
				// Preserve trailing '=' padding when splitting key=value or ==<b64>.
				end := i + 1
				for end < len(raw) && raw[end] != ' ' && raw[end] != '\t' && raw[end] != ',' && raw[end] != ';' {
					end++
				}
				if end-(i+1) >= 12 {
					addTok(raw[i+1 : end])
				}
			}
			segStart = i + 1
		}
	}

	seenCand := make(map[string]struct{}, 16)
	probes := 0
	probeWithShifts := func(base string, includeOffset0 bool) {
		if len(base) < 12 || probes >= maxCompactShiftedProbes3378 {
			return
		}
		if includeOffset0 {
			inspectCompactShiftedCandidate3378(base, seenCand, &probes, slots)
		}
		for offset := 1; offset <= 3 && len(base)-offset >= 12 && probes < maxCompactShiftedProbes3378; offset++ {
			sub := base[offset:]
			if sub[0] == '-' || sub[0] == '_' {
				continue
			}
			if len(sub)%4 == 1 {
				if len(sub) >= 13 {
					inspectCompactShiftedCandidate3378(sub[:len(sub)-1], seenCand, &probes, slots)
				}
				if len(sub) >= 14 {
					inspectCompactShiftedCandidate3378(sub[:len(sub)-2], seenCand, &probes, slots)
				}
				continue
			}
			inspectCompactShiftedCandidate3378(sub, seenCand, &probes, slots)
			if len(sub) >= 16 && len(sub)%4 == 0 && !strings.HasSuffix(sub, "=") {
				inspectCompactShiftedCandidate3378(sub[:len(sub)-1], seenCand, &probes, slots)
			}
		}
		if len(base) >= 13 && len(base)%4 == 1 {
			inspectCompactShiftedCandidate3378(base[:len(base)-1], seenCand, &probes, slots)
		}
		if len(base) >= 14 && len(base)%4 == 1 {
			inspectCompactShiftedCandidate3378(base[:len(base)-2], seenCand, &probes, slots)
		}
	}

	for _, tok := range tokens {
		if probes >= maxCompactShiftedProbes3378 {
			return
		}
		if isOrdinaryProseWord(tok) || isUUIDShape(tok) || isGitSHAShape(tok) ||
			isPureHexString(tok) || isDatedProtocolTag(tok) || isBenignModelPathSegment(tok) ||
			isCamelCaseCodeIdentifier(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) {
			continue
		}
		if strings.HasPrefix(tok, "=") {
			if noEq := strings.TrimLeft(tok, "="); len(noEq) >= 12 {
				probeWithShifts(noEq, true)
			}
			continue
		}
		probeWithShifts(tok, false)
	}
}

func inspectCompactShiftedCandidate3378(cand string, seen map[string]struct{}, probes *int, slots *[]textSlot) {
	if len(cand) < 12 || *probes >= maxCompactShiftedProbes3378 {
		return
	}
	if !isSyntacticallyDecodableBase643378(cand) {
		return
	}
	if _, dup := seen[cand]; dup {
		return
	}
	seen[cand] = struct{}{}
	*probes++

	dec, ok := decodeBoundedBase64(cand)
	if !ok || len(dec) == 0 {
		return
	}
	if isValidAuditableTextBytes(dec) {
		text := string(dec)
		appendReadOnlyTextSlot(text, true, slots)
		if strings.IndexByte(text, '%') >= 0 {
			if pctDec, changed, _ := lenientPercentDecode(text, false); changed && pctDec != text {
				appendReadOnlyTextSlot(pctDec, true, slots)
			}
		}
		return
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
		appendReadOnlyTextSlot(utf16Text, true, slots)
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
		appendReadOnlyTextSlot(utf32Text, true, slots)
	}
	for _, run := range extractPrintableTextRuns(dec) {
		appendReadOnlyTextSlot(run, true, slots)
	}
	appendStrippedPrintableBase64Slot3378(dec, maxBase64DecodeDepth, slots)
}
