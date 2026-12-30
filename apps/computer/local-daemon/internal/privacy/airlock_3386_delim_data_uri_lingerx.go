package privacy

import (
	"mime"
	"strings"
	"unicode/utf8"
)

const (
	maxMultilinePrefixRounds3386 = 16
	multilinePrefixComment3386   = uint16(6)
)

func hasPercentAlnum3386(s string) bool {
	for i := 0; i+1 < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			return false
		}
		pos := i + rel
		if pos+1 < len(s) && isAlphaNum(s[pos+1]) {
			return true
		}
		i = pos + 1
	}
	return false
}

func hasMalformedPercentAlnum3386(s string) bool {
	for i := 0; i+1 < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			return false
		}
		pos := i + rel
		if _, ok := decodePercentOctet(s, pos); ok {
			i = pos + 3
			continue
		}
		if pos+1 < len(s) && isAlphaNum(s[pos+1]) {
			return true
		}
		i = pos + 1
	}
	return false
}

func findDoubleNewline3386(s string, start int) int {
	n := len(s)
	for i := start; i < n; i++ {
		if s[i] == '\n' {
			if i+1 < n && s[i+1] == '\n' {
				return i
			}
			if i+2 < n && s[i+1] == '\r' && s[i+2] == '\n' {
				return i
			}
		} else if s[i] == '\r' {
			if i+1 < n && s[i+1] == '\r' {
				return i
			}
			if i+3 < n && s[i+1] == '\n' && s[i+2] == '\r' && s[i+3] == '\n' {
				return i
			}
		}
	}
	return n
}

// inspectSpacedPlainDataURICandidates3386 inspects non-base64 data: URIs that
// contain internal spaces even when preceded by text or followed by another
// data: URI (e.g. "Note: data:text/plain,hello %41..." or "data:...,a %41... data:...,ok").
func inspectSpacedPlainDataURICandidates3386(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	n := len(raw)
	checked := 0
	for i := 0; i+5 < n && checked < maxDataURICandidatesPerString3338; {
		next := findNextDataSchemeASCII3338(raw, i)
		if next < 0 || next+5 >= n {
			break
		}
		i = next
		if i > 0 && isAlphaNum(raw[i-1]) {
			i++
			continue
		}
		wsPos := findFirstASCIIWhitespaceSIMD3338(raw, i+5)
		if wsPos >= n {
			break
		}
		commaRel := strings.IndexByte(raw[i+5:wsPos], ',')
		if commaRel < 0 {
			i = wsPos + 1
			continue
		}
		hdr := raw[i+5 : i+5+commaRel]
		if headerHasBase64Token(hdr) {
			i = wsPos + 1
			continue
		}
		spanEnd := findDoubleNewline3386(raw, wsPos)
		searchPos := wsPos
		for searchPos < spanEnd {
			nextURI := findNextDataSchemeASCII3338(raw, searchPos)
			if nextURI < 0 || nextURI >= spanEnd {
				break
			}
			if nextURI == 0 || !isAlphaNum(raw[nextURI-1]) {
				spanEnd = nextURI
				break
			}
			searchPos = nextURI + 1
		}
		if i > 0 {
			closeDelim := matchingClosingWrapper(raw[i-1])
			if closeDelim == 0 {
				switch raw[i-1] {
				case '[':
					closeDelim = ']'
				case '{':
					closeDelim = '}'
				}
			}
			if closeDelim != 0 {
				if relClose := strings.IndexByte(raw[wsPos:spanEnd], closeDelim); relClose >= 0 {
					spanEnd = wsPos + relClose
				}
			}
		}
		tail := raw[wsPos:spanEnd]
		if !hasPercentAlnum3386(tail) {
			i = spanEnd
			continue
		}
		span := strings.TrimRight(raw[i:spanEnd], " \t\r\n")
		if len(span) <= wsPos-i {
			i = spanEnd
			continue
		}
		checked++
		fullCand := inspectionDataURICandidate{raw: span}
		if trusted != nil && exceedsDoublePercentAmplification3338(fullCand.raw) {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			if trusted(strictFastAbortEligibleQueryKind, "") {
				trusted(strictDoSAbortedRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		inspectSingleDataURISlotDepth(fullCand, depth, trusted, slots)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
		i = spanEnd
	}
}

// decodeLargeBase64DataURI3386 accelerates >8 KiB base64 data: URI decoding
// using SIMD pathUnescapeFast3338 and returns handled=true when the header
// contains a base64 token, avoiding slow byte-by-byte stdlib url.PathUnescape
// and multi-copy invalid-percent variant expansion under -race.
func decodeLargeBase64DataURI3386(raw string) (decoded []byte, ok bool, handled bool) {
	if !isDataURI(raw) {
		return nil, false, false
	}
	trimmed := strings.TrimSpace(raw)
	header, payload, found := strings.Cut(trimmed[5:], ",")
	if !found || !headerHasBase64Token(header) {
		return nil, false, false
	}
	parts := strings.Split(header, ";")
	mediaType := strings.TrimSpace(parts[0])
	encoded := equalFoldASCII(mediaType, "base64")
	if encoded {
		mediaType = ""
	}
	params := []string{mediaType}
	for _, part := range parts[1:] {
		token := strings.TrimSpace(part)
		if equalFoldASCII(token, "base64") {
			if encoded {
				return nil, false, true
			}
			encoded = true
			continue
		}
		if token == "" || strings.IndexByte(token, '=') < 0 {
			return nil, false, true
		}
		params = append(params, token)
	}
	if !encoded {
		return nil, false, false
	}
	if mediaType != "" {
		if _, _, err := mime.ParseMediaType(strings.Join(params, ";")); err != nil {
			return nil, false, true
		}
	}
	unescaped, validPct := pathUnescapeFast3338(payload)
	if !validPct {
		return nil, false, true
	}
	dec, decOK := decodeBoundedBase64(unescaped)
	return dec, decOK, true
}

// fastAbortLargeMalformedDataURI3386 short-circuits >8 KiB malformed data:
// URIs (invalid %ZZ escapes or invalid/non-auditable Base64) in Strict mode
// when fast-abort is eligible, keeping non-Strict, DecisionResolver, and
// LocalClassifier paths intact.
func fastAbortLargeMalformedDataURI3386(raw string, trusted opaqueTokenChecker) bool {
	if len(raw) <= largeDecodedPercentFixpointThresh3338 || trusted == nil {
		return false
	}
	if !trusted(strictFastAbortEligibleQueryKind, "") {
		return false
	}
	trusted(strictDataURIRecordKind, "data_uri")
	trusted(strictDoSAbortedRecordKind, "data_uri")
	return true
}

// stripSingleMultilinePrefix3386 peels one Markdown, list, checkbox, Unicode
// bullet, alphabetic list (a) / b. ), SQL/Lua comment (-- ), or code line
// prefix so layered and mixed multiline prefixes reassemble cleanly.
func stripSingleMultilinePrefix3386(leftTrimmed string, activeKind uint16) (rest string, kind uint16) {
	if leftTrimmed == "" {
		return "", multilinePrefixNone3378
	}
	trimmed := strings.TrimRight(leftTrimmed, " \t")
	// Markdown task-list checkbox prefix: "[ ] ", "[x] ", "[X] ".
	if len(leftTrimmed) >= 4 && leftTrimmed[0] == '[' && leftTrimmed[2] == ']' &&
		(leftTrimmed[1] == ' ' || leftTrimmed[1] == 'x' || leftTrimmed[1] == 'X') &&
		(leftTrimmed[3] == ' ' || leftTrimmed[3] == '\t') {
		return strings.Trim(leftTrimmed[4:], " \t"), multilinePrefixList3378
	}
	// SQL/Lua/Haskell comment prefix: "-- " / "--- " followed by whitespace.
	if len(leftTrimmed) >= 3 && leftTrimmed[0] == '-' && leftTrimmed[1] == '-' {
		i := 2
		for i < len(leftTrimmed) && leftTrimmed[i] == '-' {
			i++
		}
		if i < len(leftTrimmed) && (leftTrimmed[i] == ' ' || leftTrimmed[i] == '\t') {
			return strings.Trim(leftTrimmed[i:], " \t"), multilinePrefixComment3386
		}
	}
	// Unicode bullet / dash prefixes (U+2022, U+25E6, U+25AA, U+25B8, U+2023, U+2013, U+2014).
	if leftTrimmed[0] >= 0x80 {
		r, size := utf8.DecodeRuneInString(leftTrimmed)
		if r == '\u2022' || r == '\u25e6' || r == '\u25aa' || r == '\u25b8' || r == '\u2023' || r == '\u2013' || r == '\u2014' {
			if size < len(leftTrimmed) && (leftTrimmed[size] == ' ' || leftTrimmed[size] == '\t') {
				return strings.Trim(leftTrimmed[size+1:], " \t"), multilinePrefixList3378
			}
			if size == len(trimmed) && activeKind == multilinePrefixList3378 {
				return "", multilinePrefixList3378
			}
		}
	}
	// Alphabetic list markers: a) , b) , A. , ii)  (1..3 ASCII letters + ')'/'.' + space).
	c0 := leftTrimmed[0]
	if (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') {
		i := 1
		for i < len(leftTrimmed) && i < 3 && ((leftTrimmed[i] >= 'a' && leftTrimmed[i] <= 'z') || (leftTrimmed[i] >= 'A' && leftTrimmed[i] <= 'Z')) {
			i++
		}
		if i < len(leftTrimmed) && (leftTrimmed[i] == ')' || leftTrimmed[i] == '.') &&
			i+1 < len(leftTrimmed) && (leftTrimmed[i+1] == ' ' || leftTrimmed[i+1] == '\t') {
			return strings.Trim(leftTrimmed[i+2:], " \t"), multilinePrefixList3378
		}
	}
	return stripSingleMultilinePrefix3378(leftTrimmed, activeKind)
}

// stripMultilinePrefix3386 strips up to maxMultilinePrefixRounds3386 layered
// prefixes and reports whether any prefix was present so alternating prefixes
// (e.g. "> " and "- ") join seamlessly while unprefixed lines stay separated.
func stripMultilinePrefix3386(rawLine string, activeHasPrefix bool) (rest string, hasPrefix bool) {
	cur := strings.TrimLeft(strings.TrimRight(rawLine, "\r"), " \t")
	if cur == "" {
		return "", false
	}
	activeHint := multilinePrefixNone3378
	if activeHasPrefix {
		activeHint = multilinePrefixList3378
	}
	for round := 0; round < maxMultilinePrefixRounds3386 && cur != ""; round++ {
		next, kind := stripSingleMultilinePrefix3386(cur, activeHint)
		if kind == multilinePrefixNone3378 {
			break
		}
		hasPrefix = true
		activeHint = kind
		cur = strings.TrimLeft(next, " \t")
	}
	return strings.TrimRight(cur, " \t"), hasPrefix
}

// stripMultilineLineWrapper3386 unwraps per-line trailing comma/semicolon and
// matching quote/bracket/markdown wrappers (e.g. "QUtJ",\n"QTAw",\n or
// QUtJ,\nQTAw,\n) when the unwrapped token is compact Base64.
func stripMultilineLineWrapper3386(trimmed string) string {
	s := trimmed
	if len(s) >= 2 && (s[len(s)-1] == ',' || s[len(s)-1] == ';') {
		cand := strings.TrimRight(s[:len(s)-1], " \t")
		if cand != "" {
			s = cand
		}
	}
	if len(s) >= 4 && strings.HasPrefix(s, `\"`) && strings.HasSuffix(s, `\"`) {
		if inner := s[2 : len(s)-2]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 4 && ((strings.HasPrefix(s, "**") && strings.HasSuffix(s, "**")) ||
		(strings.HasPrefix(s, "~~") && strings.HasSuffix(s, "~~"))) {
		if inner := s[2 : len(s)-2]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 7 && ((strings.HasPrefix(s, "\u201c") && strings.HasSuffix(s, "\u201d")) ||
		(strings.HasPrefix(s, "\u2018") && strings.HasSuffix(s, "\u2019"))) {
		if inner := s[3 : len(s)-3]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 3 {
		open, closeB := s[0], s[len(s)-1]
		paired := (open == '"' && closeB == '"') ||
			(open == '\'' && closeB == '\'') ||
			(open == '`' && closeB == '`') ||
			(open == '(' && closeB == ')') ||
			(open == '[' && closeB == ']') ||
			(open == '{' && closeB == '}') ||
			(open == '<' && closeB == '>') ||
			(open == '*' && closeB == '*') ||
			(open == '~' && closeB == '~')
		if paired {
			if inner := s[1 : len(s)-1]; inner != "" && isCompactBase64Token(inner) {
				if !(open == '<' && isAllLowerHTMLCloseTag3386(inner)) {
					return inner
				}
			}
		}
	}
	return s
}

func isAllLowerHTMLCloseTag3386(tok string) bool {
	if len(tok) < 2 || tok[0] != '/' {
		return false
	}
	for i := 1; i < len(tok); i++ {
		c := tok[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return tok[1] >= 'a' && tok[1] <= 'z'
}

type singleLineWrapperPair3386 struct {
	open     string
	close    string
	isAngle  bool
	isSingle bool
}

var extraSingleLineWrappers3386 = [...]singleLineWrapperPair3386{
	{open: "(", close: ")"},
	{open: "[", close: "]"},
	{open: "{", close: "}"},
	{open: "<", close: ">", isAngle: true},
	{open: "**", close: "**"},
	{open: "*", close: "*", isSingle: true},
	{open: "~~", close: "~~"},
	{open: "~", close: "~", isSingle: true},
	{open: `\"`, close: `\"`},
	{open: `\'`, close: `\'`},
	{open: "\u201c", close: "\u201d"},
	{open: "\u2018", close: "\u2019"},
}

func scanWrappedRuns3386(raw string, budgetExhausted *bool, flushWithTrim func([]string, int)) {
	if !strings.ContainsAny(raw, "([<*{|~\\") && !strings.Contains(raw, "\u201c") && !strings.Contains(raw, "\u2018") {
		return
	}
	n := len(raw)
	for _, pair := range extraSingleLineWrappers3386 {
		if *budgetExhausted || !strings.Contains(raw, pair.open) {
			continue
		}
		openLen := len(pair.open)
		closeLen := len(pair.close)
		var runBacking [16]string
		run := runBacking[:0]
		runBytes := 0
		for i := 0; i < n; {
			c := raw[i]
			if c == ' ' || c == '\t' || c == ',' || c == ';' || c == '|' {
				i++
				continue
			}
			if i+openLen <= n && raw[i:i+openLen] == pair.open {
				if pair.isSingle && i+openLen < n && raw[i+openLen] == pair.open[0] {
					if len(run) > 0 {
						flushWithTrim(run, runBytes)
						run = run[:0]
						runBytes = 0
					}
					i += 2
					continue
				}
				start := i + openLen
				end := start
				for end < n && raw[end] != '\n' && raw[end] != '\r' {
					if end+closeLen <= n && raw[end:end+closeLen] == pair.close {
						break
					}
					end++
				}
				if end+closeLen <= n && raw[end:end+closeLen] == pair.close {
					tok := raw[start:end]
					if isCompactBase64Token(tok) && !isMultilineRuleSeparator3366(tok) &&
						!isCodeCommentOrOperatorToken3366(tok) &&
						!(pair.isAngle && isAllLowerHTMLCloseTag3386(tok)) &&
						!(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
						i = end + closeLen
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
				i = end
				if i == start {
					i++
				}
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

func scanEqualsDelimitedRuns3386(raw string, budgetExhausted *bool, flushWithTrim func([]string, int)) {
	if *budgetExhausted || strings.IndexByte(raw, '=') < 0 {
		return
	}
	isEqBase64Byte := func(c byte) bool {
		return c != '=' && isEmbeddedBase64Byte(c)
	}
	var runBacking [16]string
	run := runBacking[:0]
	runBytes := 0
	n := len(raw)
	for i := 0; i < n; {
		c := raw[i]
		if c == '\n' || c == '\r' {
			if len(run) > 0 {
				flushWithTrim(run, runBytes)
				run = run[:0]
				runBytes = 0
			}
			i++
			continue
		}
		if c == ' ' || c == '\t' {
			if len(run) > 0 {
				flushWithTrim(run, runBytes)
				run = run[:0]
				runBytes = 0
			}
			i++
			continue
		}
		if !isEqBase64Byte(c) {
			if len(run) > 0 {
				flushWithTrim(run, runBytes)
				run = run[:0]
				runBytes = 0
			}
			i++
			continue
		}
		start := i
		for i < n && isEqBase64Byte(raw[i]) {
			i++
		}
		tok := raw[start:i]
		// Check trailing '=': either padding at end of run or single '=' separator.
		look := i
		for look < n && (raw[look] == ' ' || raw[look] == '\t') {
			look++
		}
		if look < n && raw[look] == '=' {
			eqEnd := look
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			afterEq := eqEnd
			for afterEq < n && (raw[afterEq] == ' ' || raw[afterEq] == '\t') {
				afterEq++
			}
			// Trailing '=' / '==' not followed by another Base64 chunk -> Base64 padding!
			if eqEnd-look <= 2 && look == i && (afterEq >= n || !isEqBase64Byte(raw[afterEq])) {
				padded := raw[start:eqEnd]
				if len(run) > 0 && isCompactBase64Token(padded) &&
					!(strings.ContainsRune(padded, '/') && (isMediaTypeShape(padded) || looksLikeBenignSlashToken(padded))) {
					run = append(run, padded)
					runBytes += len(padded)
				}
				if len(run) > 0 {
					flushWithTrim(run, runBytes)
					run = run[:0]
					runBytes = 0
				}
				i = eqEnd
				continue
			}
			if eqEnd-look == 1 && afterEq < n && isEqBase64Byte(raw[afterEq]) {
				if isCompactBase64Token(tok) && !isMultilineRuleSeparator3366(tok) &&
					!isCodeCommentOrOperatorToken3366(tok) &&
					!(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
					run = append(run, tok)
					runBytes += len(tok)
					i = afterEq
					continue
				}
			}
		}
		if len(run) > 0 {
			if isCompactBase64Token(tok) && !isMultilineRuleSeparator3366(tok) &&
				!isCodeCommentOrOperatorToken3366(tok) &&
				!(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
				run = append(run, tok)
				runBytes += len(tok)
			}
			flushWithTrim(run, runBytes)
			run = run[:0]
			runBytes = 0
		}
	}
	if len(run) > 0 {
		flushWithTrim(run, runBytes)
	}
}

func delimBit3386(c byte) uint8 {
	switch c {
	case ',':
		return 1 << 0
	case ';':
		return 1 << 1
	case '|':
		return 1 << 2
	case '.':
		return 1 << 3
	case ':':
		return 1 << 4
	case '\\':
		return 1 << 5
	case '=':
		return 1 << 6
	default:
		return 0
	}
}

func scanMixedDelimiterRuns3386(raw string, budgetExhausted *bool, flushWithTrim func([]string, int)) {
	if *budgetExhausted {
		return
	}
	var presentMask uint8
	for _, d := range []byte{',', ';', '|', '.', ':', '\\', '='} {
		if strings.IndexByte(raw, d) >= 0 {
			presentMask |= delimBit3386(d)
		}
	}
	// Only run mixed-delimiter pass when >= 2 distinct delimiters appear in raw.
	if presentMask&(presentMask-1) == 0 {
		return
	}
	isMixedTokByte := func(c byte) bool {
		return c != '=' && isEmbeddedBase64Byte(c)
	}
	var runBacking [16]string
	run := runBacking[:0]
	runBytes := 0
	var usedMask uint8
	needDelim := false
	flushMixed := func() {
		if len(run) >= 2 && usedMask&(usedMask-1) != 0 {
			flushWithTrim(run, runBytes)
		}
		run = run[:0]
		runBytes = 0
		usedMask = 0
		needDelim = false
	}

	n := len(raw)
	for i := 0; i < n; {
		c := raw[i]
		if c == '\n' || c == '\r' {
			flushMixed()
			i++
			continue
		}
		if needDelim {
			look := i
			for look < n && (raw[look] == ' ' || raw[look] == '\t') {
				look++
			}
			if look < n {
				bit := delimBit3386(raw[look])
				if bit != 0 {
					if raw[look] == '.' && look != i {
						flushMixed()
						i = look + 1
						continue
					}
					next := look + 1
					if raw[look] != '.' {
						for next < n && (raw[next] == ' ' || raw[next] == '\t') {
							next++
						}
					}
					usedMask |= bit
					needDelim = false
					i = next
					continue
				}
			}
			flushMixed()
			i = look
			if i == n || (i < n && !isMixedTokByte(raw[i])) {
				i++
			}
			continue
		}
		if c == ' ' || c == '\t' {
			i++
			continue
		}
		if !isMixedTokByte(c) {
			flushMixed()
			i++
			continue
		}
		start := i
		for i < n && isMixedTokByte(raw[i]) {
			i++
		}
		tok := raw[start:i]
		// Attach trailing '=' / '==' Base64 padding when not followed by another Base64 char.
		hasTrailPad := false
		if i < n && raw[i] == '=' {
			eqEnd := i
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 && (eqEnd >= n || !isMixedTokByte(raw[eqEnd])) {
				tok = raw[start:eqEnd]
				i = eqEnd
				hasTrailPad = true
			}
		}
		if !isCompactBase64Token(tok) || isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok) ||
			(strings.ContainsRune(tok, '/') && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
			flushMixed()
			continue
		}
		if len(run) == 0 && !hasTrailPad {
			look := i
			for look < n && (raw[look] == ' ' || raw[look] == '\t') {
				look++
			}
			if look >= n || delimBit3386(raw[look]) == 0 || (raw[look] == '.' && look != i) {
				i = look
				if i < n && !isMixedTokByte(raw[i]) {
					i++
				}
				continue
			}
		}
		run = append(run, tok)
		runBytes += len(tok)
		if hasTrailPad {
			flushMixed()
			continue
		}
		needDelim = true
	}
	flushMixed()
}

// appendExtraDelimitedAndWrappedBase64Slots3386 scans additional single-line
// wrappers ((), [], {}, <>, *, **, ~, ~~, curly quotes, escaped quotes),
// single-line ':' / '\' / '=' delimiters, and mixed-delimiter sequences.
func appendExtraDelimitedAndWrappedBase64Slots3386(
	raw string,
	budgetExhausted *bool,
	flushWithTrim func([]string, int),
) {
	scanWrappedRuns3386(raw, budgetExhausted, flushWithTrim)
	for _, delim := range []byte{':', '\\'} {
		if *budgetExhausted || strings.IndexByte(raw, delim) < 0 {
			continue
		}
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
				next, ok := matchSingleLineDelim3378(raw, i, delim, true, false)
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
			if c == ' ' || c == '\t' {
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
			if len(run) == 0 {
				if next, ok := matchSingleLineDelim3378(raw, i, delim, true, false); !ok {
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
	scanEqualsDelimitedRuns3386(raw, budgetExhausted, flushWithTrim)
	scanMixedDelimiterRuns3386(raw, budgetExhausted, flushWithTrim)
}
