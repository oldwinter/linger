package privacy

import "strings"

func isPlausibleEmailLocalSeg3432(seg string, singleSeg, allUpperTLD bool) bool {
	if seg == "" {
		return false
	}
	allLower := true
	allUpper := true
	hasAlpha := false
	hasVowel := false
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		switch {
		case c >= 'a' && c <= 'z':
			allUpper = false
			hasAlpha = true
			if isASCIIVowelOrY3290(c) {
				hasVowel = true
			}
		case c >= 'A' && c <= 'Z':
			allLower = false
			hasAlpha = true
			if isASCIIVowelOrY3290(c) {
				hasVowel = true
			}
		case c >= '0' && c <= '9':
		default:
			return false
		}
	}
	if allLower {
		return true
	}
	if allUpper {
		if !hasAlpha {
			return true
		}
		if allUpperTLD {
			return len(seg) >= 2 || !singleSeg
		}
		return len(seg) >= 3 && hasVowel
	}
	// TitleCase: [A-Z][a-z0-9]+ (single-letter initial allowed only in multi-segment names like J.Smith).
	if seg[0] >= 'A' && seg[0] <= 'Z' {
		restLower := true
		for i := 1; i < len(seg); i++ {
			c := seg[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
				restLower = false
				break
			}
		}
		if restLower {
			return len(seg) >= 2 || !singleSeg
		}
	}
	// CamelCase / PascalCase vowel-bearing local parts (e.g. johnDoe, AliceSmith, jDoe).
	if len(seg) < 4 {
		return false
	}
	if isShortTwoWordCamelCase3378(seg) || isCamelCaseCodeIdentifier(seg) {
		return true
	}
	// Allow 1-char lowercase prefix + TitleCase vowel-bearing word >= 3 chars (e.g. jDoe, aSmith).
	if seg[0] >= 'a' && seg[0] <= 'z' && seg[1] >= 'A' && seg[1] <= 'Z' && len(seg) >= 4 {
		tailVowel := isASCIIVowelOrY3290(seg[1])
		for i := 2; i < len(seg); i++ {
			c := seg[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
				return false
			}
			if isASCIIVowelOrY3290(c) {
				tailVowel = true
			}
		}
		return tailVowel
	}
	return false
}

func isPlausibleEmailHostLabel3432(lbl string, allUpperTLD bool) bool {
	if lbl == "" {
		return false
	}
	allLower := true
	allUpper := true
	hasAlpha := false
	hasVowel := false
	for i := 0; i < len(lbl); i++ {
		c := lbl[i]
		switch {
		case c >= 'a' && c <= 'z':
			allUpper = false
			hasAlpha = true
			if isASCIIVowelOrY3290(c) {
				hasVowel = true
			}
		case c >= 'A' && c <= 'Z':
			allLower = false
			hasAlpha = true
			if isASCIIVowelOrY3290(c) {
				hasVowel = true
			}
		case c >= '0' && c <= '9':
		default:
			return false
		}
	}
	if allLower {
		return !allUpperTLD
	}
	if allUpper {
		if !hasAlpha {
			return !allUpperTLD
		}
		if allUpperTLD {
			return lbl[0] >= 'A' && lbl[0] <= 'Z'
		}
		return len(lbl) >= 3 && hasVowel
	}
	// TitleCase domain label (e.g. Company, Example) of len >= 2.
	if lbl[0] >= 'A' && lbl[0] <= 'Z' && len(lbl) >= 2 {
		restLower := true
		for i := 1; i < len(lbl); i++ {
			c := lbl[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
				restLower = false
				break
			}
		}
		if restLower {
			return true
		}
	}
	return len(lbl) >= 5 && (isShortTwoWordCamelCase3378(lbl) || isCamelCaseCodeIdentifier(lbl))
}

// isPlausibleLowRatioEmail3432 extends low-ratio email validation to permit
// TitleCase and ALLCAPS domain labels (Company.com, ACME.COM) and ALLCAPS or
// vowel-bearing camelCase local parts (ALICE, johnDoe, Alice.Smith) while
// continuing to reject 1..2-char random mixed-case cryptographic noise.
func isPlausibleLowRatioEmail3432(email string) bool {
	if len(email) < 6 {
		return false
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || len(local) < 1 || !isAlphaNum(local[0]) || !isAlphaNum(local[len(local)-1]) {
		return false
	}
	dot := strings.LastIndexByte(domain, '.')
	if dot < 1 || dot+2 >= len(domain) {
		return false
	}
	host := domain[:dot]
	tld := domain[dot+1:]
	if len(tld) < 2 || len(tld) > 12 {
		return false
	}
	if len(email) < 10 && len(tld) > 6 {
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
	if !isAlphaNum(host[0]) || !isAlphaNum(host[len(host)-1]) {
		return false
	}
	lblStart := 0
	for i := 0; i <= len(host); i++ {
		if i < len(host) && host[i] != '.' && host[i] != '-' {
			continue
		}
		if !isPlausibleEmailHostLabel3432(host[lblStart:i], allUpperTLD) {
			return false
		}
		lblStart = i + 1
	}

	singleSeg := !strings.ContainsAny(local, "._+-")
	segStart := 0
	for i := 0; i <= len(local); i++ {
		if i < len(local) && local[i] != '.' && local[i] != '_' && local[i] != '+' && local[i] != '-' {
			continue
		}
		if !isPlausibleEmailLocalSeg3432(local[segStart:i], singleSeg, allUpperTLD) {
			return false
		}
		segStart = i + 1
	}
	return true
}

// authTokenCheckEmbeddedBase643432 scans decoded auth/JWT text for embedded
// Base64 tokens and glued '='/'-'/'_' Base64 payloads (including standalone
// tokens where tok == trimmed).
func authTokenCheckEmbeddedBase643432(
	candidate, trimmed string,
	checkTok func(string) bool,
	failClosedCap bool,
) bool {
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
		if len(tok) < 12 {
			continue
		}
		nextByte := byte(0)
		if i < len(candidate) {
			nextByte = candidate[i]
		}
		if tok != trimmed &&
			!isOrdinaryProseWord(tok) && !isUUIDShape(tok) && !isGitSHAShape(tok) &&
			!isPureHexString(tok) && !isBenignModelPathSegment(tok) && !isDatedProtocolTag(tok) &&
			!isCamelCaseCodeIdentifier(tok) && !isSafeSnakeCaseCodeIdentifier3305(tok) {
			if checkTok(tok) {
				return true
			}
		}
		if strings.ContainsAny(tok, "=-_+/") {
			hit := false
			var capTracker opaqueTokenChecker
			if failClosedCap {
				capTracker = func(kind opaqueTokenKind, _ string) bool {
					if kind == strictOversizedBase64RecordKind {
						hit = true
						return true
					}
					return false
				}
			}
			probeCb := func(cand string) bool {
				if hit {
					return true
				}
				if isOrdinaryProseWord(cand) || isUUIDShape(cand) || isGitSHAShape(cand) ||
					isPureHexString(cand) || isBenignModelPathSegment(cand) || isDatedProtocolTag(cand) ||
					isCamelCaseCodeIdentifier(cand) || isSafeSnakeCaseCodeIdentifier3305(cand) ||
					isISO8601DateHourPrefix3432(cand) || isBenignKeyValueToken3432(cand) {
					return false
				}
				if checkTok(cand) {
					hit = true
					return true
				}
				return false
			}
			if strings.ContainsAny(tok, "=-_+") {
				probeGluedEmbeddedBase643432(tok, nextByte, probeCb, capTracker)
				if hit {
					return true
				}
			}
			if strings.IndexByte(tok, '/') >= 0 {
				if strings.HasPrefix(tok, "/") {
					if noLead := strings.TrimLeft(tok, "/"); len(noLead) >= 12 && noLead != tok {
						if probeCb(noLead) {
							return true
						}
					}
				}
				probeEmbeddedSlashBase643386(tok, false, probeCb, capTracker)
				if hit {
					return true
				}
			}
		}
	}
	return false
}

// visitAuthTrimmedSpaceSpans3432 applies buildTrimmedSubSliceSpans3386 and
// findProseTrimBounds3386 prose trimming to auth/JWT space-separated Base64
// runs so leading/trailing prose words (e.g. "Hi QUtJ QTAw ...") never break
// mod-4 alignment.
func visitAuthTrimmedSpaceSpans3432(full []string, fullLen int, inspect func(sub []string, subLen int) bool) bool {
	if len(full) < 2 || fullLen < 12 {
		return false
	}
	trimStart := 0
	for trimStart < len(full) && isSpaceSplitBenignWordOrIdent3366(full[trimStart]) && !strings.ContainsAny(full[trimStart], "+/=") {
		trimStart++
	}
	trimStartExt := trimStart
	for trimStartExt < len(full) &&
		(isSpaceSplitBenignWordOrIdent3366(full[trimStartExt]) ||
			isBenignStructuredAlphaWord3386(full[trimStartExt]) ||
			isSimpleStructuredIdentToken3378(full[trimStartExt])) &&
		!strings.ContainsAny(full[trimStartExt], "+/=") {
		trimStartExt++
	}
	if trimStartExt == len(full) {
		if (full[0] == "-" || full[0] == "+") && len(full) >= 3 {
			if inspect(full[1:], fullLen-len(full[0])) {
				return true
			}
		}
		if inspect(full, fullLen) {
			return true
		}
		if pStart, pEnd, ok := findProseTrimBounds3386(full); ok {
			spans, nSpans := buildTrimmedSubSliceSpans3386(full, pStart, pStart, pStart, pEnd)
			for idx := 0; idx < nSpans; idx++ {
				sub := full[spans[idx].start:spans[idx].end]
				subLen := 0
				for _, tok := range sub {
					subLen += len(tok)
				}
				if inspect(sub, subLen) {
					return true
				}
			}
		}
		return false
	}
	trimStartAfterWord := trimStartExt
	for trimStartAfterWord > trimStart &&
		!isSpaceSplitBenignWordOrIdent3366(full[trimStartAfterWord-1]) &&
		!isBenignStructuredAlphaWord3386(full[trimStartAfterWord-1]) {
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
		for idx := 0; idx < nSpans; idx++ {
			sub := full[spans[idx].start:spans[idx].end]
			subLen := 0
			for _, tok := range sub {
				subLen += len(tok)
			}
			if inspect(sub, subLen) {
				return true
			}
		}
		if inspect(full, fullLen) {
			return true
		}
		if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, 0); pCount > 0 {
			for idx := 0; idx < pCount; idx++ {
				sub := full[pSpans[idx].start:pSpans[idx].end]
				if inspect(sub, sumTokenLens3432(sub)) {
					return true
				}
			}
		}
		return false
	}
	if inspect(full, fullLen) {
		return true
	}
	if pSpans, pCount := findPrefixAdvanceSpans3445(full, fullLen, trimStart, trimStartExt, trimEnd, 0); pCount > 0 {
		for idx := 0; idx < pCount; idx++ {
			sub := full[pSpans[idx].start:pSpans[idx].end]
			if inspect(sub, sumTokenLens3432(sub)) {
				return true
			}
		}
	}
	if len(full) >= 3 && strings.HasSuffix(full[len(full)-1], "=") {
		prefix := full[:len(full)-1]
		prefixLen := fullLen - len(full[len(full)-1])
		if prefixLen >= 12 && isDecodableBase64Slices3366(prefix, prefixLen) {
			if inspect(prefix, prefixLen) {
				return true
			}
		}
	}
	return false
}

// appendCompactShiftedBase64Slots3432 closes delimiter blind spots ((), [], "",
// &, ?, etc.) by splitting raw on every non-Base64 byte first to isolate
// contiguous Base64 runs, then sub-splitting each run on '_', '-', '/', '='
// while keeping benign User-Agent/ID tokens off the cap and enforcing the
// bounded 8192 B / 32-token / 256-probe fail-closed limits uniformly.
func appendCompactShiftedBase64Slots3432(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(raw) < 12 {
		return
	}
	if len(raw) > maxCompactShiftedRawLen3386 {
		if trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
		}
		return
	}

	tokIdx := make(map[string]int, 12)
	tokens := make([]compactShiftTok3386, 0, 8)
	capOverflow := false

	addTok := func(s string, includeOffset0 bool) {
		if len(s) < 12 || !isCompactBase64OrEqToken3386(s) || isBenignCompactShiftToken3386(s) {
			return
		}
		if !strings.ContainsAny(s, "+=") && strings.IndexByte(s, '/') >= 0 && looksLikeBenignSlashToken(s) {
			return
		}
		if idx, exists := tokIdx[s]; exists {
			if includeOffset0 {
				tokens[idx].includeOffset0 = true
			}
			return
		}
		if len(tokens) >= maxCompactShiftedTokens3386 {
			capOverflow = true
			return
		}
		tokIdx[s] = len(tokens)
		tokens = append(tokens, compactShiftTok3386{tok: s, includeOffset0: includeOffset0})
	}

	n := len(raw)
	for i := 0; i < n; {
		if !isEmbeddedBase64Byte(raw[i]) {
			i++
			continue
		}
		runStart := i
		for i < n && isEmbeddedBase64Byte(raw[i]) {
			i++
		}
		run := raw[runStart:i]
		if len(run) < 12 {
			continue
		}
		addTok(run, false)

		segStart := 0
		for j := 0; j <= len(run); j++ {
			if j < len(run) && run[j] != '_' && run[j] != '-' && run[j] != '/' && run[j] != '=' {
				continue
			}
			if j-segStart >= 12 {
				subSplit := segStart > 0 || j < len(run)
				addTok(run[segStart:j], subSplit)
			}
			if j < len(run) && run[j] == '=' {
				eqEnd := j
				for eqEnd < len(run) && run[eqEnd] == '=' {
					eqEnd++
				}
				if eqEnd-j >= 3 && j-segStart >= 12 {
					core := run[segStart:j]
					addTok(core, true)
					if (len(core)+1)%4 == 0 && j+1 <= eqEnd {
						addTok(run[segStart:j+1], true)
					}
					if (len(core)+2)%4 == 0 && j+2 <= eqEnd {
						addTok(run[segStart:j+2], true)
					}
				}
				if eqEnd < len(run) && len(run)-eqEnd >= 12 {
					rhs := run[eqEnd:]
					addTok(rhs, true)
					if trimmedR := strings.TrimRight(rhs, "="); len(trimmedR) >= 12 && len(rhs)-len(trimmedR) >= 3 {
						addTok(trimmedR, true)
					}
				}
			}
			segStart = j + 1
		}
	}

	if capOverflow && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}

	seenCand := make(map[string]struct{}, 16)
	probes := 0
	probeOverflow := false

	probeWithShifts := func(base string, includeOffset0 bool) {
		if len(base) < 12 || probeOverflow {
			return
		}
		visitMod4ShiftTrims3386(base, includeOffset0, false, func(cand string, _ int) bool {
			if probes >= maxCompactShiftedProbes3386 {
				probeOverflow = true
				return true
			}
			inspectCompactShiftedCandidate3386(cand, seenCand, &probes, trusted, slots)
			return false
		})
	}

	for _, item := range tokens {
		if probeOverflow {
			break
		}
		tok := item.tok
		if strings.HasPrefix(tok, "=") {
			if noEq := strings.TrimLeft(tok, "="); len(noEq) >= 12 {
				probeWithShifts(noEq, true)
			}
			continue
		}
		probeWithShifts(tok, item.includeOffset0)
	}
	if probeOverflow && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}
}
