package privacy

import (
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
)

const (
	maxAuthSubCandidateProbes3338      = 256
	maxAuthNonStandardSegments3338     = 64
	maxAuthNonStandardInspectBytes3338 = 8192
	maxJSONNumberTrailingZeroProbe3338 = 6
)

// authTokenInspectSubCandidates3338 extends authTokenInspectSubCandidates3305
// with O(1) 1..3-byte modulo-4 prefix shifts and len%4==1 trailing-byte trims
// on EVERY delimited sub-segment (after :, ., -, _, /, +, =) as well as the
// outer token, while bounding total probes and preserving benign provider keys
// and magpie-lingerx-<shortAgentID> slugs.
func authTokenInspectSubCandidates3338(lowerName, cand string, allowOpaque bool) bool {
	seen := make(map[string]struct{}, 24)
	probes := 0
	checkSub := func(sub string, subAllowOpaque bool) bool {
		if len(sub) < 12 || sub == cand {
			return false
		}
		if _, dup := seen[sub]; dup {
			return false
		}
		if probes >= maxAuthSubCandidateProbes3338 {
			return true
		}
		seen[sub] = struct{}{}
		probes++
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, sub) {
			return true
		}
		return authTokenCheckBase64Layers3265(lowerName, sub, subAllowOpaque, 0)
	}
	checkSubWithMod4Shifts := func(seg string, segAllowOpaque bool) bool {
		if checkSub(seg, segAllowOpaque) {
			return true
		}
		m := len(seg)
		for offset := 1; offset <= 3 && m-offset >= 12; offset++ {
			sub := seg[offset:]
			if sub[0] == '-' || sub[0] == '_' {
				continue
			}
			if checkSub(sub, segAllowOpaque) {
				return true
			}
			if len(sub) >= 13 && len(sub)%4 == 1 {
				trimmed := sub[:len(sub)-1]
				if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
					if checkSub(trimmed, segAllowOpaque) {
						return true
					}
				}
			}
		}
		if m >= 13 && m%4 == 1 {
			trimmed := seg[:m-1]
			if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
				if checkSub(trimmed, segAllowOpaque) {
					return true
				}
			}
		}
		return false
	}

	// 1. Trim leading RFC-6750 / Base64 delimiter prefixes (-, _, +, /, =, :, .).
	if trimmed := strings.TrimLeft(cand, "-_+/=:."); trimmed != cand && checkSubWithMod4Shifts(trimmed, false) {
		return true
	}
	if trimmedRight := strings.TrimRight(cand, ":."); trimmedRight != cand && checkSubWithMod4Shifts(trimmedRight, false) {
		return true
	}

	// 2. Scan contiguous embedded Base64 runs across non-Base64 punctuation
	// and split on EVERY '=' run (covering ==<b64>, a=b=<b64>, a=b=c<b64>, and <b64>=tail).
	n := len(cand)
	for i := 0; i < n; {
		if !isEmbeddedBase64Byte(cand[i]) {
			i++
			continue
		}
		start := i
		for i < n && isEmbeddedBase64Byte(cand[i]) {
			i++
		}
		run := cand[start:i]
		runAllowOpaque := allowOpaque && start == 0 && i == n
		if len(run) >= 12 {
			if checkSubWithMod4Shifts(run, runAllowOpaque) {
				return true
			}
			if trimmedRun := strings.TrimLeft(run, "-_+/="); trimmedRun != run && checkSubWithMod4Shifts(trimmedRun, false) {
				return true
			}
		}
		for k := 0; k < len(run); {
			if run[k] != '=' {
				k++
				continue
			}
			kEnd := k
			for kEnd < len(run) && run[kEnd] == '=' {
				kEnd++
			}
			if kEnd-k <= 2 && kEnd >= 12 && checkSub(run[:kEnd], false) {
				return true
			}
			if kEnd < len(run) {
				tail := run[kEnd:]
				if checkSubWithMod4Shifts(tail, false) {
					return true
				}
				if trimmedTail := strings.TrimLeft(tail, "-_+/="); trimmedTail != tail && checkSubWithMod4Shifts(trimmedTail, false) {
					return true
				}
			}
			k = kEnd
		}
	}

	// 3. Single-delimiter splits and bounded suffixes across -, _, +, /, :, .
	// with O(1) modulo-4 shifts applied to every delimited segment and suffix.
	for _, delim := range []byte{'-', '_', '+', '/', ':', '.'} {
		if strings.IndexByte(cand, delim) < 0 {
			continue
		}
		segAllowOpaque := allowOpaque && (delim == '-' || delim == '_')
		segStart := 0
		for i := 0; i <= n; i++ {
			if i < n && cand[i] != delim {
				continue
			}
			seg := cand[segStart:i]
			if len(seg) >= 12 && checkSubWithMod4Shifts(seg, segAllowOpaque) {
				return true
			}
			if i < n {
				suffix := cand[i+1:]
				if len(suffix) >= 12 && suffix[0] != '-' && suffix[0] != '_' {
					if checkSubWithMod4Shifts(suffix, segAllowOpaque) {
						return true
					}
				}
			}
			segStart = i + 1
		}
	}

	// 4. Outer modulo-4 alignment shifts (1..3 byte prefix) and len%4==1 trim.
	for offset := 1; offset <= 3 && n-offset >= 12; offset++ {
		sub := cand[offset:]
		if sub[0] == '-' || sub[0] == '_' {
			continue
		}
		if checkSub(sub, allowOpaque) {
			return true
		}
	}
	if n >= 13 && n%4 == 1 {
		sub := cand[:n-1]
		if last := sub[len(sub)-1]; last != '-' && last != '_' {
			if checkSub(sub, allowOpaque) {
				return true
			}
		}
	}
	return false
}

// authTokenInspectSingleValueLayers3338 runs the full percent-decode + Base64
// + sub-candidate inspection pipeline on a single auth token value.
func authTokenInspectSingleValueLayers3338(lowerName, tok string) bool {
	if tok == "" {
		return false
	}
	if containsDataSchemeASCII(tok) || needsInvisibleOrFullwidthNormalize(tok) {
		return true
	}
	seen := make(map[string]struct{}, 8)
	inspectLayer := func(cand string) bool {
		if cand == "" {
			return false
		}
		if _, dup := seen[cand]; dup {
			return false
		}
		seen[cand] = struct{}{}
		return authTokenInspectCandidate3265(lowerName, cand)
	}
	if inspectLayer(tok) {
		return true
	}
	if strings.IndexByte(tok, '%') < 0 {
		return false
	}
	brokenHit := false
	emitInvalidPercentBreakVariants3290(tok, false, func(broken string) {
		if !brokenHit && broken != tok && inspectLayer(broken) {
			brokenHit = true
		}
	})
	if brokenHit {
		return true
	}
	cur := tok
	for range maxPercentDecodeLayers {
		if strings.IndexByte(cur, '%') < 0 {
			break
		}
		emitInvalidPercentBreakVariants3290(cur, false, func(broken string) {
			if !brokenHit && broken != cur && inspectLayer(broken) {
				brokenHit = true
			}
		})
		if brokenHit {
			return true
		}
		dec, pctChanged, _ := lenientPercentDecode(cur, false)
		if !pctChanged || dec == cur {
			break
		}
		if containsDataSchemeASCII(dec) || needsInvisibleOrFullwidthNormalize(dec) {
			return true
		}
		if inspectLayer(dec) {
			return true
		}
		cur = dec
	}
	if strings.IndexByte(cur, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(cur, false, func(broken string) {
			if !brokenHit && broken != cur && inspectLayer(broken) {
				brokenHit = true
			}
		})
		if brokenHit {
			return true
		}
		if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged {
			return true
		}
	}
	return false
}

// authHeaderInspectNonStandardValue3338 ensures non-Bearer Authorization
// schemes (e.g. Token, ApiKey, Basic, custom schemes), comma/semicolon-separated
// API-key headers, and oversized (>512 B) auth values still execute the exact
// same sub-candidate, leading-delimiter stripping, modulo-4 shift, percent, and
// Base64 inspection pipeline instead of exiting early.
func authHeaderInspectNonStandardValue3338(lowerName, trimmed string) bool {
	if trimmed == "" {
		return false
	}
	if containsDataSchemeASCII(trimmed) || needsInvisibleOrFullwidthNormalize(trimmed) {
		return true
	}
	if len(trimmed) > maxAuthNonStandardInspectBytes3338 {
		return true
	}

	seen := make(map[string]struct{}, 16)
	segments := make([]string, 0, 8)
	addSeg := func(s string) bool {
		s = strings.TrimSpace(s)
		if s == "" {
			return false
		}
		if _, dup := seen[s]; dup {
			return false
		}
		if len(segments) >= maxAuthNonStandardSegments3338 {
			return true
		}
		seen[s] = struct{}{}
		segments = append(segments, s)
		return false
	}

	if lowerName == "authorization" {
		if _, rest, ok := strings.Cut(trimmed, " "); ok {
			if addSeg(rest) {
				return true
			}
		}
	}
	if addSeg(trimmed) {
		return true
	}

	// Split across comma, semicolon, and ASCII whitespace boundaries so
	// multi-segment API-key headers ("==MTIzLTQ1LTY3ODk=;", "+MTIz...,x")
	// and auth-param lists are each inspected through the full pipeline.
	for _, piece := range strings.FieldsFunc(trimmed, func(r rune) bool {
		return r == ',' || r == ';' || r == ' ' || r == '\t' || r == '\r' || r == '\n'
	}) {
		if addSeg(piece) {
			return true
		}
		if _, rhs, hasEq := strings.Cut(piece, "="); hasEq {
			if addSeg(strings.Trim(rhs, `"'`)) {
				return true
			}
		}
	}

	for _, seg := range segments {
		if authTokenInspectSingleValueLayers3338(lowerName, seg) {
			return true
		}
	}
	return false
}

// authTokenInspectPrintableBytes3338 inspects decoded non-auditable binary
// bytes for both extracted printable runs (routed through the full
// authTokenInspectDecodedText3305 pipeline) AND predominantly-printable blobs
// split by stray control/invalid bytes (e.g. AKIA\x810000TESTFAKE9999).
func authTokenInspectPrintableBytes3338(lowerName string, decoded []byte, depth int) bool {
	for _, run := range extractPrintableTextRuns(decoded) {
		if authTokenInspectDecodedText3305(lowerName, run, depth) {
			return true
		}
	}
	if len(decoded) < 8 || len(decoded) > maxPrintableRunTotalBytes {
		return false
	}
	printableCount := 0
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount < 8 || printableCount == len(decoded) {
		return false
	}
	highRatio := printableCount*4 >= len(decoded)*3
	midRatio := printableCount >= 11 && printableCount*2 >= len(decoded)
	if !highRatio && !midRatio {
		return false
	}
	var b strings.Builder
	b.Grow(printableCount)
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			b.WriteByte(c)
		}
	}
	stripped := b.String()
	if highRatio {
		if authTokenHasInnerDisallowedSecretOrPII3290(stripped) || containsDataSchemeASCII(stripped) {
			return true
		}
		if strings.IndexByte(stripped, '%') >= 0 || strings.IndexByte(stripped, '\\') >= 0 {
			if authTokenInspectDecodedText3305(lowerName, stripped, depth) {
				return true
			}
		}
		return false
	}
	// Mid-ratio (50%..75%, printableCount >= 12): deterministic secret/PII
	// detection ONLY (never Shannon high-entropy) so random sk- API keys stay
	// 0 FP while interleaved binary+secret payloads are deterministically caught.
	if authTokenHasDirectUnexemptedSecretOrPII3305(stripped) || containsDataSchemeASCII(stripped) {
		return true
	}
	if wsNorm, changed := authTokenNormalizeWhitespaceToSpace3338(stripped); changed &&
		authTokenHasDirectUnexemptedSecretOrPII3305(wsNorm) {
		return true
	}
	if strings.IndexByte(stripped, '%') >= 0 || strings.IndexByte(stripped, '\\') >= 0 {
		if authTokenInspectDeterministicEscapes3366(stripped) {
			return true
		}
	}
	return false
}

// authTokenInspectJWT3338 strictly parses BOTH JWT header (parts[0]) and
// payload (parts[1]) with decodeStrictJSONObject so real JSON string unescaping
// (\n, \t, \r, \", \\, \/, \uXXXX) and shadowed duplicate-key harvesting cover
// every nested claim value, while also enforcing strict RFC 7515 RawURL Base64
// signature validation.
func authTokenInspectJWT3338(lowerName, tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return true
	}
	for i := range 2 {
		seg := parts[i]
		if seg == "" || len(seg)%4 == 1 || !isBase64URLStr3290(seg) {
			return true
		}
		dec, err := base64.RawURLEncoding.DecodeString(seg)
		if err != nil || len(dec) == 0 || len(dec) > maxMultimodalBase64InspectBytes {
			return true
		}
		if !isValidAuditableTextBytes(dec) {
			return true
		}
		trimmed := strings.TrimSpace(string(dec))
		if len(trimmed) < 2 || trimmed[0] != '{' || trimmed[len(trimmed)-1] != '}' {
			return true
		}
		doc, meta, err := decodeStrictJSONObject(dec)
		if err != nil || doc == nil {
			return true
		}
		for _, shadowed := range meta.shadowedStrings {
			if authTokenInspectDecodedText3305(lowerName, shadowed, 1) {
				return true
			}
		}
		if authTokenInspectJSONValue3338(lowerName, doc, 0) {
			return true
		}
		if authTokenInspectDecodedText3305(lowerName, trimmed, 1) {
			return true
		}
	}

	return authTokenInspectJWTSignature3366(lowerName, parts[2])
}

func authTokenInspectJSONValue3338(lowerName string, v any, depth int) bool {
	if v == nil || depth > maxStrictJSONDepth {
		return depth > maxStrictJSONDepth
	}
	switch typed := v.(type) {
	case string:
		return authTokenInspectDecodedText3305(lowerName, typed, 1)
	case json.Number:
		hit := false
		emitJSONNumberInspectionStrings3338(typed.String(), func(s string) {
			if !hit && authTokenHasInnerDisallowedSecretOrPII3290(s) {
				hit = true
			}
		})
		return hit
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			if authTokenInspectDecodedText3305(lowerName, k, 1) {
				return true
			}
			if authTokenInspectJSONValue3338(lowerName, typed[k], depth+1) {
				return true
			}
		}
	case []any:
		for _, item := range typed {
			if authTokenInspectJSONValue3338(lowerName, item, depth+1) {
				return true
			}
		}
	}
	return false
}

// unescapeJSONStringEscapes3338 decodes JSON \uXXXX (including UTF-16
// surrogate pairs), \/, \n, \t, \r, and \\ escapes in a single left-to-right
// pass so escaped slashes, tabs, and newlines inside decoded auth/JWT payloads
// are resolved deterministically without double-unescaping.
func unescapeJSONStringEscapes3338(s string) (string, bool) {
	if strings.IndexByte(s, '\\') < 0 {
		return s, false
	}
	var b strings.Builder
	changed := false
	n := len(s)
	for i := 0; i < n; {
		if s[i] == '\\' && i+1 < n {
			next := s[i+1]
			switch next {
			case '/':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('/')
				i += 2
				continue
			case 'b':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\b')
				i += 2
				continue
			case 'f':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\f')
				i += 2
				continue
			case 'n':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\n')
				i += 2
				continue
			case 't':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\t')
				i += 2
				continue
			case 'r':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\r')
				i += 2
				continue
			case '\\':
				if !changed {
					b.Grow(n)
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte('\\')
				i += 2
				continue
			case 'u':
				if i+5 < n {
					if r1, ok1 := parseHex4(s[i+2 : i+6]); ok1 {
						if !changed {
							b.Grow(n)
							b.WriteString(s[:i])
							changed = true
						}
						step := 6
						if i+11 < n && s[i+6] == '\\' && s[i+7] == 'u' && r1 >= 0xD800 && r1 <= 0xDBFF {
							if r2, ok2 := parseHex4(s[i+8 : i+12]); ok2 && r2 >= 0xDC00 && r2 <= 0xDFFF {
								step = 12
							}
						}
						uExact, _ := unescapeJSONUnicodeEscapes(s[i : i+step])
						b.WriteString(uExact)
						i += step
						continue
					}
				}
			}
		}
		if changed {
			b.WriteByte(s[i])
		}
		i++
	}
	if !changed {
		return s, false
	}
	return b.String(), true
}

// authTokenNormalizeWhitespaceToSpace3338 replaces ASCII \t, \r, \n with ' '
// so tab- or newline-separated numeric PII (e.g. "4532\t0151\t1283\t0366")
// inside decoded JWT/auth strings is caught by credit-card and phone detectors.
func authTokenNormalizeWhitespaceToSpace3338(s string) (string, bool) {
	if !strings.ContainsAny(s, "\t\r\n") {
		return s, false
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\t' || c == '\r' || c == '\n' {
			b.WriteByte(' ')
		} else {
			b.WriteByte(c)
		}
	}
	return b.String(), true
}

// emitJSONNumberInspectionStrings3338 preserves meaningful trailing '0' digits
// on large (>128-char) json.Number mantissa and exponent chunks (both at EOF
// and immediately before >=6-zero separator runs) so valid Visa/Mastercard
// numbers, CN mobile numbers, and CN resident IDs ending in '0' (or '00'..'0000')
// are never truncated while maintaining O(N) time and O(1) extra memory.
func emitJSONNumberInspectionStrings3338(raw string, emit func(string)) {
	if raw == "" {
		return
	}
	seen := make(map[string]struct{}, 8)
	distinctEmitted := 0
	piiEmitted := 0

	emitUnique := func(s string) {
		if len(s) < jsonNumberMinChunkDigits {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		distinctEmitted++
		emit(s)
	}

	emitPII := func(s string) {
		if piiEmitted >= jsonNumberMaxStreamingPII3305 {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		piiEmitted++
		emit(s)
	}

	emitStreamChunk := func(s string) {
		if len(s) < jsonNumberMinChunkDigits {
			return
		}
		if distinctEmitted < jsonNumberMaxDistinctEmit3305 {
			emitUnique(s)
			return
		}
		if piiEmitted < jsonNumberMaxStreamingPII3305 && isPureDigitsNumericPII3305(s) {
			emitPII(s)
		}
	}

	if len(raw) >= jsonNumberMinChunkDigits && len(raw) <= maxRawJSONNumberScanLen {
		emitUnique(raw)
	}

	s := strings.TrimSpace(raw)
	if s == "" {
		return
	}
	if s[0] == '-' || s[0] == '+' {
		s = s[1:]
	}
	mantissa := s
	expPart := ""
	hasExp := false
	if eIdx := strings.IndexAny(s, "eE"); eIdx >= 0 {
		mantissa = s[:eIdx]
		expPart = s[eIdx+1:]
		if len(expPart) > 0 && (expPart[0] == '+' || expPart[0] == '-') {
			expPart = expPart[1:]
		}
		hasExp = true
	}
	if hasExp || len(raw) <= maxRawJSONNumberScanLen {
		if normalized, ok := normalizeJSONNumberForInspection(raw); ok {
			emitUnique(normalized)
		}
	}
	intPart, fracPart, hasDot := strings.Cut(mantissa, ".")
	if len(raw) <= maxRawJSONNumberScanLen && !hasDot && !hasExp {
		return
	}

	streamZeroSeparatedSinglePart3338(intPart, emitStreamChunk, emitPII)
	if hasDot {
		streamZeroSeparatedSinglePart3338(fracPart, emitStreamChunk, emitPII)
	}
	if hasExp && hasDot {
		streamZeroSeparatedDigitChunks3338(intPart, fracPart, emitStreamChunk, emitPII)
	}
	if hasExp && len(expPart) >= jsonNumberMinChunkDigits {
		streamZeroSeparatedSinglePart3338(expPart, emitStreamChunk, emitPII)
	}
}

func streamZeroSeparatedSinglePart3338(part string, emit func(string), emitPII func(string)) {
	n := len(part)
	if n < jsonNumberMinChunkDigits {
		return
	}
	if n >= simdDigitCountMinBytes3338 && strings.Count(part[1:], "0") == n-1 {
		return
	}
	record := func(start, lastNZ, trailingZeros int, atEOF bool) {
		endBase := lastNZ + 1
		for start < endBase && part[start] == '0' {
			start++
		}
		baseLen := endBase - start
		if baseLen <= 0 {
			return
		}
		// Keep full meaningful trailing zeros when terminated at EOF with
		// fewer than jsonNumberMinZeroGapSplit trailing zeros.
		emitEnd := endBase
		if atEOF && trailingZeros > 0 && trailingZeros < jsonNumberMinZeroGapSplit {
			emitEnd = endBase + trailingZeros
		}
		ln := emitEnd - start
		if ln >= jsonNumberMinChunkDigits {
			if ln <= jsonNumberMaxChunkLen {
				emit(part[start:emitEnd])
			} else {
				emit(part[start : start+jsonNumberMaxChunkLen])
				emit(part[emitEnd-jsonNumberMaxChunkLen : emitEnd])
			}
		}
		// Only probe zero-extended spans when terminated by a >=6-zero
		// padding/separator run, while never slicing 11-digit CN mobiles out
		// of finite 13/16/19-digit Unix epoch timestamps.
		if trailingZeros >= jsonNumberMinZeroGapSplit && baseLen >= 7 && baseLen < 19 {
			isUnixTS := baseLen >= 2 && isUnixTimestampIntShape3366(part[start], part[start+1], start, endBase, trailingZeros, atEOF)
			maxZ := min(trailingZeros, maxJSONNumberTrailingZeroProbe3338)
			if maxZ > 19-baseLen {
				maxZ = 19 - baseLen
			}
			for z := 1; z <= maxZ; z++ {
				cand := part[start : endBase+z]
				if isTrailingZeroExtendedNumericPII3338(cand, z, !isUnixTS) {
					emitPII(cand)
				}
			}
		}
	}

	chunkStart := -1
	lastNonZero := -1
	for i := 0; i < n; {
		c := part[i]
		if c == '0' {
			zStart := i
			i++
			for i < n && part[i] == '0' {
				i++
			}
			zLen := i - zStart
			if chunkStart >= 0 && zLen >= jsonNumberMinZeroGapSplit {
				record(chunkStart, lastNonZero, zLen, i == n)
				chunkStart = -1
				lastNonZero = -1
			}
			continue
		}
		if c < '1' || c > '9' {
			return
		}
		if chunkStart < 0 {
			chunkStart = i
		}
		lastNonZero = i
		i++
	}
	if chunkStart >= 0 && lastNonZero >= chunkStart {
		record(chunkStart, lastNonZero, n-1-lastNonZero, true)
	}
}

func streamZeroSeparatedDigitChunks3338(partA, partB string, emit func(string), emitPII func(string)) {
	totalLen := len(partA) + len(partB)
	if totalLen < jsonNumberMinChunkDigits {
		return
	}
	byteAt := func(idx int) byte {
		if idx < len(partA) {
			return partA[idx]
		}
		return partB[idx-len(partA)]
	}
	sliceSpan := func(start, end int) string {
		if end <= len(partA) {
			return partA[start:end]
		}
		if start >= len(partA) {
			return partB[start-len(partA) : end-len(partA)]
		}
		return partA[start:] + partB[:end-len(partA)]
	}

	recordChunk := func(start, lastNZ, trailingZeros int, atEOF bool) {
		endBase := lastNZ + 1
		for start < endBase && byteAt(start) == '0' {
			start++
		}
		baseLen := endBase - start
		if baseLen <= 0 {
			return
		}
		emitEnd := endBase
		if atEOF && trailingZeros > 0 && trailingZeros < jsonNumberMinZeroGapSplit {
			emitEnd = endBase + trailingZeros
		}
		ln := emitEnd - start
		if ln >= jsonNumberMinChunkDigits {
			if ln <= jsonNumberMaxChunkLen {
				emit(sliceSpan(start, emitEnd))
			} else {
				emit(sliceSpan(start, start+jsonNumberMaxChunkLen))
				emit(sliceSpan(emitEnd-jsonNumberMaxChunkLen, emitEnd))
			}
		}
		if trailingZeros >= jsonNumberMinZeroGapSplit && baseLen >= 7 && baseLen < 19 {
			isUnixTS := baseLen >= 2 && isUnixTimestampIntShape3366(byteAt(start), byteAt(start+1), start, endBase, trailingZeros, atEOF)
			maxZ := min(trailingZeros, maxJSONNumberTrailingZeroProbe3338)
			if maxZ > 19-baseLen {
				maxZ = 19 - baseLen
			}
			for z := 1; z <= maxZ; z++ {
				cand := sliceSpan(start, endBase+z)
				if isTrailingZeroExtendedNumericPII3338(cand, z, !isUnixTS) {
					emitPII(cand)
				}
			}
		}
	}

	chunkStart := -1
	lastNonZero := -1
	for i := 0; i < totalLen; {
		c := byteAt(i)
		if c == '0' {
			zStart := i
			i++
			for i < totalLen && byteAt(i) == '0' {
				i++
			}
			zLen := i - zStart
			if chunkStart >= 0 && zLen >= jsonNumberMinZeroGapSplit {
				recordChunk(chunkStart, lastNonZero, zLen, i == totalLen)
				chunkStart = -1
				lastNonZero = -1
			}
			continue
		}
		if c < '1' || c > '9' {
			return
		}
		if chunkStart < 0 {
			chunkStart = i
		}
		lastNonZero = i
		i++
	}
	if chunkStart >= 0 && lastNonZero >= chunkStart {
		recordChunk(chunkStart, lastNonZero, totalLen-1-lastNonZero, true)
	}
}

func isTrailingZeroExtendedNumericPII3338(chunk string, addedZeros int, allowCNMobile bool) bool {
	n := len(chunk)
	if n < 11 || n > 19 {
		return false
	}
	if n == 18 && isValidCNResidentID(chunk) {
		return true
	}
	if n >= 13 && isValidPaymentCardIIN(chunk) && passesLuhn(chunk) {
		return true
	}
	if allowCNMobile && addedZeros <= 4 {
		if n == 11 && chunk[0] == '1' && chunk[1] >= '3' && chunk[1] <= '9' {
			return true
		}
		if n == 13 && chunk[0] == '8' && chunk[1] == '6' && chunk[2] == '1' && chunk[3] >= '3' && chunk[3] <= '9' {
			return true
		}
	}
	return false
}
