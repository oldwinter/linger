package privacy

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxDashUnderSeps3432        = 24
	maxDataURIHeaderOWSScan3432 = 512
	maxDataURIHeaderParams3432  = 16
)

// containsAnyASCIIByteSIMD3432 reports whether s contains any ASCII byte in
// chars using uninstrumented SIMD strings.IndexByte on large strings so -race
// does not pay byte-by-byte instrumentation across 500+ KiB inputs.
func containsAnyASCIIByteSIMD3432(s, chars string) bool {
	if len(s) < 2048 {
		return strings.ContainsAny(s, chars)
	}
	for i := 0; i < len(chars); i++ {
		if strings.IndexByte(s, chars[i]) >= 0 {
			return true
		}
	}
	return false
}

// hasASCIIDigitSIMD3432 reports whether s contains any ASCII digit ('0'..'9')
// using uninstrumented SIMD strings.IndexByte scans on large strings.
func hasASCIIDigitSIMD3432(s string) bool {
	if len(s) < 256 {
		for i := 0; i < len(s); i++ {
			if s[i] >= '0' && s[i] <= '9' {
				return true
			}
		}
		return false
	}
	for d := byte('0'); d <= '9'; d++ {
		if strings.IndexByte(s, d) >= 0 {
			return true
		}
	}
	return false
}

// nextLineBreak3432 extracts the next line starting at start, uniformly
// splitting on LF (\n), CRLF (\r\n), and bare CR (\r) while preserving the
// SIMD IndexByte fast path when the input contains no CR bytes.
func nextLineBreak3432(s string, start int, hasCR bool) (line string, nextStart int) {
	if !hasCR {
		rel := strings.IndexByte(s[start:], '\n')
		if rel < 0 {
			return s[start:], len(s) + 1
		}
		return s[start : start+rel], start + rel + 1
	}
	relLF := strings.IndexByte(s[start:], '\n')
	relCR := strings.IndexByte(s[start:], '\r')
	if relLF < 0 && relCR < 0 {
		return s[start:], len(s) + 1
	}
	if relCR >= 0 && (relLF < 0 || relCR < relLF) {
		end := start + relCR
		next := end + 1
		if next < len(s) && s[next] == '\n' {
			next++
		}
		return s[start:end], next
	}
	end := start + relLF
	return s[start:end], end + 1
}

// findDataURIHeaderComma3432 finds the header/payload comma of a data: URI
// starting at headerStart (immediately after "data:"). It handles both
// whitespace-free headers (preserving malformed-header inspection) and
// RFC 2397/2045 headers containing bounded horizontal whitespace around ';'
// parameter separators (e.g. "text/plain; charset=utf-8,hello") without
// matching ordinary prose containing "data:".
func findDataURIHeaderComma3432(s string, headerStart int) (int, bool) {
	n := len(s)
	if headerStart >= n {
		return -1, false
	}
	wsPos := findFirstASCIIWhitespaceSIMD3338(s, headerStart)
	if rel := strings.IndexByte(s[headerStart:wsPos], ','); rel >= 0 {
		return headerStart + rel, true
	}
	if wsPos >= n || (s[wsPos] != ' ' && s[wsPos] != '\t') {
		return -1, false
	}
	return findDataURIHeaderCommaWithOWS3432(s, headerStart)
}

// shouldInspectOWSDataURIHeader3432 distinguishes genuine RFC 2397/2045 data:
// URIs with parameter whitespace (opaque non-text MIME types, base64 URIs,
// valid charset parameters, or percent-encoded payloads) from benign prose
// such as "Data:text/plain; note=one, two words".
func shouldInspectOWSDataURIHeader3432(s string, headerStart, commaIdx int) bool {
	header := s[headerStart:commaIdx]
	base := header
	if semi := strings.IndexByte(header, ';'); semi >= 0 {
		base = header[:semi]
	}
	base = strings.TrimSpace(base)
	if base != "" && isMediaTypeShape(base) && !isAuditableTextMediaType(base) {
		return true
	}
	if headerHasBase64Token(header) {
		return true
	}
	if !hasStrictDisallowedDataURIHeaderParams3305(header) {
		return true
	}
	payloadEnd := findFirstASCIIWhitespaceSIMD3338(s, commaIdx+1)
	return payloadEnd > commaIdx+1 && hasPercentAlnum3386(s[commaIdx+1:payloadEnd])
}

func findDataURIHeaderCommaWithOWS3432(s string, headerStart int) (int, bool) {
	n := len(s)
	limit := min(n, headerStart+maxDataURIHeaderOWSScan3432)
	i := headerStart
	if i >= limit || s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r' {
		return -1, false
	}
	baseEnd := i
	for baseEnd < limit && s[baseEnd] != ';' && s[baseEnd] != ',' &&
		s[baseEnd] != ' ' && s[baseEnd] != '\t' && s[baseEnd] != '\n' && s[baseEnd] != '\r' {
		baseEnd++
	}
	base := s[i:baseEnd]
	if base != "" && !equalFoldASCII(base, "base64") && !isMediaTypeShape(base) {
		return -1, false
	}
	i = baseEnd
	for i < limit && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i >= limit {
		return -1, false
	}
	if s[i] == ',' {
		return i, true
	}
	if s[i] != ';' {
		return -1, false
	}
	params := 0
	for i < limit && s[i] == ';' {
		params++
		if params > maxDataURIHeaderParams3432 {
			return -1, false
		}
		i++
		for i < limit && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= limit || s[i] == '\n' || s[i] == '\r' {
			return -1, false
		}
		attrStart := i
		for i < limit && isRFC2045TokenByte(s[i]) {
			i++
		}
		if i == attrStart {
			return -1, false
		}
		attr := s[attrStart:i]
		for i < limit && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i < limit && s[i] == '=' {
			i++
			for i < limit && (s[i] == ' ' || s[i] == '\t') {
				i++
			}
			if i >= limit || s[i] == '\n' || s[i] == '\r' {
				return -1, false
			}
			if s[i] == '"' {
				i++
				closed := false
				for i < limit && s[i] != '\n' && s[i] != '\r' {
					if s[i] == '\\' && i+1 < limit {
						i += 2
						continue
					}
					if s[i] == '"' {
						i++
						closed = true
						break
					}
					i++
				}
				if !closed {
					return -1, false
				}
			} else {
				valStart := i
				for i < limit && s[i] != ';' && s[i] != ',' &&
					s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r' {
					i++
				}
				if i == valStart {
					return -1, false
				}
			}
		} else if !equalFoldASCII(attr, "base64") {
			return -1, false
		}
		for i < limit && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i < limit && s[i] == ',' {
			return i, true
		}
	}
	return -1, false
}

// isISO8601DateHourPrefix3432 matches RFC 3339 / ISO-8601 date-hour prefixes
// ("YYYY-MM-DDTHH" or "YYYY-MM-DDtHH") split before the first ':' separator.
func isISO8601DateHourPrefix3432(s string) bool {
	if len(s) != 13 || s[4] != '-' || s[7] != '-' || (s[10] != 'T' && s[10] != 't') {
		return false
	}
	for _, idx := range [10]int{0, 1, 2, 3, 5, 6, 8, 9, 11, 12} {
		if s[idx] < '0' || s[idx] > '9' {
			return false
		}
	}
	month := (s[5]-'0')*10 + (s[6] - '0')
	day := (s[8]-'0')*10 + (s[9] - '0')
	hour := (s[11]-'0')*10 + (s[12] - '0')
	return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23
}

func isISO8601SecOrFracToken3432(s string) bool {
	n := len(s)
	if n < 2 || n > 12 || s[0] < '0' || s[0] > '9' || s[1] < '0' || s[1] > '9' {
		return false
	}
	i := 2
	for i < n && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i == n {
		return true
	}
	if (s[i] == 'Z' || s[i] == 'z') && i+1 == n {
		return true
	}
	if (s[i] == '+' || s[i] == '-') && i+3 == n &&
		s[i+1] >= '0' && s[i+1] <= '9' && s[i+2] >= '0' && s[i+2] <= '9' {
		return true
	}
	return false
}

// isISO8601TimestampRun3432 recognizes colon/dot-split RFC 3339 / ISO-8601
// timestamps (e.g. ["2026-12-30T10", "01", "00Z"] or with fractional seconds /
// UTC offsets) so benign timestamped logs use the non-charging precheckBenign
// fast path without skipping secret or binary detection.
func isISO8601TimestampRun3432(sub []string) bool {
	if len(sub) < 2 || len(sub) > 6 {
		return false
	}
	start := 0
	if !isISO8601DateHourPrefix3432(sub[0]) {
		if len(sub) >= 3 && !strings.ContainsAny(sub[0], "+/=") &&
			isBenignAssignmentLHS3386(sub[0]) && isISO8601DateHourPrefix3432(sub[1]) {
			start = 1
		} else {
			return false
		}
	}
	if len(sub)-start > 5 || len(sub[start+1]) != 2 ||
		sub[start+1][0] < '0' || sub[start+1][0] > '5' || sub[start+1][1] < '0' || sub[start+1][1] > '9' {
		return false
	}
	for _, tok := range sub[start+2:] {
		if !isISO8601SecOrFracToken3432(tok) {
			return false
		}
	}
	return true
}

func isLowercaseDNSScheme3432(s string) bool {
	if len(s) < 2 || len(s) > 16 || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '+') {
			return false
		}
	}
	return true
}

func isLowercaseDNSLabel3432(s string) bool {
	if len(s) == 0 || len(s) > 63 || s[0] == '-' || s[len(s)-1] == '-' {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return true
}

func isBenignURLPart3432(tok string) bool {
	if tok == "" || strings.ContainsAny(tok, "+=") {
		return false
	}
	if isLowercaseDNSLabel3432(tok) || isOrdinaryProseWord(tok) || allASCIIBase10(tok) ||
		(isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok)) ||
		isSafeSnakeCaseCodeIdentifier3305(tok) || isSingleCaseWordDigitToken3378(tok) ||
		isSimpleStructuredIdentToken3378(tok) || isBenignStructuredAlphaWord3386(tok) ||
		isCamelCaseCodeIdentifier(tok) || isDatedProtocolTag(tok) || isBenignModelPathSegment(tok) {
		return true
	}
	return strings.IndexByte(tok, '/') >= 0 && looksLikeBenignSlashToken(tok)
}

// isBenignURLDelimRun3432 structurally recognizes scheme://host/... or
// //host/... URLs split across ':', '.', '?', '&' delimiters so benign URL
// lists use the non-charging precheckBenign path while secret/binary URLs
// still fail closed.
func isBenignURLDelimRun3432(sub []string) bool {
	if len(sub) < 2 {
		return false
	}
	var hostIdx int
	if strings.HasPrefix(sub[0], "//") {
		hostIdx = 0
	} else if isLowercaseDNSScheme3432(sub[0]) && strings.HasPrefix(sub[1], "//") {
		hostIdx = 1
	} else if !strings.ContainsAny(sub[0], "+/=") && isBenignAssignmentLHS3386(sub[0]) && strings.HasPrefix(sub[1], "//") {
		hostIdx = 1
	} else if len(sub) >= 3 && !strings.ContainsAny(sub[0], "+/=") && isBenignAssignmentLHS3386(sub[0]) &&
		isLowercaseDNSScheme3432(sub[1]) && strings.HasPrefix(sub[2], "//") {
		hostIdx = 2
	} else {
		return false
	}
	hostTok := sub[hostIdx][2:]
	if hostTok == "" || strings.ContainsAny(hostTok, "+=") {
		return false
	}
	if slash := strings.IndexByte(hostTok, '/'); slash >= 0 {
		if !isLowercaseDNSLabel3432(hostTok[:slash]) || !looksLikeBenignSlashToken(hostTok) {
			return false
		}
	} else if !isLowercaseDNSLabel3432(hostTok) {
		return false
	}
	for _, tok := range sub[hostIdx+1:] {
		if !isBenignURLPart3432(tok) {
			return false
		}
	}
	return true
}

func isBenignAllUpperWordForValue3432(s string) bool {
	if !isAllUpperASCIIWord(s) || len(s) >= 12 {
		return false
	}
	distinct := false
	hasVowel := false
	for i := 0; i < len(s); i++ {
		if i > 0 && s[i] != s[0] {
			distinct = true
		}
		if isASCIIVowelOrY3290(s[i]) {
			hasVowel = true
		}
	}
	return distinct && (len(s) <= 4 || hasVowel)
}

// isBenignKeyValueRHS3432 structurally validates a benign right-hand side of a
// key=value log or config assignment (rejecting Base64 padding, '+', mixed-case
// Base64 chunks, and >=12-char uppercase binary disguises).
func isBenignKeyValueRHS3432(rhs string) bool {
	if rhs == "" || strings.ContainsAny(rhs, "+=") {
		return false
	}
	if isAllUpperMultiSegExplicitBinary3445(rhs) {
		return false
	}
	if isOrdinaryProseWord(rhs) || isBenignAllUpperWordForValue3432(rhs) || allASCIIBase10(rhs) ||
		isUUIDShape(rhs) || isGitSHAShape(rhs) || isPureHexString(rhs) || isPureHexOrHyphenHex(rhs) ||
		isLowercasePrefixHexID(rhs) || isBenignModelPathSegment(rhs) || isDatedProtocolTag(rhs) ||
		isBenignCLIFlagToken3366(rhs) || isSafeSnakeCaseCodeIdentifier3305(rhs) ||
		isUpperSnakeCaseIdentifier(rhs) || isCamelCaseCodeIdentifier(rhs) ||
		isBenignStructuredAlphaWord3386(rhs) || isSingleCaseWordDigitToken3378(rhs) ||
		isSimpleStructuredIdentToken3378(rhs) || isISO8601DateHourPrefix3432(rhs) ||
		(isLowercaseBenignPathSlug(rhs) && !hasEdgeOrConsecutiveSlugSep(rhs)) {
		return true
	}
	return strings.IndexByte(rhs, '/') >= 0 && looksLikeBenignSlashToken(rhs)
}

// isBenignKeyValueToken3432 reports whether tok is a single benign structured
// log/config assignment ("key=value" or "key==value", e.g. path=/api/v1/orders,
// latency_ms=13, worker=pool-01) with benign LHS and benign RHS.
func isBenignKeyValueToken3432(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 || eq >= len(tok)-1 {
		return false
	}
	eqEnd := eq + 1
	if eqEnd < len(tok) && tok[eqEnd] == '=' {
		eqEnd++
	}
	if eqEnd >= len(tok) {
		return false
	}
	lhs := tok[:eq]
	rhs := tok[eqEnd:]
	if strings.IndexByte(rhs, '=') >= 0 {
		return false
	}
	return isBenignAssignmentLHS3386(lhs) && isBenignKeyValueRHS3432(rhs)
}

func isBenignHyphenUnderscoreToken3432(seg string) bool {
	if len(seg) < 3 || strings.ContainsAny(seg, "+/=") || hasEdgeOrConsecutiveSlugSep(seg) {
		return false
	}
	if !strings.ContainsAny(seg, "-_") || isAllUpperMultiSegExplicitBinary3445(seg) {
		return false
	}
	partStart := 0
	parts := 0
	for i := 0; i <= len(seg); i++ {
		if i < len(seg) && seg[i] != '-' && seg[i] != '_' {
			continue
		}
		part := seg[partStart:i]
		if part == "" {
			return false
		}
		parts++
		if isAllUpperASCIIWord(part) {
			if !isBenignAllUpperPathSeg3445(part) {
				return false
			}
		} else if !isBenignPathSegmentSubPart3386(part) {
			return false
		}
		partStart = i + 1
	}
	return parts >= 2
}

func isBenignGluedSegment3432(seg string, nextByte byte) bool {
	if seg == "" {
		return true
	}
	if isAllUpperMultiSegExplicitBinary3445(seg) {
		return false
	}
	if isUUIDShape(seg) || isGitSHAShape(seg) || isPureHexString(seg) || isPureHexOrHyphenHex(seg) ||
		isLowercasePrefixHexID(seg) || isBenignModelPathSegment(seg) || isDatedProtocolTag(seg) ||
		isBenignCLIFlagToken3366(seg) || isSafeSnakeCaseCodeIdentifier3305(seg) ||
		isUpperSnakeCaseIdentifier(seg) || isISO8601DateHourPrefix3432(seg) ||
		(isLowercaseBenignPathSlug(seg) && !hasEdgeOrConsecutiveSlugSep(seg)) ||
		isBenignTrailingEqToken3386(seg, nextByte) || isBenignKeyValueToken3432(seg) ||
		isBenignHyphenUnderscoreToken3432(seg) || isHyphenatedTitleCaseHeaderName3445(seg) {
		return true
	}
	return !strings.ContainsAny(seg, "+=") && strings.IndexByte(seg, '/') >= 0 && looksLikeBenignSlashToken(seg)
}

func probeTrimExcessEq3432(s string, tryCandidate func(string) bool) {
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

// probeDashUnderscoreAffixes3432 extracts bounded >=12-char '-'/'_'-delimited
// segments AND dual-sided peeled spans from a non-benign token or '='-split
// piece, closing compound prefix+suffix (key=a-<b64>-b, a-<b64>-b) and
// >8-char low-entropy prefix (aaaaaaaaa-<b64>) bypasses while failing closed
// on excessive separator density.
func probeDashUnderscoreAffixes3432(
	seg string,
	nextByte byte,
	tryCandidate func(string) bool,
	trusted opaqueTokenChecker,
	probeWhole bool,
) {
	if len(seg) < 12 || isBenignGluedSegment3432(seg, nextByte) {
		return
	}
	if probeWhole {
		if isSyntacticallyDecodableBase643378(seg) {
			tryEmbeddedBase64Token3386(seg, nextByte, tryCandidate)
		} else if strings.HasSuffix(seg, "===") {
			probeTrimExcessEq3432(seg, tryCandidate)
		}
	}
	if !strings.ContainsAny(seg, "-_") || isKnownProviderIDPrefixToken(seg) {
		return
	}

	var sepsBuf [maxDashUnderSeps3432]int
	sepCount := 0
	totalSeps := 0
	for i := 0; i < len(seg); i++ {
		if seg[i] == '-' || seg[i] == '_' {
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
	if totalSeps > maxDashUnderSeps3432 {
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
		if seg[l] == '-' || seg[l] == '_' || seg[r-1] == '-' || seg[r-1] == '_' {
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
		if isBenignGluedSegment3432(cand, subNext) {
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
	}

	// 1. Every individual '-'/'_' delimited segment of len >= 12.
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

	// 2. Bounded dual-sided peeled spans for Base64URL payloads containing
	// interior '-' or '_' wrapped with both prefix and suffix affixes.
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

// probeGluedEmbeddedBase643432 replaces probeGluedEmbeddedBase643386 with
// uniform '=' splitting plus compound '-'/'_'/'+' segment and dual-sided affix
// probing on both the outer token and every '='-split segment.
func probeGluedEmbeddedBase643432(tok string, nextByte byte, tryCandidate func(string) bool, trusted opaqueTokenChecker) {
	if len(tok) < 14 || !strings.ContainsAny(tok, "=-_+") {
		return
	}
	if isBenignGluedSegment3432(tok, nextByte) || isBenignPlusGluedToken3445(tok) {
		return
	}

	if strings.IndexByte(tok, '=') >= 0 {
		probeTrimExcessEq3432(tok, tryCandidate)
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
					if !isBenignAssignmentLHS3386(core) {
						if strings.ContainsAny(core, "-_") {
							probeDashUnderscoreAffixes3432(tok[prevEnd:eqEnd], tok[eqEnd], tryCandidate, trusted, false)
							probeDashUnderscoreAffixes3432(core, '=', tryCandidate, trusted, false)
						}
						if strings.IndexByte(core, '+') >= 0 {
							probePlusAffixes3445(tok[prevEnd:eqEnd], tok[eqEnd], tryCandidate, trusted, false)
							probePlusAffixes3445(core, '=', tryCandidate, trusted, false)
						}
					}
				} else if eqEnd-i >= 3 && len(core) >= 12 {
					probeInteriorEqLeft3386(core, "", tryCandidate)
					if !isBenignAssignmentLHS3386(core) {
						if strings.ContainsAny(core, "-_") {
							probeDashUnderscoreAffixes3432(core, '=', tryCandidate, trusted, false)
						}
						if strings.IndexByte(core, '+') >= 0 {
							probePlusAffixes3445(core, '=', tryCandidate, trusted, false)
						}
					}
				}
				if tail := tok[eqEnd:]; len(tail) >= 12 {
					probeDashUnderscoreAffixes3432(tail, nextByte, tryCandidate, trusted, true)
					if strings.IndexByte(tail, '+') >= 0 {
						probePlusAffixes3445(tail, nextByte, tryCandidate, trusted, false)
					}
				}
				prevEnd = eqEnd
			} else if prevEnd > 0 && eqEnd-prevEnd >= 12 {
				piece := tok[prevEnd:eqEnd]
				probeDashUnderscoreAffixes3432(piece, nextByte, tryCandidate, trusted, true)
				if strings.IndexByte(piece, '+') >= 0 {
					probePlusAffixes3445(piece, nextByte, tryCandidate, trusted, false)
				}
			}
			i = eqEnd
		}
	}

	probeDashUnderscoreAffixes3432(tok, nextByte, tryCandidate, trusted, false)
	if strings.IndexByte(tok, '+') >= 0 {
		probePlusAffixes3445(tok, nextByte, tryCandidate, trusted, false)
	}
}

// isBenignTrailingEqLHS3432 extends isBenignTrailingEqLHS3386 so 2..3-char
// distinct uppercase env variable names (e.g. PWD, TMP, URL) with an actual
// RHS also pass while random long consonant strings (ZXCVBNMASDF) remain blocked.
func isBenignTrailingEqLHS3432(core string, hasRHS bool) bool {
	if isBenignTrailingEqLHS3386(core, hasRHS) {
		return true
	}
	if !hasRHS || len(core) < 2 || len(core) > 3 || !isAllUpperASCIIWord(core) {
		return false
	}
	for i := 1; i < len(core); i++ {
		if core[i] != core[0] {
			return true
		}
	}
	return false
}

// isBenignSpaceSplitTrailingEqRun3432 evaluates space-split assignment and
// equality comparison runs (e.g. export SHELL="/bin/bash", const CONFIG="prod",
// if order_status=="done", const value x="1") using the actual following byte
// from raw so benign code passes without excusing real Base64 or binary blobs.
func isBenignSpaceSplitTrailingEqRun3432(run []string, nextByte byte, decoded []byte) bool {
	if hasSevereControlOrNullBinary3386(decoded) {
		return false
	}
	return isBenignSpaceSplitTrailingEqRunShape3445(run, nextByte)
}

func sumTokenLens3432(sub []string) int {
	total := 0
	for _, tok := range sub {
		total += len(tok)
	}
	return total
}

func stripStandalonePlus3432(full []string) ([]string, int) {
	out := make([]string, 0, len(full))
	total := 0
	for _, tok := range full {
		if tok == "+" {
			continue
		}
		out = append(out, tok)
		total += len(tok)
	}
	return out, total
}

func hasPrintableTextRun3366(b []byte) bool {
	runStart := -1
	for i := 0; i < len(b); {
		c := b[i]
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			if runStart < 0 {
				runStart = i
			}
			i++
			continue
		}
		if c >= 0x80 {
			r, size := utf8.DecodeRune(b[i:])
			if r != utf8.RuneError && size > 1 && unicode.IsPrint(r) {
				if runStart < 0 {
					runStart = i
				}
				i += size
				continue
			}
		}
		if runStart >= 0 && len(bytes.TrimSpace(b[runStart:i])) >= 8 {
			return true
		}
		runStart = -1
		i++
	}
	return runStart >= 0 && len(bytes.TrimSpace(b[runStart:])) >= 8
}
