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
	unifiedDelimPrefilter3502    = ",;|.':\\=&!@#$?^<>~*%\t"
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
	if strings.IndexByte(rest, '\t') < 0 {
		return 0, false, false
	}
	for {
		tab := strings.IndexByte(rest, '\t')
		var seg string
		if tab < 0 {
			seg = rest
		} else {
			seg = rest[:tab]
		}
		cell := strings.Trim(seg, " ")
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
		if tab < 0 {
			break
		}
		rest = rest[tab+1:]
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
