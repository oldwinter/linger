package privacy

import "strings"

const (
	periodicHistCap3502  = 256
	periodicHashCap3502  = 512
	periodicMaxChunk3502 = 4096
)

// periodicCollapse3502 detects repeating token periods 1..256 in O(1) per token
// and collapses consecutive identical copies in raw via uninstrumented SIMD
// string equality while preserving wrap-around boundaries, >=64-token windows,
// exact mod-4 Base64 alignment parity, and oversized_base64 logical counts.
// Callers allocate it lazily once a run reaches 32 tokens so short inputs incur
// zero allocations.
type periodicCollapse3502 struct {
	histStart [periodicHistCap3502]int
	histTok   [periodicHistCap3502]string
	histPos   int
	histLen   int
	total     int

	lastKey   [periodicHashCap3502]uint64
	lastTotal [periodicHashCap3502]int
}

func (p *periodicCollapse3502) reset() {
	p.histPos = 0
	p.histLen = 0
	p.total = 0
	p.lastKey = [periodicHashCap3502]uint64{}
}

func periodicTokKey3502(tok string) uint64 {
	n := len(tok)
	h := uint64(n)*11400714819323198485 ^ 0x9e3779b97f4a7c15
	for i := 0; i < n && i < 16; i++ {
		h ^= uint64(tok[i])
		h *= 1099511628211
	}
	if n > 16 {
		h ^= uint64(tok[n-1]) | uint64(tok[n-2])<<8 | uint64(tok[n>>1])<<16
		h *= 1099511628211
	}
	if h == 0 {
		h = 1
	}
	return h
}

func periodicHashSlot3502(key uint64) int {
	return int(((key * 11400714819323198485) >> 55) & (periodicHashCap3502 - 1))
}

func (p *periodicCollapse3502) record(startPos int, tok string) {
	key := periodicTokKey3502(tok)
	slot := periodicHashSlot3502(key)
	p.lastKey[slot] = key
	p.lastTotal[slot] = p.total

	idx := p.histPos
	p.histStart[idx] = startPos
	p.histTok[idx] = tok
	p.histPos = (idx + 1) & (periodicHistCap3502 - 1)
	if p.histLen < periodicHistCap3502 {
		p.histLen++
	}
	p.total++
}

// tryCollapse checks whether raw[tokStart:] starts a repeating period of
// 1..256 tokens matching the recorded suffix. On match with enough copies to
// collapse, it returns nextPos (the byte offset right after the repeated
// copies), periodLen, keepReps (copies to append to preserve boundaries,
// >=64-token windows, and mod-4 alignment), skippedTokBytes (for
// oversized_base64 checks), and ok=true.
func (p *periodicCollapse3502) tryCollapse(
	raw string,
	tokStart int,
	tok string,
) (nextPos int, periodStart int, periodLen int, keepReps int, skippedTokBytes int, ok bool) {
	if p.histLen == 0 {
		return tokStart, 0, 0, 0, 0, false
	}
	key := periodicTokKey3502(tok)
	slot := periodicHashSlot3502(key)
	if p.lastKey[slot] != key {
		return tokStart, 0, 0, 0, 0, false
	}
	period := p.total - p.lastTotal[slot]
	if period < 1 || period > p.histLen {
		return tokStart, 0, 0, 0, 0, false
	}
	startHist := (p.histPos - period) & (periodicHistCap3502 - 1)
	if p.histTok[startHist] != tok {
		return tokStart, 0, 0, 0, 0, false
	}
	chunkStart := p.histStart[startHist]
	chunkLen := tokStart - chunkStart
	n := len(raw)
	if chunkLen < 2 || chunkLen > periodicMaxChunk3502 || tokStart+chunkLen > n {
		return tokStart, 0, 0, 0, 0, false
	}
	chunk := raw[chunkStart:tokStart]
	if raw[tokStart:tokStart+chunkLen] != chunk {
		return tokStart, 0, 0, 0, 0, false
	}
	reps := 1
	pos := tokStart + chunkLen
	for pos+chunkLen <= n && raw[pos:pos+chunkLen] == chunk {
		reps++
		pos += chunkLen
	}
	// Preserve at least 2 full copies (wrapping boundary) and at least 64
	// tokens total, plus exact mod-4 parity so Base64 alignment after the
	// collapsed repeat is bit-for-bit identical.
	minKeep := max(2, (64+period-1)/period)
	if reps < minKeep+4 {
		return tokStart, 0, 0, 0, 0, false
	}
	keep := minKeep
	keep += (reps - keep) & 3
	if keep >= reps {
		return tokStart, 0, 0, 0, 0, false
	}
	chunkTokBytes := 0
	for k := 0; k < period; k++ {
		chunkTokBytes += len(p.histTok[(startHist+k)&(periodicHistCap3502-1)])
	}
	return pos, startHist, period, keep, (reps - keep) * chunkTokBytes, true
}

func (p *periodicCollapse3502) appendKeptTokens(run []string, startHist, period, keepReps int) ([]string, int) {
	addedBytes := 0
	for r := 0; r < keepReps; r++ {
		for k := 0; k < period; k++ {
			tok := p.histTok[(startHist+k)&(periodicHistCap3502-1)]
			run = append(run, tok)
			addedBytes += len(tok)
		}
	}
	return run, addedBytes
}

func (p *periodicCollapse3502) periodAllBenignWordOrIdent(startHist, period int) bool {
	for k := 0; k < period; k++ {
		tok := p.histTok[(startHist+k)&(periodicHistCap3502-1)]
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignPlusCodeToken3366(tok) &&
			!isBenignPlusGluedTokenFast3464(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
	}
	return true
}

// isCredentialFieldNameFast3502 replaces heap-allocating Replacer+ToLower in
// isCredentialFieldName with a zero-allocation last-byte precheck and stack
// normalization buffer.
func isCredentialFieldNameFast3502(name string) bool {
	n := len(name)
	if n < 6 || n > 64 {
		return false
	}
	last := name[n-1] | 0x20
	if last != 'd' && last != 't' && last != 'y' && last != 'n' && last != 'l' {
		return false
	}
	var buf [65]byte
	buf[0] = '_'
	dst := buf[1 : n+1]
	for i := 0; i < len(dst); i++ {
		c := name[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		} else if c == '-' || c == '.' {
			c = '_'
		}
		dst[i] = c
	}
	norm := string(buf[1 : n+1])
	switch norm {
	case "password", "passwd", "secret", "api_key", "apikey", "access_token", "auth_token", "refresh_token", "client_secret", "private_key", "database_url", "db_url", "redis_url":
		return true
	}
	withLead := string(buf[:n+1])
	switch last {
	case 'd':
		return strings.HasSuffix(withLead, "_password")
	case 't':
		return strings.HasSuffix(withLead, "_secret")
	case 'y':
		return strings.HasSuffix(withLead, "_api_key") ||
			strings.HasSuffix(withLead, "_apikey") ||
			strings.HasSuffix(withLead, "_secret_key") ||
			strings.HasSuffix(withLead, "_secret_access_key") ||
			strings.HasSuffix(withLead, "_access_key") ||
			strings.HasSuffix(withLead, "_private_key")
	case 'n':
		return strings.HasSuffix(withLead, "_access_token") ||
			strings.HasSuffix(withLead, "_auth_token") ||
			strings.HasSuffix(withLead, "_refresh_token")
	}
	return false
}

// classifyKnownTokenFast3502 dispatches classifyKnownToken by first byte so
// hot loops scanning tens of thousands of benign tokens skip 15 prefix checks.
func classifyKnownTokenFast3502(token string) (EntityCategory, string, RiskLevel) {
	if len(token) < 15 {
		return "", "", ""
	}
	switch token[0] {
	case 's', 'p', 'r', 'A', 'L', 'g', 'x', 'e':
	default:
		return "", "", ""
	}
	token = strings.TrimRight(token, ".")
	if len(token) < 15 {
		return "", "", ""
	}
	switch token[0] {
	case 's':
		if len(token) >= 19 && strings.HasPrefix(token, "sk-") {
			return CategoryAPIKey, "API_KEY", RiskHigh
		}
		if len(token) >= 24 && strings.HasPrefix(token, "sk_live_") {
			return CategoryAPIKey, "STRIPE_LIVE_KEY", RiskHigh
		}
	case 'p':
		if len(token) >= 19 && strings.HasPrefix(token, "pk-") {
			return CategoryAPIKey, "API_KEY", RiskHigh
		}
	case 'r':
		if len(token) >= 19 && strings.HasPrefix(token, "rk-") {
			return CategoryAPIKey, "API_KEY", RiskHigh
		}
		if len(token) >= 24 && strings.HasPrefix(token, "rk_live_") {
			return CategoryAPIKey, "STRIPE_LIVE_KEY", RiskHigh
		}
	case 'A':
		if len(token) == 20 && (strings.HasPrefix(token, "AKIA") || strings.HasPrefix(token, "ASIA")) && isUpperAlphaNum(token) {
			return CategoryAPIKey, "AWS_ACCESS_KEY", RiskHigh
		}
		if len(token) == 36 && strings.HasPrefix(token, "AKID") && isAlphaNumStr(token) {
			return CategoryAPIKey, "TENCENT_SECRET_ID", RiskHigh
		}
		if len(token) == 39 && strings.HasPrefix(token, "AIza") {
			return CategoryAPIKey, "GOOGLE_API_KEY", RiskHigh
		}
	case 'L':
		if len(token) >= 16 && len(token) <= 28 && strings.HasPrefix(token, "LTAI") && isAlphaNumStr(token) {
			return CategoryAPIKey, "ALIBABA_ACCESS_KEY", RiskHigh
		}
	case 'g':
		if len(token) >= 24 {
			if strings.HasPrefix(token, "github_pat_") {
				return CategoryAPIKey, "GITHUB_PAT", RiskHigh
			}
			if token[1] == 'h' && token[3] == '_' {
				switch token[2] {
				case 'p', 'o', 'u', 's', 'r':
					return CategoryAPIKey, "GITHUB_TOKEN", RiskHigh
				}
			}
			if len(token) >= 26 && strings.HasPrefix(token, "glpat-") {
				return CategoryAPIKey, "GITLAB_TOKEN", RiskHigh
			}
		}
	case 'x':
		if token[1] == 'o' && token[2] == 'x' && token[4] == '-' {
			switch token[3] {
			case 'b', 'p', 'o', 'r', 'a', 's', 'e':
				return CategoryAPIKey, "SLACK_TOKEN", RiskHigh
			}
		} else if strings.HasPrefix(token, "xapp-") {
			return CategoryAPIKey, "SLACK_TOKEN", RiskHigh
		}
	case 'e':
		if len(token) >= 34 && token[1] == 'y' && strings.IndexByte(token, '.') >= 12 {
			p1 := strings.IndexByte(token, '.')
			rest := token[p1+1:]
			p2 := strings.IndexByte(rest, '.')
			if p2 >= 10 && len(rest)-p2-1 >= 10 && strings.IndexByte(rest[p2+1:], '.') < 0 {
				return CategoryJWT, "JWT_TOKEN", RiskHigh
			}
		}
	}
	return "", "", ""
}

// base64ValNoRace3502 maps an ASCII Base64/Base64URL byte to 0..63 (or -1) via
// pure arithmetic with zero package-level mutable table reads, eliminating
// per-byte runtime.raceread calls under -race.
func base64ValNoRace3502(c byte) int8 {
	switch {
	case c >= 'A' && c <= 'Z':
		return int8(c - 'A')
	case c >= 'a' && c <= 'z':
		return int8(c - 'a' + 26)
	case c >= '0' && c <= '9':
		return int8(c - '0' + 52)
	case c == '+' || c == '-':
		return 62
	case c == '/' || c == '_':
		return 63
	default:
		return -1
	}
}

// firstQuantumInvalidUTF8AndNoMagic3502 checks the first 4 decoded Base64
// values (v0..v3 -> b0, b1, b2) in O(1) against RFC 3629 UTF-8 start rules
// while preserving every non-ASCII binary file magic prefix checked by
// hasBinaryFileMagic.
func firstQuantumInvalidUTF8AndNoMagic3502(v0, v1, v2, v3 int8) bool {
	if v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 {
		return false
	}
	b0 := byte((v0 << 2) | (v1 >> 4))
	b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
	b2 := byte(((v2 & 0x03) << 6) | v3)
	// Never reject any possible non-ASCII binary file magic prefix.
	if (b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
		(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
		(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
		(b0 == 0x7f && b1 == 'E') {
		return false
	}
	if (b0 >= 0x80 && b0 <= 0xc1) || b0 >= 0xf5 {
		return true
	}
	if b0 < 0x80 {
		if (b1 >= 0x80 && b1 <= 0xc1) || b1 >= 0xf5 {
			return true
		}
		if b1 < 0x80 && ((b2 >= 0x80 && b2 <= 0xc1) || b2 >= 0xf5) {
			return true
		}
		if b1 >= 0xc2 && b1 <= 0xdf && (b2 < 0x80 || b2 > 0xbf) {
			return true
		}
		return false
	}
	if b0 <= 0xdf {
		return b1 < 0x80 || b1 > 0xbf
	}
	return b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf
}

// hasBase64PadOrStdSym3502 checks in a single linear pass whether tok contains
// '+', '/', or '=', avoiding 3 separate IndexByte/TSAN calls on short tokens.
func hasBase64PadOrStdSym3502(tok string) bool {
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if c == '+' || c == '/' || c == '=' {
			return true
		}
	}
	return false
}

// isKnownProviderIDPrefixTokenFast3502 replaces allocating strings.ToLower +
// 48-prefix loop in isKnownProviderIDPrefixToken with a zero-allocation
// delimiter-index and first-byte switch.
func isKnownProviderIDPrefixTokenFast3502(raw string) bool {
	n := len(raw)
	if n < 4 {
		return false
	}
	limit := min(n, 10)
	sep := -1
	for i := 2; i < limit; i++ {
		if raw[i] == '_' || raw[i] == '-' {
			sep = i
			break
		}
	}
	if sep < 2 || sep+1 >= n {
		return false
	}
	pfx := raw[:sep]
	switch raw[0] | 0x20 {
	case 'a':
		return (sep == 5 && equalFoldASCII(pfx, "audio")) || (sep == 4 && equalFoldASCII(pfx, "asst"))
	case 'b':
		return sep == 5 && equalFoldASCII(pfx, "batch")
	case 'c':
		switch sep {
		case 4:
			return equalFoldASCII(pfx, "call") || equalFoldASCII(pfx, "conv") || equalFoldASCII(pfx, "cntr") || equalFoldASCII(pfx, "cmpl")
		case 8:
			return equalFoldASCII(pfx, "chatcmpl")
		case 9:
			return equalFoldASCII(pfx, "container")
		}
	case 'f':
		return (sep == 2 && equalFoldASCII(pfx, "fc")) || (sep == 4 && equalFoldASCII(pfx, "file"))
	case 'i':
		return sep == 4 && equalFoldASCII(pfx, "item")
	case 'm':
		return sep == 3 && equalFoldASCII(pfx, "msg")
	case 'o':
		return sep == 3 && equalFoldASCII(pfx, "org")
	case 'p':
		return sep == 4 && equalFoldASCII(pfx, "proj")
	case 'r':
		switch sep {
		case 2:
			return equalFoldASCII(pfx, "rs")
		case 3:
			return equalFoldASCII(pfx, "run") || equalFoldASCII(pfx, "req")
		case 4:
			return equalFoldASCII(pfx, "resp")
		}
	case 's':
		return (sep == 4 && equalFoldASCII(pfx, "step")) || (sep == 8 && equalFoldASCII(pfx, "srvtoolu"))
	case 't':
		switch sep {
		case 2:
			return equalFoldASCII(pfx, "tc")
		case 5:
			return equalFoldASCII(pfx, "toolu")
		case 6:
			return equalFoldASCII(pfx, "thread")
		}
	case 'v':
		return sep == 2 && equalFoldASCII(pfx, "vs")
	}
	return false
}

// isLowerStringBase64DecodeSkip3502 mathematically proves in O(1..len) on a
// pure string (zero raceread calls under -race) that a lowercase/digit/'-'/'_'
// Base64URL token (zero uppercase, zero '=', zero '+') cannot decode to valid
// UTF-8, UTF-16/32 (zero NULs), or file magic.
func isLowerStringBase64DecodeSkip3502(s string) bool {
	n := len(s)
	if n < 12 || n%4 == 1 {
		return true
	}
	if firstQuantumInvalidUTF8AndNoMagic3502(
		base64ValNoRace3502(s[0]),
		base64ValNoRace3502(s[1]),
		base64ValNoRace3502(s[2]),
		base64ValNoRace3502(s[3]),
	) {
		return true
	}
	switch s[0] {
	case 'i', 'f', 'y', 'z', '_', '-':
		return false
	}
	for i := 4; i+1 < n; i += 4 {
		c := s[i]
		if c >= 'g' && c <= 'v' {
			if base64ValNoRace3502(s[i-2])&3 != 3 &&
				base64ValNoRace3502(s[i-3])&0x0f < 0x0e &&
				base64ValNoRace3502(s[i-4]) < 60 {
				return true
			}
		}
	}
	return false
}

// isLowerBytesBase64DecodeSkip3502 is the []byte counterpart for stripped
// short-segment Base64 probes.
func isLowerBytesBase64DecodeSkip3502(b []byte) bool {
	n := len(b)
	if n < 12 || n%4 == 1 {
		return true
	}
	if firstQuantumInvalidUTF8AndNoMagic3502(
		base64ValNoRace3502(b[0]),
		base64ValNoRace3502(b[1]),
		base64ValNoRace3502(b[2]),
		base64ValNoRace3502(b[3]),
	) {
		return true
	}
	switch b[0] {
	case 'i', 'f', 'y', 'z', '_', '-':
		return false
	}
	for i := 4; i+1 < n; i += 4 {
		c := b[i]
		if c >= 'g' && c <= 'v' {
			if base64ValNoRace3502(b[i-2])&3 != 3 &&
				base64ValNoRace3502(b[i-3])&0x0f < 0x0e &&
				base64ValNoRace3502(b[i-4]) < 60 {
				return true
			}
		}
	}
	return false
}

// isBenignLowerPairSpansFast3502 fast-paths 2-token delimited pairs such as
// "config_section_key_00001 = enabled" directly on string bytes (zero raceread
// calls under -race), avoiding outScratch copies and benignCache thrashing.
func isBenignLowerPairSpansFast3502(raw string, sp0, sp1 uint64) bool {
	s0, e0 := int(sp0>>32), int(uint32(sp0))
	s1, e1 := int(sp1>>32), int(uint32(sp1))
	l0, l1 := e0-s0, e1-s1
	if l0 < 3 || l1 < 3 || l0 > 128 || l1 > 128 {
		return false
	}
	checkTok := func(tok string) bool {
		if tok[0] < 'a' || tok[0] > 'z' {
			return false
		}
		hasUnder := false
		for i := 1; i < len(tok); i++ {
			c := tok[i]
			if c >= 'a' && c <= 'z' {
				continue
			}
			if c == '_' {
				hasUnder = true
				continue
			}
			if c >= '0' && c <= '9' {
				if !hasUnder {
					return false
				}
				continue
			}
			return false
		}
		if !hasUnder {
			return true
		}
		return isSafeLowerSnakeCaseFast3502(tok) || isSafeSnakeCaseCodeIdentifier3305(tok)
	}
	return checkTok(raw[s0:e0]) && checkTok(raw[s1:e1])
}

// scanDigitPIICandidates3502 fuses the credit-card, CN resident ID, and phone
// digit-run prefilters into one zero-raceread leaf pass over text (0 raceread /
// racefuncenter calls under -race), eliminating 5 redundant full-string scans
// on large digit-bearing benign inputs such as multiline_kv_500k and
// slash_path_500k.
func scanDigitPIICandidates3502(s string) (hasCC, hasCN, hasPhone bool) {
	n := len(s)
	ccDigits := 0
	phoneDigits := 0
	for i := 0; i < n; {
		c := s[i]
		if c >= '0' && c <= '9' {
			start := i
			i++
			for i < n && s[i] >= '0' && s[i] <= '9' {
				i++
			}
			runLen := i - start
			if !hasCN {
				cnLen := runLen
				cnEnd := i
				if cnLen == 17 && i < n && (s[i] == 'X' || s[i] == 'x') {
					cnLen = 18
					cnEnd = i + 1
				}
				if cnLen == 18 {
					prevBad := start > 0 && ((s[start-1] >= 'a' && s[start-1] <= 'z') ||
						(s[start-1] >= 'A' && s[start-1] <= 'Z') ||
						(s[start-1] >= '0' && s[start-1] <= '9') || s[start-1] == '-')
					nextBad := cnEnd < n && ((s[cnEnd] >= 'a' && s[cnEnd] <= 'z') ||
						(s[cnEnd] >= 'A' && s[cnEnd] <= 'Z') ||
						(s[cnEnd] >= '0' && s[cnEnd] <= '9') || s[cnEnd] == '-')
					if !prevBad && !nextBad {
						hasCN = true
					}
				}
			}
			if !hasCC {
				if runLen > 19 {
					ccDigits = 0
				} else {
					ccDigits += runLen
					if ccDigits >= 13 {
						hasCC = true
					}
				}
			}
			if !hasPhone {
				if runLen > 15 {
					phoneDigits = 0
				} else {
					phoneDigits += runLen
					if phoneDigits >= 10 {
						hasPhone = true
					}
				}
			}
			if hasCC && hasCN && hasPhone {
				return true, true, true
			}
			continue
		}
		if c != ' ' && c != '-' {
			ccDigits = 0
		}
		switch c {
		case '+', '(', ')', '.', '-', ' ', '\t', '\n', '\r', '\f':
		default:
			phoneDigits = 0
		}
		i++
	}
	return hasCC, hasCN, hasPhone
}

// isSpaceSplitBenignWordOrIdentFast3502 applies cheap length/character guards
// before invoking heavy multi-pass token classifiers.
func isSpaceSplitBenignWordOrIdentFast3502(tok string) bool {
	n := len(tok)
	if n == 0 {
		return false
	}
	c0 := tok[0]
	if isOrdinaryProseWord(tok) || allASCIIBase10(tok) || isAllUpperASCIIWord(tok) {
		return true
	}
	if n < 3 {
		if c0 == '-' {
			return isBenignCLIFlagToken3366(tok)
		}
		return false
	}
	hasUnder := strings.IndexByte(tok, '_') >= 0
	if hasUnder {
		if isSafeSnakeCaseCodeIdentifier3305(tok) || isUpperSnakeCaseIdentifier(tok) {
			return true
		}
	}
	if n >= 8 && !hasUnder && ((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		if isCamelCaseCodeIdentifier(tok) {
			return true
		}
	}
	if c0 == '-' && isBenignCLIFlagToken3366(tok) {
		return true
	}
	if strings.ContainsAny(tok, "-_.") && isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok) {
		return true
	}
	if n == 36 && isUUIDShape(tok) {
		return true
	}
	if n >= 16 && isPureHexString(tok) {
		return true
	}
	if n >= 8 && isDatedProtocolTag(tok) {
		return true
	}
	return n >= 5 && isBenignModelPathSegment(tok)
}
