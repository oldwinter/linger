package privacy

import (
	"strings"
	"unicode/utf8"
)

const (
	maxInteriorEqSlashBounds3386   = 8
	maxInteriorEqGluedTokens3386   = 8
	maxWideTitleCaseStackWidth3386 = 32
)

// isLowerCamelPlusAcronym3386 structurally recognizes short lowercase
// vowel-bearing stems followed by a 2..4-char uppercase acronym suffix
// (e.g. orderID, userID, itemID, apiURL) as well as short lowercase tech
// prefixes followed by a TitleCase vowel-bearing word (e.g. httpReq, dbConn)
// for deferred precheckBenign charging without skipping decoding.
func isLowerCamelPlusAcronym3386(tok string) bool {
	n := len(tok)
	if n < 4 || n > 20 || tok[0] < 'a' || tok[0] > 'z' {
		return false
	}
	i := 0
	hasStemVowel := false
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		if isASCIIVowelOrY3290(tok[i]) {
			hasStemVowel = true
		}
		i++
	}
	if i < 2 || i > 16 || i >= n || tok[i] < 'A' || tok[i] > 'Z' {
		return false
	}
	// Pattern 1: [a-z]{2,16}[A-Z]{2,4} with vowel-bearing lowercase stem.
	if hasStemVowel && n-i >= 2 && n-i <= 4 {
		allUpper := true
		for j := i; j < n; j++ {
			if tok[j] < 'A' || tok[j] > 'Z' {
				allUpper = false
				break
			}
		}
		if allUpper {
			return true
		}
	}
	// Pattern 2: [a-z]{2,4}[A-Z][a-z]{2,5} (len 5..7) where the trailing
	// TitleCase word has length >= 3 and contains a vowel (e.g. httpReq, dbConn).
	if n >= 5 && n <= 7 && i <= 4 && n-i >= 3 {
		hasTailVowel := isASCIIVowelOrY3290(tok[i])
		for j := i + 1; j < n; j++ {
			if tok[j] < 'a' || tok[j] > 'z' {
				return false
			}
			if isASCIIVowelOrY3290(tok[j]) {
				hasTailVowel = true
			}
		}
		return hasTailVowel
	}
	return false
}

// isBenignStructuredAlphaWord3386 extends isBenignStructuredAlphaWord3378 with
// lowercase+acronym and short lowercase-prefix+TitleCase identifiers.
func isBenignStructuredAlphaWord3386(tok string) bool {
	return isShortTwoWordCamelCase3378(tok) || isTitleCasePlusAcronym3338(tok) || isLowerCamelPlusAcronym3386(tok)
}

// shouldPrecheckWordOrIdentRun3386 reports whether an allWordOrIdent sequence
// mixes character classes (uppercase, digits, or short <=2-char segments) such
// that character-class-split unpadded Base64 could hide inside it and must be
// decoded via precheckBenign rather than early-returning before decode.
func shouldPrecheckWordOrIdentRun3386(sub []string) bool {
	if len(sub) < 2 {
		return false
	}
	var upperTokens, digitTokens, shortTokens, titleTokens, lowerTokens int
	for _, tok := range sub {
		n := len(tok)
		if n == 0 {
			continue
		}
		if n <= 2 {
			shortTokens++
		}
		c0 := tok[0]
		switch {
		case c0 >= '0' && c0 <= '9':
			if allASCIIBase10(tok) {
				digitTokens++
			}
		case c0 >= 'A' && c0 <= 'Z':
			if n == 1 || isAllUpperASCIIWord(tok) {
				upperTokens++
			} else if isOrdinaryProseWord(tok) {
				titleTokens++
			}
		case c0 >= 'a' && c0 <= 'z':
			if isOrdinaryProseWord(tok) {
				lowerTokens++
			}
		}
	}
	if upperTokens > 0 && shortTokens > 0 {
		return true
	}
	if digitTokens > 0 && (upperTokens > 0 || titleTokens > 0 || shortTokens > 0) {
		return true
	}
	if shortTokens >= 3 {
		return true
	}
	return upperTokens >= 2 && (titleTokens > 0 || lowerTokens > 0)
}

type sliceSpan3386 struct {
	start int
	end   int
}

// buildTrimmedSubSliceSpans3386 computes deduplicated candidate sub-slice
// index bounds including bounded k=1..3 backward/forward short-word (len <= 3)
// alignment retries on the stack so callers never let stack-backed token
// slices escape to the heap.
func buildTrimmedSubSliceSpans3386(
	full []string,
	trimStart, trimStartAfterWord, trimStartExt, trimEnd int,
) (spans [32]sliceSpan3386, count int) {
	var tried [32]uint64
	addSpan := func(s, e int) {
		if s < 0 || e > len(full) || e-s < 2 || count >= len(spans) {
			return
		}
		key := (uint64(s) << 32) | uint64(e)
		for idx := 0; idx < count; idx++ {
			if tried[idx] == key {
				return
			}
		}
		tried[count] = key
		spans[count] = sliceSpan3386{start: s, end: e}
		count++
	}

	var anchors [3]int
	anchorCount := 0
	addAnchor := func(s int) {
		for idx := 0; idx < anchorCount; idx++ {
			if anchors[idx] == s {
				return
			}
		}
		anchors[anchorCount] = s
		anchorCount++
	}
	addAnchor(trimStart)
	if trimStartAfterWord > trimStart {
		addAnchor(trimStartAfterWord)
	}
	if trimStartExt > trimStartAfterWord {
		addAnchor(trimStartExt)
	}

	for aIdx := 0; aIdx < anchorCount; aIdx++ {
		s := anchors[aIdx]
		addSpan(s, trimEnd)
		if trimEnd < len(full) {
			addSpan(s, len(full))
		}
		backMax := 0
		for k := 1; k <= 3 && s-k >= 0; k++ {
			if len(full[s-k]) > 3 {
				break
			}
			backMax = k
			addSpan(s-k, trimEnd)
			if trimEnd < len(full) {
				addSpan(s-k, len(full))
			}
		}
		fwdMax := 0
		if trimEnd < len(full) {
			for k := 1; k <= 3 && trimEnd+k <= len(full); k++ {
				if len(full[trimEnd+k-1]) > 3 {
					break
				}
				fwdMax = k
				addSpan(s, trimEnd+k)
			}
		}
		for k1 := 1; k1 <= backMax; k1++ {
			for k2 := 1; k2 <= fwdMax; k2++ {
				addSpan(s-k1, trimEnd+k2)
			}
		}
	}
	return spans, count
}

// findProseTrimBounds3386 locates inner slice bounds after stripping leading
// and trailing >=3-char ordinary prose words from an allWordOrIdent run when
// it qualifies for precheckBenign decoding (e.g. "See MTM 4 MT Iz NDU 2 Nzg").
func findProseTrimBounds3386(full []string) (pStart, pEnd int, ok bool) {
	if !shouldPrecheckWordOrIdentRun3386(full) {
		return 0, len(full), false
	}
	pStart = 0
	for pStart < len(full) && isOrdinaryProseWord(full[pStart]) && len(full[pStart]) >= 3 {
		pStart++
	}
	pEnd = len(full)
	for pEnd > pStart && isOrdinaryProseWord(full[pEnd-1]) && len(full[pEnd-1]) >= 3 {
		pEnd--
	}
	return pStart, pEnd, pStart > 0 || pEnd < len(full)
}

// isBenignPathSegmentSubPart3386 validates a single dot/hyphen/underscore-free
// sub-part of a <16-char path segment, rejecting mixed-case non-prose Base64
// chunks such as "QUtJQTExMTF" or "QUtFMTExMQ".
func isBenignPathSegmentSubPart3386(part string) bool {
	if part == "" {
		return true
	}
	if isOrdinaryProseWord(part) || isAllUpperASCIIWord(part) ||
		isCamelCaseCodeIdentifier(part) || isBenignStructuredAlphaWord3386(part) ||
		isSingleCaseWordDigitToken3378(part) || isSimpleStructuredIdentToken3378(part) {
		return true
	}
	if allASCIIBase10(part) && len(part) <= 10 {
		return true
	}
	// Single-case lowercase alphanumeric sub-parts (e.g. "x86", "amd64", "v1a").
	hasLower := false
	for i := 0; i < len(part); i++ {
		c := part[i]
		if c >= 'a' && c <= 'z' {
			hasLower = true
			continue
		}
		if c >= '0' && c <= '9' {
			continue
		}
		return false
	}
	return hasLower
}

// isBenignPathSegmentToken3386 tightens isBenignPathSegmentToken so mixed-case
// non-prose Base64 segments (<16 chars, e.g. "QUtJQTExMTF" or "QUtFMTExMQ")
// are never misclassified as benign path segments while preserving real file
// and repository paths.
func isBenignPathSegmentToken3386(seg string) bool {
	if seg == "" {
		return true
	}
	if isOrdinaryProseWord(seg) || isUUIDShape(seg) || isGitSHAShape(seg) || isHexDigestToken(seg) ||
		isBenignModelPathSegment(seg) || isDatedProtocolTag(seg) || isLowercaseBenignPathSlug(seg) {
		return true
	}
	if allASCIIBase10(seg) && len(seg) <= 10 {
		return true
	}
	if len(seg) >= 16 {
		return false
	}
	if isAllUpperASCIIWord(seg) || isUpperSnakeCaseIdentifier(seg) ||
		isSafeSnakeCaseCodeIdentifier3305(seg) || isCamelCaseCodeIdentifier(seg) ||
		isBenignStructuredAlphaWord3386(seg) || isSingleCaseWordDigitToken3378(seg) ||
		isSimpleStructuredIdentToken3378(seg) {
		return true
	}
	// Allow structured filenames/slugs whose '.', '-', '_' separated sub-parts
	// are each benign single-case, TitleCase, CamelCase, or numeric tokens
	// (e.g. README.md, UserController.go, HTTP_Server-v2.ts).
	if !strings.ContainsAny(seg, ".-_") {
		return false
	}
	partStart := 0
	for i := 0; i <= len(seg); i++ {
		if i < len(seg) && seg[i] != '.' && seg[i] != '-' && seg[i] != '_' {
			continue
		}
		if !isBenignPathSegmentSubPart3386(seg[partStart:i]) {
			return false
		}
		partStart = i + 1
	}
	return true
}

// probeEmbeddedSlashBase643386 hardens slash-token Base64 probing by tracking
// both the first 4 and last 4 interior '=' run boundaries and failing closed
// in Strict mode if interior '=' runs exceed maxInteriorEqSlashBounds3386 or
// non-benign slashes exceed maxNonBenignSlashCount3378.
func probeEmbeddedSlashBase643386(tok string, wholeDecoded bool, tryCandidate func(string) bool, trusted opaqueTokenChecker) {
	var slashPosBuf [maxNonBenignSlashCount3378 + 1]int
	slashPos := slashPosBuf[:0]
	slashCount := 0
	segStart := 0

	for j := 0; j <= len(tok); j++ {
		if j < len(tok) && tok[j] != '/' {
			continue
		}
		seg := tok[segStart:j]
		if len(seg) >= 12 && seg != tok {
			if strings.HasSuffix(seg, "=") {
				segNext := byte(0)
				if j < len(tok) {
					segNext = '/'
				}
				tryEmbeddedBase64Token3386(seg, segNext, tryCandidate)
			} else {
				tryCandidate(seg)
			}
		}
		if j < len(tok) {
			if len(slashPos) < cap(slashPos) {
				slashPos = append(slashPos, j)
			}
			slashCount++
		}
		segStart = j + 1
	}
	if slashCount == 0 {
		return
	}

	benignPath := !strings.ContainsAny(tok, "+=") && looksLikeBenignSlashToken(tok)
	if benignPath {
		if wholeDecoded {
			return
		}
		limit := min(len(slashPos), maxSlashProbesLeft3378)
		for _, j := range slashPos[:limit] {
			if suffix := tok[j+1:]; len(suffix) >= 12 && suffix != tok && !strings.HasPrefix(suffix, "/") {
				if isSyntacticallyDecodableBase643378(suffix) && tryCandidate(suffix) {
					return
				}
			}
		}
		return
	}

	// Collect len(tok), plus the first 4 and last 4 interior '=' / '==' run
	// boundaries; fail closed if more than maxInteriorEqSlashBounds3386 occur.
	var endBoundsBuf [maxInteriorEqSlashBounds3386 + 1]int
	endBounds := append(endBoundsBuf[:0], len(tok))
	interiorEqCount := 0
	if strings.IndexByte(tok, '=') >= 0 {
		var tailEqBuf [4]int
		tailEqCount := 0
		for i := 0; i < len(tok); {
			if tok[i] != '=' {
				i++
				continue
			}
			e := i
			for e < len(tok) && tok[e] == '=' {
				e++
			}
			if e-i <= 2 && e < len(tok) && e >= 12 {
				interiorEqCount++
				if interiorEqCount <= 4 {
					endBounds = append(endBounds, e)
				} else if tailEqCount < len(tailEqBuf) {
					tailEqBuf[tailEqCount] = e
					tailEqCount++
				} else {
					copy(tailEqBuf[:], tailEqBuf[1:])
					tailEqBuf[len(tailEqBuf)-1] = e
				}
			}
			i = e
		}
		for k := 0; k < tailEqCount; k++ {
			endBounds = append(endBounds, tailEqBuf[k])
		}
	}

	seenSpan := make(map[uint64]struct{}, 16)
	probeSpan := func(start, end int) {
		if end-start < 12 || (start == 0 && end == len(tok)) {
			return
		}
		cand := tok[start:end]
		if strings.HasPrefix(cand, "/") || !isSyntacticallyDecodableBase643378(cand) {
			return
		}
		key := (uint64(start) << 32) | uint64(end)
		if _, dup := seenSpan[key]; dup {
			return
		}
		seenSpan[key] = struct{}{}
		if end < len(tok) && strings.HasSuffix(cand, "=") {
			core := strings.TrimRight(cand, "=")
			if isBenignAssignmentLHS3386(core) {
				return
			}
			if tok[end] != '/' {
				probeInteriorEqLeft3386(core, cand, tryCandidate)
				return
			}
		}
		if end == len(tok) && strings.HasSuffix(cand, "=") {
			tryEmbeddedBase64Token3386(cand, 0, tryCandidate)
			return
		}
		tryCandidate(cand)
	}

	leftLimit := min(len(slashPos), maxSlashProbesLeft3378)
	for _, j := range slashPos[:leftLimit] {
		start := j + 1
		for _, end := range endBounds {
			probeSpan(start, end)
		}
	}

	for _, end := range endBounds {
		found := 0
		for j := end - 1; j >= 0 && found < maxSlashProbesRight3378; j-- {
			if tok[j] == '/' {
				probeSpan(j+1, end)
				found++
			}
		}
	}

	if (slashCount > maxNonBenignSlashCount3378 || interiorEqCount > maxInteriorEqSlashBounds3386) && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}
}

// isBenignAssignmentLHS3386 structurally recognizes ordinary developer
// identifiers, CLI flags, CSS/HTML attribute names, env keys, and benign
// slash paths on the left-hand side of an '=' assignment/equality operator
// without any word list.
func isBenignAssignmentLHS3386(core string) bool {
	if core == "" {
		return true
	}
	if isOrdinaryProseWord(core) || isAllUpperASCIIWord(core) ||
		isUpperSnakeCaseIdentifier(core) || isSafeSnakeCaseCodeIdentifier3305(core) ||
		isCamelCaseCodeIdentifier(core) || isBenignStructuredAlphaWord3386(core) ||
		isSingleCaseWordDigitToken3378(core) || isSimpleStructuredIdentToken3378(core) ||
		isBenignCLIFlagToken3366(core) || isLowercaseBenignPathSlug(core) ||
		allASCIIBase10(core) || isUUIDShape(core) || isGitSHAShape(core) ||
		isPureHexString(core) || isPureHexOrHyphenHex(core) ||
		isBenignModelPathSegment(core) || isDatedProtocolTag(core) {
		return true
	}
	if strings.IndexByte(core, '/') >= 0 && !strings.ContainsAny(core, "+=") && looksLikeBenignSlashToken(core) {
		return true
	}
	if strings.ContainsAny(core, "-_.") && !strings.ContainsAny(core, "+/=") {
		// Preserve isUpperSnakeCaseIdentifier anti-spoofing for pure
		// uppercase+digit underscore tokens (e.g. DATA_AREA_A1B_BADE_...).
		if strings.IndexByte(core, '_') >= 0 && !strings.ContainsAny(core, "-.") {
			hasLower := false
			for i := 0; i < len(core); i++ {
				if core[i] >= 'a' && core[i] <= 'z' {
					hasLower = true
					break
				}
			}
			if !hasLower {
				return false
			}
		}
		partStart := 0
		nonEmptyParts := 0
		for i := 0; i <= len(core); i++ {
			if i < len(core) && core[i] != '-' && core[i] != '_' && core[i] != '.' {
				continue
			}
			part := core[partStart:i]
			if part != "" {
				nonEmptyParts++
				if !isBenignPathSegmentSubPart3386(part) {
					return false
				}
			}
			partStart = i + 1
		}
		return nonEmptyParts > 0
	}
	return false
}

// probeInteriorEqLeft3386 inspects the left-hand side of an interior '=' run
// (where non-'=' characters follow) without gluing the separator '=' onto an
// ordinary assignment key as opaque-binary-triggering Base64 padding.
func probeInteriorEqLeft3386(core, paddedLeft string, tryCandidate func(string) bool) {
	if isBenignAssignmentLHS3386(core) {
		return
	}
	if len(core) >= 12 {
		if isSyntacticallyDecodableBase643378(core) {
			tryCandidate(core)
		}
		return
	}
	if len(paddedLeft) == 12 && isSyntacticallyDecodableBase643378(paddedLeft) {
		if dec, ok := decodeBoundedBase64(paddedLeft); ok && (isValidAuditableTextBytes(dec) || hasBinaryFileMagic(dec)) {
			tryCandidate(paddedLeft)
		}
	}
}

// isAssignmentRHSStartByte3386 reports whether the byte immediately following
// a trailing-'=' Base64 token in the source string is a non-whitespace value
// start character (e.g. '.', '/', '~', '"', single-quote, '$', ':', '[', '{',
// '@', '(', '<', backslash, '!', '*', '?', '#', ',', ';', '%', '&', '|', '^',
// '`', or UTF-8) indicating '=' acts as an interior assignment/equality
// separator.
func isAssignmentRHSStartByte3386(b byte) bool {
	if b <= 0x20 || b == '=' || b == 0x7f {
		return false
	}
	switch b {
	case ')', ']', '}', '>':
		return false
	default:
		return true
	}
}

// hasSevereControlOrNullBinary3386 reports whether decoded bytes exhibit
// explicit binary file magic or severe NUL/control-byte density (including
// 8..15-byte all-NUL or control-heavy blobs such as "AAAAAAAAAAA=" or
// "BBBBBBBBBBB=") so benign-looking assignment LHS exemptions never mask
// deliberate binary exfiltration.
func hasSevereControlOrNullBinary3386(decoded []byte) bool {
	if len(decoded) == 0 {
		return false
	}
	if hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return true
	}
	nulCount := 0
	controlNonWS := 0
	for _, c := range decoded {
		if c == 0 {
			nulCount++
			controlNonWS++
		} else if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			controlNonWS++
		}
	}
	if nulCount >= 2 && nulCount*4 >= len(decoded) {
		return true
	}
	return controlNonWS*4 >= len(decoded)*3
}

// isBenignTrailingEqLHS3386 reports whether core (before trailing '=') is a
// structurally benign assignment key without any word list. When hasRHS is
// false (standalone "<key>="), pure non-delimited uppercase words, slash
// paths, pure digits, and pure hex strings are not exempted so random Base64
// tokens (e.g. "ZXCVBNMASDF=") still fail closed.
func isBenignTrailingEqLHS3386(core string, hasRHS bool) bool {
	if core == "" || strings.ContainsAny(core, "+=") {
		return false
	}
	if !hasRHS && strings.IndexByte(core, '/') >= 0 {
		return false
	}
	if allASCIIBase10(core) || isPureHexString(core) {
		return false
	}
	if isAllUpperASCIIWord(core) {
		if !hasRHS {
			return false
		}
		strictVowels := 0
		distinct := false
		for i := 0; i < len(core); i++ {
			c := core[i]
			if i > 0 && c != core[0] {
				distinct = true
			}
			if c == 'A' || c == 'E' || c == 'I' || c == 'O' || c == 'U' {
				strictVowels++
			}
		}
		return distinct && strictVowels*5 >= len(core)
	}
	if !isBenignAssignmentLHS3386(core) {
		return false
	}
	allSame := true
	for i := 1; i < len(core); i++ {
		if core[i] != core[0] {
			allSame = false
			break
		}
	}
	return !allSame
}

// shouldRelaxStandaloneSingleEqTrust3386 reports whether a standalone
// Base64-decodable string ending with a single '=' is a benign assignment key
// (e.g. "--cache-dir=", "--package-scope=", "output-path=", "max_retries=")
// whose random decoded bytes should still be scanned for secrets/magic without
// tripping opaque_binary_base64 solely because of the trailing '='.
func shouldRelaxStandaloneSingleEqTrust3386(trimmed string, decoded []byte) bool {
	if len(trimmed) < 12 || !strings.HasSuffix(trimmed, "=") || strings.HasSuffix(trimmed, "==") {
		return false
	}
	if strings.ContainsAny(trimmed, " \t\r\n") {
		return false
	}
	if isValidAuditableTextBytes(decoded) || hasSevereControlOrNullBinary3386(decoded) {
		return false
	}
	return isBenignTrailingEqLHS3386(trimmed[:len(trimmed)-1], false)
}

// isBenignTrailingEqToken3386 reports whether tok ends with '=' (or '==' with
// a non-whitespace RHS value-start byte) whose LHS is structurally benign.
func isBenignTrailingEqToken3386(tok string, nextByte byte) bool {
	if !strings.HasSuffix(tok, "=") {
		return false
	}
	core := strings.TrimRight(tok, "=")
	eqCount := len(tok) - len(core)
	hasRHS := isAssignmentRHSStartByte3386(nextByte)
	return (eqCount == 1 && isBenignTrailingEqLHS3386(core, hasRHS)) ||
		(eqCount == 2 && hasRHS && isBenignTrailingEqLHS3386(core, true))
}

// tryEmbeddedBase64Token3386 evaluates an embedded Base64 token while
// preserving RHS next-byte context for trailing '=' assignment/equality
// separators (e.g. "--cache-dir=$HOME/.cache", "--package-scope=@org/pkg",
// "output-path=./dist", "current_status==\"active\"", or bare "--cache-dir=").
// Non-benign tokens (including genuine secrets or opaque binary before
// ".json"/".txt"/".bin") still run through tryCandidate unchanged.
func tryEmbeddedBase64Token3386(tok string, nextByte byte, tryCandidate func(string) bool) bool {
	if !isBenignTrailingEqToken3386(tok, nextByte) {
		return tryCandidate(tok)
	}
	if !isSyntacticallyDecodableBase643378(tok) {
		return false
	}
	if dec, ok := decodeBoundedBase64(tok); ok && (isValidAuditableTextBytes(dec) || hasSevereControlOrNullBinary3386(dec)) {
		return tryCandidate(tok)
	}
	return false
}

// probeGluedEmbeddedBase643386 splits and probes body-embedded Base64 tokens
// glued with interior/triple '=' (e.g. x=MTIz..., MTIz...===) or short
// (<=8-char) '-'/'_' affixes (e.g. a-MTIz..., id_MTIz...=) while skipping
// benign UUIDs, hex digests, CLI flags, code identifiers, and slugs.
func probeGluedEmbeddedBase643386(tok string, nextByte byte, tryCandidate func(string) bool, trusted opaqueTokenChecker) {
	if len(tok) < 14 || !strings.ContainsAny(tok, "=-_") {
		return
	}
	if isUUIDShape(tok) || isGitSHAShape(tok) || isPureHexString(tok) || isPureHexOrHyphenHex(tok) ||
		isBenignModelPathSegment(tok) || isDatedProtocolTag(tok) || isBenignCLIFlagToken3366(tok) ||
		isSafeSnakeCaseCodeIdentifier3305(tok) || isUpperSnakeCaseIdentifier(tok) ||
		(isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok)) ||
		isBenignTrailingEqToken3386(tok, nextByte) {
		return
	}

	probeTrimExcessEq := func(s string) {
		if !strings.HasSuffix(s, "===") {
			return
		}
		core := strings.TrimRight(s, "=")
		if len(core) < 12 {
			return
		}
		if isBenignAssignmentLHS3386(core) {
			if isSyntacticallyDecodableBase643378(core) {
				if dec, ok := decodeBoundedBase64(core); ok && (hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec)) {
					tryCandidate(core)
				}
			}
			return
		}
		if isSyntacticallyDecodableBase643378(core) {
			tryCandidate(core)
		}
		if (len(core)+1)%4 == 0 && len(core)+1 <= len(s) && isSyntacticallyDecodableBase643378(s[:len(core)+1]) {
			tryCandidate(s[:len(core)+1])
		}
		if (len(core)+2)%4 == 0 && len(core)+2 <= len(s) && isSyntacticallyDecodableBase643378(s[:len(core)+2]) {
			tryCandidate(s[:len(core)+2])
		}
	}

	if strings.IndexByte(tok, '=') >= 0 {
		probeTrimExcessEq(tok)
		prevEnd := 0
		eqRuns := 0
		for i := 0; i < len(tok); {
			if tok[i] != '=' {
				i++
				continue
			}
			eqEnd := i
			for eqEnd < len(tok) && tok[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd < len(tok) {
				eqRuns++
				if eqRuns > maxInteriorEqGluedTokens3386 {
					if trusted != nil {
						trusted(strictOversizedBase64RecordKind, "oversized_base64")
					}
					break
				}
				core := tok[prevEnd:i]
				if eqEnd-i <= 2 && eqEnd-prevEnd >= 12 {
					probeInteriorEqLeft3386(core, tok[prevEnd:eqEnd], tryCandidate)
				} else if eqEnd-i >= 3 && len(core) >= 12 {
					probeInteriorEqLeft3386(core, "", tryCandidate)
				}
				if tail := tok[eqEnd:]; len(tail) >= 12 && !isBenignCLIFlagToken3366(tail) && !isLowercaseBenignPathSlug(tail) {
					if isSyntacticallyDecodableBase643378(tail) {
						tryEmbeddedBase64Token3386(tail, nextByte, tryCandidate)
					} else {
						probeTrimExcessEq(tail)
					}
				}
				prevEnd = eqEnd
			} else if prevEnd > 0 && eqEnd-prevEnd >= 12 {
				if seg := tok[prevEnd:eqEnd]; isSyntacticallyDecodableBase643378(seg) {
					tryEmbeddedBase64Token3386(seg, nextByte, tryCandidate)
				} else {
					probeTrimExcessEq(seg)
				}
			}
			i = eqEnd
		}
	}

	if isKnownProviderIDPrefixToken(tok) {
		return
	}
	// Short (<=8-char) '-' or '_' prefix before >=12-char decodable Base64.
	maxPrefixSep := min(8, len(tok)-13)
	for sep := 1; sep <= maxPrefixSep; sep++ {
		if tok[sep] != '-' && tok[sep] != '_' {
			continue
		}
		suffix := tok[sep+1:]
		if len(suffix) >= 12 && suffix[0] != '-' && suffix[0] != '_' {
			if isSyntacticallyDecodableBase643378(suffix) {
				tryEmbeddedBase64Token3386(suffix, nextByte, tryCandidate)
			} else if strings.HasSuffix(suffix, "===") {
				probeTrimExcessEq(suffix)
			}
		}
	}
	// Short (<=8-char) '-' or '_' suffix after >=12-char decodable Base64.
	minSuffixSep := max(12, len(tok)-9)
	for sep := len(tok) - 2; sep >= minSuffixSep; sep-- {
		if tok[sep] != '-' && tok[sep] != '_' {
			continue
		}
		prefix := tok[:sep]
		if len(prefix) >= 12 && prefix[len(prefix)-1] != '-' && prefix[len(prefix)-1] != '_' {
			if isSyntacticallyDecodableBase643378(prefix) {
				tryCandidate(prefix)
			}
		}
	}
}

// isNarrowBase64Stack3386 extends width 1..8 stacks to uniform width 5..32
// stacks (>=8 lines/tokens, >=60 total chars) so wide TitleCase binary stacks
// (such as 10x "Aovzabcde\n" or 10x "Aovzabcde ") are evaluated structurally.
func isNarrowBase64Stack3386(lines []string, totalLen int) bool {
	if len(lines) < 8 || totalLen < 12 {
		return false
	}
	maxLen := 0
	firstLen := len(lines[0])
	uniform := firstLen > 0
	allSingleCaseWordDigit := true
	for idx, ln := range lines {
		l := len(ln)
		if l == 0 || l > maxWideTitleCaseStackWidth3386 {
			return false
		}
		if l > maxLen {
			maxLen = l
		}
		if idx < len(lines)-1 && l != firstLen {
			uniform = false
		}
		if idx == len(lines)-1 && l > firstLen {
			uniform = false
		}
		if allSingleCaseWordDigit && !isSingleCaseWordDigitToken3378(ln) {
			allSingleCaseWordDigit = false
		}
	}
	if maxLen <= 3 {
		return true
	}
	if maxLen == 4 {
		return totalLen >= 32
	}
	if allSingleCaseWordDigit {
		return false
	}
	return uniform && totalLen >= 60
}

// shouldTrustNarrowMultilineBinary3386 extends width 1..8 narrow binary
// detection to uniform width 5..32 TitleCase stacks (e.g. 10x "Aovzabcde")
// while preserving benign lists of long English TitleCase words.
func shouldTrustNarrowMultilineBinary3386(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	maxLen := 0
	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > maxWideTitleCaseStackWidth3386 {
			return false
		}
		if len(ln) > maxLen {
			maxLen = len(ln)
		}
	}
	if maxLen <= 8 {
		return shouldTrustNarrowMultilineBinary3378(lines, decoded)
	}
	if len(decoded) < 48 || utf8.Valid(decoded) {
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
	nulCount := 0
	nonPrintable := 0
	for _, c := range decoded {
		if c == 0 {
			nulCount++
			nonPrintable++
			continue
		}
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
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
	if badPrefix4Lines*5 >= len(lines)*4 && invalidUTF8*3 >= len(decoded) && nonPrintable*2 >= len(decoded) {
		return true
	}
	return strictVowelLines*2 < len(lines) && invalidUTF8*2 >= len(decoded) && nonPrintable*3 >= len(decoded)*2
}

// shouldTrustShortNonUniformSpaceSplitBinary3386 catches <40 B non-uniform
// dense invalid-UTF-8 binary runs (such as 6x "gYKDg YKD " = 36 B) when zero
// tokens are ordinary prose words and decoded bytes are >=75% invalid UTF-8
// and >=80% non-printable.
func shouldTrustShortNonUniformSpaceSplitBinary3386(run []string, decoded []byte) bool {
	if len(run) < 4 || len(decoded) < minShortRawURLBinaryAutoBlockBytes || utf8.Valid(decoded) {
		return false
	}
	for _, tok := range run {
		if isOrdinaryProseWord(tok) || isBenignCLIFlagToken3366(tok) {
			return false
		}
	}
	nonPrintable := 0
	for _, c := range decoded {
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
	}
	invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
	return invalidUTF8*4 >= len(decoded)*3 && nonPrintable*5 >= len(decoded)*4
}

// isBenignSpaceSplitTrailingEqRun3386 reports whether a space- or delimiter-
// split run ending with a single '=' consists strictly of benign words/idents
// followed by a benign assignment key (e.g. "python --config-file=./...",
// "node --cache-dir=$HOME/.cache", "server_host=:8080 max_retries=") without
// binary file magic or severe NUL/control density.
func isBenignSpaceSplitTrailingEqRun3386(run []string, decoded []byte) bool {
	if len(run) < 2 || hasSevereControlOrNullBinary3386(decoded) {
		return false
	}
	last := run[len(run)-1]
	if len(last) < 3 || !strings.HasSuffix(last, "=") || strings.HasSuffix(last, "==") {
		return false
	}
	if !isBenignTrailingEqLHS3386(last[:len(last)-1], false) {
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
