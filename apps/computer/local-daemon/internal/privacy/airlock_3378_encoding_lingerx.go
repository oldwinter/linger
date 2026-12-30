package privacy

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

const (
	maxSlashProbesLeft3378       = 8
	maxSlashProbesRight3378      = 16
	maxNonBenignSlashCount3378   = maxSlashProbesLeft3378 + maxSlashProbesRight3378
	maxMultilinePrefixRounds3378 = 3

	multilinePrefixNone3378  uint16 = 0
	multilinePrefixQuote3378 uint16 = 1
	multilinePrefixList3378  uint16 = 2
	multilinePrefixSlash3378 uint16 = 3
	multilinePrefixHash3378  uint16 = 4
	multilinePrefixPipe3378  uint16 = 5
)

// isSyntacticallyDecodableBase643378 reports in O(len) and zero allocations
// whether s is a syntactically valid compact Base64 or Base64URL string.
func isSyntacticallyDecodableBase643378(s string) bool {
	n := len(s)
	if n < 4 || n%4 == 1 {
		return false
	}
	var hasStdSym, hasURLSym, sawPad bool
	padCount := 0
	for i := 0; i < n; i++ {
		c := s[i]
		if c == '=' {
			sawPad = true
			padCount++
			if padCount > 2 {
				return false
			}
			continue
		}
		if sawPad || base64ValTable3305[c] == -1 {
			return false
		}
		switch c {
		case '+', '/':
			hasStdSym = true
		case '-', '_':
			hasURLSym = true
		}
	}
	if hasStdSym && hasURLSym {
		return false
	}
	if sawPad && n%4 != 0 {
		return false
	}
	return true
}

// probeEmbeddedSlashBase643378 inspects individual '/'-separated segments and
// bounded suffixes of a slash-containing token. Benign deep file paths stay
// O(N) with 200 OK, whereas non-benign slash tokens (containing '=', '+', or
// non-benign path segments) probe both left-to-right and right-to-left (from
// token end and any '=' run end) and fail closed in Strict mode if the slash
// probe bound is exceeded.
func probeEmbeddedSlashBase643378(tok string, wholeDecoded bool, tryCandidate func(string) bool, trusted opaqueTokenChecker) {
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
			tryCandidate(seg)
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

	// Collect candidate end boundaries: always len(tok), plus up to 4 mid-token
	// '=' / '==' run ends for padded Base64 followed by trailing path segments.
	var endBoundsBuf [5]int
	endBounds := append(endBoundsBuf[:0], len(tok))
	if strings.IndexByte(tok, '=') >= 0 {
		for i := 0; i < len(tok) && len(endBounds) < cap(endBounds); {
			if tok[i] != '=' {
				i++
				continue
			}
			e := i
			for e < len(tok) && tok[e] == '=' {
				e++
			}
			if e-i <= 2 && e < len(tok) && e >= 12 {
				endBounds = append(endBounds, e)
			}
			i = e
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
		tryCandidate(cand)
	}

	// 1. Left-to-right from the first maxSlashProbesLeft3378 slashes.
	leftLimit := min(len(slashPos), maxSlashProbesLeft3378)
	for _, j := range slashPos[:leftLimit] {
		start := j + 1
		for _, end := range endBounds {
			probeSpan(start, end)
		}
	}

	// 2. Right-to-left from the last maxSlashProbesRight3378 slashes before
	// each candidate end boundary (token end and any mid-token '=' run end).
	for _, end := range endBounds {
		found := 0
		for j := end - 1; j >= 0 && found < maxSlashProbesRight3378; j-- {
			if tok[j] == '/' {
				probeSpan(j+1, end)
				found++
			}
		}
	}

	// 4. Fail closed in Strict mode if a non-benign slash token exceeded the
	// combined left+right probe coverage so no middle slash can be silently skipped.
	if slashCount > maxNonBenignSlashCount3378 && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}
}

// appendStrippedPrintableBase64Slot3378 emits a deterministic-only
// (structuredOnly: true) stripped-printable projection for decoded non-auditable
// Base64 bytes with >= 11 printable ASCII bytes (zero allocations when < 11).
func appendStrippedPrintableBase64Slot3378(decoded []byte, depth int, slots *[]textSlot) {
	if len(decoded) < 11 || len(decoded) > maxPrintableRunTotalBytes {
		return
	}
	printableCount := 0
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount < 11 || printableCount == len(decoded) {
		return
	}
	var b strings.Builder
	b.Grow(printableCount)
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			b.WriteByte(c)
		}
	}
	stripped := b.String()
	if printableCount*2 < len(decoded) {
		if !authTokenInspectStrippedTextDeterministicMode3378(stripped, depth, true) {
			return
		}
	}
	appendReadOnlyTextSlot(stripped, true, slots)
	if depth >= maxBase64DecodeDepth {
		return
	}
	if strings.IndexByte(stripped, '%') >= 0 {
		appendBoundedPercentDecodedSlots(stripped, true, nil, slots)
	}
	if len(stripped) >= 12 {
		if looksLikeStandaloneBase64(stripped) {
			appendStandaloneBase64InspectionSlotsDepth(stripped, depth+1, nil, slots)
		}
		appendEmbeddedBase64InspectionSlots(stripped, depth+1, nil, slots)
		appendSpaceSplitBase64Slots3366(stripped, depth+1, nil, slots)
	}
}

// stripSingleMultilinePrefix3378 peels one Markdown or code line prefix
// (>, - , * / ** , + , [0-9]+[.)] , // , #, |), unifying all list markers
// (- , * , + , 1. , 2) ) into multilinePrefixList3378.
func stripSingleMultilinePrefix3378(leftTrimmed string, activeKind uint16) (rest string, kind uint16) {
	if leftTrimmed == "" {
		return "", multilinePrefixNone3378
	}
	trimmed := strings.TrimRight(leftTrimmed, " \t")
	c0 := leftTrimmed[0]
	switch {
	case c0 == '>':
		i := 1
		for i < len(trimmed) && (trimmed[i] == '>' || trimmed[i] == ' ' || trimmed[i] == '\t') {
			i++
		}
		return strings.TrimRight(trimmed[i:], " \t"), multilinePrefixQuote3378
	case c0 == '-':
		if len(leftTrimmed) >= 2 && (leftTrimmed[1] == ' ' || leftTrimmed[1] == '\t') {
			return strings.Trim(leftTrimmed[2:], " \t"), multilinePrefixList3378
		}
		if trimmed == "-" && activeKind == multilinePrefixList3378 {
			return "", multilinePrefixList3378
		}
		return trimmed, multilinePrefixNone3378
	case c0 == '+':
		if len(leftTrimmed) >= 2 && (leftTrimmed[1] == ' ' || leftTrimmed[1] == '\t') {
			return strings.Trim(leftTrimmed[2:], " \t"), multilinePrefixList3378
		}
		if trimmed == "+" && activeKind == multilinePrefixList3378 {
			return "", multilinePrefixList3378
		}
		return trimmed, multilinePrefixNone3378
	case c0 == '*':
		i := 1
		for i < len(leftTrimmed) && leftTrimmed[i] == '*' {
			i++
		}
		if i < len(leftTrimmed) && (leftTrimmed[i] == ' ' || leftTrimmed[i] == '\t') {
			return strings.Trim(leftTrimmed[i:], " \t"), multilinePrefixList3378
		}
		if i == len(trimmed) && i <= 3 {
			return "", multilinePrefixList3378
		}
		return trimmed, multilinePrefixNone3378
	case c0 >= '0' && c0 <= '9':
		i := 1
		for i < len(leftTrimmed) && i < 6 && leftTrimmed[i] >= '0' && leftTrimmed[i] <= '9' {
			i++
		}
		if i < len(leftTrimmed) && (leftTrimmed[i] == '.' || leftTrimmed[i] == ')') {
			if i+1 < len(leftTrimmed) && (leftTrimmed[i+1] == ' ' || leftTrimmed[i+1] == '\t') {
				return strings.Trim(leftTrimmed[i+2:], " \t"), multilinePrefixList3378
			}
			if i+1 == len(trimmed) && activeKind == multilinePrefixList3378 {
				return "", multilinePrefixList3378
			}
		}
		return trimmed, multilinePrefixNone3378
	case c0 == '/':
		if len(leftTrimmed) >= 2 && leftTrimmed[1] == '/' {
			i := 2
			for i < len(leftTrimmed) && leftTrimmed[i] == '/' {
				i++
			}
			if i < len(leftTrimmed) && (leftTrimmed[i] == ' ' || leftTrimmed[i] == '\t') {
				return strings.Trim(leftTrimmed[i:], " \t"), multilinePrefixSlash3378
			}
			if i == len(trimmed) && activeKind == multilinePrefixSlash3378 {
				return "", multilinePrefixSlash3378
			}
		}
		return trimmed, multilinePrefixNone3378
	case c0 == '#':
		i := 1
		for i < len(trimmed) && trimmed[i] == '#' {
			i++
		}
		for i < len(trimmed) && (trimmed[i] == ' ' || trimmed[i] == '\t') {
			i++
		}
		return strings.TrimRight(trimmed[i:], " \t"), multilinePrefixHash3378
	case c0 == '|':
		inner := strings.TrimLeft(trimmed[1:], " \t")
		if strings.HasSuffix(inner, "|") {
			candidate := strings.TrimRight(inner[:len(inner)-1], " \t")
			if strings.IndexByte(candidate, '|') < 0 {
				inner = candidate
			}
		} else {
			inner = strings.TrimRight(inner, " \t")
		}
		return inner, multilinePrefixPipe3378
	default:
		return trimmed, multilinePrefixNone3378
	}
}

// stripMultilinePrefix3378 strips up to 3 layered Markdown/code prefixes (such
// as "> - ", "> 1. ", "** ", "+ ", and mixed "- " / "* " / "1. ") and encodes
// the stripped prefix sequence in a uint16 signature so mixed list bullets and
// compound prefixes reassemble cleanly without breaking diff lines or width-1
// Base64 payloads.
func stripMultilinePrefix3378(rawLine string, activeSig uint16) (rest string, sig uint16) {
	cur := strings.TrimLeft(strings.TrimRight(rawLine, "\r"), " \t")
	if cur == "" {
		return "", multilinePrefixNone3378
	}
	var outSig uint16
	for round := 0; round < maxMultilinePrefixRounds3378 && cur != ""; round++ {
		expectedKind := (activeSig >> (round * 4)) & 0x0f
		next, kind := stripSingleMultilinePrefix3378(cur, expectedKind)
		if kind == multilinePrefixNone3378 {
			break
		}
		outSig |= kind << (round * 4)
		cur = strings.TrimLeft(next, " \t")
	}
	return strings.TrimRight(cur, " \t"), outSig
}

// isNarrowBase64Stack3378 extends isNarrowBase64Stack3366 (width 1..4) to
// uniform width 5..8 stacks (>=8 lines/tokens, >=60 total chars) so crafted
// width 5..8 TitleCase binary stacks (e.g. 20x "Aovza", 15x "Aovzab", 10x
// "Aovzabcd") are evaluated structurally while non-uniform prose lists stay
// fast-path skipped.
func isNarrowBase64Stack3378(lines []string, totalLen int) bool {
	if len(lines) < 8 || totalLen < 12 {
		return false
	}
	maxLen := 0
	firstLen := len(lines[0])
	uniform := firstLen > 0
	for idx, ln := range lines {
		l := len(ln)
		if l == 0 || l > 8 {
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
	}
	if maxLen <= 3 {
		return true
	}
	if maxLen == 4 {
		return totalLen >= 32
	}
	return uniform && totalLen >= 60
}

// shouldTrustNarrowMultilineBinary3378 extends width 1..4 narrow binary
// detection to uniform width 5..8 TitleCase stacks (catching 20x "Aovza",
// 15x "Aovzab", 12x "Aovzabc", 10x "Aovzabcd", and non-repeating crafted
// width 5..8 TitleCase binary) while keeping ordinary English TitleCase name
// and word lists free of false positives.
func shouldTrustNarrowMultilineBinary3378(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	maxLen := 0
	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > 8 {
			return false
		}
		if len(ln) > maxLen {
			maxLen = len(ln)
		}
	}
	if maxLen <= 4 {
		return shouldTrustNarrowMultilineBinary3366(lines, decoded)
	}
	if len(decoded) < 48 {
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
	if utf8.Valid(decoded) {
		return false
	}
	nulCount := 0
	ctrlCount := 0
	nonPrintable := 0
	for _, c := range decoded {
		if c == 0 {
			nulCount++
			ctrlCount++
			nonPrintable++
			continue
		}
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
		if c < 0x20 || c == 0x7f {
			ctrlCount++
		}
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
	if invalidUTF8*20 >= len(decoded)*9 && nonPrintable*3 >= len(decoded)*2 {
		if badPrefix4Lines*5 >= len(lines)*4 {
			return true
		}
		if strictVowelLines*2 < len(lines) {
			return true
		}
		if ctrlCount*4 >= len(decoded) && nonPrintable*4 >= len(decoded)*3 && invalidUTF8*2 >= len(decoded) {
			return true
		}
	}
	return false
}

// isSimpleLowerWordDigitToken3378 matches lowercase table/CSV/version labels
// (e.g. v1, v2, p0, col1, row02, val02, ok02) without word lists.
func isSimpleLowerWordDigitToken3378(tok string) bool {
	n := len(tok)
	if n < 2 || n > 20 || tok[0] < 'a' || tok[0] > 'z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		i++
	}
	digits := n - i
	return i >= 1 && i <= 16 && digits >= 1 && digits <= 4 && (i > 1 || digits <= 3) && allASCIIBase10(tok[i:])
}

// isSingleCaseWordDigitToken3378 recognizes single-case alphanumeric IDs and
// acronym/ticket tags (e.g. v1, row02, SKU001, SKU-001, SKU_001, WHI-1234,
// PR123, REQ042) while rejecting mixed-case Base64 chunks (Abc123, QUtJ, aB3d).
func isSingleCaseWordDigitToken3378(tok string) bool {
	if isSimpleLowerWordDigitToken3378(tok) || isBenignAcronymVersionTag3338(tok) {
		return true
	}
	n := len(tok)
	if n < 3 || n > 14 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'A' && tok[i] <= 'Z' {
		i++
	}
	if i < 1 || i > 8 || i >= n-1 || (tok[i] != '-' && tok[i] != '_') {
		return false
	}
	digits := n - (i + 1)
	return digits >= 1 && digits <= 5 && allASCIIBase10(tok[i+1:])
}

// isSimpleStructuredIdentToken3378 extends isSingleCaseWordDigitToken3378 with
// TitleCase+digit identifiers (e.g. Task001, Task-001, Issue001, Issue_001)
// and short numeric unit/ordinal tags (e.g. 500ms, 64GB, 1st) without word lists.
func isSimpleStructuredIdentToken3378(tok string) bool {
	if isSingleCaseWordDigitToken3378(tok) {
		return true
	}
	n := len(tok)
	if n >= 2 && n <= 8 && tok[0] >= '0' && tok[0] <= '9' {
		i := 0
		for i < n && tok[i] >= '0' && tok[i] <= '9' {
			i++
		}
		if i >= 1 && i <= 5 && n-i >= 1 && n-i <= 4 {
			unit := tok[i:]
			return isOrdinaryProseWord(unit) || isAllUpperASCIIWord(unit) || (len(unit) == 1 && unit[0] >= 'A' && unit[0] <= 'Z')
		}
		return false
	}
	if n < 3 || n > 21 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 1
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		i++
	}
	if i < 2 || i > 16 || i == n {
		return false
	}
	if tok[i] == '-' || tok[i] == '_' {
		i++
	}
	digits := n - i
	return digits >= 1 && digits <= 4 && allASCIIBase10(tok[i:])
}

// matchSingleLineDelim3378 matches one delimiter occurrence at pos for
// appendDelimitedOrQuotedBase64Slots3378. When symWS is true (used for single
// quote), it requires symmetric spacing around delim (adjacent or spaced on
// both sides) so quoted spans and plural possessives never cross-join.
func matchSingleLineDelim3378(raw string, pos int, delim byte, allowWS, symWS bool) (int, bool) {
	n := len(raw)
	if pos >= n {
		return pos, false
	}
	if symWS {
		if raw[pos] == delim {
			if pos+1 < n && isEmbeddedBase64Byte(raw[pos+1]) {
				return pos + 1, true
			}
			return pos, false
		}
		if raw[pos] != ' ' && raw[pos] != '\t' {
			return pos, false
		}
		look := pos
		for look < n && (raw[look] == ' ' || raw[look] == '\t') {
			look++
		}
		if look < n && raw[look] == delim && look+1 < n && (raw[look+1] == ' ' || raw[look+1] == '\t') {
			next := look + 1
			for next < n && (raw[next] == ' ' || raw[next] == '\t') {
				next++
			}
			return next, true
		}
		return look, false
	}
	look := pos
	if allowWS {
		for look < n && (raw[look] == ' ' || raw[look] == '\t') {
			look++
		}
	}
	if look >= n || raw[look] != delim {
		return look, false
	}
	next := look + 1
	if allowWS {
		for next < n && (raw[next] == ' ' || raw[next] == '\t') {
			next++
		}
	}
	return next, true
}

// appendDelimitedOrQuotedBase64Slots3378 reassembles single-line Base64
// sequences separated by comma, semicolon, pipe, dot, or single quote OR
// wrapped in matching backticks, double quotes, or single quotes, keeping
// ordinary CSV, code, URLs, Markdown tables, inline code, and English
// contractions/possessives zero-FP and incurring zero allocations when none of
// those delimiters appear.
func appendDelimitedOrQuotedBase64Slots3378(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(raw) < 13 || !strings.ContainsAny(raw, ",;|.`\"'") {
		return
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var rawScratch []byte
	var decodeScratch []byte
	runsChecked := 0
	totalDecoded := 0
	budgetExhausted := false
	runCharged := false

	inspectRun := func(sub []string, subLen int) {
		if len(sub) < 2 || subLen < 12 || budgetExhausted {
			return
		}
		allOrdinaryProse := true
		allWordOrIdent := true
		allSingleCaseOrBenign := true
		allBenignOrSimpleIdent := true
		wordOrIdentCount := 0
		hasPadOrStdSym := false
		for _, tok := range sub {
			if !isOrdinaryProseWord(tok) {
				allOrdinaryProse = false
			}
			wordOrIdent := isSpaceSplitBenignWordOrIdent3366(tok)
			if wordOrIdent {
				wordOrIdentCount++
			} else if isBenignStructuredAlphaWord3378(tok) {
				allWordOrIdent = false
				wordOrIdentCount++
			} else {
				allWordOrIdent = false
				if !isSingleCaseWordDigitToken3378(tok) {
					allSingleCaseOrBenign = false
				}
				if !isSimpleStructuredIdentToken3378(tok) {
					allBenignOrSimpleIdent = false
				}
			}
			if strings.ContainsAny(tok, "+/=") {
				hasPadOrStdSym = true
			}
		}
		narrow := isNarrowBase64Stack3378(sub, subLen)
		if allOrdinaryProse && !narrow {
			return
		}
		if allWordOrIdent && !hasPadOrStdSym && !narrow {
			return
		}
		if subLen > maxEncoded {
			budgetExhausted = true
			if trusted != nil && !allWordOrIdent {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			return
		}
		if !isDecodableBase64Slices3366(sub, subLen) {
			return
		}
		benignStructuredRun := !hasPadOrStdSym && !narrow &&
			(allSingleCaseOrBenign || (allBenignOrSimpleIdent && wordOrIdentCount > 0))
		precheckBenign := allOrdinaryProse || benignStructuredRun || isBenignPlusCodeRun3366(sub)
		if !precheckBenign && !runCharged {
			if runsChecked >= maxSpaceSplitB64Runs3366 {
				budgetExhausted = true
				if trusted != nil {
					trusted(strictOversizedBase64RecordKind, "oversized_base64")
				}
				return
			}
			runsChecked++
			runCharged = true
		}
		var decoded []byte
		var ok bool
		rawScratch, decoded, ok = decodeBase64SlicesInto3366(sub, subLen, rawScratch, decodeScratch)
		decodeScratch = decoded
		if !ok {
			return
		}
		isAuditable := isValidAuditableTextBytes(decoded)
		isUTF16 := false
		if !isAuditable {
			_, isUTF16 = decodeUTF16TextIfLikely(decoded)
		}
		isUTF32 := false
		if !isAuditable && !isUTF16 {
			_, isUTF32 = decodeUTF32TextIfLikely(decoded)
		}
		trustBin := !isAuditable && !isUTF16 && !isUTF32 &&
			shouldTrustSpaceSplitBinary3366(sub, decoded, hasPadOrStdSym, allWordOrIdent, allOrdinaryProse)
		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin && !hasPrintableTextRun3366(decoded) {
				return
			}
			if !runCharged {
				if runsChecked >= maxSpaceSplitB64Runs3366 {
					budgetExhausted = true
					if trusted != nil {
						trusted(strictOversizedBase64RecordKind, "oversized_base64")
					}
					return
				}
				runsChecked++
				runCharged = true
			}
		}
		totalDecoded += len(decoded)
		if totalDecoded > maxMultimodalBase64InspectBytes {
			budgetExhausted = true
			if trusted != nil {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			return
		}
		runTrusted := opaqueTokenChecker(nil)
		if trustBin && trusted != nil {
			trusted(strictBinaryBase64RecordKind, "opaque_binary_base64")
		} else if isAuditable || isUTF16 || isUTF32 {
			runTrusted = trusted
		}
		inspectDecodedBase64Bytes(string(rawScratch), decoded, depth, runTrusted, slots)
	}

	flushWithTrim := func(full []string, fullLen int) {
		if len(full) < 2 || fullLen < 12 || budgetExhausted {
			return
		}
		runCharged = false
		trimStart := 0
		for trimStart < len(full) && isSpaceSplitBenignWordOrIdent3366(full[trimStart]) && !strings.ContainsAny(full[trimStart], "+/=") {
			trimStart++
		}
		trimStartExt := trimStart
		for trimStartExt < len(full) &&
			(isSpaceSplitBenignWordOrIdent3366(full[trimStartExt]) ||
				isBenignStructuredAlphaWord3378(full[trimStartExt]) ||
				isSimpleStructuredIdentToken3378(full[trimStartExt])) &&
			!strings.ContainsAny(full[trimStartExt], "+/=") {
			trimStartExt++
		}
		if trimStartExt == len(full) {
			inspectRun(full, fullLen)
			return
		}
		trimStartAfterWord := trimStartExt
		for trimStartAfterWord > trimStart &&
			!isSpaceSplitBenignWordOrIdent3366(full[trimStartAfterWord-1]) &&
			!isBenignStructuredAlphaWord3378(full[trimStartAfterWord-1]) {
			trimStartAfterWord--
		}
		trimEnd := len(full)
		if trimEnd > trimStart && !strings.HasSuffix(full[trimEnd-1], "=") {
			for trimEnd > trimStart && isOrdinaryProseWord(full[trimEnd-1]) {
				trimEnd--
			}
		}
		if trimStart > 0 || trimStartExt > 0 || trimEnd < len(full) {
			var tried [8]uint64
			triedCount := 0
			trySub := func(s, e int) {
				if e-s < 2 || budgetExhausted {
					return
				}
				key := (uint64(s) << 32) | uint64(e)
				for idx := 0; idx < triedCount; idx++ {
					if tried[idx] == key {
						return
					}
				}
				if triedCount < len(tried) {
					tried[triedCount] = key
					triedCount++
				}
				subLen := 0
				for _, tok := range full[s:e] {
					subLen += len(tok)
				}
				inspectRun(full[s:e], subLen)
			}
			trySub(trimStart, trimEnd)
			if trimStartAfterWord > trimStart {
				trySub(trimStartAfterWord, trimEnd)
			}
			if trimStartExt > trimStartAfterWord {
				trySub(trimStartExt, trimEnd)
			}
			if trimEnd < len(full) {
				if trimStart > 0 {
					trySub(trimStart, len(full))
				}
				if trimStartAfterWord > trimStart {
					trySub(trimStartAfterWord, len(full))
				}
				if trimStartExt > trimStartAfterWord {
					trySub(trimStartExt, len(full))
				}
			}
			if trimStartExt > 0 && trimEnd-trimStartExt >= 1 && len(full[trimStartExt-1]) <= 3 && !(trimStartExt == 1 && trimEnd == len(full)) {
				trySub(trimStartExt-1, trimEnd)
			}
			inspectRun(full, fullLen)
			return
		}
		inspectRun(full, fullLen)
	}

	// 1. Backtick (`...`), double-quote ("..."), and single-quote ('...')
	// wrapped Base64 chunks.
	if strings.ContainsAny(raw, "`\"'") {
		for _, quote := range []byte{'`', '"', '\''} {
			if strings.IndexByte(raw, quote) < 0 || budgetExhausted {
				continue
			}
			var runBacking [16]string
			run := runBacking[:0]
			runBytes := 0
			n := len(raw)
			for i := 0; i < n; {
				c := raw[i]
				if c == ' ' || c == '\t' || c == ',' || c == ';' || c == '|' {
					i++
					continue
				}
				if c == quote {
					start := i + 1
					end := start
					for end < n && raw[end] != quote && raw[end] != '\n' && raw[end] != '\r' {
						end++
					}
					if end < n && raw[end] == quote {
						tok := raw[start:end]
						if isCompactBase64Token(tok) && !isMultilineRuleSeparator3366(tok) && !isCodeCommentOrOperatorToken3366(tok) &&
							!(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
							i = end + 1
							run = append(run, tok)
							runBytes += len(tok)
							if strings.HasSuffix(tok, "=") {
								flushWithTrim(run, runBytes)
								run = run[:0]
								runBytes = 0
							}
							continue
						}
					}
					// Keep raw[end] unconsumed on non-Base64 spans or EOL so an
					// earlier unpaired apostrophe/quote cannot shift parity.
					i = end
				} else {
					i++
				}
				if len(run) > 0 {
					flushWithTrim(run, runBytes)
					run = run[:0]
					runBytes = 0
				}
			}
			if len(run) > 0 {
				flushWithTrim(run, runBytes)
			}
		}
	}

	// 2. Single-delimiter ',', ';', '|', '.', '\'' separated Base64 sequences.
	// For '\'', require symmetric spacing (either adjacent tok1'tok2 or spaced
	// tok1 ' tok2) so quoted spans and plural possessives never cross-join.
	for _, delim := range []byte{',', ';', '|', '.', '\''} {
		if strings.IndexByte(raw, delim) < 0 || budgetExhausted {
			continue
		}
		allowWS := delim != '.' && delim != '\''
		symWS := delim == '\''
		var runBacking [16]string
		run := runBacking[:0]
		runBytes := 0
		needDelim := false
		n := len(raw)
		for i := 0; i < n; {
			c := raw[i]
			if c == '\n' || c == '\r' {
				if len(run) > 0 {
					flushWithTrim(run, runBytes)
					run = run[:0]
					runBytes = 0
				}
				needDelim = false
				i++
				continue
			}
			if needDelim {
				next, ok := matchSingleLineDelim3378(raw, i, delim, allowWS, symWS)
				i = next
				needDelim = false
				if ok {
					continue
				}
				flushWithTrim(run, runBytes)
				run = run[:0]
				runBytes = 0
				continue
			}
			if allowWS && (c == ' ' || c == '\t') {
				i++
				continue
			}
			if !isEmbeddedBase64Byte(c) {
				if len(run) > 0 {
					flushWithTrim(run, runBytes)
					run = run[:0]
					runBytes = 0
				}
				i++
				continue
			}
			start := i
			for i < n && isEmbeddedBase64Byte(raw[i]) {
				i++
			}
			tok := raw[start:i]
			if !isCompactBase64Token(tok) || isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok) ||
				(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
				if len(run) > 0 {
					flushWithTrim(run, runBytes)
					run = run[:0]
					runBytes = 0
				}
				needDelim = false
				continue
			}
			// Only start collecting when this token is followed by delim (or
			// already continuing an active delimited run).
			if len(run) == 0 {
				if next, ok := matchSingleLineDelim3378(raw, i, delim, allowWS, symWS); !ok {
					i = next
					continue
				}
			}
			run = append(run, tok)
			runBytes += len(tok)
			if strings.HasSuffix(tok, "=") {
				flushWithTrim(run, runBytes)
				run = run[:0]
				runBytes = 0
				needDelim = false
				continue
			}
			needDelim = true
		}
		if len(run) > 0 {
			flushWithTrim(run, runBytes)
		}
	}
}
