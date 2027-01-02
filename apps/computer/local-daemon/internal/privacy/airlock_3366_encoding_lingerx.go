package privacy

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

const (
	maxSpaceSplitB64Runs3366 = 64
)

// isMultilineRuleSeparator3366 matches Markdown horizontal rules / YAML
// document dividers (---, ----) so they cleanly flush surrounding multiline
// runs rather than gluing into Base64URL payloads and corrupting alignment.
func isMultilineRuleSeparator3366(s string) bool {
	if len(s) < 3 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] != '-' {
			return false
		}
	}
	return true
}

// isNarrowBase64Stack3366 extends isNarrowBase64Stack3338 to width-4 vertical
// stacks (>=8 lines, >=32 chars total) so all-TitleCase 4-char Base64 stacks
// (such as 20x "Aovz\n") are decoded and evaluated structurally.
func isNarrowBase64Stack3366(lines []string, totalLen int) bool {
	return isNarrowBase64Stack3386(lines, totalLen)
}

// shouldTrustNarrowMultilineBinary3366 extends width 1..3 narrow stack binary
// detection to width-4 stacks (catching e.g. 20x "Aovz\n" -> 60 B invalid
// UTF-8 binary) while preserving vertical lists of 4-letter English TitleCase
// words, 4-digit years, and 4-letter acronyms.
func shouldTrustNarrowMultilineBinary3366(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	maxLen := 0
	var hasUpper, hasLower, hasDigitOrSym bool
	allUpperOnly := true
	allLowerOnly := true
	allDigitsOnly := true
	allSingleCaseWordDigit := true
	len3Lines := 0
	len3StrictVowelLines := 0
	strictVowelLines := 0

	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > 4 {
			return false
		}
		if len(ln) > maxLen {
			maxLen = len(ln)
		}
		if allSingleCaseWordDigit && !isSingleCaseWordDigitToken3378(ln) {
			allSingleCaseWordDigit = false
		}
		hasStrictVowel := false
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			switch {
			case c >= 'A' && c <= 'Z':
				hasUpper = true
				allLowerOnly = false
				allDigitsOnly = false
			case c >= 'a' && c <= 'z':
				hasLower = true
				allUpperOnly = false
				allDigitsOnly = false
			case c >= '0' && c <= '9':
				hasDigitOrSym = true
				allUpperOnly = false
				allLowerOnly = false
			default:
				hasDigitOrSym = true
				allUpperOnly = false
				allLowerOnly = false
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
		if len(ln) == 3 {
			len3Lines++
			if hasStrictVowel {
				len3StrictVowelLines++
			}
		}
	}
	if allDigitsOnly || allUpperOnly {
		return false
	}
	if maxLen <= 2 {
		if hasUpper && hasLower {
			return true
		}
		if hasDigitOrSym {
			return !isBenignShortLowerWordDigitStack3502(lines, decoded)
		}
		if allLowerOnly && isLowCardBenignLower23Stack3464(lines, decoded) {
			return false
		}
		return !allLowerOnly || len(decoded) >= midShortRawURLBinaryAutoBlockBytes
	}
	if maxLen == 3 {
		if hasDigitOrSym {
			return !isBenignShortLowerWordDigitStack3502(lines, decoded)
		}
		if allLowerOnly {
			if isLowCardBenignLower23Stack3464(lines, decoded) {
				return false
			}
			return len(decoded) >= midShortRawURLBinaryAutoBlockBytes
		}
		if len(decoded) >= midShortRawURLBinaryAutoBlockBytes {
			return true
		}
		if len3Lines > 0 && len3StrictVowelLines*2 < len3Lines {
			return true
		}
		invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
		return invalidUTF8*3 >= len(decoded)*2
	}

	// Width-4 stacks (including TitleCase [A-Z][a-z]{3}): ordinary 4-letter
	// English word lists decode to ~35..56% invalid UTF-8 and ~50..73%
	// non-printable bytes, whereas crafted width-4 TitleCase binary payloads
	// (e.g. 20x "Aovz\n") reach >=62% invalid UTF-8 and >=85% non-printable.
	if hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return true
	}
	if allSingleCaseWordDigit {
		return false
	}
	if allLowerOnly && len(decoded) < 64 {
		hasShort := false
		for _, ln := range lines {
			if len(ln) <= 3 {
				hasShort = true
				break
			}
		}
		if hasShort {
			return false
		}
	}
	if hasDigitOrSym && !hasStandaloneDigitsOnlyInNarrow3502(lines) {
		return true
	}
	if len(decoded) < 24 || utf8.Valid(decoded) {
		return false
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
	if invalidUTF8*50 >= len(decoded)*31 && nonPrintable*20 >= len(decoded)*17 {
		return true
	}
	if len(decoded) >= midShortRawURLBinaryAutoBlockBytes &&
		invalidUTF8*5 >= len(decoded)*3 && nonPrintable*5 >= len(decoded)*4 {
		return true
	}
	if strictVowelLines*2 < len(lines) && invalidUTF8*2 >= len(decoded) {
		return true
	}
	return hasWidth4BinaryWindow163464(lines)
}

func isBenignCLIFlagToken3366(tok string) bool {
	if len(tok) < 2 || tok[0] != '-' {
		return false
	}
	start := 1
	if tok[1] == '-' {
		start = 2
	}
	if start >= len(tok) || tok[start] < 'a' || tok[start] > 'z' {
		return false
	}
	for i := start + 1; i < len(tok); i++ {
		c := tok[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// isShortTwoWordCamelCase3378 matches short (5..7 char) pure-letter 2-word
// camelCase or PascalCase tokens (e.g. InStock, OnSale, IsOpen, MyApp, getId)
// below isCamelCaseCodeIdentifier's 8-char floor, requiring two vowel-bearing
// alphabetic words of length >=2 with no digits or symbols.
func isShortTwoWordCamelCase3378(tok string) bool {
	n := len(tok)
	if n < 5 || n > 7 {
		return false
	}
	c0 := tok[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return false
	}
	i := 1
	hasVowel1 := isASCIIVowelOrY3290(c0)
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		if isASCIIVowelOrY3290(tok[i]) {
			hasVowel1 = true
		}
		i++
	}
	if i < 2 || !hasVowel1 || n-i < 2 || tok[i] < 'A' || tok[i] > 'Z' {
		return false
	}
	hasVowel2 := isASCIIVowelOrY3290(tok[i])
	for j := i + 1; j < n; j++ {
		c := tok[j]
		if c < 'a' || c > 'z' {
			return false
		}
		if isASCIIVowelOrY3290(c) {
			hasVowel2 = true
		}
	}
	return hasVowel2
}

func isBenignStructuredAlphaWord3378(tok string) bool {
	return isBenignStructuredAlphaWord3386(tok)
}

func isSpaceSplitBenignWordOrIdent3366(tok string) bool {
	return isSpaceSplitBenignWordOrIdentFast3502(tok)
}

func isSingleCaseOrTitleAlpha3366(s string) bool {
	if len(s) == 0 || len(s) > 12 {
		return false
	}
	c0 := s[0]
	if c0 >= 'a' && c0 <= 'z' {
		for i := 1; i < len(s); i++ {
			if s[i] < 'a' || s[i] > 'z' {
				return false
			}
		}
		return true
	}
	if c0 < 'A' || c0 > 'Z' {
		return false
	}
	if len(s) == 1 {
		return true
	}
	if s[1] >= 'A' && s[1] <= 'Z' {
		for i := 2; i < len(s); i++ {
			if s[i] < 'A' || s[i] > 'Z' {
				return false
			}
		}
		return true
	}
	for i := 1; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

func isShortVersionSuffix3366(s string) bool {
	if len(s) == 0 || len(s) > 4 || s[0] < '0' || s[0] > '9' {
		return false
	}
	digits := 0
	for digits < len(s) && s[digits] >= '0' && s[digits] <= '9' {
		digits++
	}
	if digits == len(s) {
		return true
	}
	return digits <= 2 && len(s) == digits+1 && s[digits] >= 'a' && s[digits] <= 'z'
}

// isBenignPlusCodeToken3366 structurally recognizes language, version, grade,
// and increment operator tokens containing '+' (such as C++98, C++23, g++,
// ++idx, GTK+, or v2+) without word lists while rejecting mixed Base64 tokens.
func isBenignPlusCodeToken3366(tok string) bool {
	if len(tok) < 2 || len(tok) > 64 || strings.IndexByte(tok, '+') < 0 || strings.ContainsAny(tok, "/=-") {
		return false
	}
	if before, after, ok := strings.Cut(tok, "++"); ok {
		if strings.IndexByte(before, '+') >= 0 || strings.IndexByte(after, '+') >= 0 {
			return false
		}
		isIncIdent := func(id string) bool {
			return isSingleCaseOrTitleAlpha3366(id) ||
				isCamelCaseCodeIdentifier(id) ||
				isSimpleLowerWordDigitToken3378(id) ||
				isSafeSnakeCaseCodeIdentifier3305(id) ||
				isUpperSnakeCaseIdentifier(id)
		}
		if before == "" {
			return isIncIdent(after)
		}
		if after == "" {
			return isIncIdent(before)
		}
		return len(tok) <= 16 && isSingleCaseOrTitleAlpha3366(before) && isShortVersionSuffix3366(after)
	}
	if isBenignTrailingPlusIdent3595(tok, 0) {
		return true
	}
	if len(tok) > 16 || strings.IndexByte(tok, '_') >= 0 {
		return false
	}
	if tok[len(tok)-1] == '+' {
		prefix := tok[:len(tok)-1]
		if strings.IndexByte(prefix, '+') >= 0 {
			return false
		}
		if isSingleCaseOrTitleAlpha3366(prefix) {
			return true
		}
		if len(prefix) <= 4 && allASCIIBase10(prefix) {
			return true
		}
		return len(prefix) >= 2 && len(prefix) <= 3 && (prefix[0] == 'v' || prefix[0] == 'V') && allASCIIBase10(prefix[1:])
	}
	return false
}

func isBenignPlusCodeRun3366(run []string) bool {
	if len(run) == 0 || strings.HasSuffix(run[len(run)-1], "=") {
		return false
	}
	plusCount := 0
	prevPlusTok := false
	for i, tok := range run {
		if tok == "+" {
			if len(run) < 3 || i == 0 || i == len(run)-1 || run[i-1] == "+" {
				return false
			}
			plusCount++
			prevPlusTok = false
			continue
		}
		if i > 0 && tok == run[i-1] {
			if prevPlusTok {
				plusCount++
			}
			continue
		}
		if isBenignPlusCodeToken3366(tok) || isBenignPlusGluedToken3445(tok) {
			plusCount++
			prevPlusTok = true
			continue
		}
		prevPlusTok = false
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
	}
	return plusCount > 0 && (plusCount*2+1 >= len(run) || len(run) <= 8)
}

func isLikelyHorizontalNarrowBinaryProse3366(run []string) bool {
	if len(run) == 0 {
		return false
	}
	firstLen := len(run[0])
	uniform := firstLen > 0
	upperInitial := 0
	strictVowelTokens := 0
	for idx, tok := range run {
		if idx < len(run)-1 && len(tok) != firstLen {
			uniform = false
		}
		if idx == len(run)-1 && len(tok) > firstLen {
			uniform = false
		}
		if len(tok) > 0 && tok[0] >= 'A' && tok[0] <= 'Z' {
			upperInitial++
		}
		hasVowel := false
		for i := 0; i < len(tok); i++ {
			switch tok[i] {
			case 'a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U':
				hasVowel = true
			}
		}
		if hasVowel {
			strictVowelTokens++
		}
	}
	return uniform || upperInitial >= 2 || strictVowelTokens*2 < len(run)
}

// isDecodableBase64Slices3366 reports whether concatenating parts can form a
// syntactically valid RFC 4648 Base64/Base64URL payload with zero allocations.
func isDecodableBase64Slices3366(parts []string, totalLen int) bool {
	if totalLen < 2 || totalLen%4 == 1 {
		return false
	}
	var hasStdSym, hasURLSym, sawPad bool
	padCount := 0
	for _, part := range parts {
		for i := 0; i < len(part); i++ {
			c := part[i]
			if c == '=' {
				sawPad = true
				padCount++
				if padCount > 2 {
					return false
				}
				continue
			}
			if sawPad {
				return false
			}
			switch c {
			case '+', '/':
				hasStdSym = true
			case '-', '_':
				hasURLSym = true
			}
		}
	}
	if hasStdSym && hasURLSym {
		return false
	}
	if sawPad && totalLen%4 != 0 {
		return false
	}
	return true
}

// decodeBase64SlicesInto3366 concatenates compact Base64/Base64URL slices into
// rawBuf and decodes them into decBuf, growing each scratch buffer only when
// its capacity is exceeded so callers reuse one pair of buffers across runs.
func decodeBase64SlicesInto3366(parts []string, totalLen int, rawBuf, decBuf []byte) ([]byte, []byte, bool) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	if totalLen < 2 || totalLen > maxEncoded || totalLen%4 == 1 {
		return rawBuf, decBuf[:0], false
	}
	if cap(rawBuf) < totalLen {
		newCap := min(max(cap(rawBuf)*2, totalLen, 256), maxEncoded)
		rawBuf = make([]byte, 0, newCap)
	} else {
		rawBuf = rawBuf[:0]
	}
	hasStdSym := false
	hasURLSym := false
	hasPad := false
	for _, part := range parts {
		for i := 0; i < len(part); i++ {
			c := part[i]
			if base64ValTable3305[c] == -1 {
				return rawBuf, decBuf[:0], false
			}
			switch c {
			case '+', '/':
				hasStdSym = true
			case '-', '_':
				hasURLSym = true
			case '=':
				hasPad = true
			}
		}
		if len(rawBuf)+len(part) > maxEncoded {
			return rawBuf, decBuf[:0], false
		}
		rawBuf = append(rawBuf, part...)
	}
	if len(rawBuf) < 2 || len(rawBuf)%4 == 1 || (hasStdSym && hasURLSym) {
		return rawBuf, decBuf[:0], false
	}
	var enc *base64.Encoding
	switch {
	case hasURLSym && hasPad:
		enc = base64.URLEncoding
	case hasURLSym:
		enc = base64.RawURLEncoding
	case hasPad:
		enc = base64.StdEncoding
	default:
		enc = base64.RawStdEncoding
	}
	maxDecLen := enc.DecodedLen(len(rawBuf))
	if cap(decBuf) < maxDecLen {
		maxCap := base64.StdEncoding.DecodedLen(maxEncoded)
		newCap := min(max(cap(decBuf)*2, maxDecLen, 192), maxCap)
		decBuf = make([]byte, maxDecLen, newCap)
	} else {
		decBuf = decBuf[:maxDecLen]
	}
	n, err := enc.Decode(decBuf, rawBuf)
	if err != nil || n == 0 || n > maxMultimodalBase64InspectBytes {
		return rawBuf, decBuf[:0], false
	}
	return rawBuf, decBuf[:n], true
}

func shouldTrustSpaceSplitBinary3366(
	run []string,
	nextByte byte,
	decoded []byte,
	hasPadOrStdSym bool,
	allWordOrIdent bool,
	allOrdinaryProse bool,
) bool {
	if len(decoded) < 8 || len(run) < 2 {
		return false
	}
	if hasBinaryFileMagic(decoded) {
		return true
	}
	if hasExplicitControlHeavyBinary3265(decoded) {
		if !(allWordOrIdent && !hasPadOrStdSym && !isNarrowBase64Stack3386(run, sumTokenLens3432(run)) &&
			isBenignAllWordOrIdentControlExemption3502(run, decoded)) {
			return true
		}
	}
	if isBenignPlusCodeRun3366(run) || isBenignKeywordLedPlusCodeRun3445(run) ||
		isBenignURLDelimRun3432(run) || isISO8601TimestampRun3432(run) ||
		isBenignHTTPHeaderDelimRun3445(run) || isBenignRootSlashDirectiveRun3464(run) ||
		isBenignStandaloneSlashRun3502(run) {
		return false
	}
	if (!allOrdinaryProse || isLikelyHorizontalNarrowBinaryProse3366(run)) &&
		shouldTrustNarrowMultilineBinary3386(run, decoded) {
		return true
	}
	if allWordOrIdent || allOrdinaryProse {
		return false
	}
	if hasPadOrStdSym {
		if isBenignSpaceSplitTrailingEqRun3386(run, nextByte, decoded) ||
			isBenignStandalonePlusProseRun3502(run) {
			return false
		}
		proseCount := 0
		for _, tok := range run {
			if isBenignCLIFlagToken3366(tok) {
				return false
			}
			if isOrdinaryProseWord(tok) {
				proseCount++
			}
		}
		if !strings.HasSuffix(run[len(run)-1], "=") && proseCount*2 >= len(run) {
			return false
		}
		return len(decoded) >= minShortRawURLBinaryAutoBlockBytes || (strings.HasSuffix(run[len(run)-1], "=") && len(decoded) >= 8)
	}
	if len(run) < 4 || len(decoded) < minShortRawURLBinaryAutoBlockBytes || utf8.Valid(decoded) {
		return false
	}
	// Unpadded single-line space-split binary requires uniform chunk widths
	// below midShortRawURLBinaryAutoBlockBytes (40 B), and relaxes equal-width
	// for >=40 B non-word/non-ident payloads with >=66.7% invalid UTF-8 and
	// >=75% non-printable bytes.
	firstLen := len(run[0])
	if firstLen == 0 {
		return false
	}
	uniform := true
	for idx, tok := range run {
		if isBenignCLIFlagToken3366(tok) {
			return false
		}
		if idx < len(run)-1 && len(tok) != firstLen {
			uniform = false
		}
		if idx == len(run)-1 && len(tok) > firstLen {
			uniform = false
		}
	}
	if !uniform && len(decoded) < midShortRawURLBinaryAutoBlockBytes {
		return shouldTrustShortNonUniformSpaceSplitBinary3386(run, decoded)
	}
	nonPrintable := 0
	for _, c := range decoded {
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
	}
	invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
	if invalidUTF8*3 >= len(decoded)*2 && nonPrintable*4 >= len(decoded)*3 {
		return true
	}
	// Uniform random / encrypted / compressed binary split across >=8
	// non-benign Base64-like tokens (>=64 decoded bytes) has ~45% invalid UTF-8
	// and ~61.7% non-printable bytes; block fail-closed while preserving benign
	// structured code/table/CSV runs.
	if len(decoded) >= minBinaryBase64AutoBlockBytes && len(run) >= 8 &&
		invalidUTF8*3 >= len(decoded) && nonPrintable*2 >= len(decoded) {
		nonBenign := 0
		for _, tok := range run {
			if !isSpaceSplitBenignWordOrIdent3366(tok) &&
				!isBenignStructuredAlphaWord3386(tok) &&
				!isSimpleStructuredIdentToken3378(tok) &&
				!isBenignStructuredCSVToken3502(tok) {
				nonBenign++
			}
		}
		if (nonBenign >= 8 && nonBenign*2 >= len(run)) || (len(run) >= 64 && nonBenign >= 16) {
			return true
		}
	}
	return false
}

func isCodeCommentOrOperatorToken3366(tok string) bool {
	if tok == "" {
		return false
	}
	if len(tok) == 2 && tok[1] == '=' && (tok[0] == '+' || tok[0] == '-' || tok[0] == '/') {
		return true
	}
	c0 := tok[0]
	if c0 != '/' && c0 != '+' && c0 != '-' && c0 != '=' && c0 != '_' {
		return false
	}
	if len(tok) == 1 {
		return c0 == '='
	}
	for i := 1; i < len(tok); i++ {
		if tok[i] != c0 {
			return false
		}
	}
	return true
}

// appendSpaceSplitBase64Slots3366 reassembles single-line horizontal-space
// separated Base64 runs inside request bodies (e.g. "QUtJ QTAw MDBU RVNU RkFL
// RTk5 OTk=" or "gYKD gYKD ..."), bounding decoded runs fail-closed while
// staying O(N) with zero allocations on ordinary prose and code.
func appendSpaceSplitBase64Slots3366(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot, masks ...*bytePresenceMask3668) {
	appendSpaceSplitBase64Slots3464(raw, depth, trusted, slots, masks...)
}
