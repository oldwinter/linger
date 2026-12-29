package privacy

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxPrintableRunsPerBlob       = 64
	maxPrintableRunTotalBytes     = 64 * 1024
	maxBinaryPrintableHeadBytes   = 128 * 1024
	maxBinaryPrintableTailBytes   = 64 * 1024
	minBinaryBase64AutoBlockBytes = 64
)

func isGitSHAShape(s string) bool {
	if len(s) != 40 {
		return false
	}
	var hasDigit, hasHexAlpha bool
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9':
			hasDigit = true
		case c >= 'a' && c <= 'f':
			hasHexAlpha = true
		default:
			return false
		}
	}
	return hasDigit && hasHexAlpha
}

func isHexDigestToken(s string) bool {
	switch len(s) {
	case 32, 40, 64, 96, 128:
	default:
		return false
	}
	var hasDigit, hasLower, hasUpper bool
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9':
			hasDigit = true
		case c >= 'a' && c <= 'f':
			hasLower = true
		case c >= 'A' && c <= 'F':
			hasUpper = true
		default:
			return false
		}
	}
	return hasDigit && (hasLower != hasUpper)
}

// isOrdinaryProseWord reports whether tok is a plain lowercase ([a-z]+) or
// Titlecase ([A-Z][a-z]+) ASCII word without digits, base64 symbols, or
// internal uppercase transitions.
func isOrdinaryProseWord(tok string) bool {
	if len(tok) == 0 || len(tok) > 64 {
		return false
	}
	c0 := tok[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return false
	}
	for i := 1; i < len(tok); i++ {
		c := tok[i]
		if c < 'a' || c > 'z' {
			return false
		}
	}
	return true
}

// isKnownUppercaseProseOrAcronym reports whether tok is a common uppercase
// English prose word or technical acronym that frequently follows an inline
// data: URI in normal prompts (e.g. "data:text/plain;base64,... JSON is ...").
func isKnownUppercaseProseOrAcronym(tok string) bool {
	switch tok {
	case "JSON", "YAML", "YML", "HTTP", "HTTPS", "HTML", "XHTML", "REST", "GRPC", "GRAPHQL",
		"TODO", "FIXME", "NOTE", "WARN", "INFO", "DEBUG", "ERROR",
		"API", "SDK", "CLI", "GUI", "UI", "UX", "URL", "URI", "URN",
		"SQL", "CSV", "TSV", "XML", "TOML", "INI", "ENV",
		"UTF8", "UTF16", "UTF32", "ASCII", "BASE64", "HEX", "UUID", "JWT",
		"TLS", "SSL", "SSH", "TCP", "UDP", "DNS", "IP",
		"TEXT", "CODE", "TEST", "DATA", "FILE", "PATH", "BODY", "HEAD",
		"POST", "GET", "PUT", "PATCH", "DELETE",
		"TRUE", "FALSE", "NULL", "NONE",
		"THIS", "THAT", "WITH", "FROM", "INTO",
		"AND", "FOR", "THE", "NOT", "YES", "NO", "OK", "OR", "IN", "ON", "TO", "OF", "IS", "AS", "BY", "AT", "IF",
		"ALL", "ANY", "END", "EOF", "SSE", "PDF", "PNG", "JPG", "JPEG", "GIF", "SVG", "WEBP", "ZIP", "GZIP", "TAR",
		"MCP", "LLM", "AI", "OS", "CPU", "GPU", "RAM", "SSD",
		"MD5", "SHA1", "SHA256", "SHA512", "HTTP1", "HTTP2", "HTTP3", "TLS12", "TLS13":
		return true
	default:
		return false
	}
}

// isAllUpperASCIIWord reports whether tok consists strictly of 2..16 uppercase
// ASCII letters ([A-Z]).
func isAllUpperASCIIWord(tok string) bool {
	if len(tok) < 2 || len(tok) > 16 {
		return false
	}
	for i := 0; i < len(tok); i++ {
		if tok[i] < 'A' || tok[i] > 'Z' {
			return false
		}
	}
	return true
}

// isPureASCIIWord reports whether tok consists strictly of ASCII letters.
func isPureASCIIWord(tok string) bool {
	if len(tok) == 0 || len(tok) > 64 {
		return false
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) {
			return false
		}
	}
	return true
}

// hasIrreversibleNonTextByte reports whether decoded bytes already contain a
// NUL, disallowed ASCII control byte, or invalid UTF-8 byte before the trailing
// 3-byte UTF-8 boundary, so appending more base64 bytes can never produce valid
// auditable text.
func hasIrreversibleNonTextByte(b []byte) bool {
	for _, c := range b {
		if c == 0 || (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			return true
		}
	}
	if len(b) <= 3 {
		return false
	}
	return !utf8.Valid(b[:len(b)-3])
}

func hasHighEntropyShapeSampled(token string, minEntropy float64) bool {
	if len(token) <= maxHighEntropyTokenLen {
		return hasHighEntropyShape(token, minEntropy)
	}
	if hasHighEntropyShape(token[:maxHighEntropyTokenLen], minEntropy) {
		return true
	}
	mid := (len(token) - maxHighEntropyTokenLen) / 2
	if hasHighEntropyShape(token[mid:mid+maxHighEntropyTokenLen], minEntropy) {
		return true
	}
	return hasHighEntropyShape(token[len(token)-maxHighEntropyTokenLen:], minEntropy)
}

func isHighEntropyCandidate3187(input string, start, end int, minLen int, minEntropy float64) bool {
	token := strings.TrimRight(input[start:end], ".")
	if len(token) < minLen {
		return false
	}
	if strings.Count(token, ".") >= 2 {
		return false
	}
	if isUUIDShape(token) || isGitSHAShape(token) || isUpperSnakeCaseIdentifier(token) {
		return false
	}
	if isBenignURLOrPathComponent(input, start, end, token) {
		return false
	}
	return hasHighEntropyShapeSampled(token, minEntropy)
}

func isBenignURLOrPathComponent(input string, start, end int, token string) bool {
	adjacentSlash := (start > 0 && input[start-1] == '/') || (end < len(input) && input[end] == '/')
	if !adjacentSlash {
		return false
	}
	if isBenignModelPathSegment(token) || isDatedProtocolTag(token) {
		return true
	}
	if start >= 3 && input[start-3:start] == "://" && isLowercaseDNSHostname(token) {
		return true
	}
	return isLowercaseBenignPathSlug(token)
}

func isLowercaseDNSHostname(s string) bool {
	if !strings.ContainsRune(s, '.') || len(s) > 253 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

func isLowercaseBenignPathSlug(s string) bool {
	if len(s) > 128 || !strings.ContainsAny(s, "-_.") {
		return false
	}
	runStart := 0
	for i := 0; i <= len(s); i++ {
		if i < len(s) {
			c := s[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
				continue
			}
			if c != '-' && c != '_' && c != '.' {
				return false
			}
		}
		seg := s[runStart:i]
		if len(seg) >= 20 {
			var hasAlpha, hasDigit bool
			for j := 0; j < len(seg); j++ {
				if seg[j] >= 'a' && seg[j] <= 'z' {
					hasAlpha = true
				} else {
					hasDigit = true
				}
			}
			if hasAlpha && hasDigit {
				return false
			}
		}
		runStart = i + 1
	}
	return true
}

func isKnownBenignFileExt(word string) bool {
	dotIdx := strings.LastIndexByte(word, '.')
	if dotIdx <= 0 || dotIdx >= len(word)-1 {
		return false
	}
	switch strings.ToLower(word[dotIdx+1:]) {
	case "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "java", "kt", "swift",
		"md", "json", "yaml", "yml", "toml", "txt", "html", "css", "xml", "csv", "sql",
		"png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "zip", "tar", "gz", "sh", "env":
		return true
	default:
		return false
	}
}

func isBenignPathSegmentToken(seg string) bool {
	if seg == "" {
		return true
	}
	if isOrdinaryProseWord(seg) || isUUIDShape(seg) || isGitSHAShape(seg) ||
		isBenignModelPathSegment(seg) || isDatedProtocolTag(seg) || isLowercaseBenignPathSlug(seg) {
		return true
	}
	if allASCIIBase10(seg) && len(seg) <= 10 {
		return true
	}
	if len(seg) < 16 {
		var hasUpper, hasLower, hasDigit bool
		for i := 0; i < len(seg); i++ {
			c := seg[i]
			switch {
			case c >= 'A' && c <= 'Z':
				hasUpper = true
			case c >= 'a' && c <= 'z':
				hasLower = true
			case c >= '0' && c <= '9':
				hasDigit = true
			case c == '-' || c == '_' || c == '.':
			default:
				return false
			}
		}
		if !(hasUpper && hasLower && hasDigit) {
			return true
		}
	}
	return false
}

func isBenignSlashPath(input string, start, end int, raw string) bool {
	if strings.ContainsAny(raw, "+=") {
		return false
	}
	wStart := start
	for wStart > 0 && !isASCIIWhitespace(input[wStart-1]) {
		wStart--
	}
	wEnd := end
	for wEnd < len(input) && !isASCIIWhitespace(input[wEnd]) {
		wEnd++
	}
	word := strings.Trim(input[wStart:wEnd], `"'<>()[],;`)
	if word == "" {
		return false
	}
	segs := strings.Split(strings.Trim(raw, "/"), "/")
	if len(segs) < 2 {
		return false
	}
	for _, seg := range segs {
		if !isBenignPathSegmentToken(seg) {
			return false
		}
	}
	if strings.Contains(word, "://") {
		if start >= 3 && input[start-3:start] == "://" && !strings.ContainsRune(segs[0], '.') {
			return false
		}
		return true
	}
	if strings.HasPrefix(word, "/") || strings.HasPrefix(word, "./") ||
		strings.HasPrefix(word, "../") || strings.HasPrefix(word, "~/") {
		return true
	}
	if isKnownBenignFileExt(word) {
		return true
	}
	return slashIdxHasDomainPrefix(word)
}

func slashIdxHasDomainPrefix(word string) bool {
	slashIdx := strings.IndexByte(word, '/')
	return slashIdx > 0 && strings.IndexByte(word[:slashIdx], '.') >= 0
}

func looksLikeBenignSlashToken(tok string) bool {
	if isCanonicalCleanMediaType(tok) || isMediaTypeShape(tok) {
		return true
	}
	parts := strings.Split(strings.Trim(tok, "/"), "/")
	if len(parts) < 2 {
		return false
	}
	for _, p := range parts {
		if !isBenignPathSegmentToken(p) {
			return false
		}
	}
	return true
}

func hasBinaryFileMagic(b []byte) bool {
	if len(b) < 3 {
		return false
	}
	switch {
	case bytes.HasPrefix(b, []byte("%PDF-")),
		bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")),
		bytes.HasPrefix(b, []byte{0xff, 0xd8, 0xff}),
		bytes.HasPrefix(b, []byte("GIF87a")),
		bytes.HasPrefix(b, []byte("GIF89a")),
		bytes.HasPrefix(b, []byte{'P', 'K', 0x03, 0x04}),
		bytes.HasPrefix(b, []byte{'P', 'K', 0x05, 0x06}),
		bytes.HasPrefix(b, []byte{'P', 'K', 0x07, 0x08}),
		bytes.HasPrefix(b, []byte{0x1f, 0x8b, 0x08}),
		bytes.HasPrefix(b, []byte{0x7f, 'E', 'L', 'F'}),
		bytes.HasPrefix(b, []byte{'M', 'Z', 0x90, 0x00}),
		bytes.HasPrefix(b, []byte{0xfe, 0xed, 0xfa, 0xce}),
		bytes.HasPrefix(b, []byte{0xfe, 0xed, 0xfa, 0xcf}),
		bytes.HasPrefix(b, []byte{0xce, 0xfa, 0xed, 0xfe}),
		bytes.HasPrefix(b, []byte{0xcf, 0xfa, 0xed, 0xfe}),
		bytes.HasPrefix(b, []byte{0xca, 0xfe, 0xba, 0xbe}),
		bytes.HasPrefix(b, []byte("SQLite format 3\x00")),
		bytes.HasPrefix(b, []byte{0xfd, '7', 'z', 'X', 'Z', 0x00}),
		bytes.HasPrefix(b, []byte{0x28, 0xb5, 0x2f, 0xfd}),
		bytes.HasPrefix(b, []byte{'7', 'z', 0xbc, 0xaf, 0x27, 0x1c}):
		return true
	}
	if len(b) >= 12 && bytes.HasPrefix(b, []byte("RIFF")) && bytes.Equal(b[8:12], []byte("WEBP")) {
		return true
	}
	if len(b) >= 4 && b[0] == 'B' && b[1] == 'Z' && b[2] == 'h' && b[3] >= '1' && b[3] <= '9' {
		return true
	}
	return false
}

func extractPrintableTextRuns(b []byte) []string {
	if len(b) == 0 {
		return nil
	}
	var slicesToScan [][]byte
	if len(b) <= maxBinaryPrintableHeadBytes+maxBinaryPrintableTailBytes {
		slicesToScan = [][]byte{b}
	} else {
		slicesToScan = [][]byte{
			b[:maxBinaryPrintableHeadBytes],
			b[len(b)-maxBinaryPrintableTailBytes:],
		}
	}
	var runs []string
	totalBytes := 0
	for _, chunk := range slicesToScan {
		runStart := -1
		flushRun := func(end int) {
			if runStart < 0 || end <= runStart {
				runStart = -1
				return
			}
			run := strings.TrimSpace(string(chunk[runStart:end]))
			runStart = -1
			if len(run) < 8 {
				return
			}
			if len(runs) >= maxPrintableRunsPerBlob || totalBytes >= maxPrintableRunTotalBytes {
				return
			}
			if totalBytes+len(run) > maxPrintableRunTotalBytes {
				run = run[:maxPrintableRunTotalBytes-totalBytes]
			}
			runs = append(runs, run)
			totalBytes += len(run)
		}
		for i := 0; i < len(chunk); {
			if len(runs) >= maxPrintableRunsPerBlob || totalBytes >= maxPrintableRunTotalBytes {
				break
			}
			c := chunk[i]
			if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
				if runStart < 0 {
					runStart = i
				}
				i++
				continue
			}
			if c >= 0x80 {
				r, size := utf8.DecodeRune(chunk[i:])
				if r != utf8.RuneError && size > 1 && unicode.IsPrint(r) {
					if runStart < 0 {
						runStart = i
					}
					i += size
					continue
				}
			}
			flushRun(i)
			i++
		}
		flushRun(len(chunk))
	}
	return runs
}

func isStrictOpaqueBinaryBase64(tok string, decoded []byte) bool {
	if len(decoded) == 0 || isValidAuditableTextBytes(decoded) {
		return false
	}
	compact := strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n':
			return -1
		default:
			return r
		}
	}, tok)
	if len(compact) < 12 {
		return false
	}
	if isOrdinaryProseWord(compact) || isUUIDShape(compact) || isGitSHAShape(compact) ||
		isHexDigestToken(compact) || isBenignModelPathSegment(compact) || isDatedProtocolTag(compact) {
		return false
	}
	hasMagic := hasBinaryFileMagic(decoded)
	if len(compact) <= 96 && isKnownProviderIDPrefixToken(compact) && !hasMagic {
		return false
	}
	if strings.ContainsRune(compact, '/') && !hasMagic && looksLikeBenignSlashToken(compact) {
		return false
	}
	if hasMagic {
		return true
	}
	if len(decoded) >= minBinaryBase64AutoBlockBytes && !isLowercaseBenignPathSlug(compact) && !isUpperSnakeCaseIdentifier(compact) {
		return true
	}
	hasNulOrBadUTF8 := bytes.IndexByte(decoded, 0) >= 0 || !utf8.Valid(decoded)
	if !hasNulOrBadUTF8 {
		return false
	}
	if strings.HasSuffix(compact, "=") && len(decoded) >= 8 {
		return true
	}
	if strings.ContainsAny(compact, "+/") && len(decoded) >= 16 && !looksLikeBenignSlashToken(compact) {
		return true
	}
	return false
}

func isUpperSnakeCaseIdentifier(s string) bool {
	if len(s) > 128 || strings.IndexByte(s, '_') < 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func inspectDecodedBase64Bytes(tok string, decoded []byte, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(decoded) == 0 {
		return
	}
	if isValidAuditableTextBytes(decoded) {
		if depth >= maxBase64DecodeDepth {
			if trusted != nil {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		text := string(decoded)
		appendReadOnlyTextSlot(text, false, slots)
		appendDecodedTextInspectionSlots(text, depth+1, trusted, slots)
		return
	}
	opaqueBinary := isStrictOpaqueBinaryBase64(tok, decoded)
	nestedTrusted := opaqueTokenChecker(nil)
	if opaqueBinary || hasBinaryFileMagic(decoded) {
		nestedTrusted = trusted
	}
	if opaqueBinary && trusted != nil {
		trusted(strictBinaryBase64RecordKind, "opaque_binary_base64")
	}
	for _, run := range extractPrintableTextRuns(decoded) {
		appendReadOnlyTextSlot(run, true, slots)
		if depth >= maxBase64DecodeDepth {
			continue
		}
		if containsDataSchemeASCII(run) {
			for _, cand := range findInspectionDataURICandidates(run) {
				inspectSingleDataURISlotDepth(cand, depth+1, nestedTrusted, slots)
			}
			if nestedTrusted != nil && stringHasStrictOpaqueDataURI(run) {
				nestedTrusted(strictDataURIRecordKind, "data_uri")
			}
		}
		if len(run) >= 12 {
			if looksLikeStandaloneBase64(run) {
				appendStandaloneBase64InspectionSlotsDepth(run, depth+1, nestedTrusted, slots)
			}
			appendEmbeddedBase64InspectionSlots(run, depth+1, nestedTrusted, slots)
		}
	}
}

func isZeroWidthFormatRune(r rune) bool {
	switch r {
	case '\u200b', '\u200c', '\u200d', '\ufeff', '\u2060', '\u00ad':
		return true
	default:
		return false
	}
}

func hasZeroWidthFormatRune(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return containsZeroWidthFormatRuneSlow(s[i:])
		}
	}
	return false
}

func containsZeroWidthFormatRuneSlow(s string) bool {
	for _, r := range s {
		if isZeroWidthFormatRune(r) {
			return true
		}
	}
	return false
}

func stripZeroWidthFormatRunes(s string) string {
	if !hasZeroWidthFormatRune(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if !isZeroWidthFormatRune(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func stripZeroWidthFormatRunesWithMap(s string) (stripped string, origStart []int, origEnd []int) {
	var b strings.Builder
	b.Grow(len(s))
	origStart = make([]int, 0, len(s))
	origEnd = make([]int, 0, len(s))
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		if isZeroWidthFormatRune(r) {
			i += size
			continue
		}
		for k := 0; k < size; k++ {
			b.WriteByte(s[i+k])
			origStart = append(origStart, i+k)
			origEnd = append(origEnd, i+k+1)
		}
		i += size
	}
	return b.String(), origStart, origEnd
}

func (d *HybridDetector) detectZeroWidthStripped(
	text string,
	glossary []GlossaryEntry,
	regexMatcher *OrgRegexMatcher,
	enableHighEntropy bool,
	minLen int,
	minEntropy float64,
) []Finding {
	if !hasZeroWidthFormatRune(text) {
		return nil
	}
	stripped, origStart, origEnd := stripZeroWidthFormatRunesWithMap(text)
	if stripped == "" || stripped == text {
		return nil
	}
	var raw []Finding
	raw = append(raw, detectPEMPrivateKeys(stripped)...)
	raw = append(raw, detectTokenAndAssignmentSecrets(stripped, enableHighEntropy, minLen, minEntropy)...)
	if enableHighEntropy {
		raw = append(raw, detectSlashBase64HighEntropy(stripped, minLen, minEntropy)...)
	}
	raw = append(raw, detectInternalIPs(stripped)...)
	raw = append(raw, detectEmails(stripped)...)
	raw = append(raw, detectCreditCards(stripped)...)
	raw = append(raw, detectSSNs(stripped)...)
	raw = append(raw, detectCNResidentIDs(stripped)...)
	raw = append(raw, detectPhones(stripped)...)
	raw = append(raw, detectGlossary(stripped, glossary)...)
	if regexMatcher != nil {
		raw = append(raw, regexMatcher.Detect(stripped)...)
	}
	if len(raw) == 0 {
		return nil
	}
	mapped := make([]Finding, 0, len(raw))
	for _, f := range raw {
		if f.Start < 0 || f.End <= f.Start || f.End > len(origEnd) {
			continue
		}
		ms := origStart[f.Start]
		me := origEnd[f.End-1]
		if ms < 0 || me <= ms || me > len(text) {
			continue
		}
		f.Start = ms
		f.End = me
		f.Value = text[ms:me]
		mapped = append(mapped, f)
	}
	return mapped
}

func hasConsecutiveDigits(s string, minRun int) bool {
	run := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			run++
			if run >= minRun {
				return true
			}
			continue
		}
		run = 0
	}
	return false
}

func hasCreditCardDigitRun(s string) bool {
	digits := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' {
			digits++
			if digits >= 13 {
				return true
			}
			continue
		}
		if c == ' ' || c == '-' {
			continue
		}
		digits = 0
	}
	return false
}

func hasPhoneDigitRun(s string) bool {
	digits := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' {
			digits++
			if digits >= 10 {
				return true
			}
			continue
		}
		switch c {
		case '+', '(', ')', '.', '-', ' ', '\t', '\n', '\r', '\f':
			continue
		default:
			digits = 0
		}
	}
	return false
}
