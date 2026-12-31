package privacy

import "strings"

const (
	maxPlusSeps3445          = 24
	maxPrefixAdvance3445     = 4
	maxHTTPHeaderParts3445   = 8
	maxHTTPHeaderNameLen3445 = 64
)

// isBenignAllUpperPathSeg3445 structurally validates an all-uppercase path
// segment or filename sub-part, requiring character diversity, no >=3-char
// identical run (rejecting "AAAA..." and "AAAB"), and a vowel with >=3
// distinct letters for segments longer than 4 chars.
func isBenignAllUpperPathSeg3445(seg string) bool {
	if !isAllUpperASCIIWord(seg) {
		return false
	}
	var mask uint32
	distinct := 0
	hasVowel := false
	curRun := 1
	maxRun := 1
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		bit := uint32(1) << (c - 'A')
		if mask&bit == 0 {
			mask |= bit
			distinct++
		}
		if isASCIIVowelOrY3290(c) {
			hasVowel = true
		}
		if i > 0 {
			if c == seg[i-1] {
				curRun++
				if curRun > maxRun {
					maxRun = curRun
				}
			} else {
				curRun = 1
			}
		}
	}
	if distinct < 2 || maxRun >= 3 {
		return false
	}
	return len(seg) <= 4 || (hasVowel && distinct >= 3)
}

// isAllUpperMultiSegExplicitBinary3445 checks whether a >=16-char all-uppercase
// multi-segment token delimited by '-', '_', or '/' decodes as RFC 4648 Base64
// into explicit NUL/control-heavy binary or a binary file magic header.
func isAllUpperMultiSegExplicitBinary3445(seg string) bool {
	if len(seg) < 16 {
		return false
	}
	hasSep := false
	hasLowBase64 := false
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		if c >= 'A' && c <= 'Z' {
			if c <= 'G' {
				hasLowBase64 = true
			}
			continue
		}
		if c == '-' || c == '_' || c == '/' {
			hasSep = true
			continue
		}
		return false
	}
	if !hasSep || !hasLowBase64 || !isSyntacticallyDecodableBase643378(seg) {
		return false
	}
	dec, ok := decodeBoundedBase64(seg)
	if !ok {
		return false
	}
	if isUpperSnakeCaseIdentifier(seg) {
		return hasUpperSnakeExplicitBinary3338(dec)
	}
	return hasExplicitControlHeavyBinary3265(dec) || hasBinaryFileMagic(dec)
}

// isBenignPlusGluedToken3445 reports whether a '+'-containing token consists
// solely of benign unpadded prose words, code identifiers, or numeric operands
// (such as "a+b" or "orderID+userID+itemID") rather than a glued Base64
// payload (such as "a+MTIzLTQ1LTY3ODk=" or "a+iVBORw0KGgoAAAANSUhEUg==").
func isBenignPlusGluedToken3445(tok string) bool {
	if tok == "" || strings.IndexByte(tok, '+') < 0 || strings.ContainsAny(tok, "=/") {
		return false
	}
	if isBenignPlusCodeToken3366(tok) {
		return true
	}
	if tok[0] == '+' || tok[len(tok)-1] == '+' {
		return false
	}
	partStart := 0
	parts := 0
	for i := 0; i <= len(tok); i++ {
		if i < len(tok) && tok[i] != '+' {
			continue
		}
		part := tok[partStart:i]
		if part == "" {
			return false
		}
		parts++
		if !isSpaceSplitBenignWordOrIdent3366(part) &&
			!isBenignStructuredAlphaWord3386(part) &&
			!isSimpleStructuredIdentToken3378(part) &&
			!isBenignAllUpperPathSeg3445(part) {
			return false
		}
		partStart = i + 1
	}
	return parts >= 2
}

// probePlusAffixes3445 extracts bounded >=12-char '+'-delimited segments and
// dual-sided peeled spans from a non-benign '+'-containing token (closing
// "a+MTIz...", "a+QUtJ...", "a+iVBOR...", "a+gYKD...", and both-sided
// "a+<b64>+b" bypasses in bodies and Auth/JWT headers) while keeping benign
// "a+b" / "C++23" prose and code free of false positives.
func probePlusAffixes3445(
	seg string,
	nextByte byte,
	tryCandidate func(string) bool,
	trusted opaqueTokenChecker,
	probeWhole bool,
) {
	if len(seg) < 12 || isBenignPlusGluedToken3445(seg) || isBenignPlusCodeToken3366(seg) {
		return
	}
	if probeWhole && !isBenignGluedSegment3432(seg, nextByte) {
		if isSyntacticallyDecodableBase643378(seg) {
			tryEmbeddedBase64Token3386(seg, nextByte, tryCandidate)
		} else if strings.HasSuffix(seg, "===") {
			probeTrimExcessEq3432(seg, tryCandidate)
		}
	}
	if strings.IndexByte(seg, '+') < 0 || isKnownProviderIDPrefixToken(seg) {
		return
	}

	var sepsBuf [maxPlusSeps3445]int
	sepCount := 0
	totalSeps := 0
	for i := 0; i < len(seg); i++ {
		if seg[i] == '+' {
			totalSeps++
			if sepCount < len(sepsBuf) {
				sepsBuf[sepCount] = i
				sepCount++
			}
		}
	}
	if totalSeps == 0 {
		return
	}
	if totalSeps > maxPlusSeps3445 {
		if trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
		}
		return
	}
	seps := sepsBuf[:sepCount]

	var seenSpans [96]uint64
	seenCount := 0
	probeSubSpan := func(l, r int) {
		if r-l < 12 || (l == 0 && r == len(seg)) {
			return
		}
		if seg[l] == '+' || seg[r-1] == '+' {
			return
		}
		key := (uint64(l) << 32) | uint64(r)
		for k := 0; k < seenCount; k++ {
			if seenSpans[k] == key {
				return
			}
		}
		if seenCount < len(seenSpans) {
			seenSpans[seenCount] = key
			seenCount++
		}
		cand := seg[l:r]
		subNext := nextByte
		if r < len(seg) {
			subNext = seg[r]
		}
		if isBenignGluedSegment3432(cand, subNext) || isBenignPlusGluedToken3445(cand) {
			return
		}
		if isSyntacticallyDecodableBase643378(cand) {
			if r == len(seg) {
				tryEmbeddedBase64Token3386(cand, nextByte, tryCandidate)
			} else {
				tryCandidate(cand)
			}
		} else if strings.HasSuffix(cand, "===") {
			probeTrimExcessEq3432(cand, tryCandidate)
		}
		if strings.ContainsAny(cand, "-_") {
			probeDashUnderscoreAffixes3432(cand, subNext, tryCandidate, trusted, false)
		}
	}

	// 1. Every individual '+'-delimited segment of len >= 12.
	segStart := 0
	for _, sp := range seps {
		if sp-segStart >= 12 {
			probeSubSpan(segStart, sp)
		}
		segStart = sp + 1
	}
	if len(seg)-segStart >= 12 {
		probeSubSpan(segStart, len(seg))
	}

	// 2. Bounded dual-sided peeled spans for standard Base64 payloads that
	// contain interior '+' wrapped with prefix and/or suffix '+' affixes.
	var lefts [12]int
	leftCount := 0
	addLeft := func(pos int) {
		if pos >= len(seg)-11 || leftCount >= len(lefts) {
			return
		}
		for k := 0; k < leftCount; k++ {
			if lefts[k] == pos {
				return
			}
		}
		lefts[leftCount] = pos
		leftCount++
	}
	addLeft(0)
	for k := 0; k < len(seps) && k < 6; k++ {
		addLeft(seps[k] + 1)
	}
	for k := max(0, len(seps)-4); k < len(seps); k++ {
		addLeft(seps[k] + 1)
	}

	var rights [12]int
	rightCount := 0
	addRight := func(pos int) {
		if pos < 12 || rightCount >= len(rights) {
			return
		}
		for k := 0; k < rightCount; k++ {
			if rights[k] == pos {
				return
			}
		}
		rights[rightCount] = pos
		rightCount++
	}
	addRight(len(seg))
	for k := len(seps) - 1; k >= 0 && len(seps)-1-k < 6; k-- {
		addRight(seps[k])
	}
	for k := 0; k < len(seps) && k < 4; k++ {
		addRight(seps[k])
	}

	for li := 0; li < leftCount; li++ {
		for ri := 0; ri < rightCount; ri++ {
			probeSubSpan(lefts[li], rights[ri])
		}
	}
}

// isHyphenatedTitleCaseHeaderName3445 structurally recognizes standard
// hyphenated TitleCase HTTP header names (e.g. Content-Security-Policy,
// Access-Control-Allow-Origin, Access-Control-Allow-Methods,
// X-Content-Type-Options, X-XSS-Protection, Content-MD5) without any hardcoded
// header list while rejecting repetitive or all-upper binary disguises.
func isHyphenatedTitleCaseHeaderName3445(tok string) bool {
	n := len(tok)
	if n < 5 || n > maxHTTPHeaderNameLen3445 || strings.IndexByte(tok, '-') < 0 ||
		strings.ContainsAny(tok, "+/=_") || hasEdgeOrConsecutiveSlugSep(tok) {
		return false
	}
	var seenParts [maxHTTPHeaderParts3445]string
	parts := 0
	titleWords := 0
	longestTitle := 0
	singleUpper := 0
	upperAcronyms := 0
	dupParts := 0
	partStart := 0

	for i := 0; i <= n; i++ {
		if i < n && tok[i] != '-' {
			continue
		}
		part := tok[partStart:i]
		if part == "" || parts >= maxHTTPHeaderParts3445 {
			return false
		}
		for k := 0; k < parts; k++ {
			if seenParts[k] == part {
				dupParts++
				break
			}
		}
		seenParts[parts] = part
		parts++

		pLen := len(part)
		c0 := part[0]
		if c0 < 'A' || c0 > 'Z' {
			return false
		}
		if pLen == 1 {
			if parts != 1 || singleUpper > 0 {
				return false
			}
			singleUpper++
		} else if part[1] >= 'a' && part[1] <= 'z' {
			if pLen > 20 {
				return false
			}
			hasVowel := isASCIIVowelOrY3290(c0)
			for j := 1; j < pLen; j++ {
				ch := part[j]
				if ch < 'a' || ch > 'z' {
					return false
				}
				if isASCIIVowelOrY3290(ch) {
					hasVowel = true
				}
			}
			if pLen >= 4 && !hasVowel {
				return false
			}
			titleWords++
			if pLen > longestTitle {
				longestTitle = pLen
			}
		} else if pLen <= 5 && (isBenignAllUpperPathSeg3445(part) || isBenignAcronymVersionTag3338(part)) {
			upperAcronyms++
		} else {
			return false
		}
		partStart = i + 1
	}

	if parts < 2 || titleWords == 0 {
		return false
	}
	if parts >= 3 && dupParts > 0 {
		return false
	}
	if titleWords >= 2 {
		return true
	}
	return (parts == 2 && longestTitle >= 3) || (upperAcronyms >= 1 && longestTitle >= 4)
}

// isBenignHTTPHeaderDelimRun3445 structurally recognizes a delimited run led
// by a hyphenated TitleCase HTTP header name followed by benign directive,
// method, MIME, or URL values so standard HTTP security and CORS headers stay
// on precheckBenign while Base64/secret/binary header values still fail closed.
func isBenignHTTPHeaderDelimRun3445(sub []string) bool {
	if len(sub) < 2 || !isHyphenatedTitleCaseHeaderName3445(sub[0]) {
		return false
	}
	if isBenignURLDelimRun3432(sub[1:]) {
		return true
	}
	for _, tok := range sub[1:] {
		if tok == "" || strings.ContainsAny(tok, "+=") {
			return false
		}
		if isAllUpperASCIIWord(tok) {
			if !isBenignAllUpperPathSeg3445(tok) {
				return false
			}
			continue
		}
		if isSpaceSplitBenignWordOrIdent3366(tok) ||
			isBenignStructuredAlphaWord3386(tok) ||
			isSimpleStructuredIdentToken3378(tok) ||
			isHyphenatedTitleCaseHeaderName3445(tok) ||
			isBenignURLPart3432(tok) ||
			(strings.IndexByte(tok, '/') >= 0 && looksLikeBenignSlashToken(tok)) {
			continue
		}
		return false
	}
	return true
}

// isBenignKeywordLedPlusCodeRun3445 structurally matches benign keyword-led
// '+' concatenation expressions (e.g. "return requestID + sessionID + meta",
// "echo orderID + userID + itemID + apiURL") with 1..3 leading benign words or
// identifiers preceding a benign '+' chain.
func isBenignKeywordLedPlusCodeRun3445(run []string) bool {
	if len(run) < 4 || strings.HasSuffix(run[len(run)-1], "=") {
		return false
	}
	limit := min(3, len(run)-3)
	for k := 1; k <= limit; k++ {
		tok := run[k-1]
		if strings.ContainsAny(tok, "+/=") {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
		if isBenignPlusCodeRun3366(run[k:]) {
			return true
		}
	}
	return false
}

// isBenignSpaceSplitTrailingEqRunShape3445 performs the structural shape check
// of isBenignSpaceSplitTrailingEqRun3432 before decoding so >=65 lines of
// benign assignments and '==' comparisons use precheckBenign without burning
// runsChecked while still decoding for secrets and severe binary payloads.
func isBenignSpaceSplitTrailingEqRunShape3445(run []string, nextByte byte) bool {
	if len(run) < 2 {
		return false
	}
	last := run[len(run)-1]
	if len(last) < 2 || !strings.HasSuffix(last, "=") {
		return false
	}
	core := strings.TrimRight(last, "=")
	eqCount := len(last) - len(core)
	if core == "" || eqCount < 1 || eqCount > 2 {
		return false
	}
	hasRHS := isAssignmentRHSStartByte3386(nextByte)
	if eqCount == 2 && !hasRHS {
		return false
	}
	if len(core) == 1 {
		if !hasRHS {
			return false
		}
		c := core[0]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			return false
		}
	} else if !isBenignTrailingEqLHS3432(core, hasRHS) {
		return false
	}
	for _, tok := range run[:len(run)-1] {
		if strings.ContainsAny(tok, "+/=") {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
	}
	return true
}

func skipURLPrefixTokens3445(full []string) (afterBenign, afterHost int) {
	n := len(full)
	if n < 3 {
		return 0, 0
	}
	i := 0
	if !strings.HasPrefix(full[0], "//") {
		if isLowercaseDNSScheme3432(full[0]) && strings.HasPrefix(full[1], "//") {
			i = 1
		} else if n >= 4 && !strings.ContainsAny(full[0], "+/=") &&
			(isBenignAssignmentLHS3386(full[0]) || isHyphenatedTitleCaseHeaderName3445(full[0])) {
			if strings.HasPrefix(full[1], "//") {
				i = 1
			} else if isLowercaseDNSScheme3432(full[1]) && strings.HasPrefix(full[2], "//") {
				i = 2
			} else {
				return 0, 0
			}
		} else {
			return 0, 0
		}
	}
	hostTok := full[i][2:]
	if hostTok == "" || strings.ContainsAny(hostTok, "+=") {
		return 0, 0
	}
	if slash := strings.IndexByte(hostTok, '/'); slash >= 0 {
		if !isLowercaseDNSLabel3432(hostTok[:slash]) {
			return 0, 0
		}
	} else if !isLowercaseDNSLabel3432(hostTok) {
		return 0, 0
	}
	afterHost = i + 1
	j := afterHost
	for j < n-2 && isBenignURLPart3432(full[j]) {
		j++
	}
	return j, afterHost
}

func skipISO8601PrefixTokens3445(full []string) int {
	n := len(full)
	if n < 4 {
		return 0
	}
	i := 0
	if !isISO8601DateHourPrefix3432(full[0]) {
		if n >= 5 && !strings.ContainsAny(full[0], "+/=") &&
			isBenignAssignmentLHS3386(full[0]) && isISO8601DateHourPrefix3432(full[1]) {
			i = 1
		} else {
			return 0
		}
	}
	minTok := full[i+1]
	if len(minTok) != 2 || minTok[0] < '0' || minTok[0] > '5' || minTok[1] < '0' || minTok[1] > '9' {
		return 0
	}
	j := i + 2
	maxEnd := min(n-2, j+3)
	for j < maxEnd && isISO8601SecOrFracToken3432(full[j]) {
		j++
	}
	return j
}

func hasPrefixPoisonToken3445(tok string) bool {
	return strings.ContainsAny(tok, "+/-_=") ||
		isHyphenatedTitleCaseHeaderName3445(tok) ||
		isISO8601DateHourPrefix3432(tok)
}

// findPrefixAdvanceSpans3445 computes bounded stack-allocated tail spans for
// split Base64 runs poisoned by leading URLs, ISO-8601 timestamps, HTTP header
// names, or non-alphanumeric tokens (such as "a+b" or "Hi+") while skipping
// already-benign URL, ISO-8601, '+'-concat, assignment, and header runs.
func findPrefixAdvanceSpans3445(
	full []string,
	fullLen int,
	trimStart, trimStartExt, trimEnd int,
	nextByte byte,
) (spans [12]sliceSpan3386, count int) {
	n := len(full)
	if n < 3 {
		return spans, 0
	}
	if isBenignURLDelimRun3432(full) || isISO8601TimestampRun3432(full) ||
		isBenignPlusCodeRun3366(full) || isBenignKeywordLedPlusCodeRun3445(full) ||
		isBenignHTTPHeaderDelimRun3445(full) ||
		(nextByte != 0 && isBenignSpaceSplitTrailingEqRunShape3445(full, nextByte)) {
		return spans, 0
	}

	var seen [12]uint64
	addSpan := func(s, e int) {
		if s < 1 || e > n || e-s < 2 || count >= len(spans) {
			return
		}
		key := (uint64(s) << 32) | uint64(e)
		for k := 0; k < count; k++ {
			if seen[k] == key {
				return
			}
		}
		subLen := sumTokenLens3432(full[s:e])
		if subLen < 12 || !isDecodableBase64Slices3366(full[s:e], subLen) {
			return
		}
		seen[count] = key
		spans[count] = sliceSpan3386{start: s, end: e}
		count++
	}

	if urlStart, afterHost := skipURLPrefixTokens3445(full); urlStart > 0 {
		if trimEnd < n {
			addSpan(urlStart, trimEnd)
		}
		addSpan(urlStart, n)
		if afterHost > 0 && afterHost != urlStart {
			addSpan(afterHost, n)
		}
	}
	if isoStart := skipISO8601PrefixTokens3445(full); isoStart > 0 {
		if trimEnd < n {
			addSpan(isoStart, trimEnd)
		}
		addSpan(isoStart, n)
	}

	hasNonProse := false
	for _, tok := range full {
		if !isOrdinaryProseWord(tok) {
			hasNonProse = true
			break
		}
	}
	if !hasNonProse {
		return spans, count
	}

	decodableFull := isDecodableBase64Slices3366(full, fullLen)
	lastPoison := !strings.HasSuffix(full[n-1], "=") && strings.ContainsAny(full[n-1], "+/-_")

	var anchors [3]int
	anchorCount := 0
	addAnchor := func(b int) {
		if b < 0 || b >= n-2 || anchorCount >= len(anchors) {
			return
		}
		for k := 0; k < anchorCount; k++ {
			if anchors[k] == b {
				return
			}
		}
		anchors[anchorCount] = b
		anchorCount++
	}
	addAnchor(0)
	if trimStart > 0 {
		addAnchor(trimStart)
	}
	if trimStartExt > trimStart {
		addAnchor(trimStartExt)
	}

	for _, base := range anchors[:anchorCount] {
		if count >= len(spans) {
			break
		}
		if decodableFull && !hasPrefixPoisonToken3445(full[base]) {
			continue
		}
		for k := 1; k <= maxPrefixAdvance3445 && base+k <= n-2; k++ {
			s := base + k
			addSpan(s, n)
			if trimEnd < n {
				addSpan(s, trimEnd)
			}
			if lastPoison {
				addSpan(s, n-1)
			}
		}
	}
	return spans, count
}
