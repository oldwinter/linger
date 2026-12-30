package privacy

import (
	"strings"
)

const (
	authInnerHighEntropyMinLen = 24
	authInnerHighEntropyMin    = 3.8
	jsonNumberMinZeroGapSplit  = 6
	jsonNumberMinChunkDigits   = 8
	jsonNumberMaxChunkLen      = 64
	jsonNumberMaxHeadChunks    = 8
	jsonNumberMaxTailChunks    = 8
)

// isStrictBenignAuthTokenCharset3290 enforces that a single-value auth header
// token classified as benign contains only RFC-standard bearer/API-key token
// characters ([A-Za-z0-9._+/:=-]). Leading or embedded non-auth punctuation
// such as ~, !, $, %, *, ^, |, ?, or # never skips full header scanning.
func isStrictBenignAuthTokenCharset3290(tok string) bool {
	if tok == "" {
		return false
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '.', '_', '+', '/', ':', '=', '-':
			continue
		default:
			return false
		}
	}
	return true
}

// authTokenScanEmbeddedBase64Runs3290 extracts every contiguous Base64/RawURL
// run inside an auth header candidate (splitting across non-Base64 punctuation
// such as ~, !, $, %, *, ^, |, ?, #, and across non-trailing '=' separators)
// and inspects each extracted run through multi-layer Base64 and binary checks.
func authTokenScanEmbeddedBase64Runs3290(lowerName, cand string) bool {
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
		if len(run) >= 12 && run != cand {
			if authTokenCheckBase64Layers3265(lowerName, run, false, 0) {
				return true
			}
		}
		// Also inspect tails after internal '=' (e.g. key=QUtJQ...) that would
		// otherwise fail whole-run Base64 decoding due to non-trailing '='.
		if eqIdx := strings.IndexByte(run, '='); eqIdx >= 0 && eqIdx+1 < len(run) {
			if tail := run[eqIdx+1:]; len(tail) >= 12 && tail != cand {
				if authTokenCheckBase64Layers3265(lowerName, tail, false, 0) {
					return true
				}
			}
		}
	}
	return false
}

// authTokenCheckBase64AtDepthLimit3290 fails closed when an auth header reaches
// maxBase64DecodeDepth (4 nested layers), running the complete decoded-byte
// check suite (file magic, auditable text, UTF-16LE/BE, UTF-32LE/BE, printable
// text runs, and strict opaque binary) so 5-layer Base64 payloads cannot drop
// binary or wide-text checks at the depth boundary.
func authTokenCheckBase64AtDepthLimit3290(raw string) bool {
	dec, ok := decodeBoundedBase64(raw)
	if !ok {
		return false
	}
	if hasBinaryFileMagic(dec) || isValidAuditableTextBytes(dec) {
		return true
	}
	if _, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
		return true
	}
	if _, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
		return true
	}
	for _, run := range extractPrintableTextRuns(dec) {
		if authTokenHasInnerDisallowedSecretOrPII3290(run) {
			return true
		}
	}
	if isStrictOpaqueBinaryBase64(raw, dec) {
		return true
	}
	// At depth >= maxBase64DecodeDepth we are already 4 Base64 layers deep
	// inside an auth header: fail closed on any further decodable non-trivial
	// payload that is not a benign scalar identifier.
	if len(dec) >= 8 && !isOrdinaryProseWord(raw) && !isUUIDShape(raw) &&
		!isPureHexString(raw) && !isLowercaseBenignPathSlug(raw) {
		return true
	}
	return false
}

// authTokenHasInnerDisallowedSecretOrPII3290 inspects already-decoded Base64
// or JWT inner payloads (never the outer raw auth credential itself) with full
// deterministic detectors, high-entropy detection, and zero API_KEY exemptions.
func authTokenHasInnerDisallowedSecretOrPII3290(s string) bool {
	if authTokenMatchDirectDetectorsInner3290(s) {
		return true
	}
	if needsInvisibleOrFullwidthNormalize(s) {
		if norm := normalizeInvisibleAndFullwidth(s); norm != "" && norm != s {
			if authTokenMatchDirectDetectorsInner3290(norm) {
				return true
			}
		}
	}
	return false
}

func authTokenMatchDirectDetectorsInner3290(s string) bool {
	if len(detectPEMPrivateKeys(s)) > 0 ||
		len(detectEmails(s)) > 0 ||
		len(detectSSNs(s)) > 0 ||
		len(detectCNResidentIDs(s)) > 0 ||
		len(detectCreditCards(s)) > 0 ||
		len(detectPhones(s)) > 0 ||
		len(detectInternalIPs(s)) > 0 ||
		len(detectSlashBase64HighEntropy(s, authInnerHighEntropyMinLen, authInnerHighEntropyMin)) > 0 ||
		len(detectTokenAndAssignmentSecrets(s, true, authInnerHighEntropyMinLen, authInnerHighEntropyMin)) > 0 {
		return true
	}
	return false
}

// authTokenInspectDecodedText3290 inspects decoded Base64 and JWT inner text
// payloads with bounded multi-layer percent decoding (failing closed on
// residual percent nesting), post-percent JSON \uXXXX unescaping, Unicode
// normalization, high-entropy + unexempted API-key detection, and recursive
// embedded Base64 inspection.
func authTokenInspectDecodedText3290(lowerName, text string, depth int) bool {
	if text == "" {
		return false
	}
	seen := make(map[string]struct{}, 8)
	var checkText func(candidate string) bool
	checkText = func(candidate string) bool {
		if candidate == "" {
			return false
		}
		if _, dup := seen[candidate]; dup {
			return false
		}
		seen[candidate] = struct{}{}
		if containsDataSchemeASCII(candidate) {
			return true
		}
		if authTokenHasInnerDisallowedSecretOrPII3290(candidate) {
			return true
		}
		if needsInvisibleOrFullwidthNormalize(candidate) {
			if norm := normalizeInvisibleAndFullwidth(candidate); norm != "" && norm != candidate {
				if checkText(norm) {
					return true
				}
			}
		}
		if unescaped, changed := unescapeJSONUnicodeEscapes(candidate); changed && unescaped != candidate {
			if checkText(unescaped) {
				return true
			}
		}
		trimmed := strings.TrimSpace(candidate)
		if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
			if authTokenCheckBase64Layers3265(lowerName, trimmed, false, depth) {
				return true
			}
		}
		for i := 0; i < len(candidate); {
			if !isEmbeddedBase64Byte(candidate[i]) {
				i++
				continue
			}
			start := i
			for i < len(candidate) && isEmbeddedBase64Byte(candidate[i]) {
				i++
			}
			tok := candidate[start:i]
			if len(tok) < 12 || tok == trimmed {
				continue
			}
			if isOrdinaryProseWord(tok) || isUUIDShape(tok) || isGitSHAShape(tok) ||
				isPureHexString(tok) || isBenignModelPathSegment(tok) || isDatedProtocolTag(tok) ||
				isCamelCaseCodeIdentifier(tok) {
				continue
			}
			if authTokenCheckBase64Layers3265(lowerName, tok, false, depth) {
				return true
			}
		}
		return false
	}

	inspectPercentChain := func(seed string) bool {
		if strings.IndexByte(seed, '%') < 0 {
			return false
		}
		hit := false
		emitInvalidPercentBreakVariants3290(seed, false, func(broken string) {
			if !hit && broken != seed && checkText(broken) {
				hit = true
			}
		})
		if hit {
			return true
		}
		cur := seed
		for range maxPercentDecodeLayers {
			if strings.IndexByte(cur, '%') < 0 {
				break
			}
			emitInvalidPercentBreakVariants3290(cur, false, func(broken string) {
				if !hit && broken != cur && checkText(broken) {
					hit = true
				}
			})
			if hit {
				return true
			}
			dec, pctChanged, _ := lenientPercentDecode(cur, false)
			if !pctChanged || dec == cur {
				break
			}
			if checkText(dec) {
				return true
			}
			cur = dec
		}
		if strings.IndexByte(cur, '%') >= 0 {
			emitInvalidPercentBreakVariants3290(cur, false, func(broken string) {
				if !hit && broken != cur && checkText(broken) {
					hit = true
				}
			})
			if hit {
				return true
			}
			if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged {
				return true
			}
		}
		return false
	}

	if checkText(text) {
		return true
	}
	if inspectPercentChain(text) {
		return true
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(text); changed && unescaped != text {
		if inspectPercentChain(unescaped) {
			return true
		}
	}
	if needsInvisibleOrFullwidthNormalize(text) {
		if norm := normalizeInvisibleAndFullwidth(text); norm != "" && norm != text {
			if inspectPercentChain(norm) {
				return true
			}
		}
	}
	return false
}

// emitJSONNumberInspectionStrings3290 linearly extracts bounded inspection
// candidates from any json.Number (short, >128-char long integer, leading
// non-zero fractional padding, negative or huge scientific exponents, and up
// to 1 MiB numbers in O(N) time and O(1) extra memory). Shared by both live
// slot collection and duplicate-key shadowed-value harvesting.
func emitJSONNumberInspectionStrings3290(raw string, emit func(string)) {
	if raw == "" {
		return
	}
	seen := make(map[string]struct{}, 4)
	emitUnique := func(s string) {
		if len(s) < jsonNumberMinChunkDigits {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		emit(s)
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
	hasExp := false
	if eIdx := strings.IndexAny(s, "eE"); eIdx >= 0 {
		mantissa = s[:eIdx]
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

	emitZeroSeparatedSinglePart3290(intPart, emitUnique)
	if hasDot {
		emitZeroSeparatedSinglePart3290(fracPart, emitUnique)
	}
	if hasExp && hasDot {
		emitZeroSeparatedDigitChunks3290(intPart, fracPart, emitUnique)
	}
}

type boundedChunkCollector3290 struct {
	head      [jsonNumberMaxHeadChunks]string
	headCount int
	tail      [jsonNumberMaxTailChunks]string
	tailPos   int
	tailCount int
}

func (c *boundedChunkCollector3290) add(chunk string) {
	if c.headCount < jsonNumberMaxHeadChunks {
		c.head[c.headCount] = chunk
		c.headCount++
		return
	}
	c.tail[c.tailPos] = chunk
	c.tailPos = (c.tailPos + 1) % jsonNumberMaxTailChunks
	c.tailCount++
}

func (c *boundedChunkCollector3290) flush(emit func(string)) {
	for i := 0; i < c.headCount; i++ {
		emit(c.head[i])
	}
	if c.tailCount > 0 {
		nTail := min(c.tailCount, jsonNumberMaxTailChunks)
		startIdx := 0
		if c.tailCount >= jsonNumberMaxTailChunks {
			startIdx = c.tailPos
		}
		for i := 0; i < nTail; i++ {
			emit(c.tail[(startIdx+i)%jsonNumberMaxTailChunks])
		}
	}
}

// emitZeroSeparatedSinglePart3290 scans a single ASCII digit slice without
// per-byte closures, skipping zero runs tightly so 1 MiB numbers complete in
// single-digit milliseconds even under -race.
func emitZeroSeparatedSinglePart3290(part string, emit func(string)) {
	n := len(part)
	if n < jsonNumberMinChunkDigits {
		return
	}
	var col boundedChunkCollector3290
	record := func(start, end int) {
		for start < end && part[start] == '0' {
			start++
		}
		for end > start && part[end-1] == '0' {
			end--
		}
		ln := end - start
		if ln < jsonNumberMinChunkDigits {
			return
		}
		if ln <= jsonNumberMaxChunkLen {
			col.add(part[start:end])
			return
		}
		col.add(part[start : start+jsonNumberMaxChunkLen])
		col.add(part[end-jsonNumberMaxChunkLen : end])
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
			if chunkStart >= 0 && i-zStart >= jsonNumberMinZeroGapSplit {
				record(chunkStart, lastNonZero+1)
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
		record(chunkStart, lastNonZero+1)
	}
	col.flush(emit)
}

// emitZeroSeparatedDigitChunks3290 scans digit stream partA || partB in a
// single O(N) pass with zero full-buffer concatenation, splitting on runs of
// >= jsonNumberMinZeroGapSplit consecutive '0' digits and emitting at most
// jsonNumberMaxHeadChunks + jsonNumberMaxTailChunks bounded significant runs.
func emitZeroSeparatedDigitChunks3290(partA, partB string, emit func(string)) {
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

	var col boundedChunkCollector3290
	recordChunk := func(start, end int) {
		for start < end && byteAt(start) == '0' {
			start++
		}
		for end > start && byteAt(end-1) == '0' {
			end--
		}
		n := end - start
		if n < jsonNumberMinChunkDigits {
			return
		}
		if n <= jsonNumberMaxChunkLen {
			col.add(sliceSpan(start, end))
			return
		}
		col.add(sliceSpan(start, start+jsonNumberMaxChunkLen))
		col.add(sliceSpan(end-jsonNumberMaxChunkLen, end))
	}

	chunkStart := -1
	lastNonZero := -1
	zeroRun := 0
	for i := 0; i < totalLen; i++ {
		c := byteAt(i)
		if c < '0' || c > '9' {
			return
		}
		if c == '0' {
			if chunkStart >= 0 {
				zeroRun++
				if zeroRun >= jsonNumberMinZeroGapSplit {
					recordChunk(chunkStart, lastNonZero+1)
					chunkStart = -1
					lastNonZero = -1
					zeroRun = 0
				}
			}
			continue
		}
		if chunkStart < 0 {
			chunkStart = i
		}
		lastNonZero = i
		zeroRun = 0
	}
	if chunkStart >= 0 && lastNonZero >= chunkStart {
		recordChunk(chunkStart, lastNonZero+1)
	}
	col.flush(emit)
}
