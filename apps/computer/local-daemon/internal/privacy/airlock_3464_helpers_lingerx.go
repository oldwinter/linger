package privacy

import (
	"strings"
	"unicode/utf8"
)

const (
	maxPlusAffixProbesPerString3464 = 1024
	maxMultilineTableCols3464       = 64
	maxMultilineKeyLen3464          = 128
	prose4HistCap3464               = 1024
	prose4CacheCap3464              = 2048
	benignRunCacheCap3464           = 16
	largeFastAbortRawThresh3464     = 8192
)

// recordStrictFastAbort3464 records a Strict-mode opaque/DoS violation and,
// when the input exceeds the fast-abort threshold and fast-abort is eligible,
// sets strictDoSAbortedRecordKind so downstream scanners and Detector.Detect
// short-circuit immediately. Returns true if fast-abort was triggered.
func recordStrictFastAbort3464(trusted opaqueTokenChecker, kind opaqueTokenKind, reason string, rawLen int) bool {
	if trusted == nil {
		return false
	}
	trusted(kind, reason)
	thresh := largeFastAbortRawThresh3464
	if kind == strictBinaryBase64RecordKind {
		thresh = 32768
	}
	if rawLen > thresh && trusted(strictFastAbortEligibleQueryKind, "") {
		trusted(strictDoSAbortedRecordKind, reason)
		return true
	}
	return false
}

// isBenignTrailingEqAssignToken3464 reports whether tok is a benign trailing
// '=' or '==' assignment/comparison LHS token (including single-letter names
// such as x="1" and 2..3-char env vars such as PWD="/tmp") immediately
// followed by an assignment RHS start byte.
func isBenignTrailingEqAssignToken3464(tok string, nextByte byte) bool {
	if !isAssignmentRHSStartByte3386(nextByte) || len(tok) < 2 || !strings.HasSuffix(tok, "=") {
		return false
	}
	core := strings.TrimRight(tok, "=")
	eqCount := len(tok) - len(core)
	if core == "" || eqCount < 1 || eqCount > 2 {
		return false
	}
	if len(core) == 1 {
		c := core[0]
		return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
	}
	return isBenignTrailingEqLHS3432(core, true)
}

// isBenignTwoWordTechPascal3464 structurally recognizes 2-word PascalCase
// header/directive tokens where one 3..4-letter segment is a consonant tech
// acronym (such as HttpOnly, GrpcCall, HtmlBody, XmlNode, TlsCert) paired with
// a vowel-bearing word, without word lists.
func isBenignTwoWordTechPascal3464(tok string) bool {
	n := len(tok)
	if n < 6 || n > 20 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	split := -1
	for i := 1; i < n; i++ {
		c := tok[i]
		if c >= 'A' && c <= 'Z' {
			if split >= 0 {
				return false
			}
			split = i
		} else if c < 'a' || c > 'z' {
			return false
		}
	}
	if split < 3 || n-split < 3 {
		return false
	}
	w1, w2 := tok[:split], tok[split:]
	hasVowel := func(w string) bool {
		for i := 0; i < len(w); i++ {
			if isASCIIVowelOrY3290(w[i]) {
				return true
			}
		}
		return false
	}
	v1, v2 := hasVowel(w1), hasVowel(w2)
	return (v1 && len(w2) <= 4) || (v2 && len(w1) <= 4)
}

// findTitle4Subspan3464 locates the tightest [A-Z][a-z]{3}-bounded sub-span
// inside an all-4-char prose run so leading/trailing lowercase decoys (such as
// "(abcd) (abcd) (Macy) (Mwct) ...") do not glue lowercase letters onto a
// stripped-printable SSN or credential boundary.
func findTitle4Subspan3464(full []string) (start, end int, ok bool) {
	if len(full) < 4 {
		return 0, 0, false
	}
	firstTitle, lastTitle := -1, -1
	titleCount := 0
	for i, tok := range full {
		if len(tok) != 4 {
			return 0, 0, false
		}
		c0 := tok[0]
		if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
			return 0, 0, false
		}
		if tok[1] < 'a' || tok[1] > 'z' || tok[2] < 'a' || tok[2] > 'z' || tok[3] < 'a' || tok[3] > 'z' {
			return 0, 0, false
		}
		if c0 <= 'Z' {
			if firstTitle < 0 {
				firstTitle = i
			}
			lastTitle = i
			titleCount++
		}
	}
	if titleCount < 4 {
		return 0, 0, false
	}
	return firstTitle, lastTitle + 1, true
}

func hasTitle4Span3464(raw string, spans []uint64) bool {
	count := 0
	for _, sp := range spans {
		s := int(sp >> 32)
		e := int(uint32(sp))
		if e-s == 4 && raw[s] >= 'A' && raw[s] <= 'Z' {
			count++
			if count >= 4 {
				return true
			}
		}
	}
	return false
}

// isBenignRootSlashDirectiveRun3464 structurally matches a delimited directive
// run led by a bare root path "/" followed solely by benign multi-char words
// or code identifiers without Base64 symbols (such as the semicolon-split tail
// ["/", "HttpOnly", "Secure", "SameSite"] from a Set-Cookie header).
func isBenignRootSlashDirectiveRun3464(sub []string) bool {
	if len(sub) < 2 || sub[0] != "/" {
		return false
	}
	tail := sub[1:]
	tailBytes := 0
	for _, tok := range tail {
		if len(tok) < 3 || strings.ContainsAny(tok, "+/=") {
			return false
		}
		if len(tok) == 3 && !isOrdinaryProseWord(tok) {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) &&
			!isBenignTwoWordTechPascal3464(tok) {
			return false
		}
		tailBytes += len(tok)
	}
	return !isNarrowBase64Stack3386(tail, tailBytes)
}

// isLowCardBenignLower23Stack3464 reports whether a narrow width 2..3 pure-
// lowercase stack (such as >=27 rows of an "ok" or "yes"/"no" Markdown table
// status column) decodes without binary file magic or ASCII control bytes and
// consists of at most 2 distinct vowel-bearing non-monotone lowercase words.
func isLowCardBenignLower23Stack3464(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	if hasBinaryFileMagic(decoded) {
		return false
	}
	for _, c := range decoded {
		if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			return false
		}
	}
	var w0, w1 string
	for _, ln := range lines {
		if len(ln) < 2 || len(ln) > 3 {
			return false
		}
		if ln == w0 || ln == w1 {
			continue
		}
		if w0 == "" {
			w0 = ln
		} else if w1 == "" {
			w1 = ln
		} else {
			return false
		}
		hasVowel := false
		allSame := true
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			if c < 'a' || c > 'z' {
				return false
			}
			if isASCIIVowelOrY3290(c) {
				hasVowel = true
			}
			if i > 0 && c != ln[0] {
				allSame = false
			}
		}
		if !hasVowel || allSame {
			return false
		}
	}
	return w0 != ""
}

// isAllUpperEqualShortSegBinary3464 detects >=64-byte decoded non-control
// invalid-UTF-8 binary disguised as equal-length short all-uppercase multi-
// segment tokens delimited by '-', '_', or '/' (e.g. 25x 4-char JAGA-JAGC-...,
// JAGA_JAGC_..., JAGA/JAGC/...) while preserving variable-length real
// UPPER_SNAKE_CASE constants such as DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX.
func isAllUpperEqualShortSegBinary3464(seg string, dec []byte) bool {
	if len(dec) < 64 || utf8.Valid(dec) {
		return false
	}
	firstSegLen := 0
	segCount := 0
	segStart := 0
	for i := 0; i <= len(seg); i++ {
		if i < len(seg) {
			c := seg[i]
			if c >= 'A' && c <= 'Z' {
				continue
			}
			if c != '-' && c != '_' && c != '/' {
				return false
			}
		}
		sLen := i - segStart
		if sLen < 2 || sLen > 8 {
			return false
		}
		if segCount == 0 {
			firstSegLen = sLen
		} else if i < len(seg) {
			if sLen != firstSegLen {
				return false
			}
		} else if sLen > firstSegLen {
			return false
		}
		segCount++
		segStart = i + 1
	}
	if segCount < 8 {
		return false
	}
	return countInvalidUTF8Bytes3265(dec)*3 >= len(dec)
}

// findPrefixAdvanceSpans3464 extends findPrefixAdvanceSpans3445 by advancing
// across all contiguous leading poisoned prefix tokens in O(N) time (no k<=4
// cap) and scanning backward from '='-terminated tails to recover the longest
// contiguous non-poisoned Base64 suffix.
func findPrefixAdvanceSpans3464(
	full []string,
	fullLen int,
	trimStart, trimStartExt, trimEnd int,
	nextByte byte,
) (spans [20]sliceSpan3386, count int) {
	n := len(full)
	if n < 3 {
		return spans, 0
	}
	if isBenignURLDelimRun3432(full) || isISO8601TimestampRun3432(full) ||
		isBenignPlusCodeRun3366(full) || isBenignKeywordLedPlusCodeRun3445(full) ||
		isBenignHTTPHeaderDelimRun3445(full) || isBenignRootSlashDirectiveRun3464(full) ||
		(nextByte != 0 && isBenignSpaceSplitTrailingEqRunShape3445(full, nextByte)) {
		return spans, 0
	}

	var seen [20]uint64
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
	lastHasPad := strings.HasSuffix(full[n-1], "=")
	lastPoison := !lastHasPad && strings.ContainsAny(full[n-1], "+/-_")

	addStartVariants := func(s int) {
		addSpan(s, n)
		if trimEnd < n {
			addSpan(s, trimEnd)
		}
		if lastPoison {
			addSpan(s, n-1)
		}
	}

	// Backward tail scan on '='-terminated runs: prioritize rightmost poisoned
	// prefix boundaries so arbitrarily long poisoned prefixes or interleaved
	// non-prose decoys cannot starve the clean Base64 tail out of spans.
	if lastHasPad {
		tailBoundaries := 0
		for j := n - 2; j >= 0 && tailBoundaries < 4 && count < len(spans); j-- {
			if hasPrefixPoisonToken3445(full[j]) || isBenignTwoWordTechPascal3464(full[j]) {
				addSpan(j+1, n)
				if j+2 <= n-2 {
					addSpan(j+2, n)
				}
				tailBoundaries++
			}
		}
	}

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
		baseIsPrefix := hasPrefixPoisonToken3445(full[base]) ||
			isSimpleLowerWordDigitToken3378(full[base]) ||
			isSpaceSplitBenignWordOrIdent3366(full[base]) ||
			isBenignStructuredAlphaWord3386(full[base]) ||
			isSimpleStructuredIdentToken3378(full[base]) ||
			isBenignTwoWordTechPascal3464(full[base])
		if decodableFull && !baseIsPrefix {
			continue
		}
		// Unlimited contiguous poisoned-prefix advance in O(N).
		pSkip := base
		for pSkip < n-2 && hasPrefixPoisonToken3445(full[pSkip]) {
			pSkip++
		}
		if pSkip > base {
			addStartVariants(pSkip)
			if pSkip-1 > base {
				addStartVariants(pSkip - 1)
			}
			if pSkip+1 <= n-2 {
				addStartVariants(pSkip + 1)
			}
			if pSkip+2 <= n-2 {
				addStartVariants(pSkip + 2)
			}
		}
		// Unlimited contiguous PascalCase/header prefix advance in O(N).
		pascalSkip := base
		for pascalSkip < n-2 && (isBenignTwoWordTechPascal3464(full[pascalSkip]) ||
			isHyphenatedTitleCaseHeaderName3445(full[pascalSkip])) {
			pascalSkip++
		}
		if pascalSkip > base {
			addStartVariants(pascalSkip)
		}
		// Unlimited contiguous mixed poison/benign-word advance in O(N),
		// stopping before short [A-Z]{1,4}[0-9]+ Base64 secret chunks.
		mSkip := pSkip
		for mSkip < n-2 && !isShortUpperDigitBase64Chunk3595(full[mSkip]) && (hasPrefixPoisonToken3445(full[mSkip]) ||
			isSpaceSplitBenignWordOrIdent3366(full[mSkip]) ||
			isBenignStructuredAlphaWord3386(full[mSkip]) ||
			isSimpleStructuredIdentToken3378(full[mSkip]) ||
			isBenignTwoWordTechPascal3464(full[mSkip])) {
			mSkip++
		}
		if mSkip > pSkip {
			addStartVariants(mSkip)
			if mSkip-1 > base {
				addStartVariants(mSkip - 1)
			}
			if mSkip+1 <= n-2 {
				addStartVariants(mSkip + 1)
			}
		}
		if fullLen >= 4096 && !lastHasPad {
			break
		}
		for k := 1; k <= maxPrefixAdvance3445 && base+k <= n-2; k++ {
			addStartVariants(base + k)
		}
	}
	return spans, count
}

// isBenignPlusGluedTokenFast3464 accelerates isBenignPlusGluedToken3445 for
// large '+'-heavy benign inputs by fast-pathing 1-char alphanumeric and simple
// lowercase/TitleCase alphabetic operands inline before consulting full token
// classifiers.
func isBenignPlusGluedTokenFast3464(tok string) bool {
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
		pLen := len(part)
		if pLen == 1 {
			if !isAlphaNum(part[0]) {
				return false
			}
			partStart = i + 1
			continue
		}
		if pLen <= 16 {
			c0 := part[0]
			if (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') {
				allLowerRest := true
				for j := 1; j < pLen; j++ {
					if part[j] < 'a' || part[j] > 'z' {
						allLowerRest = false
						break
					}
				}
				if allLowerRest {
					partStart = i + 1
					continue
				}
			}
		}
		if isLowerCamelPlusAcronym3386(part) {
			partStart = i + 1
			continue
		}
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

// probePlusAffixesBudgeted3464 bounds total '+' affix probes across an entire
// string via probeBudget, failing closed (and fast-aborting when eligible) if
// non-benign '+' density exceeds maxPlusAffixProbesPerString3464.
func probePlusAffixesBudgeted3464(
	seg string,
	nextByte byte,
	tryCandidate func(string) bool,
	trusted opaqueTokenChecker,
	probeWhole bool,
	probeBudget *int,
	rawLen int,
) {
	if len(seg) < 12 || isBenignPlusGluedTokenFast3464(seg) || isBenignPlusCodeToken3366(seg) {
		return
	}
	if probeBudget != nil && *probeBudget <= 0 {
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
		recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
		if probeBudget != nil {
			*probeBudget = 0
		}
		return
	}
	seps := sepsBuf[:sepCount]

	var seenSpans [96]uint64
	seenCount := 0
	budgetHit := false
	probeSubSpan := func(l, r int) {
		if budgetHit || r-l < 12 || (l == 0 && r == len(seg)) {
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
		if probeBudget != nil {
			if *probeBudget <= 0 {
				budgetHit = true
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", rawLen)
				return
			}
			*probeBudget--
		}
		cand := seg[l:r]
		subNext := nextByte
		if r < len(seg) {
			subNext = seg[r]
		}
		if isBenignGluedSegment3432(cand, subNext) || isBenignPlusGluedTokenFast3464(cand) {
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

	segStart := 0
	for _, sp := range seps {
		if budgetHit {
			return
		}
		if sp-segStart >= 12 {
			probeSubSpan(segStart, sp)
		}
		segStart = sp + 1
	}
	if !budgetHit && len(seg)-segStart >= 12 {
		probeSubSpan(segStart, len(seg))
	}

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

	for li := 0; li < leftCount && !budgetHit; li++ {
		for ri := 0; ri < rightCount && !budgetHit; ri++ {
			probeSubSpan(lefts[li], rights[ri])
		}
	}
}

// benignRunCache3464 is a zero-allocation stack-resident 16-slot direct-mapped
// cache for raw substrings already proven to be benign no-ops (emitting zero
// slots, zero trusted hits, and zero run-budget consumption) so thousands of
// repeated benign HTTP headers or '+' chains skip redundant Base64 decodes.
type benignRunCache3464 struct {
	entries   [benignRunCacheCap3464]string
	nextBytes [benignRunCacheCap3464]byte
	valid     [benignRunCacheCap3464]bool
}

func benignRunSlot3464(s string, nb byte) int {
	n := len(s)
	h := uint32(n)*2654435761 ^ uint32(nb)*40503
	if n > 0 {
		h ^= uint32(s[0]) * 31
		h ^= uint32(s[n-1]) * 17
		h ^= uint32(s[n>>1]) * 13
		if n >= 4 {
			h ^= uint32(s[1])<<8 | uint32(s[n-2])<<16
		}
	}
	return int((h ^ (h >> 16)) & (benignRunCacheCap3464 - 1))
}

func (c *benignRunCache3464) contains(s string, nb byte) bool {
	if s == "" || len(s) > 256 {
		return false
	}
	idx := benignRunSlot3464(s, nb)
	return c.valid[idx] && c.nextBytes[idx] == nb && c.entries[idx] == s
}

func (c *benignRunCache3464) record(s string, nb byte) {
	if s == "" || len(s) > 256 {
		return
	}
	idx := benignRunSlot3464(s, nb)
	c.entries[idx] = s
	c.nextBytes[idx] = nb
	c.valid[idx] = true
}

func stripStandalonePlusInto3464(full []string, dst []string) ([]string, int) {
	if cap(dst) < len(full) {
		dst = make([]string, 0, len(full))
	} else {
		dst = dst[:0]
	}
	total := 0
	for _, tok := range full {
		if tok == "+" {
			continue
		}
		dst = append(dst, tok)
		total += len(tok)
	}
	return dst, total
}
