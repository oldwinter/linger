package privacy

import "strings"

const (
	delimTilde3502 uint8 = 46 + iota
	delimStar3502
	delimPercent3502
	delimLt3502
	delimGt3502
	delimRepeatTilde3502
	delimRepeatStar3502
	delimRepeatPercent3502
	delimRepeatSQuote3502
	delimMultiPunct3502
	delimTab3502
	delimDotSpaced3502
	delimSpaceSep3502
)

const (
	// Pure-tab horizontal lines are already scanned identically by
	// appendSpaceSplitBase64Slots3464, so scanUnifiedDelimitedRuns3464 only
	// needs to run when at least one non-tab punctuation delimiter is present.
	unifiedDelimPrefilter3502    = ",;|.':\\=&!@#$?^<>~*%"
	delimOrWrapPrefilter3502     = ",;|.`\"':\\=([<*{~&!@#$?^>%\t"
	maxHTMLTagNameLen3502        = 24
	maxHTMLTagOpenLen3502        = 128
	maxHTMLTagNestDepth3502      = 8
	maxInterleavedInspectLen3502 = 512
)

// Compile-time bitmasks for non-base64 ASCII punctuation delimiter bytes:
// , ; | . ' : \ = & ! @ # $ ? ^ < > ~ * %
const (
	unifiedDelimPunctLoMask3502 uint64 = (uint64(1) << '!') |
		(uint64(1) << '#') |
		(uint64(1) << '$') |
		(uint64(1) << '%') |
		(uint64(1) << '&') |
		(uint64(1) << '\'') |
		(uint64(1) << '*') |
		(uint64(1) << ',') |
		(uint64(1) << '.') |
		(uint64(1) << ':') |
		(uint64(1) << ';') |
		(uint64(1) << '<') |
		(uint64(1) << '=') |
		(uint64(1) << '>') |
		(uint64(1) << '?')
	unifiedDelimPunctHiMask3502 uint64 = (uint64(1) << ('@' - 64)) |
		(uint64(1) << ('\\' - 64)) |
		(uint64(1) << ('^' - 64)) |
		(uint64(1) << ('|' - 64)) |
		(uint64(1) << ('~' - 64))
)

func isUnifiedDelimPunct3502(c byte) bool {
	if c < 64 {
		return (unifiedDelimPunctLoMask3502 & (uint64(1) << c)) != 0
	}
	if c < 128 {
		return (unifiedDelimPunctHiMask3502 & (uint64(1) << (c - 64))) != 0
	}
	return false
}

func delimKindByte3502(c byte) uint8 {
	switch c {
	case ',':
		return delimComma3432
	case ';':
		return delimSemi3432
	case '|':
		return delimPipe3432
	case '.':
		return delimDot3432
	case '\'':
		return delimSQuote3432
	case ':':
		return delimColon3432
	case '\\':
		return delimBackslash3432
	case '=':
		return delimEq3432
	case '&':
		return delimAmp3432
	case '!':
		return delimBang3432
	case '@':
		return delimAt3432
	case '#':
		return delimHash3432
	case '$':
		return delimDollar3432
	case '?':
		return delimQuest3432
	case '^':
		return delimCaret3432
	case '~':
		return delimTilde3502
	case '*':
		return delimStar3502
	case '%':
		return delimPercent3502
	case '<':
		return delimLt3502
	case '>':
		return delimGt3502
	default:
		return delimNone3432
	}
}

func repeatDelimKind3502(singleKind uint8, repLen int) uint8 {
	switch singleKind {
	case delimComma3432:
		return delimRepeatComma3464
	case delimSemi3432:
		return delimRepeatSemi3464
	case delimPipe3432:
		return delimRepeatPipe3464
	case delimDot3432:
		if repLen == 2 {
			return delimDotDot3445
		}
		return delimRepeatDot3464
	case delimSQuote3432:
		return delimRepeatSQuote3502
	case delimColon3432:
		return delimRepeatColon3464
	case delimBackslash3432:
		return delimRepeatBackslash3464
	case delimEq3432:
		if repLen == 2 {
			return delimEqEq3432
		}
		return delimRepeatEq3464
	case delimAmp3432:
		return delimRepeatAmp3464
	case delimBang3432:
		return delimRepeatBang3464
	case delimAt3432:
		return delimRepeatAt3464
	case delimHash3432:
		return delimRepeatHash3464
	case delimDollar3432:
		return delimRepeatDollar3464
	case delimQuest3432:
		return delimRepeatQuest3464
	case delimCaret3432:
		return delimRepeatCaret3464
	case delimLt3502:
		return delimShl3464
	case delimGt3502:
		return delimShr3464
	case delimTilde3502:
		return delimRepeatTilde3502
	case delimStar3502:
		return delimRepeatStar3502
	case delimPercent3502:
		return delimRepeatPercent3502
	default:
		return delimMultiPunct3502
	}
}

func isASCIIAlnum3502(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

// isPureB64SepToken3502 reports whether tok is a 1..8-byte pure separator token
// made exclusively of Base64-alphabet separator symbols ('-', '/', '_', '+'),
// such as "-", "/", "_", "-/", "/-", "-_", "_/", "--", "//", or "__".
func isPureB64SepToken3502(tok string) bool {
	n := len(tok)
	if n == 0 || n > 8 {
		return false
	}
	for i := 0; i < n; i++ {
		switch tok[i] {
		case '-', '/', '_', '+':
		default:
			return false
		}
	}
	return true
}

// matchUnifiedDelim3502 unifies arbitrary-length repeated non-base64
// punctuation delimiters (;;;;;, |||||, ....., >>>, **, %%, ~~, etc.),
// arbitrary multi-char non-base64 punctuation operator runs (<=>, <->, ->, =>,
// :=, <=, >=, <>, !=, !==, etc.), single delimiters (~, *, %, <, >, etc.),
// mixed space+punctuation+Base64-sep runs (" -.", ".- ", "./ ", " /.", " _.",
// "._ ", ":/ ", " ._-", ":/.", "|.", "; .", " -/ ", " . ", ". ", " .", " - ",
// " / ", " _ "), surrounding horizontal whitespace, and tab separators in
// O(runLen).
func matchUnifiedDelim3502(raw string, pos int) (kind uint8, nextPos int, ok bool) {
	n := len(raw)
	if pos >= n {
		return delimNone3432, pos, false
	}
	look := pos
	hadTab := false
	for look < n && (raw[look] == ' ' || raw[look] == '\t') {
		if raw[look] == '\t' {
			hadTab = true
		}
		look++
	}
	if look >= n {
		return delimNone3432, look, false
	}
	d := raw[look]
	hadLeadWS := look > pos

	skipAfter := func(after int) (int, bool) {
		next := after
		for next < n && (raw[next] == ' ' || raw[next] == '\t') {
			next++
		}
		if next >= n || !isDelimTokByte3432(raw[next]) {
			return look, false
		}
		return next, true
	}

	if isDelimTokByte3432(d) {
		if hadLeadWS && (d == '-' || d == '/' || d == '_') {
			sepEnd := look
			hasPunct := false
			for sepEnd < n && sepEnd-look < 16 {
				ch := raw[sepEnd]
				if ch == '-' || ch == '/' || ch == '_' {
					sepEnd++
					continue
				}
				if isUnifiedDelimPunct3502(ch) {
					hasPunct = true
					sepEnd++
					continue
				}
				break
			}
			// Accept if bounded by trailing whitespace (" - ", " / ", " -/ ",
			// " -. ") OR if the run ends with non-base64 punctuation (" -.",
			// " /.", " _.") followed directly by the next Base64 token.
			if sepEnd > look {
				if hasPunct && isUnifiedDelimPunct3502(raw[sepEnd-1]) {
					if next, valid := skipAfter(sepEnd); valid {
						return delimMultiPunct3502, next, true
					}
				}
				if sepEnd < n && (raw[sepEnd] == ' ' || raw[sepEnd] == '\t') {
					if next, valid := skipAfter(sepEnd); valid {
						if hasPunct {
							return delimMultiPunct3502, next, true
						}
						return delimSpaceSep3502, next, true
					}
				}
			}
		}
		if d == '-' && look+1 < n && isUnifiedDelimPunct3502(raw[look+1]) {
			// Operator starting with '-' followed by non-base64 punct (e.g. ->, -->, -=>).
		} else {
			if hadTab {
				return delimTab3502, look, true
			}
			return delimNone3432, look, false
		}
	}

	if d == '-' {
		runEnd := look + 1
		for runEnd < n && (isUnifiedDelimPunct3502(raw[runEnd]) ||
			((raw[runEnd] == '-' || raw[runEnd] == '/' || raw[runEnd] == '_') && runEnd+1 < n && isUnifiedDelimPunct3502(raw[runEnd+1]))) {
			runEnd++
		}
		next, valid := skipAfter(runEnd)
		if !valid {
			return delimNone3432, look, false
		}
		if runEnd-look == 2 && raw[look+1] == '>' {
			return delimArrow3464, next, true
		}
		return delimMultiPunct3502, next, true
	}

	if d == '<' {
		if tagEnd, isSelf := matchSelfClosingHTMLTag3595(raw, look); isSelf {
			if next, valid := skipAfter(tagEnd); valid {
				return delimHTMLSep3595, next, true
			}
		}
	}

	if d >= 0x80 {
		if sz, isUPunct := matchUnicodeDelimPunct3595(raw, look); isUPunct {
			runEnd := look + sz
			for runEnd < n {
				ws := runEnd
				for ws < n && (raw[ws] == ' ' || raw[ws] == '\t') {
					ws++
				}
				if ws < n && raw[ws] >= 0x80 {
					if sz2, ok2 := matchUnicodeDelimPunct3595(raw, ws); ok2 {
						runEnd = ws + sz2
						continue
					}
				}
				break
			}
			if next, valid := skipAfter(runEnd); valid {
				return delimUnicodePunct3595, next, true
			}
		}
		return delimNone3432, look, false
	}

	if !isUnifiedDelimPunct3502(d) {
		return delimNone3432, look, false
	}

	// Scan the full maximal run of consecutive non-base64 punctuation bytes,
	// allowing immediately-adjacent '-', '/', '_' (such as ".- ", "./ ", "._ ",
	// ":/ ", "._-", ":/.", "<->") and interior horizontal whitespace bridging
	// two punctuation bytes (such as "; .", "| .").
	runEnd := look + 1
	allSame := true
	for runEnd < n {
		ch := raw[runEnd]
		if isUnifiedDelimPunct3502(ch) {
			if ch != d {
				allSame = false
			}
			runEnd++
			continue
		}
		if ch == '-' || ch == '/' || ch == '_' {
			// Do not consume "</" from an HTML closing tag such as "</b>" or
			// "</span>" as a compound punctuation delimiter.
			if ch == '/' && raw[runEnd-1] == '<' {
				k := runEnd + 1
				for k < n && k-(runEnd+1) < maxHTMLTagNameLen3502 &&
					((raw[k] >= 'a' && raw[k] <= 'z') || (raw[k] >= 'A' && raw[k] <= 'Z') || (raw[k] >= '0' && raw[k] <= '9')) {
					k++
				}
				if k > runEnd+1 && k < n && raw[k] == '>' {
					if runEnd == look+1 {
						return delimNone3432, look, false
					}
					break
				}
			}
			// Consume adjacent -/_// after non-base64 punctuation (not after
			// whitespace) as part of a compound separator (e.g. ".- ", "./ ",
			// "._ ", ":/ ", "._-", ":/.").
			if isUnifiedDelimPunct3502(raw[runEnd-1]) || raw[runEnd-1] == '-' || raw[runEnd-1] == '/' || raw[runEnd-1] == '_' {
				allSame = false
				runEnd++
				continue
			}
			break
		}
		if ch == ' ' || ch == '\t' {
			// Do not bridge single-quote wrappers ("'a' 'b'") into delimited
			// runs; wrapped single-quoted runs are already scanned by
			// scanUnifiedWrappedRuns3464.
			if d != '\'' {
				wsEnd := runEnd + 1
				for wsEnd < n && (raw[wsEnd] == ' ' || raw[wsEnd] == '\t') {
					wsEnd++
				}
				if wsEnd < n && isUnifiedDelimPunct3502(raw[wsEnd]) && raw[wsEnd] != '\'' {
					allSame = false
					runEnd = wsEnd + 1
					continue
				}
			}
		}
		break
	}
	runLen := runEnd - look
	if runLen == 1 {
		k := delimKindByte3502(d)
		if k == delimSQuote3432 {
			if !hadLeadWS {
				if look+1 < n && isDelimTokByte3432(raw[look+1]) {
					return delimSQuote3432, look + 1, true
				}
				return delimNone3432, look, false
			}
			if look+1 < n && (raw[look+1] == ' ' || raw[look+1] == '\t') {
				if next, valid := skipAfter(look + 1); valid {
					return delimSQuote3432, next, true
				}
			}
			return delimNone3432, look, false
		}
		if k == delimDot3432 {
			if !hadLeadWS && look+1 < n && isDelimTokByte3432(raw[look+1]) {
				return delimDot3432, look + 1, true
			}
			next, valid := skipAfter(runEnd)
			if !valid {
				return delimNone3432, look, false
			}
			return delimDotSpaced3502, next, true
		}
		next, valid := skipAfter(runEnd)
		if !valid {
			return delimNone3432, look, false
		}
		return k, next, true
	}

	next, valid := skipAfter(runEnd)
	if !valid {
		return delimNone3432, look, false
	}
	if allSame {
		return repeatDelimKind3502(delimKindByte3502(d), runLen), next, true
	}
	if runLen == 2 {
		c1 := raw[look+1]
		switch {
		case d == '=' && c1 == '>':
			return delimFatArrow3464, next, true
		case d == ':' && c1 == '=':
			return delimColonEq3464, next, true
		case d == '<' && c1 == '=':
			return delimLtEq3464, next, true
		case d == '>' && c1 == '=':
			return delimGtEq3464, next, true
		case d == '<' && c1 == '>':
			return delimLtGt3464, next, true
		case d == '!' && c1 == '=':
			return delimBangEq3445, next, true
		}
	}
	if runLen == 3 && d == '!' && raw[look+1] == '=' && raw[look+2] == '=' {
		return delimBangEq3445, next, true
	}
	return delimMultiPunct3502, next, true
}

func isBracketOpen3502(c byte) bool {
	return c == '(' || c == '[' || c == '{' || c == '<'
}

func isBracketClose3502(c byte) bool {
	return c == ')' || c == ']' || c == '}' || c == '>'
}

func isHTMLTagNameByte3502(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-'
}

// parseHTMLTagWrappedToken3502 parses one Base64 token wrapped in matched
// HTML/XML tags (e.g. <b>QUtJ</b>, <span class="x">QTAw</span>,
// <b><i>MDBU</i></b>) in O(len) with zero allocations, while rejecting
// multi-word prose tags (<b>hello world</b>) and unmatched tags.
func parseHTMLTagWrappedToken3502(s string, pos int) (tok string, nextPos int, hasSlash, ok bool) {
	n := len(s)
	if pos >= n || s[pos] != '<' {
		return "", pos, false, false
	}
	var tagNamesBuf [maxHTMLTagNestDepth3502]string
	tagNames := tagNamesBuf[:0]
	i := pos
	for len(tagNames) < maxHTMLTagNestDepth3502 && i < n && s[i] == '<' {
		if i+2 >= n {
			break
		}
		c1 := s[i+1]
		if !((c1 >= 'a' && c1 <= 'z') || (c1 >= 'A' && c1 <= 'Z')) {
			break
		}
		nameEnd := i + 2
		for nameEnd < n && nameEnd-(i+1) < maxHTMLTagNameLen3502 && isHTMLTagNameByte3502(s[nameEnd]) {
			nameEnd++
		}
		if nameEnd >= n {
			break
		}
		afterName := s[nameEnd]
		if afterName != '>' && afterName != ' ' && afterName != '\t' {
			break
		}
		gt := nameEnd
		if afterName != '>' {
			limit := min(n, i+maxHTMLTagOpenLen3502)
			for gt < limit && s[gt] != '>' && s[gt] != '<' && s[gt] != '\n' && s[gt] != '\r' {
				gt++
			}
			if gt >= limit || s[gt] != '>' || s[gt-1] == '/' {
				break
			}
		}
		tagNames = append(tagNames, s[i+1:nameEnd])
		i = gt + 1
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
	}
	if len(tagNames) == 0 || i >= n {
		return "", pos, false, false
	}

	tokStart := i
	eqCount := 0
	sawEq := false
	for i < n && isEmbeddedBase64Byte(s[i]) {
		c := s[i]
		if c == '=' {
			sawEq = true
			eqCount++
			if eqCount > 2 {
				return "", pos, false, false
			}
		} else {
			if sawEq {
				return "", pos, false, false
			}
			if c == '/' {
				hasSlash = true
			}
		}
		i++
	}
	tokEnd := i
	if tokEnd == tokStart || eqCount == tokEnd-tokStart {
		return "", pos, false, false
	}

	for d := len(tagNames) - 1; d >= 0; d-- {
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		want := tagNames[d]
		if i+2+len(want) >= n || s[i] != '<' || s[i+1] != '/' {
			return "", pos, false, false
		}
		if !equalFoldASCII(s[i+2:i+2+len(want)], want) {
			return "", pos, false, false
		}
		j := i + 2 + len(want)
		for j < n && (s[j] == ' ' || s[j] == '\t') {
			j++
		}
		if j >= n || s[j] != '>' {
			return "", pos, false, false
		}
		i = j + 1
	}
	return s[tokStart:tokEnd], i, hasSlash, true
}

// unwrapHTMLTagLine3502 peels matched outer HTML/XML tag wrappers from a
// single trimmed multiline line (e.g. "<b>QUtJ</b>") when the inner content is
// a compact Base64 token.
func unwrapHTMLTagLine3502(s string) (string, bool) {
	if len(s) < 7 || s[0] != '<' || s[len(s)-1] != '>' {
		return s, false
	}
	tok, nextPos, _, ok := parseHTMLTagWrappedToken3502(s, 0)
	if !ok || nextPos != len(s) {
		return s, false
	}
	return tok, true
}

// isASCIIGridBorderLine3502 matches ASCII grid table border lines such as
// "+------+----+" or "+======+====+" (optionally prefixed by Markdown ">" quote
// markers) so multiline table scanning skips grid dividers without resetting
// accumulated column stacks.
func isASCIIGridBorderLine3502(rawLine string) bool {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	for lo < hi && rawLine[lo] == '>' {
		lo++
		for lo < hi && (rawLine[lo] == '>' || rawLine[lo] == ' ' || rawLine[lo] == '\t') {
			lo++
		}
	}
	if hi-lo < 3 {
		return false
	}
	first := rawLine[lo]
	if first != '+' && first != '|' {
		return false
	}
	hasPlus := false
	hasBar := false
	for i := lo; i < hi; i++ {
		switch rawLine[i] {
		case '+':
			hasPlus = true
		case '-', '=':
			hasBar = true
		case '|', ' ', '\t':
		default:
			return false
		}
	}
	return hasPlus && hasBar
}

// splitMultilineTSVCells3502 extracts up to maxMultilineTableCols3464
// tab-separated columns from rawLine while preserving zero-FP behavior on
// tab-indented source code.
func splitMultilineTSVCells3502(rawLine string, cells *[maxMultilineTableCols3464]string) (count int, isTable bool, overflowHasB64 bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	for lo < hi && rawLine[lo] == '>' {
		lo++
		for lo < hi && (rawLine[lo] == '>' || rawLine[lo] == ' ' || rawLine[lo] == '\t') {
			lo++
		}
	}
	if lo >= hi {
		return 0, false, false
	}
	rest := rawLine[lo:hi]
	firstTab := strings.IndexByte(rest, '\t')
	if firstTab < 0 {
		return 0, false, false
	}
	rn := len(rest)
	for segStart, pos := 0, firstTab; ; {
		s, e := segStart, pos
		if s < e && (rest[s] == ' ' || rest[e-1] == ' ') {
			for s < e && rest[s] == ' ' {
				s++
			}
			for e > s && rest[e-1] == ' ' {
				e--
			}
		}
		cell := rest[s:e]
		if count < maxMultilineTableCols3464 {
			cells[count] = cell
			count++
		} else if cell != "" && !isTableAlignmentCell3445(cell) {
			if u := stripMultilineLineWrapperFast3432(cell); !isMultilineRuleSeparator3366(u) && isCompactBase64Token(u) &&
				!(strings.IndexByte(u, '/') >= 0 && (isMediaTypeShape(u) || looksLikeBenignSlashToken(u))) {
				overflowHasB64 = true
			}
		}
		if pos >= rn {
			break
		}
		for segStart, pos = pos+1, pos+1; pos < rn && rest[pos] != '\t'; pos++ {
		}
	}
	return count, count >= 2, overflowHasB64
}

// findPascalSuffix3502 locates any leading benign 2-word technical PascalCase
// or HTTP header prefix (P0-2 R2_pascal_semis) and counts technical PascalCase
// tokens without capturing full in a callback (zero slice heap escape).
func findPascalSuffix3502(full []string) (leadEnd, tailLen, pascalCount int) {
	n := len(full)
	if n < 3 || n > maxInterleavedInspectLen3502 {
		return 0, 0, 0
	}
	for _, tok := range full {
		if isBenignTwoWordTechPascal3464(tok) {
			pascalCount++
		}
	}
	if pascalCount == 0 {
		return 0, 0, 0
	}
	for leadEnd < n && (isBenignTwoWordTechPascal3464(full[leadEnd]) ||
		isHyphenatedTitleCaseHeaderName3445(full[leadEnd])) {
		leadEnd++
	}
	if leadEnd > 0 && n-leadEnd >= 2 {
		tailLen = sumTokenLens3432(full[leadEnd:])
	}
	return leadEnd, tailLen, pascalCount
}

// filterPascalInterleaved3502 extracts non-PascalCase tokens from runs with
// >=2 interleaved technical PascalCase decoys (P0-2 R2_pascal_interleave).
func filterPascalInterleaved3502(full []string, leadEnd int) ([]string, int, bool) {
	n := len(full)
	filtered := make([]string, 0, n)
	filtLen := 0
	for _, tok := range full {
		if isBenignTwoWordTechPascal3464(tok) || isHyphenatedTitleCaseHeaderName3445(tok) {
			continue
		}
		filtered = append(filtered, tok)
		filtLen += len(tok)
	}
	if len(filtered) < 2 || len(filtered) >= n || filtLen < 12 ||
		(leadEnd > 0 && len(filtered) == n-leadEnd) {
		return nil, 0, false
	}
	return filtered, filtLen, true
}

// Compile-time 256-byte bitflag lookup table for detectTokenAndAssignmentSecretsLarge3464:
// 0=non-word, 1=lower/digit, 2=upper, 4='.', 8='-', 16='_'.
const (
	twLowerDigit3502 byte = 1
	twUpper3502      byte = 2
	twDot3502        byte = 4
	twDash3502       byte = 8
	twUnder3502      byte = 16
)

const tokenWordClass3502 = "" +
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x08\x04\x00" + // 0x20..0x2f ('-':8, '.':4)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00\x00" + // 0x30..0x3f ('0'..'9':1)
	"\x00\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02" + // 0x40..0x4f ('A'..'O':2)
	"\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x00\x00\x00\x00\x10" + // 0x50..0x5f ('P'..'Z':2, '_':16)
	"\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f ('a'..'o':1)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00" + // 0x70..0x7f ('p'..'z':1)
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff

// Compile-time 256-byte class table for appendEmbeddedBase64InspectionSlots:
// 0=non-b64, 1=lower/digit, 2=upper, 3='/', 4='-', 5='_', 6='+', 7='='.
const (
	ebOther3502      byte = 0
	ebLowerDigit3502 byte = 1
	ebUpper3502      byte = 2
	ebSlash3502      byte = 3
	ebDash3502       byte = 4
	ebUnder3502      byte = 5
	ebPlus3502       byte = 6
	ebEq3502         byte = 7
)

const embB64Class3502 = "" +
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x06\x00\x04\x00\x03" + // 0x20..0x2f ('+':6, '-':4, '/':3)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x07\x00\x00" + // 0x30..0x3f ('0'..'9':1, '=':7)
	"\x00\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02" + // 0x40..0x4f ('A'..'O':2)
	"\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x00\x00\x00\x00\x05" + // 0x50..0x5f ('P'..'Z':2, '_':5)
	"\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f ('a'..'o':1)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00" + // 0x70..0x7f ('p'..'z':1)
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff

// mixedLowerRunCanDecodeFast3502 is a zero-raceread leaf prefilter operating
// directly on raw[runStart:runEnd] (pure lowercase+digit chunks with mixed
// separators, zero uppercase, zero '='). It checks start=0 plus up to 3 chunk
// boundary skips, validating up to 4 Base64 quanta for binary file magic or
// strict UTF-8 validity in stack registers (0 raceread, 0 allocations).
func mixedLowerRunCanDecodeFast3502(raw string, runStart, runEnd int) bool {
	pos := runStart
	for attempt := 0; attempt <= 3 && pos < runEnd; attempt++ {
		if attempt > 0 {
			for pos < runEnd && mixedChunkByteClass3502[raw[pos]] == mcAlnum3502 {
				pos++
			}
			for pos < runEnd && mixedChunkByteClass3502[raw[pos]] != mcAlnum3502 {
				pos++
			}
			if runEnd-pos < 12 {
				break
			}
		}
		c0 := raw[pos]
		if c0 >= 'g' && c0 <= 'v' {
			continue
		}
		var q0, q1, q2, q3 byte
		got, quanta, needCont := 0, 0, 0
		validUTF8 := true
		for j := pos; j < runEnd && quanta < 4; j++ {
			ch := raw[j]
			if mixedChunkByteClass3502[ch] != mcAlnum3502 {
				continue
			}
			v := b64ValConst3502[ch]
			if v >= 64 {
				validUTF8 = false
				break
			}
			switch got {
			case 0:
				q0, got = v, 1
				continue
			case 1:
				q1, got = v, 2
				continue
			case 2:
				q2, got = v, 3
				continue
			default:
				q3, got = v, 0
			}
			b0 := (q0 << 2) | (q1 >> 4)
			b1 := ((q1 & 0x0f) << 4) | (q2 >> 2)
			b2 := ((q2 & 0x03) << 6) | q3
			if quanta == 0 && ((b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
				(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
				(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
				(b0 == 0x7f && b1 == 'E')) {
				return true
			}
			for k := 0; k < 3; k++ {
				b := b2
				if k == 0 {
					b = b0
				} else if k == 1 {
					b = b1
				}
				if needCont > 0 {
					if b < 0x80 || b > 0xbf {
						validUTF8 = false
						break
					}
					needCont--
				} else if b >= 0x80 {
					if b < 0xc2 || b > 0xf4 {
						validUTF8 = false
						break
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
			if !validUTF8 {
				break
			}
			quanta++
		}
		if validUTF8 && quanta > 0 {
			return true
		}
	}
	return false
}

// skipRepeatedMixedRun3502 accelerates large single-line repeating benign
// mixed-delimiter streams (such as 500 KiB of repeating "a+b+c " chains) after
// a clean capacity flush by locating the exact repeating unit via LastIndex on
// a 16-byte anchor and skipping consecutive copies via uninstrumented SIMD
// string equality while preserving the final copy for any trailing secret.
func skipRepeatedMixedRun3502(raw string, runStart, pos int) int {
	n := len(raw)
	if pos-runStart < 32 || pos+16 > n {
		return pos
	}
	anchor := raw[pos : pos+16]
	idx := strings.LastIndex(raw[runStart:pos], anchor)
	if idx < 0 {
		return pos
	}
	patStart := runStart + idx
	patLen := pos - patStart
	if patLen < 2 || pos+patLen > n {
		return pos
	}
	pat := raw[patStart:pos]
	if raw[pos:pos+patLen] != pat {
		return pos
	}
	next := pos + patLen
	reps := 1
	for next+patLen <= n && raw[next:next+patLen] == pat {
		next += patLen
		reps++
	}
	if reps < 4 {
		return pos
	}
	return next - patLen
}

// probeMixedKeepB64Sep3502 is kept out of flushMixedAlnumWindow3502 so its
// 1 KiB span array is only allocated on stack when a non-lowercase run has
// both literal Base64 separators ('+'/'/'/'-'/'_') and delimiter punctuation.
func probeMixedKeepB64Sep3502(
	raw string,
	runStart, runEnd int,
	hasEq, isBenignStructured bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
	chargedBenign, chargedNonBenign *bool,
) bool {
	var b64Spans [maxMixedDelimRunSpans3502]uint64
	nb := 0
	firstNB, lastNB := -1, -1
	for i := runStart; i < runEnd && nb < len(b64Spans); {
		cls := mixedChunkByteClass3502[raw[i]]
		if cls != mcAlnum3502 && cls != mcB64Sep3502 {
			i++
			continue
		}
		s := i
		for i < runEnd {
			c2 := mixedChunkByteClass3502[raw[i]]
			if c2 != mcAlnum3502 && c2 != mcB64Sep3502 {
				break
			}
			i++
		}
		if i < runEnd && raw[i] == '=' {
			eqEnd := i
			for eqEnd < runEnd && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 && eqEnd == runEnd {
				i = eqEnd
			}
		}
		b64Spans[nb] = (uint64(s) << 32) | uint64(i)
		if !isMixedChunkBenignToken3502(raw[s:i]) {
			if firstNB < 0 {
				firstNB = nb
			}
			lastNB = nb
		}
		nb++
	}
	if nb < 2 {
		return false
	}
	bTrimEnd := nb
	if !hasEq {
		for bTrimEnd > 2 {
			sp := b64Spans[bTrimEnd-1]
			tok := raw[int(sp>>32):int(uint32(sp))]
			if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
				bTrimEnd--
				continue
			}
			break
		}
	}
	bTrimStart := 0
	for bTrimStart < bTrimEnd-1 {
		sp := b64Spans[bTrimStart]
		tok := raw[int(sp>>32):int(uint32(sp))]
		if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
			bTrimStart++
			continue
		}
		break
	}
	if inspectMixedAlnumRange3502(raw, b64Spans[:nb], 0, nb, false, isBenignStructured, depth, trusted, slots, st, chargedBenign, chargedNonBenign) {
		return true
	}
	if (bTrimStart > 0 || bTrimEnd < nb) &&
		inspectMixedAlnumRange3502(raw, b64Spans[:nb], bTrimStart, bTrimEnd, false, false, depth, trusted, slots, st, chargedBenign, chargedNonBenign) {
		return true
	}
	if firstNB >= 0 && (firstNB > 0 || lastNB < nb-1) {
		nbEnd := lastNB + 1
		return inspectMixedAlnumRange3502(raw, b64Spans[:nb], firstNB, nbEnd, false, false, depth, trusted, slots, st, chargedBenign, chargedNonBenign) ||
			(firstNB > 0 && inspectMixedAlnumRange3502(raw, b64Spans[:nb], firstNB-1, nbEnd, false, false, depth, trusted, slots, st, chargedBenign, chargedNonBenign)) ||
			(nbEnd < nb && inspectMixedAlnumRange3502(raw, b64Spans[:nb], firstNB, nbEnd+1, false, false, depth, trusted, slots, st, chargedBenign, chargedNonBenign))
	}
	return false
}
