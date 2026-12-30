package privacy

import (
	"bytes"
	"encoding/base64"
	"strings"
	"unicode/utf8"
)

const maxSpaceSplitB64AuthRuns3366 = 64

// authTokenInspectDeterministicEscapes3366 runs a bounded 4-iteration escape
// fixpoint loop (percent, JSON \uXXXX/\/\b/\f/\n/\r/\t, and invisible/C0
// normalization) using deterministic secret/PII detectors ONLY (no high-entropy
// heuristic) so mid-ratio (50%..75%) printable projections and shifted JWT
// signature probes catch interleaved secrets without false-positiving on random
// provider credentials or cryptographic signatures.
func authTokenInspectDeterministicEscapes3366(text string) bool {
	if text == "" {
		return false
	}
	seen := make(map[string]struct{}, 8)
	frontier := []string{text}
	stateOverflow := false

	inspectOne := func(cand string) bool {
		if containsDataSchemeASCII(cand) || authTokenHasDirectUnexemptedSecretOrPII3305(cand) {
			return true
		}
		if wsNorm, changed := authTokenNormalizeWhitespaceToSpace3338(cand); changed &&
			authTokenHasDirectUnexemptedSecretOrPII3305(wsNorm) {
			return true
		}
		return false
	}

	for iter := 0; iter < authInnerFixpointMaxIters3305 && len(frontier) > 0; iter++ {
		nextFrontier := make([]string, 0, len(frontier))
		queuedNext := make(map[string]struct{}, len(frontier))
		enqueue := func(s string) {
			if s == "" {
				return
			}
			if _, ok := seen[s]; ok {
				return
			}
			if _, ok := queuedNext[s]; ok {
				return
			}
			if len(seen)+len(queuedNext) >= authInnerFixpointMaxStates3305 {
				stateOverflow = true
				return
			}
			queuedNext[s] = struct{}{}
			nextFrontier = append(nextFrontier, s)
		}

		for _, cand := range frontier {
			if _, dup := seen[cand]; dup {
				continue
			}
			seen[cand] = struct{}{}
			if inspectOne(cand) {
				return true
			}
			if needsInvisibleOrFullwidthNormalize(cand) {
				if norm := normalizeInvisibleAndFullwidth(cand); norm != "" && norm != cand {
					enqueue(norm)
				}
			}
			if unescaped, changed := unescapeJSONStringEscapes3338(cand); changed && unescaped != cand {
				enqueue(unescaped)
			}
			if strings.IndexByte(cand, '%') >= 0 {
				emitInvalidPercentBreakVariants3290(cand, false, func(broken string) {
					if broken != cand {
						enqueue(broken)
					}
				})
				if dec, pctChanged, _ := lenientPercentDecode(cand, false); pctChanged && dec != cand {
					enqueue(dec)
				}
			}
			if stateOverflow {
				return true
			}
		}
		frontier = nextFrontier
	}

	for _, rem := range frontier {
		if _, dup := seen[rem]; dup {
			continue
		}
		seen[rem] = struct{}{}
		if inspectOne(rem) {
			return true
		}
		if strings.IndexByte(rem, '%') >= 0 {
			hit := false
			emitInvalidPercentBreakVariants3290(rem, false, func(broken string) {
				if !hit && broken != rem && inspectOne(broken) {
					hit = true
				}
			})
			if hit {
				return true
			}
			if _, pctChanged, _ := lenientPercentDecode(rem, false); pctChanged {
				return true
			}
		}
		if _, changed := unescapeJSONUnicodeEscapes(rem); changed {
			return true
		}
	}
	return false
}

// authTokenInspectJWTSignature3366 validates RFC 7515 RawURL Base64 JWT
// signatures at offset 0 and additionally scans 1..3-byte modulo-4 shifts
// (trimming len%4==1 tails) with deterministic secret/PII, file-magic, and
// printable-projection checks while keeping random cryptographic HMAC/RSA/
// ECDSA/EdDSA signatures free of false positives.
func authTokenInspectJWTSignature3366(lowerName, sig string) bool {
	if sig == "" || len(sig)%4 == 1 || !isBase64URLStr3290(sig) {
		return true
	}
	dec, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(dec) == 0 || len(dec) > maxMultimodalBase64InspectBytes {
		return true
	}
	if authTokenHasDirectUnexemptedSecretOrPII3305(sig) {
		return true
	}
	if hasBinaryFileMagic(dec) {
		return true
	}
	if isValidAuditableTextBytes(dec) && authTokenInspectDecodedText3305(lowerName, string(dec), 1) {
		return true
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 && authTokenInspectDecodedText3305(lowerName, utf16Text, 1) {
		return true
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 && authTokenInspectDecodedText3305(lowerName, utf32Text, 1) {
		return true
	}
	if authTokenInspectPrintableBytes3338(lowerName, dec, 1) {
		return true
	}

	inspectShiftedBytes := func(cand string) bool {
		if len(cand) < 12 || len(cand)%4 == 1 {
			return false
		}
		if authTokenHasDirectUnexemptedSecretOrPII3305(cand) {
			return true
		}
		sdec, serr := base64.RawURLEncoding.DecodeString(cand)
		if serr != nil || len(sdec) == 0 || len(sdec) > maxMultimodalBase64InspectBytes {
			return false
		}
		if hasBinaryFileMagic(sdec) {
			return true
		}
		if isValidAuditableTextBytes(sdec) {
			return authTokenInspectJWTSigShiftedText3366(string(sdec), 0)
		}
		if utf16Text, ok16 := decodeUTF16TextIfLikely(sdec); ok16 && authTokenInspectJWTSigShiftedText3366(utf16Text, 0) {
			return true
		}
		if utf32Text, ok32 := decodeUTF32TextIfLikely(sdec); ok32 && authTokenInspectJWTSigShiftedText3366(utf32Text, 0) {
			return true
		}
		for _, run := range extractPrintableTextRuns(sdec) {
			if authTokenInspectJWTSigShiftedText3366(run, 0) {
				return true
			}
		}
		if len(sdec) >= 11 && len(sdec) <= maxPrintableRunTotalBytes {
			printableCount := 0
			for _, c := range sdec {
				if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
					printableCount++
				}
			}
			if printableCount >= 11 && printableCount != len(sdec) && printableCount*2 >= len(sdec) {
				var b strings.Builder
				b.Grow(printableCount)
				for _, c := range sdec {
					if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
						b.WriteByte(c)
					}
				}
				if authTokenInspectJWTSigShiftedText3366(b.String(), 0) {
					return true
				}
			}
		}
		return false
	}

	n := len(sig)
	for offset := 1; offset <= 3 && n-offset >= 12; offset++ {
		sub := sig[offset:]
		if len(sub)%4 == 1 {
			if len(sub) >= 13 {
				if inspectShiftedBytes(sub[:len(sub)-1]) {
					return true
				}
			}
			continue
		}
		if inspectShiftedBytes(sub) {
			return true
		}
		if len(sub) >= 16 && len(sub)%4 == 0 {
			if inspectShiftedBytes(sub[:len(sub)-1]) {
				return true
			}
		}
	}
	return false
}

func authTokenInspectJWTSigShiftedText3366(text string, depth int) bool {
	if text == "" {
		return false
	}
	if authTokenInspectDeterministicEscapes3366(text) {
		return true
	}
	if depth >= maxBase64DecodeDepth-1 {
		return false
	}
	trimmed := strings.TrimSpace(text)
	if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
		if dec, ok := decodeBoundedBase64(trimmed); ok && isValidAuditableTextBytes(dec) {
			if authTokenInspectJWTSigShiftedText3366(string(dec), depth+1) {
				return true
			}
		}
	}
	return false
}

// hasProviderIDExplicitBinarySuffix3366 inspects every '_'/'-' delimited
// segment and suffix across offsets 0..3 (trimming len%4==1 tails) and fails
// closed if delimiter checks exceed maxProviderIDDelimChecks3338.
func hasProviderIDExplicitBinarySuffix3366(compact string) bool {
	if !isKnownProviderIDPrefixToken(compact) {
		return false
	}
	checkWithShifts := func(seg string) bool {
		if isExplicitBinaryProviderSegment3338(seg) {
			return true
		}
		m := len(seg)
		for offset := 1; offset <= 3 && m-offset >= 12; offset++ {
			sub := seg[offset:]
			if sub[0] == '-' || sub[0] == '_' {
				continue
			}
			if len(sub)%4 == 1 {
				if len(sub) >= 13 {
					trimmed := sub[:len(sub)-1]
					if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
						if isExplicitBinaryProviderSegment3338(trimmed) {
							return true
						}
					}
				}
				continue
			}
			if isExplicitBinaryProviderSegment3338(sub) {
				return true
			}
		}
		if m >= 13 && m%4 == 1 {
			trimmed := seg[:m-1]
			if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
				if isExplicitBinaryProviderSegment3338(trimmed) {
					return true
				}
			}
		}
		return false
	}

	n := len(compact)
	checks := 0
	segStart := 0
	for i := 0; i <= n; i++ {
		if i < n && compact[i] != '_' && compact[i] != '-' {
			continue
		}
		if segStart > 0 && i-segStart >= 12 {
			if checks >= maxProviderIDDelimChecks3338 {
				return true
			}
			checks++
			if checkWithShifts(compact[segStart:i]) {
				return true
			}
		}
		if i < n && n-(i+1) >= 12 {
			if checks >= maxProviderIDDelimChecks3338 {
				return true
			}
			checks++
			if checkWithShifts(compact[i+1:]) {
				return true
			}
		}
		segStart = i + 1
	}
	return false
}

// visitProviderIDShiftedCandidates3366 invokes visit on every '_'/'-'
// delimited segment and suffix of a known provider ID across offsets 0..3
// (trimming len%4==1 tails), reporting overflow=true when delimiter checks
// exceed maxProviderIDDelimChecks3338 so Strict callers fail closed.
func visitProviderIDShiftedCandidates3366(tok string, visit func(cand string, offset int)) (overflow bool) {
	emitShifts := func(seg string) {
		visit(seg, 0)
		m := len(seg)
		for offset := 1; offset <= 3 && m-offset >= 12; offset++ {
			sub := seg[offset:]
			if sub[0] == '-' || sub[0] == '_' {
				continue
			}
			if len(sub)%4 == 1 {
				if len(sub) >= 13 {
					trimmed := sub[:len(sub)-1]
					if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
						visit(trimmed, offset)
					}
				}
				continue
			}
			visit(sub, offset)
		}
		if m >= 13 && m%4 == 1 {
			trimmed := seg[:m-1]
			if last := trimmed[len(trimmed)-1]; last != '-' && last != '_' {
				visit(trimmed, 0)
			}
		}
	}

	n := len(tok)
	checks := 0
	segStart := 0
	for i := 0; i <= n; i++ {
		if i < n && tok[i] != '_' && tok[i] != '-' {
			continue
		}
		if segStart > 0 && i-segStart >= 12 {
			if checks >= maxProviderIDDelimChecks3338 {
				return true
			}
			checks++
			emitShifts(tok[segStart:i])
		}
		if i < n && n-(i+1) >= 12 {
			if checks >= maxProviderIDDelimChecks3338 {
				return true
			}
			checks++
			emitShifts(tok[i+1:])
		}
		segStart = i + 1
	}
	return false
}

// isUpperSnakeCaseIdentifier3366 structurally validates genuine
// UPPER_SNAKE_CASE constants (multi-letter alphabetic words, bounded digit
// ratio <40%, no leading/trailing/consecutive underscores, no majority
// single-char segments, no repetitive non-word patterns) without word lists,
// rejecting binary disguises such as 20x "9_9_" or "DATA_" + 31x "9_".
func isUpperSnakeCaseIdentifier3366(s string) bool {
	n := len(s)
	if n < 3 || n > 128 || s[0] < 'A' || s[0] > 'Z' || s[n-1] == '_' || strings.IndexByte(s, '_') < 0 {
		return false
	}
	if hasEmbeddedKnownSecretPrefix3290(s) {
		return false
	}

	var (
		segCount             int
		alphaNumCount        int
		digitCount           int
		alphaSegs            int
		multiLetterAlphaSegs int
		alphaSegsGE3         int
		vowelSegsGE3         int
		singleCharSegs       int
		curDigitRun          int
		maxDigitRun          int
		hasAnyVowel          bool
		segStart             int
	)
	var segFreq map[string]int
	maxSameSeg := 0

	for i := 0; i <= n; i++ {
		if i < n {
			c := s[i]
			if c != '_' {
				if c >= 'A' && c <= 'Z' {
					alphaNumCount++
					curDigitRun = 0
					if isASCIIVowelOrY3290(c) {
						hasAnyVowel = true
					}
					continue
				}
				if c >= '0' && c <= '9' {
					alphaNumCount++
					digitCount++
					curDigitRun++
					if curDigitRun > maxDigitRun {
						maxDigitRun = curDigitRun
					}
					continue
				}
				return false
			}
			if i == segStart {
				return false
			}
		}
		seg := s[segStart:i]
		segCount++
		if len(seg) == 1 {
			singleCharSegs++
		}
		segAlpha := 0
		segHasDigit := false
		segHasVowel := false
		for j := 0; j < len(seg); j++ {
			ch := seg[j]
			if ch >= '0' && ch <= '9' {
				segHasDigit = true
			} else {
				segAlpha++
				if isASCIIVowelOrY3290(ch) {
					segHasVowel = true
				}
			}
		}
		if segAlpha > 0 {
			alphaSegs++
		}
		if segAlpha >= 2 {
			multiLetterAlphaSegs++
		}
		if segAlpha > 0 && len(seg) >= 3 {
			alphaSegsGE3++
			if segHasVowel {
				vowelSegsGE3++
			}
		}
		if len(seg) >= 16 && segAlpha > 0 && segHasDigit {
			return false
		}
		if n >= 24 {
			if segFreq == nil {
				segFreq = make(map[string]int, 8)
			}
			segFreq[seg]++
			if segFreq[seg] > maxSameSeg {
				maxSameSeg = segFreq[seg]
			}
		}
		segStart = i + 1
		curDigitRun = 0
	}

	if segCount < 2 || multiLetterAlphaSegs == 0 {
		return false
	}
	if digitCount*10 >= alphaNumCount*4 {
		return false
	}
	if singleCharSegs*2 > segCount {
		return false
	}
	if n >= 24 && segCount >= 6 && maxSameSeg*2 >= segCount {
		return false
	}
	if n >= 20 {
		if alphaSegs*2 < segCount || alphaSegsGE3 == 0 || !hasAnyVowel || maxDigitRun > 6 {
			return false
		}
		if alphaSegsGE3 >= 4 && vowelSegsGE3*4 < alphaSegsGE3 {
			return false
		}
	}
	return true
}

// hasUpperSnakeExplicitBinary3366 catches file magic, NUL-heavy, 0xFF-heavy,
// and high-density invalid-UTF-8 non-printable binary disguised as
// UPPER_SNAKE_CASE while keeping real UPPER_SNAKE_CASE constants 0 FP.
func hasUpperSnakeExplicitBinary3366(decoded []byte) bool {
	if len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	if hasBinaryFileMagic(decoded) {
		return true
	}
	nulCount := bytes.Count(decoded, []byte{0})
	if nulCount >= 4 && nulCount*5 >= len(decoded) {
		return true
	}
	ffCount := bytes.Count(decoded, []byte{0xff})
	if ffCount >= 4 && ffCount*4 >= len(decoded) {
		return true
	}
	if len(decoded) >= 32 && !utf8.Valid(decoded) {
		nonPrintable := 0
		for _, c := range decoded {
			if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
				continue
			}
			nonPrintable++
		}
		invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
		if invalidUTF8*3 >= len(decoded)*2 && nonPrintable*10 >= len(decoded)*9 {
			return true
		}
	}
	return false
}

// isUnixTimestampIntShape3366 reports whether a finite top-level integer part
// (start==0, atEOF==true) matches a 13-digit Unix ms, 16-digit Unix us, or
// 19-digit Unix ns epoch timestamp (starting with 15..19), preventing
// trailing-zero CN mobile extension from slicing prefixes out of timestamps.
func isUnixTimestampIntShape3366(firstByte, secondByte byte, start, endBase, trailingZeros int, atEOF bool) bool {
	if start != 0 || !atEOF {
		return false
	}
	total := endBase + trailingZeros
	if total != 13 && total != 16 && total != 19 {
		return false
	}
	return firstByte == '1' && secondByte >= '5' && secondByte <= '9'
}
