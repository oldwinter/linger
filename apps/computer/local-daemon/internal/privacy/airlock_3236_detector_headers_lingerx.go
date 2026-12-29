package privacy

import (
	"context"
	"net/http"
	"strconv"
	"strings"
)

const (
	maxRawJSONNumberScanLen   = 128
	minFractionalNumberDigits = 10
	maxFractionalNumberDigits = 24
)

type airlock3236ContextKey int

const (
	contextKeyExpectedAuthHeader airlock3236ContextKey = iota + 1
)

// WithExpectedProxyAuthHeader binds the single upstream credential header name
// (e.g. "authorization" or "x-api-key") that a managed reverse proxy uses for
// its configured target protocol, allowing Strict mode to fail closed when
// unused provider credential headers carry payloads across the proxy boundary.
func WithExpectedProxyAuthHeader(ctx context.Context, headerName string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	trimmed := strings.ToLower(strings.TrimSpace(headerName))
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, contextKeyExpectedAuthHeader, trimmed)
}

func expectedProxyAuthHeaderFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(contextKeyExpectedAuthHeader).(string)
	return v
}

// isUUIDShapeStrict verifies RFC 4122 8-4-4-4-12 UUID formatting AND that all
// 32 non-hyphen bytes are strictly ASCII hex digits so arbitrary high-entropy
// secrets formatted with dashes cannot masquerade as UUIDs.
func isUUIDShapeStrict(s string) bool {
	if len(s) != 36 {
		return false
	}
	if s[8] != '-' || s[13] != '-' || s[18] != '-' || s[23] != '-' {
		return false
	}
	for i := 0; i < 36; i++ {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			continue
		}
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// detectDotDelimitedTokenSecrets inspects dot-, underscore-, and hyphen-delimited
// sub-tokens inside non-JWT atoms (such as "foo.bar.AKIA...", "a.b.sk-proj-...",
// "a.b.<JWT>", "a.b.<HIGH_ENTROPY>", or "call_eyJ-eyJ-...-sk-ant-api03-...")
// without heap allocations on clean inputs while preserving DNS hostnames,
// package paths, UUIDs, and semver.
func detectDotDelimitedTokenSecrets(
	input string,
	start, end int,
	enableHighEntropy bool,
	minEntropyLen int,
	minEntropy float64,
) []Finding {
	atom := strings.TrimRight(input[start:end], ".")
	hasDot := strings.IndexByte(atom, '.') >= 0
	hasSep := hasDot || strings.IndexByte(atom, '_') >= 0 || strings.IndexByte(atom, '-') >= 0
	if !hasSep {
		return nil
	}
	var findings []Finding
	if hasDot {
		skipHighEntropyHost := start >= 3 && input[start-3:start] == "://" && isLowercaseDNSHostname(atom)
		segStart := 0
		for segStart < len(atom) {
			relDot := strings.IndexByte(atom[segStart:], '.')
			segEnd := len(atom)
			if relDot >= 0 {
				segEnd = segStart + relDot
			}
			seg := atom[segStart:segEnd]
			if len(seg) >= 12 {
				// Check dot-prefixed 3-segment JWT starting at this segment.
				if strings.HasPrefix(seg, "ey") && segEnd < len(atom) {
					if jwtEnd, ok := matchDotPrefixedJWT(atom, segStart); ok {
						jwtVal := atom[segStart:jwtEnd]
						findings = append(findings, Finding{
							Start:      start + segStart,
							End:        start + jwtEnd,
							Category:   CategoryJWT,
							Label:      "JWT_TOKEN",
							Value:      jwtVal,
							Risk:       RiskHigh,
							Confidence: 1.0,
							Source:     SourceDeterministic,
						})
						segStart = jwtEnd + 1
						continue
					}
				}
				if cat, label, risk := classifyKnownToken(seg); cat != "" {
					findings = append(findings, Finding{
						Start:      start + segStart,
						End:        start + segEnd,
						Category:   cat,
						Label:      label,
						Value:      seg,
						Risk:       risk,
						Confidence: 1.0,
						Source:     SourceDeterministic,
					})
				} else if enableHighEntropy && !skipHighEntropyHost &&
					!isBenignModelPathSegment(seg) && !isDatedProtocolTag(seg) &&
					isHighEntropyCandidate(input, start+segStart, start+segEnd, minEntropyLen, minEntropy) {
					findings = append(findings, Finding{
						Start:      start + segStart,
						End:        start + segEnd,
						Category:   CategorySecret,
						Label:      "HIGH_ENTROPY_SECRET",
						Value:      seg,
						Risk:       RiskHigh,
						Confidence: 0.85,
						Source:     SourceDeterministic,
					})
				}
			}
			if relDot < 0 {
				break
			}
			segStart = segEnd + 1
		}
	}
	// Also scan known secret prefixes starting after any '_', '-', or '.'
	// boundary so decoy prefixes (e.g. "call_eyJ-...(20x)-sk-ant-api03-...")
	// cannot dilute Shannon entropy or mask a known secret key.
	if len(findings) == 0 && len(atom) >= 16 {
		hasTwoDots := hasDot && strings.Count(atom, ".") >= 2
		for i := 1; i < len(atom); i++ {
			prev := atom[i-1]
			if prev != '_' && prev != '-' && prev != '.' {
				continue
			}
			if cand, ok := extractValidatedCompactSecretAt(atom, i, hasTwoDots); ok {
				if cat, label, risk := classifyKnownToken(cand); cat != "" {
					findings = append(findings, Finding{
						Start:      start + i,
						End:        start + i + len(cand),
						Category:   cat,
						Label:      label,
						Value:      cand,
						Risk:       risk,
						Confidence: 1.0,
						Source:     SourceDeterministic,
					})
					break
				}
			}
		}
	}
	return findings
}

func matchDotPrefixedJWT(atom string, segStart int) (int, bool) {
	dot1Rel := strings.IndexByte(atom[segStart:], '.')
	if dot1Rel < 12 {
		return 0, false
	}
	s2Start := segStart + dot1Rel + 1
	if s2Start >= len(atom) {
		return 0, false
	}
	dot2Rel := strings.IndexByte(atom[s2Start:], '.')
	if dot2Rel < 10 {
		return 0, false
	}
	s3Start := s2Start + dot2Rel + 1
	if s3Start >= len(atom) {
		return 0, false
	}
	s3End := len(atom)
	if dot3Rel := strings.IndexByte(atom[s3Start:], '.'); dot3Rel >= 0 {
		s3End = s3Start + dot3Rel
	}
	if s3End-s3Start < 10 {
		return 0, false
	}
	cand := atom[segStart:s3End]
	if cat, _, _ := classifyKnownToken(cand); cat == CategoryJWT {
		return s3End, true
	}
	return 0, false
}

// checkComputerCallOutputOpaque enforces Strict fail-closed blocking on OpenAI
// Responses computer_call_output / computer_screenshot blocks (and nested
// output maps carrying opaque file_id, url, image_url, or binary data).
func checkComputerCallOutputOpaque(m map[string]any, lowerType string) (string, bool) {
	normType := normalizeFieldKey(lowerType)
	if normType != "computerscreenshot" && normType != "computercalloutput" {
		return "", false
	}
	if field, opaque := checkOpaqueScreenshotFields(m, lowerType); opaque {
		return field, true
	}
	if normType == "computercalloutput" {
		if outObj, ok := m["output"].(map[string]any); ok {
			if field, opaque := checkOpaqueScreenshotFields(outObj, lowerType+".output"); opaque {
				return field, true
			}
		}
	}
	return "", false
}

func checkOpaqueScreenshotFields(obj map[string]any, prefix string) (string, bool) {
	for k, val := range obj {
		if val == nil {
			continue
		}
		switch normalizeFieldKey(k) {
		case "data", "b64json", "filedata", "url", "fileurl", "audiourl", "fileuri", "fileid", "imagefile", "imageurl":
			if isPresentNonEmptyOrNonString(obj, k) {
				return prefix + "." + k, true
			}
		}
	}
	return "", false
}

// normalizeJSONNumber3236 strips redundant leading integer zeros and trailing
// fractional zeros in O(N) before applying bounded exponent/digit caps so
// zero-padded scientific notation (e.g. 0.000...(48)...4532015112830366e+64 or
// 4532015112830366 + 65 zeros + e-65) normalizes cleanly, fractional numbers
// with 10..24 integer digits (e.g. 4.5320151128303661e+15 or 13812345678.5)
// emit their integer part for structured PII/card detection, and 100 KiB
// mantissas finish in O(N) without regex hotspots or large allocations.
func normalizeJSONNumber3236(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if s[0] == '-' || s[0] == '+' {
		s = s[1:]
	}
	if s == "" {
		return "", false
	}
	mantissa := s
	var exp int64
	if eIdx := strings.IndexAny(s, "eE"); eIdx >= 0 {
		mantissa = s[:eIdx]
		parsedExp, err := strconv.ParseInt(s[eIdx+1:], 10, 64)
		if err != nil {
			return "", false
		}
		exp = parsedExp
	}
	intPart, fracPart, hasDot := strings.Cut(mantissa, ".")
	if intPart == "" || !allASCIIBase10(intPart) {
		return "", false
	}
	if hasDot && (fracPart == "" || !allASCIIBase10(fracPart)) {
		return "", false
	}

	intLen := int64(len(intPart))
	fracLen := int64(len(fracPart))
	if exp > int64(maxNormalizedNumberDigitCount)+fracLen || exp < -intLen {
		return "", false
	}

	firstInt := 0
	for firstInt < len(intPart) && intPart[firstInt] == '0' {
		firstInt++
	}
	lastFrac := len(fracPart) - 1
	for lastFrac >= 0 && fracPart[lastFrac] == '0' {
		lastFrac--
	}

	var sigIntSlice, sigFracSlice string
	var origIntDigits int64
	if firstInt < len(intPart) {
		origIntDigits = intLen - int64(firstInt)
		if lastFrac >= 0 {
			sigIntSlice = intPart[firstInt:]
			sigFracSlice = fracPart[:lastFrac+1]
		} else {
			lastInt := len(intPart) - 1
			for lastInt > firstInt && intPart[lastInt] == '0' {
				lastInt--
			}
			sigIntSlice = intPart[firstInt : lastInt+1]
		}
	} else {
		if lastFrac < 0 {
			return "", false
		}
		firstFrac := 0
		for firstFrac <= lastFrac && fracPart[firstFrac] == '0' {
			firstFrac++
		}
		sigFracSlice = fracPart[firstFrac : lastFrac+1]
		origIntDigits = -int64(firstFrac)
	}

	finalIntDigits := origIntDigits + exp
	if finalIntDigits <= 0 || finalIntDigits > maxNormalizedNumberDigitCount {
		return "", false
	}
	sigLen := len(sigIntSlice) + len(sigFracSlice)
	wantInt := int(finalIntDigits)

	var intDigits string
	hasNonZeroFrac := false
	if wantInt < sigLen {
		hasNonZeroFrac = true
		if wantInt < minFractionalNumberDigits || wantInt > maxFractionalNumberDigits {
			return "", false
		}
		if wantInt <= len(sigIntSlice) {
			intDigits = sigIntSlice[:wantInt]
		} else {
			intDigits = sigIntSlice + sigFracSlice[:wantInt-len(sigIntSlice)]
		}
	} else {
		zeros := wantInt - sigLen
		if zeros > maxNormalizedNumberDigitCount {
			return "", false
		}
		intDigits = sigIntSlice + sigFracSlice + strings.Repeat("0", zeros)
	}

	if hasNonZeroFrac {
		if len(intDigits) < minFractionalNumberDigits || len(intDigits) > maxFractionalNumberDigits {
			return "", false
		}
	} else if len(intDigits) < 8 {
		return "", false
	}
	if intDigits == raw && len(raw) <= maxRawJSONNumberScanLen {
		return "", false
	}
	return intDigits, true
}

func isBase64URLByte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
}

func extractCompactJWTAt(raw string, start int) (string, bool) {
	maxEnd := min(len(raw), start+maxCompactPrefixTailBytes)
	seg1End := start
	for seg1End < maxEnd && isBase64URLByte(raw[seg1End]) {
		seg1End++
	}
	if seg1End-start < 12 || seg1End >= maxEnd || raw[seg1End] != '.' {
		return "", false
	}
	seg2Start := seg1End + 1
	seg2End := seg2Start
	for seg2End < maxEnd && isBase64URLByte(raw[seg2End]) {
		seg2End++
	}
	if seg2End-seg2Start < 10 || seg2End >= maxEnd || raw[seg2End] != '.' {
		return "", false
	}
	seg3Start := seg2End + 1
	seg3End := seg3Start
	for seg3End < maxEnd && isBase64URLByte(raw[seg3End]) {
		seg3End++
	}
	if seg3End-seg3Start < 10 {
		return "", false
	}
	return raw[start:seg3End], true
}

// extractValidatedCompactSecretAt extracts a structurally valid secret candidate
// starting at raw[start:] in bounded O(1) work so decoy prefixes (such as 16+
// "eyJ-" or "AKIA-" segments) never burn the hit budget and JWTs followed by
// arbitrary trailing dot segments (.s1.s2.s3.s4...) are extracted directly.
func extractValidatedCompactSecretAt(raw string, start int, hasTwoDots bool) (string, bool) {
	tail := raw[start:]
	if strings.HasPrefix(tail, "eyJ") {
		if !hasTwoDots {
			return "", false
		}
		return extractCompactJWTAt(raw, start)
	}
	if strings.HasPrefix(tail, "AKIA") || strings.HasPrefix(tail, "ASIA") {
		if len(tail) < 20 || !isUpperAlphaNum(tail[:20]) {
			return "", false
		}
		if len(tail) > 20 && isAlphaNum(tail[20]) {
			return "", false
		}
		return tail[:20], true
	}
	if strings.HasPrefix(tail, "AKID") {
		if len(tail) < 36 || !isAlphaNumStr(tail[:36]) {
			return "", false
		}
		if len(tail) > 36 && isAlphaNum(tail[36]) {
			return "", false
		}
		return tail[:36], true
	}
	if strings.HasPrefix(tail, "LTAI") {
		n := 0
		for n < len(tail) && n < 29 && isAlphaNum(tail[n]) {
			n++
		}
		if n < 16 || n > 28 {
			return "", false
		}
		return tail[:n], true
	}
	if strings.HasPrefix(tail, "AIza") {
		n := 0
		for n < len(tail) && n < 40 && isBase64URLByte(tail[n]) {
			n++
		}
		if n != 39 {
			return "", false
		}
		return tail[:39], true
	}

	minLen := compactKnownPrefixMinLen(tail)
	if minLen == 0 {
		return "", false
	}
	maxEnd := min(len(raw), start+maxCompactPrefixTailBytes)
	end := start
	for end < maxEnd && raw[end] != '.' && raw[end] != '/' && raw[end] != ':' && isTokenWordByte(raw[end]) {
		end++
	}
	if end-start < minLen {
		return "", false
	}
	return raw[start:end], true
}

func compactKnownPrefixMinLen(tail string) int {
	switch {
	case strings.HasPrefix(tail, "sk-"), strings.HasPrefix(tail, "pk-"), strings.HasPrefix(tail, "rk-"):
		return 19
	case strings.HasPrefix(tail, "sk_live_"), strings.HasPrefix(tail, "rk_live_"):
		return 24
	case strings.HasPrefix(tail, "github_pat_"):
		return 24
	case strings.HasPrefix(tail, "ghp_"), strings.HasPrefix(tail, "gho_"),
		strings.HasPrefix(tail, "ghu_"), strings.HasPrefix(tail, "ghs_"), strings.HasPrefix(tail, "ghr_"):
		return 24
	case strings.HasPrefix(tail, "glpat-"):
		return 26
	case strings.HasPrefix(tail, "xoxb-"), strings.HasPrefix(tail, "xoxp-"),
		strings.HasPrefix(tail, "xoxo-"), strings.HasPrefix(tail, "xoxr-"),
		strings.HasPrefix(tail, "xoxa-"), strings.HasPrefix(tail, "xoxs-"),
		strings.HasPrefix(tail, "xoxe-"), strings.HasPrefix(tail, "xapp-"):
		return 15
	default:
		return 0
	}
}

func appendCompactSecretPrefixTailScans3236(raw string, segStarts, segEnds []int, emitStructured func(string)) {
	hasTwoDots := strings.Count(raw, ".") >= 2
	hits := 0
	nSegs := len(segStarts)
	for i := 0; i < nSegs && hits < maxCompactPrefixTailHits; i++ {
		cand, ok := extractValidatedCompactSecretAt(raw, segStarts[i], hasTwoDots)
		if !ok {
			continue
		}
		hits++
		emitStructured(cand)
		maxEnd := min(len(raw), segStarts[i]+maxCompactPrefixTailBytes)
		if len(cand) < maxEnd-segStarts[i] && !strings.HasPrefix(cand, "eyJ") {
			emitStructured(raw[segStarts[i]:maxEnd])
		}
		for trim := 1; trim <= 3 && nSegs-1-trim >= i; trim++ {
			endPos := segEnds[nSegs-1-trim]
			if endPos > maxEnd {
				continue
			}
			if endPos-segStarts[i] >= 16 {
				emitStructured(raw[segStarts[i]:endPos])
			}
		}
	}
}

func isAuthRequestHeader(lowerName string) bool {
	switch lowerName {
	case "authorization", "x-api-key", "x-goog-api-key", "api-key":
		return true
	default:
		return false
	}
}

func isHopByHopOrExpectHeader(lowerName string) bool {
	switch lowerName {
	case "expect", "connection", "keep-alive", "te":
		return true
	default:
		return false
	}
}

// isBenignHopByHopOrExpectHeaderValue strictly matches exact RFC-standard
// protocol values for Expect, Connection, Keep-Alive, and TE so secret-bearing
// or covert values are never silently skipped.
func isBenignHopByHopOrExpectHeaderValue(lowerName, trimmed string) bool {
	switch lowerName {
	case "expect":
		return equalFoldASCII(trimmed, "100-continue")
	case "te":
		parts := strings.Split(trimmed, ",")
		sawAny := false
		for _, part := range parts {
			item := strings.TrimSpace(part)
			if item == "" {
				continue
			}
			sawAny = true
			tok, param, hasSemi := strings.Cut(item, ";")
			tok = strings.TrimSpace(tok)
			if !(equalFoldASCII(tok, "trailers") || equalFoldASCII(tok, "chunked") ||
				equalFoldASCII(tok, "compress") || equalFoldASCII(tok, "deflate") || equalFoldASCII(tok, "gzip")) {
				return false
			}
			if hasSemi && !isValidRFCQValueParam(strings.TrimSpace(param)) {
				return false
			}
		}
		return sawAny
	case "connection":
		parts := strings.Split(trimmed, ",")
		sawAny := false
		for _, part := range parts {
			item := strings.TrimSpace(part)
			if item == "" {
				continue
			}
			sawAny = true
			if !(equalFoldASCII(item, "keep-alive") || equalFoldASCII(item, "close") ||
				equalFoldASCII(item, "upgrade") || equalFoldASCII(item, "http2-settings") ||
				equalFoldASCII(item, "te") || equalFoldASCII(item, "proxy-connection") ||
				equalFoldASCII(item, "transfer-encoding")) {
				return false
			}
		}
		return sawAny
	case "keep-alive":
		parts := strings.Split(trimmed, ",")
		sawAny := false
		for _, part := range parts {
			item := strings.TrimSpace(part)
			if item == "" {
				continue
			}
			sawAny = true
			k, v, ok := strings.Cut(item, "=")
			if !ok {
				return false
			}
			k = strings.TrimSpace(k)
			v = strings.TrimSpace(v)
			if !(equalFoldASCII(k, "timeout") || equalFoldASCII(k, "max")) {
				return false
			}
			if len(v) == 0 || len(v) > 6 || !allASCIIBase10(v) {
				return false
			}
		}
		return sawAny
	default:
		return false
	}
}

func isValidRFCQValueParam(param string) bool {
	k, v, ok := strings.Cut(param, "=")
	if !ok || !equalFoldASCII(strings.TrimSpace(k), "q") {
		return false
	}
	v = strings.TrimSpace(v)
	if v == "0" || v == "1" {
		return true
	}
	if strings.HasPrefix(v, "1.") {
		frac := v[2:]
		if len(frac) == 0 || len(frac) > 3 {
			return false
		}
		for i := 0; i < len(frac); i++ {
			if frac[i] != '0' {
				return false
			}
		}
		return true
	}
	if strings.HasPrefix(v, "0.") {
		frac := v[2:]
		return len(frac) >= 1 && len(frac) <= 3 && allASCIIBase10(frac)
	}
	return false
}

func countDistinctAuthHeaders(h http.Header) int {
	var seenAuth, seenXAPI, seenGoog, seenAPI bool
	for name, vals := range h {
		nonEmpty := false
		for _, v := range vals {
			if strings.TrimSpace(v) != "" {
				nonEmpty = true
				break
			}
		}
		if !nonEmpty {
			continue
		}
		switch strings.ToLower(name) {
		case "authorization":
			seenAuth = true
		case "x-api-key":
			seenXAPI = true
		case "x-goog-api-key":
			seenGoog = true
		case "api-key":
			seenAPI = true
		}
	}
	n := 0
	if seenAuth {
		n++
	}
	if seenXAPI {
		n++
	}
	if seenGoog {
		n++
	}
	if seenAPI {
		n++
	}
	return n
}

// isBenignSingleAuthHeaderValue validates that a single-value LLM auth header
// has standard credential syntax (Bearer <tok> for Authorization, single
// compact token for X-Api-Key / X-Goog-Api-Key / Api-Key) and does not smuggle
// cross-domain secrets, PII, binary blobs, or percent/base64-encoded secrets.
func isBenignSingleAuthHeaderValue(lowerName, trimmed string) bool {
	tok := trimmed
	if lowerName == "authorization" {
		scheme, rest, ok := strings.Cut(trimmed, " ")
		if !ok || !equalFoldASCII(strings.TrimSpace(scheme), "bearer") {
			return false
		}
		tok = strings.TrimSpace(rest)
		if tok == "" {
			return false
		}
	}
	if len(tok) > 512 || strings.ContainsAny(tok, " \t\r\n,;") {
		return false
	}
	if containsDataSchemeASCII(tok) || needsInvisibleOrFullwidthNormalize(tok) {
		return false
	}
	if authTokenContainsDisallowedSecretOrPII(lowerName, tok) {
		return false
	}
	if strings.IndexByte(tok, '%') >= 0 {
		cur := tok
		for range maxPercentDecodeLayers {
			dec, pctChanged, _ := lenientPercentDecode(cur, false)
			if !pctChanged || dec == cur {
				break
			}
			if authTokenContainsDisallowedSecretOrPII(lowerName, dec) {
				return false
			}
			cur = dec
		}
		if strings.IndexByte(cur, '%') >= 0 {
			if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged {
				return false
			}
		}
	}
	if len(tok) >= 12 && !strings.HasPrefix(tok, "sk-") && !strings.HasPrefix(tok, "AIza") {
		if decoded, ok := decodeBoundedBase64(tok); ok {
			if hasBinaryFileMagic(decoded) {
				return false
			}
			if isValidAuditableTextBytes(decoded) && authTokenContainsDisallowedSecretOrPII(lowerName, string(decoded)) {
				return false
			}
			if utf16Text, ok16 := decodeUTF16TextIfLikely(decoded); ok16 && authTokenContainsDisallowedSecretOrPII(lowerName, utf16Text) {
				return false
			}
		}
	}
	return true
}

func isDisallowedAuthTokenLabel(lowerName, label string) bool {
	switch label {
	case "AWS_ACCESS_KEY", "ALIBABA_ACCESS_KEY", "TENCENT_SECRET_ID",
		"GITHUB_PAT", "GITHUB_TOKEN", "GITLAB_TOKEN",
		"SLACK_TOKEN", "STRIPE_LIVE_KEY", "URL_USERINFO_SECRET", "CREDENTIAL_ASSIGNMENT":
		return true
	case "GOOGLE_API_KEY":
		return lowerName != "x-goog-api-key"
	case "API_KEY":
		return lowerName != "authorization" && lowerName != "x-api-key"
	case "JWT_TOKEN":
		return lowerName != "authorization"
	default:
		return false
	}
}

func authTokenContainsDisallowedSecretOrPII(lowerName, s string) bool {
	if len(detectPEMPrivateKeys(s)) > 0 ||
		len(detectEmails(s)) > 0 ||
		len(detectSSNs(s)) > 0 ||
		len(detectCNResidentIDs(s)) > 0 ||
		len(detectCreditCards(s)) > 0 ||
		len(detectPhones(s)) > 0 ||
		len(detectInternalIPs(s)) > 0 {
		return true
	}
	for _, f := range detectTokenAndAssignmentSecrets(s, false, 0, 0) {
		if isDisallowedAuthTokenLabel(lowerName, f.Label) {
			return true
		}
	}
	// Also catch prefixed non-matching secrets such as org-AKIA... inside auth tokens.
	var subSlots []textSlot
	appendCompactTokenSubScans(s, nil, &subSlots)
	for _, sl := range subSlots {
		sub := sl.get()
		if sub == "" || sub == s {
			continue
		}
		if len(detectSSNs(sub)) > 0 || len(detectCNResidentIDs(sub)) > 0 || len(detectCreditCards(sub)) > 0 {
			return true
		}
		for _, f := range detectTokenAndAssignmentSecrets(sub, false, 0, 0) {
			if isDisallowedAuthTokenLabel(lowerName, f.Label) {
				return true
			}
		}
	}
	return false
}

// inspectPreProxyBoundaryHeaders inspects inbound hop-by-hop, Expect,
// Proxy-Authorization, and auth headers on origReq before httputil.ReverseProxy
// strips hop-by-hop or client auth headers, ensuring BYOKProxy and
// ExternalGatewayProxy fail closed consistently with AirlockHandler and
// AirlockRoundTripper.
func (c *airlockCore) inspectPreProxyBoundaryHeaders(
	origReq *http.Request,
	auditReq *http.Request,
) (*inspectedRequest, *airlockRejection) {
	if origReq == nil || len(origReq.Header) == 0 {
		return nil, nil
	}
	preHeader := make(http.Header)
	for k, vals := range origReq.Header {
		lower := strings.ToLower(k)
		if lower == "proxy-authorization" || isHopByHopOrExpectHeader(lower) || isAuthRequestHeader(lower) {
			preHeader[k] = vals
		}
	}
	if len(preHeader) == 0 {
		return nil, nil
	}
	cp := *auditReq
	cp.Header = preHeader
	return c.inspectRequestHeaders(&cp)
}
