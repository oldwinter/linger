package privacy

import (
	"strings"
	"unicode/utf8"
)

const (
	wrapGuillemet3595 uint8 = 20 + iota
	wrapSingleGuillemet3595
	wrapLenticular3595
	wrapCorner3595
	wrapWhiteCorner3595
	wrapDoubleAngle3595
	wrapSingleAngle3595
)

const (
	delimUnicodePunct3595 uint8 = 60
	delimHTMLSep3595      uint8 = 61
)

// hasNonASCIIWrapOrPunctByte3595 uses uninstrumented SIMD strings.IndexByte to
// detect lead bytes of supported non-ASCII wrappers («»【】「」『』《》〈〉‹›“”‘’)
// and punctuation separators (·•→←↔⇒、。—–・｜；：¦§¶×÷) with zero overhead on
// pure ASCII inputs.
func hasNonASCIIWrapOrPunctByte3595(raw string) bool {
	return strings.IndexByte(raw, 0xc2) >= 0 ||
		strings.IndexByte(raw, 0xc3) >= 0 ||
		strings.IndexByte(raw, 0xe2) >= 0 ||
		strings.IndexByte(raw, 0xe3) >= 0 ||
		strings.IndexByte(raw, 0xef) >= 0
}

func matchNonASCIIWrapOpen3595(s string, pos int) (kind uint8, size int) {
	n := len(s)
	if pos+1 >= n {
		return wrapNone3432, 0
	}
	b0 := s[pos]
	if b0 == 0xc2 && s[pos+1] == 0xab { // « U+00AB
		return wrapGuillemet3595, 2
	}
	if pos+2 >= n {
		return wrapNone3432, 0
	}
	b1, b2 := s[pos+1], s[pos+2]
	if b0 == 0xe2 && b1 == 0x80 && b2 == 0xb9 { // ‹ U+2039
		return wrapSingleGuillemet3595, 3
	}
	if b0 == 0xe3 && b1 == 0x80 {
		switch b2 {
		case 0x90: // 【 U+3010
			return wrapLenticular3595, 3
		case 0x8c: // 「 U+300C
			return wrapCorner3595, 3
		case 0x8e: // 『 U+300E
			return wrapWhiteCorner3595, 3
		case 0x8a: // 《 U+300A
			return wrapDoubleAngle3595, 3
		case 0x88: // 〈 U+3008
			return wrapSingleAngle3595, 3
		}
	}
	return wrapNone3432, 0
}

func matchNonASCIIBracketCloseAny3595(s string, pos int) (size int, ok bool) {
	n := len(s)
	if pos+1 >= n {
		return 0, false
	}
	b0 := s[pos]
	if b0 == 0xc2 && s[pos+1] == 0xbb { // » U+00BB
		return 2, true
	}
	if pos+2 >= n {
		return 0, false
	}
	b1, b2 := s[pos+1], s[pos+2]
	if b0 == 0xe2 && b1 == 0x80 && b2 == 0xba { // › U+203A
		return 3, true
	}
	if b0 == 0xe3 && b1 == 0x80 {
		switch b2 {
		case 0x91, 0x8d, 0x8f, 0x8b, 0x89: // 】」』》〉
			return 3, true
		}
	}
	return 0, false
}

func matchNonASCIIWrapClose3595(s string, pos int, kind uint8) (size int, ok bool) {
	switch kind {
	case wrapGuillemet3595, wrapSingleGuillemet3595, wrapLenticular3595,
		wrapCorner3595, wrapWhiteCorner3595, wrapDoubleAngle3595, wrapSingleAngle3595:
		return matchNonASCIIBracketCloseAny3595(s, pos)
	default:
		return 0, false
	}
}

// matchUnicodeDelimPunct3595 matches one non-ASCII punctuation delimiter rune
// starting at s[pos] (·, •, ‧, ∙, ⋅, →, ←, ↔, ⇒, 、, 。, ・, —, –, ｜, ；, ：,
// ¦, §, ¶, ×, ÷) in O(1) without heap allocation.
func matchUnicodeDelimPunct3595(s string, pos int) (size int, ok bool) {
	n := len(s)
	if pos+1 >= n || s[pos] < 0x80 {
		return 0, false
	}
	b0, b1 := s[pos], s[pos+1]
	if b0 == 0xc2 {
		switch b1 {
		case 0xb7, 0xa6, 0xa7, 0xb6: // · ¦ § ¶
			return 2, true
		}
		return 0, false
	}
	if b0 == 0xc3 {
		if b1 == 0x97 || b1 == 0xb7 { // × ÷
			return 2, true
		}
		return 0, false
	}
	if pos+2 >= n {
		return 0, false
	}
	b2 := s[pos+2]
	switch b0 {
	case 0xe2:
		switch b1 {
		case 0x80:
			switch b2 {
			case 0x93, 0x94, 0xa2, 0xa7: // – — • ‧
				return 3, true
			}
		case 0x86:
			if b2 >= 0x90 && b2 <= 0x99 { // ← ↑ → ↓ ↔ ↕ ...
				return 3, true
			}
		case 0x87:
			if b2 == 0x92 || b2 == 0x94 || b2 == 0xa8 { // ⇒ ⇔ ⇨
				return 3, true
			}
		case 0x88:
			if b2 == 0x99 { // ∙ U+2219
				return 3, true
			}
		case 0x8b:
			if b2 == 0x85 { // ⋅ U+22C5
				return 3, true
			}
		}
	case 0xe3:
		if b1 == 0x80 && (b2 == 0x81 || b2 == 0x82) { // 、 。
			return 3, true
		}
		if b1 == 0x83 && b2 == 0xbb { // ・ U+30FB
			return 3, true
		}
	case 0xef:
		if b1 == 0xbc && (b2 == 0x9a || b2 == 0x9b || b2 == 0x8c) { // ： ； ，
			return 3, true
		}
		if b1 == 0xbd && b2 == 0x9c { // ｜
			return 3, true
		}
	}
	return 0, false
}

// matchSelfClosingHTMLTag3595 matches a self-closing HTML/XML separator tag
// (<br/>, <hr/>, <wbr/>, <br />, <img .../>) or unclosed HTML void separator
// (<br>, <hr>, <wbr>) starting at s[pos] == '<' in O(tagLen).
func matchSelfClosingHTMLTag3595(s string, pos int) (endPos int, ok bool) {
	n := len(s)
	if pos+3 >= n || s[pos] != '<' {
		return pos, false
	}
	c1 := s[pos+1]
	if !((c1 >= 'a' && c1 <= 'z') || (c1 >= 'A' && c1 <= 'Z')) {
		return pos, false
	}
	nameEnd := pos + 2
	for nameEnd < n && nameEnd-(pos+1) < maxHTMLTagNameLen3502 && isHTMLTagNameByte3502(s[nameEnd]) {
		nameEnd++
	}
	if nameEnd >= n {
		return pos, false
	}
	tagName := s[pos+1 : nameEnd]
	afterName := s[nameEnd]
	if afterName == '/' {
		if nameEnd+1 < n && s[nameEnd+1] == '>' {
			return nameEnd + 2, true
		}
		return pos, false
	}
	if afterName == '>' {
		if equalFoldASCII(tagName, "br") || equalFoldASCII(tagName, "hr") || equalFoldASCII(tagName, "wbr") {
			return nameEnd + 1, true
		}
		return pos, false
	}
	if afterName != ' ' && afterName != '\t' {
		return pos, false
	}
	limit := min(n, pos+maxHTMLTagOpenLen3502)
	gt := nameEnd + 1
	for gt < limit && s[gt] != '>' && s[gt] != '<' && s[gt] != '\n' && s[gt] != '\r' {
		gt++
	}
	if gt >= limit || s[gt] != '>' {
		return pos, false
	}
	if s[gt-1] == '/' {
		return gt + 1, true
	}
	if equalFoldASCII(tagName, "br") || equalFoldASCII(tagName, "hr") || equalFoldASCII(tagName, "wbr") {
		return gt + 1, true
	}
	return pos, false
}

// isUnicodeBoxBorderLine3595 matches Unicode box-drawing horizontal border
// lines (┌───┬───┐, ├───┼───┤, └───┴───┘, ╔═══╦═══╗, ╠═══╬═══╣, ╚═══╩═══╝, etc.)
// so vertical box-table columns do not reset across row dividers.
func isUnicodeBoxBorderLine3595(rawLine string) bool {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	if hi-lo < 6 { // at least 2 box runes (6 bytes)
		return false
	}
	hasHoriz := false
	for i := lo; i < hi; {
		c := rawLine[i]
		if c == ' ' || c == '\t' {
			i++
			continue
		}
		if c < 0x80 {
			return false
		}
		r, sz := utf8.DecodeRuneInString(rawLine[i:hi])
		if r < 0x2500 || r > 0x257f {
			return false
		}
		if r != 0x2502 && r != 0x2503 && r != 0x2551 { // │ ┃ ║ are vertical separators, not horizontal border alone
			hasHoriz = true
		}
		i += sz
	}
	return hasHoriz
}

func isUnicodeBoxVerticalBar3595(s string, pos int) bool {
	if pos+2 >= len(s) || s[pos] != 0xe2 {
		return false
	}
	b1, b2 := s[pos+1], s[pos+2]
	return (b1 == 0x94 && (b2 == 0x82 || b2 == 0x83)) || (b1 == 0x95 && b2 == 0x91) // │ ┃ ║
}

// splitMultilineUnicodeBoxCells3595 extracts vertical columns delimited by
// Unicode box-drawing bars (│ U+2502, ┃ U+2503, ║ U+2551).
func splitMultilineUnicodeBoxCells3595(rawLine string, cells *[maxMultilineTableCols3464]string) (count int, isTable bool, overflowHasB64 bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	if hi-lo < 6 || !isUnicodeBoxVerticalBar3595(rawLine, lo) {
		return 0, false, false
	}
	lo += 3
	if hi-lo >= 3 && isUnicodeBoxVerticalBar3595(rawLine, hi-3) {
		hi -= 3
	}
	if lo >= hi {
		return 0, false, false
	}
	segStart := lo
	hasInnerBar := false
	for k := lo; k <= hi; {
		isBar := k+3 <= hi && isUnicodeBoxVerticalBar3595(rawLine, k)
		if k < hi && !isBar {
			k++
			continue
		}
		if isBar {
			hasInnerBar = true
		}
		cs, ce := segStart, k
		for cs < ce && (rawLine[cs] == ' ' || rawLine[cs] == '\t') {
			cs++
		}
		for ce > cs && (rawLine[ce-1] == ' ' || rawLine[ce-1] == '\t') {
			ce--
		}
		cell := rawLine[cs:ce]
		if count < maxMultilineTableCols3464 {
			cells[count] = cell
			count++
		} else if cell != "" && !isTableAlignmentCell3445(cell) {
			unwrapped := stripMultilineLineWrapperFast3432(cell)
			if !isMultilineRuleSeparator3366(unwrapped) && isCompactBase64Token(unwrapped) &&
				!(strings.IndexByte(unwrapped, '/') >= 0 && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) {
				overflowHasB64 = true
			}
		}
		if isBar {
			k += 3
			segStart = k
		} else {
			break
		}
	}
	return count, hasInnerBar && count >= 2, overflowHasB64
}

// splitMultilineDelimTableCells3595 extracts vertical columns from CSV (',')
// or semicolon (';') multiline tables while rejecting single-column trailing
// comma/semicolon lists and comment-prefixed lines (e.g. "; comment").
func splitMultilineDelimTableCells3595(rawLine string, sep byte, cells *[maxMultilineTableCols3464]string) (count int, isTable bool, overflowHasB64 bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	if lo >= hi || rawLine[lo] == sep || rawLine[lo] == ';' || rawLine[lo] == '#' || rawLine[lo] == '>' || rawLine[lo] == '|' {
		return 0, false, false
	}
	if rawLine[lo] == '/' && lo+1 < hi && rawLine[lo+1] == '/' {
		return 0, false, false
	}
	// Ignore a single trailing separator (e.g. Go/TS import or list items ending
	// in ',' or statements ending in ';') so single-column lists stay non-table.
	if hi > lo && rawLine[hi-1] == sep {
		hi--
		for hi > lo && (rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
			hi--
		}
	}
	if lo >= hi {
		return 0, false, false
	}
	rest := rawLine[lo:hi]
	if strings.IndexByte(rest, sep) < 0 {
		return 0, false, false
	}
	// Split ONLY on top-level separators (paren/brace/bracket depth == 0) so
	// Go/TS function calls, slice/array literals, and for-loops never misparse
	// as CSV/semicolon tables while balanced cells like "(1),ok,QUtJ" still do.
	compactCells := 0
	segStart := 0
	parenD, braceD, brackD := 0, 0, 0
	inBacktick := false
	for k := 0; k <= len(rest); k++ {
		if k < len(rest) {
			if rest[k] == '`' {
				inBacktick = !inBacktick
				continue
			}
			if inBacktick {
				continue
			}
			switch rest[k] {
			case '(':
				parenD++
				continue
			case ')':
				if parenD == 0 {
					return 0, false, false
				}
				parenD--
				continue
			case '{':
				braceD++
				continue
			case '}':
				if braceD == 0 {
					return 0, false, false
				}
				braceD--
				continue
			case '[':
				brackD++
				continue
			case ']':
				if brackD == 0 {
					return 0, false, false
				}
				brackD--
				continue
			}
			if rest[k] != sep || parenD != 0 || braceD != 0 || brackD != 0 {
				continue
			}
		} else if parenD != 0 || braceD != 0 || brackD != 0 {
			return 0, false, false
		}
		cell := strings.Trim(rest[segStart:k], " \t")
		if len(cell) > 0 && len(cell) <= 64 && strings.IndexByte(cell, ' ') < 0 {
			compactCells++
		}
		if count < maxMultilineTableCols3464 {
			cells[count] = cell
			count++
		} else if cell != "" && !isTableAlignmentCell3445(cell) {
			unwrapped := stripMultilineLineWrapperFast3432(cell)
			if !isMultilineRuleSeparator3366(unwrapped) && isCompactBase64Token(unwrapped) &&
				!(strings.IndexByte(unwrapped, '/') >= 0 && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) {
				overflowHasB64 = true
			}
		}
		segStart = k + 1
	}
	return count, count >= 2 && compactCells >= 2, overflowHasB64
}

// splitMultilineSpaceAlignedCells3595 extracts vertical columns separated by
// >=2 consecutive ASCII spaces (e.g. "1   ok   QUtJ") after trimming leading
// indentation so indented source code never misparses as a table.
func splitMultilineSpaceAlignedCells3595(rawLine string, cells *[maxMultilineTableCols3464]string) (count int, isTable bool, overflowHasB64 bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	if hi-lo < 5 {
		return 0, false, false
	}
	line := rawLine[lo:hi]
	if !strings.Contains(line, "  ") {
		return 0, false, false
	}
	compactCells := 0
	segStart := 0
	parenD, braceD, brackD := 0, 0, 0
	n := len(line)
	for pos := 0; pos <= n; {
		if pos < n {
			switch line[pos] {
			case '(':
				parenD++
				pos++
				continue
			case ')':
				if parenD == 0 {
					return 0, false, false
				}
				parenD--
				pos++
				continue
			case '{':
				braceD++
				pos++
				continue
			case '}':
				if braceD == 0 {
					return 0, false, false
				}
				braceD--
				pos++
				continue
			case '[':
				brackD++
				pos++
				continue
			case ']':
				if brackD == 0 {
					return 0, false, false
				}
				brackD--
				pos++
				continue
			}
			if !(line[pos] == ' ' && pos+1 < n && line[pos+1] == ' ' && parenD == 0 && braceD == 0 && brackD == 0) {
				pos++
				continue
			}
		} else if parenD != 0 || braceD != 0 || brackD != 0 {
			return 0, false, false
		}
		cell := line[segStart:pos]
		if len(cell) > 0 && len(cell) <= 64 && strings.IndexByte(cell, ' ') < 0 {
			compactCells++
		}
		if count < maxMultilineTableCols3464 {
			cells[count] = cell
			count++
		} else if cell != "" && !isTableAlignmentCell3445(cell) {
			unwrapped := stripMultilineLineWrapperFast3432(cell)
			if !isMultilineRuleSeparator3366(unwrapped) && isCompactBase64Token(unwrapped) &&
				!(strings.IndexByte(unwrapped, '/') >= 0 && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) {
				overflowHasB64 = true
			}
		}
		if pos >= n {
			break
		}
		pos += 2
		for pos < n && line[pos] == ' ' {
			pos++
		}
		segStart = pos
	}
	return count, count >= 2 && compactCells >= 2, overflowHasB64
}

// isBenignTrailingPlusIdent3595 recognizes code expressions where a single '+'
// immediately trails a benign identifier before an expression continuation byte
// (e.g. `runtimeType+"-default"`, `SkillPackageMaxArchiveBytes+(1<<20)`).
func isBenignTrailingPlusIdent3595(tok string, nextByte byte) bool {
	n := len(tok)
	if n < 3 || tok[n-1] != '+' {
		return false
	}
	switch nextByte {
	case '"', '\'', '`', '(', '[', '{', ' ', '\t', '\n', '\r', 0:
	default:
		return false
	}
	core := tok[:n-1]
	if strings.ContainsAny(core, "+/=") {
		return false
	}
	return isOrdinaryProseWord(core) ||
		isCamelCaseCodeIdentifier(core) ||
		isSafeSnakeCaseCodeIdentifier3305(core) ||
		isUpperSnakeCaseIdentifier(core) ||
		isSimpleStructuredIdentToken3378(core) ||
		isBenignAcronymLowerPascal3502(core) ||
		isBenignTwoWordTechPascal3464(core) ||
		isBenignTwoWordTechCamel3595(core)
}

// isBenignTwoWordTechCamel3595 matches lowercase-led 2-word technical
// camelCase identifiers where one side is a standard 3..4-char vowelless tech
// abbreviation and the other is a vowel-bearing English word (e.g. httpResp,
// grpcConn, messagesHtml, payloadJson, headerXml) without word lists.
func isBenignTwoWordTechCamel3595(tok string) bool {
	n := len(tok)
	if n < 6 || n > 24 || tok[0] < 'a' || tok[0] > 'z' {
		return false
	}
	i := 1
	hasV1 := isASCIIVowelOrY3290(tok[0])
	for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
		if isASCIIVowelOrY3290(tok[i]) {
			hasV1 = true
		}
		i++
	}
	if i < 3 || i >= n || tok[i] < 'A' || tok[i] > 'Z' {
		return false
	}
	tailLen := n - i
	if tailLen < 3 {
		return false
	}
	hasV2 := isASCIIVowelOrY3290(tok[i])
	for j := i + 1; j < n; j++ {
		c := tok[j]
		if c < 'a' || c > 'z' {
			return false
		}
		if isASCIIVowelOrY3290(c) {
			hasV2 = true
		}
	}
	return (i <= 4 && tailLen >= 4 && hasV2) || (hasV1 && i >= 4 && tailLen <= 4)
}

// isBenignNumeronym3595 matches standard developer numeronyms of the form
// [a-z][0-9]{1,2}[a-z] (len 3..4, e.g. a11y, i18n, l10n, k8s) used as receiver
// identifiers in dotted member expressions (e.g. a11y.openHitInObsidianTarget).
func isBenignNumeronym3595(s string) bool {
	n := len(s)
	if n != 3 && n != 4 {
		return false
	}
	if s[0] < 'a' || s[0] > 'z' || s[n-1] < 'a' || s[n-1] > 'z' {
		return false
	}
	for i := 1; i < n-1; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// isBenignSRIDigestToken3595 recognizes standard W3C Subresource Integrity /
// npm integrity digests ("sha256-<43b64>=", "sha384-<64b64>", "sha512-<86b64>==")
// ONLY after decoding and verifying that the 32/48/64-byte payload carries no
// auditable text, UTF-16/UTF-32 text, binary file magic, printable secret run,
// or control/NUL-heavy binary structure.
func isBenignSRIDigestToken3595(tok string) bool {
	var b64 string
	var wantDecLen int
	switch {
	case len(tok) == 51 && strings.HasPrefix(tok, "sha256-") && tok[50] == '=':
		b64, wantDecLen = tok[7:], 32
	case len(tok) == 71 && strings.HasPrefix(tok, "sha384-"):
		b64, wantDecLen = tok[7:], 48
	case len(tok) == 95 && strings.HasPrefix(tok, "sha512-") && tok[93] == '=' && tok[94] == '=':
		b64, wantDecLen = tok[7:], 64
	default:
		return false
	}
	for i := 0; i < len(b64); i++ {
		c := b64[i]
		if c == '-' || c == '_' {
			return false
		}
	}
	dec, ok := decodeBoundedBase64(b64)
	if !ok || len(dec) != wantDecLen {
		return false
	}
	if isValidAuditableTextBytes(dec) || hasBinaryFileMagic(dec) ||
		hasExplicitControlHeavyBinary3265(dec) || hasPrintableTextRun3366(dec) {
		return false
	}
	if _, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
		return false
	}
	if _, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
		return false
	}
	return true
}

// isBenignSRISpanInInput3595 reports whether input[start:end] lies inside a
// whitespace/backtick/quote-delimited benign W3C SRI digest token (and is not
// preceded by a credential assignment operator).
func isBenignSRISpanInInput3595(input string, start, end int) bool {
	lo := start
	for lo > 0 && isEmbeddedBase64Byte(input[lo-1]) {
		lo--
	}
	hi := end
	for hi < len(input) && isEmbeddedBase64Byte(input[hi]) {
		hi++
	}
	if hi-lo != 51 && hi-lo != 71 && hi-lo != 95 {
		return false
	}
	if lo > 0 && input[lo-1] == '=' {
		return false
	}
	return isBenignSRIDigestToken3595(input[lo:hi])
}

// isTitleDigitAcronymPathSeg3595 matches technical path/slash segments like
// "Base64URL" or "Utf8BOM" ([A-Z][a-z]{2,12}[0-9]{1,2}[A-Z]{2,4}) with a vowel
// in the TitleCase prefix.
func isTitleDigitAcronymPathSeg3595(seg string) bool {
	n := len(seg)
	if n < 6 || n > 20 || seg[0] < 'A' || seg[0] > 'Z' {
		return false
	}
	i := 1
	hasV := isASCIIVowelOrY3290(seg[0])
	for i < n && seg[i] >= 'a' && seg[i] <= 'z' {
		if isASCIIVowelOrY3290(seg[i]) {
			hasV = true
		}
		i++
	}
	if i < 3 || !hasV || i >= n || seg[i] < '0' || seg[i] > '9' {
		return false
	}
	dStart := i
	for i < n && seg[i] >= '0' && seg[i] <= '9' {
		i++
	}
	if i-dStart > 2 || i >= n {
		return false
	}
	uStart := i
	for i < n && seg[i] >= 'A' && seg[i] <= 'Z' {
		i++
	}
	return i == n && i-uStart >= 2 && i-uStart <= 4
}

// isBenignLeadingDashIdent3595 recognizes unary-minus / slice-offset code
// tokens such as "-maxHighEntropyTokenLen" where '-' directly precedes a
// benign CamelCase, snake_case, or UPPER_SNAKE code identifier.
func isBenignLeadingDashIdent3595(tok string) bool {
	if len(tok) < 9 || tok[0] != '-' {
		return false
	}
	core := tok[1:]
	if strings.ContainsAny(core, "+/=-") {
		return false
	}
	return isCamelCaseCodeIdentifier(core) ||
		isSafeSnakeCaseCodeIdentifier3305(core) ||
		isUpperSnakeCaseIdentifier(core)
}

// isBenignMixedAlphaIdentList3595 recognizes variable-length unpadded lists
// (len >= 4) of source-code identifiers/keys where >=75% of items are already
// proven benign words/CamelCase/snake_case and any remaining items are short
// pure-letter mixed-case code abbreviations (e.g. "ttlMs") with zero digits or
// Base64 symbols.
func isBenignMixedAlphaIdentList3595(lines []string) bool {
	if len(lines) < 4 {
		return false
	}
	benign := 0
	for _, ln := range lines {
		if isOrdinaryProseWord(ln) || isAllUpperASCIIWord(ln) ||
			isBenignAcronymVersionTag3338(ln) ||
			isCamelCaseCodeIdentifier(ln) || isSafeSnakeCaseCodeIdentifier3305(ln) ||
			isUpperSnakeCaseIdentifier(ln) || isBenignStructuredAlphaWord3386(ln) ||
			isSimpleStructuredIdentToken3378(ln) {
			benign++
			continue
		}
		if len(ln) < 3 || len(ln) > 24 {
			return false
		}
		hasLower, hasUpper := false, false
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			if c >= 'a' && c <= 'z' {
				hasLower = true
			} else if c >= 'A' && c <= 'Z' {
				hasUpper = true
			} else {
				return false
			}
		}
		if !hasLower || !hasUpper {
			return false
		}
	}
	return benign*4 >= len(lines)*3
}

// isBenignMixedCaseHyphenIdent3595 matches bounded (<=64 char) hyphen-only
// benign tokens containing lowercase letters (e.g. Go subtraction expressions
// like "maxPrintableRunTotalBytes-totalBytes" or filenames like
// "js-temporal-polyfill-LICENSE") without relaxing UPPER_SNAKE binary checks.
func isBenignMixedCaseHyphenIdent3595(compact string) bool {
	if len(compact) > 64 || strings.IndexByte(compact, '-') < 0 || strings.IndexByte(compact, '_') >= 0 {
		return false
	}
	hasLower := false
	for i := 0; i < len(compact); i++ {
		if compact[i] >= 'a' && compact[i] <= 'z' {
			hasLower = true
			break
		}
	}
	return hasLower && isBenignHyphenUnderscoreToken3432(compact)
}

// lowerSepStartMayDecode3595 checks whether a pure lowercase/digit/[/_] token
// starting at p can decode its first 4 Base64 quanta (ignoring separators in
// mask: bit 1='/', bit 2='_') to valid UTF-8 or file magic.
func lowerSepStartMayDecode3595(tok string, p int, mask uint8) bool {
	n := len(tok)
	for p < n {
		ch := tok[p]
		if !((ch == '/' && mask&1 != 0) || (ch == '_' && mask&2 != 0)) {
			break
		}
		p++
	}
	if p >= n || n-p < 14 {
		return false
	}
	c0 := tok[p]
	if c0 >= 'g' && c0 <= 'v' {
		return false
	}
	if p+1 < n {
		c1 := tok[p+1]
		if !((c1 == '/' && mask&1 != 0) || (c1 == '_' && mask&2 != 0)) {
			if c0 == '/' && c1 != '9' && c1 != '6' && c1 != '3' {
				return false
			}
			if c0 >= '0' && c0 <= '9' && !((c1 >= 'o' && c1 <= 'r') || (c1 >= '4' && c1 <= '7')) {
				return false
			}
		}
	}
	var qPack uint32
	got, quanta, needCont := 0, 0, 0
	for j := p; j < n && quanta < 4; j++ {
		ch := tok[j]
		if (ch == '/' && mask&1 != 0) || (ch == '_' && mask&2 != 0) {
			continue
		}
		v := b64ValConst3502[ch]
		if v >= 64 {
			return false
		}
		qPack = (qPack << 6) | uint32(v)
		got++
		if got != 4 {
			continue
		}
		got = 0
		b0 := byte(qPack >> 16)
		b1 := byte(qPack >> 8)
		b2 := byte(qPack)
		qPack = 0
		if quanta == 0 {
			if (b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
				(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
				(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
				(b0 == 0x7f && b1 == 'E') {
				return true
			}
		}
		for _, b := range [3]byte{b0, b1, b2} {
			if needCont > 0 {
				if b < 0x80 || b > 0xbf {
					return false
				}
				needCont--
			} else if b >= 0x80 {
				if b < 0xc2 || b > 0xf4 {
					return false
				}
				if b <= 0xdf {
					needCont = 1
				} else if b <= 0xef {
					needCont = 2
				} else {
					needCont = 3
				}
			}
		}
		quanta++
	}
	return quanta > 0
}

// needsLowerSlashUnderProbe3595 is a single-pass leaf specialization of
// needsShortSegProbe3502 for pure lowercase/digit slash+underscore paths
// (!hasUpper, !hasPlus, !hasEq, !hasDash, slashCnt>=2, underCnt>=1), proving
// all three separator masks ('/', '_', '/'|'_') in one bounded walk.
func needsLowerSlashUnderProbe3595(tok string, slashCnt, underCnt int) bool {
	n := len(tok)
	if n < 14 || n > 4096 {
		return false
	}
	if !(tok[0] == '/' && tok[1] >= 'g' && tok[1] <= 'v') {
		if lowerSepStartMayDecode3595(tok, 0, 1) || lowerSepStartMayDecode3595(tok, 0, 3) {
			return true
		}
		if underCnt >= 2 && lowerSepStartMayDecode3595(tok, 0, 2) {
			return true
		}
	}
	uRem := 0
	if underCnt >= 2 {
		uRem = min(underCnt-1, maxShortSegPrefixSkip3502)
	}
	sRem := min(slashCnt-1, maxShortSegPrefixSkip3502)
	bRem := min(slashCnt+underCnt-1, maxShortSegPrefixSkip3502)
	for j := 0; j < n && (sRem > 0 || uRem > 0 || bRem > 0); j++ {
		ch := tok[j]
		if ch != '/' && ch != '_' {
			continue
		}
		p := j + 1
		if ch == '/' && sRem > 0 && (j == 0 || tok[j-1] != '/') {
			sRem--
			if p < n && n-p >= 14 {
				c0 := tok[p]
				if !(c0 >= 'g' && c0 <= 'v') && lowerSepStartMayDecode3595(tok, p, 1) {
					return true
				}
			}
		}
		if ch == '_' && uRem > 0 && (j == 0 || tok[j-1] != '_') {
			uRem--
			if p < n && n-p >= 14 {
				c0 := tok[p]
				skipFast := (c0 >= 'g' && c0 <= 'v') ||
					(c0 >= '0' && c0 <= '9' && p+1 < n && tok[p+1] != '_' && !((tok[p+1] >= 'o' && tok[p+1] <= 'r') || (tok[p+1] >= '4' && tok[p+1] <= '7')))
				if !skipFast && lowerSepStartMayDecode3595(tok, p, 2) {
					return true
				}
			}
		}
		if bRem > 0 && (j == 0 || (tok[j-1] != '/' && tok[j-1] != '_')) {
			bRem--
			if p < n && n-p >= 14 {
				c0 := tok[p]
				skipFast := (c0 >= 'g' && c0 <= 'v') ||
					(c0 >= '0' && c0 <= '9' && p+1 < n && tok[p+1] != '/' && tok[p+1] != '_' && !((tok[p+1] >= 'o' && tok[p+1] <= 'r') || (tok[p+1] >= '4' && tok[p+1] <= '7')))
				if !skipFast && lowerSepStartMayDecode3595(tok, p, 3) {
					return true
				}
			}
		}
	}
	return false
}
