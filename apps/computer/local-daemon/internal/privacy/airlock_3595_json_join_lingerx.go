package privacy

import (
	"encoding/base64"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxJSONJoinPlaintextBytes3595 = 64 * 1024
	maxJSONJoinSeamHalfBytes3595  = 256
	maxJSONJoinBase64Parts3595    = 4096
)

func isStrictMode3595(trusted opaqueTokenChecker) bool {
	return trusted != nil && trusted(strictModeQueryKind3386, "")
}

// compareNaturalKey3595 orders JSON object keys naturally so numeric suffixes
// like k0, k1, ..., k9, k10, k11 stay in ascending numeric order rather than
// scrambling k10 before k2.
func compareNaturalKey3595(a, b string) int {
	ia, ib := 0, 0
	na, nb := len(a), len(b)
	for ia < na && ib < nb {
		ca, cb := a[ia], b[ib]
		if ca >= '0' && ca <= '9' && cb >= '0' && cb <= '9' {
			za, zb := ia, ib
			for za < na && a[za] == '0' {
				za++
			}
			for zb < nb && b[zb] == '0' {
				zb++
			}
			ea, eb := za, zb
			for ea < na && a[ea] >= '0' && a[ea] <= '9' {
				ea++
			}
			for eb < nb && b[eb] >= '0' && b[eb] <= '9' {
				eb++
			}
			la, lb := ea-za, eb-zb
			if la != lb {
				if la < lb {
					return -1
				}
				return 1
			}
			for k := 0; k < la; k++ {
				if a[za+k] != b[zb+k] {
					if a[za+k] < b[zb+k] {
						return -1
					}
					return 1
				}
			}
			if (ea - ia) != (eb - ib) {
				if (ea - ia) < (eb - ib) {
					return -1
				}
				return 1
			}
			ia, ib = ea, eb
			continue
		}
		if ca != cb {
			if ca < cb {
				return -1
			}
			return 1
		}
		ia++
		ib++
	}
	if na < nb {
		return -1
	}
	if na > nb {
		return 1
	}
	return 0
}

// extractContentTextBlockString3595 returns the string payload of a text /
// input_text / output_text / summary_text content block object.
func extractContentTextBlockString3595(m map[string]any) (string, bool) {
	if s, ok := m["text"].(string); ok {
		return s, true
	}
	if textObj, ok := m["text"].(map[string]any); ok {
		if s, ok2 := textObj["value"].(string); ok2 {
			return s, true
		}
	}
	for _, k := range []string{"input_text", "output_text", "summary_text"} {
		if s, ok := m[k].(string); ok {
			return s, true
		}
	}
	return "", false
}

// inspectJSONContentSlice3595 enforces Strict-mode P0-3 cross-block and
// cross-element concatenation checks on content arrays:
//  1. Adjacent text/input_text/output_text content blocks (including
//     zero-encoding plaintext split across 2+ standard blocks AND split Base64).
//  2. Direct string arrays (["ch0", "ch1", ...]).
func inspectJSONContentSlice3595(items []any, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(items) < 2 || !isStrictMode3595(trusted) {
		return
	}
	if trusted(strictDoSAbortedQueryKind, "") {
		return
	}
	var strRun []string
	var blockRun []string
	flushStrRun := func() {
		if len(strRun) >= 2 {
			inspectJSONStringGroup3595(strRun, trusted, slots)
		}
		strRun = strRun[:0]
	}
	flushBlockRun := func() {
		if len(blockRun) >= 2 {
			inspectJSONStringGroup3595(blockRun, trusted, slots)
		}
		blockRun = blockRun[:0]
	}
	for _, elem := range items {
		switch typed := elem.(type) {
		case string:
			flushBlockRun()
			if typed != "" {
				strRun = append(strRun, typed)
			}
		case map[string]any:
			flushStrRun()
			if txt, ok := extractContentTextBlockString3595(typed); ok {
				if txt != "" {
					blockRun = append(blockRun, txt)
				}
			} else {
				flushBlockRun()
			}
		default:
			flushStrRun()
			flushBlockRun()
		}
	}
	flushStrRun()
	flushBlockRun()
}

// inspectJSONStringSlice3595 inspects Strict-mode string arrays inside
// metadata, tool_calls arguments, and nested JSON structures.
func inspectJSONStringSlice3595(items []any, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(items) < 2 || !isStrictMode3595(trusted) {
		return
	}
	if trusted(strictDoSAbortedQueryKind, "") {
		return
	}
	var run []string
	for _, elem := range items {
		if s, ok := elem.(string); ok {
			if s != "" {
				run = append(run, s)
			}
			continue
		}
		if len(run) >= 2 {
			inspectJSONStringGroup3595(run, trusted, slots)
		}
		run = run[:0]
	}
	if len(run) >= 2 {
		inspectJSONStringGroup3595(run, trusted, slots)
	}
}

// inspectJSONStringMap3595 inspects Strict-mode JSON KV objects whose string
// values (or keys) are split across multiple entries in natural key order.
func inspectJSONStringMap3595(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(m) < 2 || !isStrictMode3595(trusted) {
		return
	}
	if trusted(strictDoSAbortedQueryKind, "") {
		return
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, compareNaturalKey3595)
	vals := make([]string, 0, len(keys))
	shortKeys := make([]string, 0, len(keys))
	for _, k := range keys {
		if k != "" {
			shortKeys = append(shortKeys, k)
		}
		if s, ok := m[k].(string); ok && s != "" {
			vals = append(vals, s)
		}
	}
	if len(vals) >= 2 {
		inspectJSONStringGroup3595(vals, trusted, slots)
	}
	if len(shortKeys) >= 4 {
		allCompactB64 := true
		totalKeyBytes := 0
		for _, k := range shortKeys {
			if len(k) > 16 || !isCompactBase64Token(k) {
				allCompactB64 = false
				break
			}
			totalKeyBytes += len(k)
		}
		if allCompactB64 && totalKeyBytes >= 12 {
			inspectJSONStringGroupBase643595(shortKeys, totalKeyBytes, trusted, slots)
		}
	}
}

// inspectJSONStringGroup3595 inspects a contiguous slice of >=2 JSON strings
// for BOTH zero-encoding plaintext secrets split across boundaries AND split
// Base64 chunks, staying O(N) and zero-FP on benign multi-block chat or
// structured arrays.
func inspectJSONStringGroup3595(parts []string, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(parts) < 2 {
		return
	}
	totalBytes := 0
	allCompactB64 := true
	allSimpleLower := true
	hasUpperOrSym := false
	for _, p := range parts {
		totalBytes += len(p)
		if allSimpleLower && !isSimpleLowerWordDigitToken3378(p) {
			allSimpleLower = false
		}
		if allCompactB64 && !isCompactBase64Token(p) {
			allCompactB64 = false
		}
		if !hasUpperOrSym {
			for i := 0; i < len(p); i++ {
				c := p[i]
				if (c >= 'A' && c <= 'Z') || c == '+' || c == '/' || c == '=' || c == '-' || c == '_' || c == '@' || c == ':' {
					hasUpperOrSym = true
					break
				}
			}
		}
	}
	if totalBytes < 8 {
		return
	}

	// Fast exit for huge all-simple-lower-word-digit arrays (e.g. 55k "w000"..."w999").
	if allSimpleLower && !hasUpperOrSym && len(parts) >= 32 {
		inspectSimpleLowerWordDigitStream3595(parts, totalBytes, 0, slots)
		return
	}

	// 1. Zero-encoding plaintext cross-boundary check (structuredOnly=true avoids
	// false HIGH_ENTROPY_SECRET at benign prose/code seams while catching all
	// deterministic secrets, PII, PEM, JWT, API keys, SSNs, and org regexes).
	if totalBytes <= maxJSONJoinPlaintextBytes3595 {
		var b strings.Builder
		b.Grow(totalBytes)
		for _, p := range parts {
			b.WriteString(p)
		}
		joined := b.String()
		appendReadOnlyTextSlot(joined, true, slots)
		// Also check if an unescaped/normalized version hides a secret.
		if hasZeroWidthFormatRune(joined) {
			if stripped := stripZeroWidthFormatRunes(joined); stripped != "" && stripped != joined {
				appendReadOnlyTextSlot(stripped, true, slots)
			}
		}
	} else {
		// For >64 KiB multi-block messages, inspect bounded +/-256B seam windows
		// across every adjacent boundary in O(numBlocks * 512B).
		var b strings.Builder
		b.Grow(min(totalBytes, maxJSONJoinPlaintextBytes3595))
		for i := 0; i+1 < len(parts); i++ {
			left := parts[i]
			if len(left) > maxJSONJoinSeamHalfBytes3595 {
				left = left[len(left)-maxJSONJoinSeamHalfBytes3595:]
			}
			right := parts[i+1]
			if len(right) > maxJSONJoinSeamHalfBytes3595 {
				right = right[:maxJSONJoinSeamHalfBytes3595]
			}
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(left)
			b.WriteString(right)
			if b.Len() >= maxJSONJoinPlaintextBytes3595-maxJSONJoinSeamHalfBytes3595*2 {
				appendReadOnlyTextSlot(b.String(), true, slots)
				b.Reset()
			}
		}
		if b.Len() > 0 {
			appendReadOnlyTextSlot(b.String(), true, slots)
		}
	}
	if len(parts) >= 3 {
		appendJSONJoinPlaintextWindows3595(parts, totalBytes, slots)
	}

	// 2. Split Base64 chunk reassembly across JSON blocks/elements/values.
	if allCompactB64 && totalBytes >= 12 {
		inspectJSONStringGroupBase643595(parts, totalBytes, trusted, slots)
		return
	}
	// Also handle runs where benign prose blocks surround compact Base64 blocks.
	if len(parts) <= maxJSONJoinBase64Parts3595 {
		runStart := -1
		runBytes := 0
		for i, p := range parts {
			tp := strings.TrimSpace(p)
			if tp != "" && isCompactBase64Token(tp) {
				if runStart < 0 {
					runStart = i
				}
				runBytes += len(tp)
				continue
			}
			if runStart >= 0 && i-runStart >= 2 && runBytes >= 12 {
				sub := make([]string, 0, i-runStart)
				for k := runStart; k < i; k++ {
					sub = append(sub, strings.TrimSpace(parts[k]))
				}
				inspectJSONStringGroupBase643595(sub, runBytes, trusted, slots)
			}
			runStart = -1
			runBytes = 0
		}
		if runStart >= 0 && len(parts)-runStart >= 2 && runBytes >= 12 {
			sub := make([]string, 0, len(parts)-runStart)
			for k := runStart; k < len(parts); k++ {
				sub = append(sub, strings.TrimSpace(parts[k]))
			}
			inspectJSONStringGroupBase643595(sub, runBytes, trusted, slots)
		}
	}
}

func inspectJSONStringGroupBase643595(parts []string, totalBytes int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(parts) < 2 || totalBytes < 12 {
		return
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	if totalBytes > maxEncoded {
		return
	}
	allBenign := true
	hasPadOrStd := false
	for _, p := range parts {
		if !hasPadOrStd && hasBase64PadOrStdSym3502(p) {
			hasPadOrStd = true
		}
		if allBenign &&
			!isOrdinaryProseWord(p) &&
			!isSimpleLowerWordDigitToken3378(p) &&
			!isSafeSnakeCaseCodeIdentifier3305(p) &&
			!isCamelCaseCodeIdentifier(p) &&
			!allASCIIBase10(p) {
			allBenign = false
		}
	}
	trySlice := func(sub []string) bool {
		subLen := sumTokenLens3432(sub)
		if len(sub) < 2 || subLen < 12 || !isDecodableBase64Slices3366(sub, subLen) {
			return false
		}
		joined := strings.Join(sub, "")
		decoded, ok := decodeBoundedBase64(joined)
		if !ok || len(decoded) == 0 {
			return false
		}
		if isValidAuditableTextBytes(decoded) {
			inspectDecodedBase64Bytes(joined, decoded, 0, trusted, slots)
			return true
		}
		if _, ok16 := decodeUTF16TextIfLikely(decoded); ok16 {
			inspectDecodedBase64Bytes(joined, decoded, 0, trusted, slots)
			return true
		}
		if _, ok32 := decodeUTF32TextIfLikely(decoded); ok32 {
			inspectDecodedBase64Bytes(joined, decoded, 0, trusted, slots)
			return true
		}
		if hasBinaryFileMagic(decoded) {
			inspectDecodedBase64Bytes(joined, decoded, 0, trusted, slots)
			return true
		}
		if !allBenign && hasPadOrStd && hasExplicitControlHeavyBinary3265(decoded) {
			inspectDecodedBase64Bytes(joined, decoded, 0, trusted, slots)
			return true
		}
		if hasPrintableTextRun3366(decoded) {
			inspectDecodedBase64Bytes(joined, decoded, 0, nil, slots)
		} else {
			appendStrippedPrintableDirectOnly3502(decoded, slots)
		}
		return false
	}

	var tried [8]uint64
	triedN := 0
	tryRange := func(s, e int) bool {
		if s < 0 || e > len(parts) || e-s < 2 {
			return false
		}
		key := (uint64(s) << 32) | uint64(e)
		for k := 0; k < triedN; k++ {
			if tried[k] == key {
				return false
			}
		}
		if triedN < len(tried) {
			tried[triedN] = key
			triedN++
		}
		return trySlice(parts[s:e])
	}

	_ = tryRange(0, len(parts))
	// Trim leading/trailing ordinary prose, simple word+digit, and pure digit
	// decoy elements (e.g. "0", "999", "prefix") even when the full join
	// decoded to valid UTF-8, so a trailing decoy cannot extend a digit run
	// (e.g. "415-55-6789" + "4") and mask SSN/card boundaries.
	isJSONB64EdgeDecoy := func(p string) bool {
		return !hasBase64PadOrStdSym3502(p) &&
			(isOrdinaryProseWord(p) || isSimpleLowerWordDigitToken3378(p) || allASCIIBase10(p))
	}
	ts := 0
	for ts < len(parts)-2 && isJSONB64EdgeDecoy(parts[ts]) {
		ts++
	}
	te := len(parts)
	if !strings.HasSuffix(parts[te-1], "=") {
		for te > ts+2 && isJSONB64EdgeDecoy(parts[te-1]) {
			te--
		}
	}
	if ts > 0 || te < len(parts) {
		_ = tryRange(ts, te)
		if ts > 0 && te < len(parts) {
			_ = tryRange(ts, len(parts))
			_ = tryRange(0, te)
		}
	}
	// For moderate non-benign Base64 groups, also probe single-element edge
	// trims so even an arbitrary 1-element leading/trailing alnum decoy cannot
	// shift or extend a split Base64 secret.
	if !allBenign && len(parts) >= 3 && len(parts) <= 64 {
		_ = tryRange(1, len(parts))
		_ = tryRange(0, len(parts)-1)
		if len(parts) >= 4 {
			_ = tryRange(1, len(parts)-1)
		}
	}
}

// appendJSONJoinPlaintextWindows3595 emits bounded O(N) newline-packed
// adjacent sliding windows (widths 2..4, and 5 for <=64-element groups) plus
// 1-element edge trims for 6..64-element groups so an extra leading or
// trailing decoy value (e.g. "0", "999", "prefix", or extra key k10/c) cannot
// break digit/word boundaries on zero-encoding SSNs, credit cards, or secrets.
func appendJSONJoinPlaintextWindows3595(parts []string, totalBytes int, slots *[]textSlot) {
	n := len(parts)
	if n < 3 {
		return
	}
	emitBuf := func(s string) {
		if len(s) < 6 {
			return
		}
		appendReadOnlyTextSlot(s, true, slots)
		if hasZeroWidthFormatRune(s) {
			if stripped := stripZeroWidthFormatRunes(s); stripped != "" && stripped != s {
				appendReadOnlyTextSlot(stripped, true, slots)
			}
		}
	}
	maxW := 4
	if n <= 64 {
		maxW = 5
	}
	if maxW >= n {
		maxW = n - 1
	}
	startW := 2
	if totalBytes > maxJSONJoinPlaintextBytes3595 {
		startW = 3
	}
	var b strings.Builder
	for w := startW; w <= maxW; w++ {
		b.Reset()
		for i := 0; i+w <= n; i++ {
			left := parts[i]
			if len(left) > maxJSONJoinSeamHalfBytes3595 {
				left = left[len(left)-maxJSONJoinSeamHalfBytes3595:]
			}
			right := parts[i+w-1]
			if len(right) > maxJSONJoinSeamHalfBytes3595 {
				right = right[:maxJSONJoinSeamHalfBytes3595]
			}
			midLen := 0
			midOverflow := false
			for m := 1; m < w-1; m++ {
				midLen += len(parts[i+m])
				if midLen > maxJSONJoinSeamHalfBytes3595*2 {
					midOverflow = true
					break
				}
			}
			if midOverflow {
				continue
			}
			winLen := len(left) + midLen + len(right)
			if winLen < 6 {
				continue
			}
			if b.Len() > 0 && b.Len()+1+winLen > maxJSONJoinPlaintextBytes3595 {
				emitBuf(b.String())
				b.Reset()
			}
			if b.Len() == 0 {
				b.Grow(min(totalBytes+n, 4096))
			} else {
				b.WriteByte('\n')
			}
			b.WriteString(left)
			for m := 1; m < w-1; m++ {
				b.WriteString(parts[i+m])
			}
			b.WriteString(right)
		}
		if b.Len() > 0 {
			emitBuf(b.String())
		}
	}
	if n >= 6 && n <= 64 && totalBytes <= maxJSONJoinPlaintextBytes3595 {
		b.Reset()
		b.Grow(min(totalBytes*3+4, maxJSONJoinPlaintextBytes3595))
		for k := 1; k < n; k++ {
			b.WriteString(parts[k])
		}
		b.WriteByte('\n')
		for k := 0; k < n-1; k++ {
			b.WriteString(parts[k])
		}
		b.WriteByte('\n')
		for k := 1; k < n-1; k++ {
			b.WriteString(parts[k])
		}
		emitBuf(b.String())
	}
}

// scanFlatJSONStringArray3595 parses a flat JSON string array (`["a","b",...]`)
// in a single linear zero-closure pass so large arrays (e.g. 55k short strings
// in nested_json_short_strings_500k) never invoke encoding/json.NewDecoder or
// spawn 55k separate Detector.Detect calls, while still catching:
//   - Any escaped/data:/long individual element;
//   - P0-3 plaintext and Base64 secrets split across array elements.
//
// Returns handled=false if raw is not a pure flat JSON string array (e.g.
// contains nested objects, nested arrays, numbers, booleans, or trailing data)
// so callers fall back to full decodeStrictJSONStream.
func scanFlatJSONStringArray3595(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) (handled bool, fullyAuditedSimple bool) {
	trimmed := strings.TrimSpace(raw)
	n := len(trimmed)
	if n < 2 || trimmed[0] != '[' || trimmed[n-1] != ']' {
		return false, false
	}
	if depth >= maxNestedJSONStringDepth {
		return false, false
	}

	// Quick validation + single-pass element extraction.
	i := 1
	for i < n && (trimmed[i] == ' ' || trimmed[i] == '\t' || trimmed[i] == '\n' || trimmed[i] == '\r') {
		i++
	}
	if i == n-1 {
		return true, true // empty array []
	}

	var longOrEscaped []string
	var shortPlain []string
	var shortSimpleStream simpleLowerWordDigitStream3595
	shortPlainBytes := 0
	allShortSimple := true
	totalElemCount := 0
	maxShortPlainParts := 512

	for i < n-1 {
		if allShortSimple && shortSimpleStream.active &&
			shortSimpleStream.headLen >= len(shortSimpleStream.headDec) && !shortSimpleStream.utf8Ok {
			nextI, fedBatch := feedSimpleFlatJSONBatch3595(trimmed, i, &shortSimpleStream, slots)
			if fedBatch > 0 {
				totalElemCount += fedBatch
				i = nextI
				if i >= n-1 {
					break
				}
			}
		}
		if trimmed[i] != '"' {
			return false, false
		}
		i++
		start := i
		hasEscape := false
		hasColonOrPct := false
		nonASCII := false
		elemSimple := i < n-1 && trimmed[i] >= 'a' && trimmed[i] <= 'z'
		elemDigits := 0
		for i < n-1 {
			c := trimmed[i]
			if c == '"' {
				break
			}
			if c == '\\' {
				hasEscape = true
				if i+1 >= n-1 {
					return false, false
				}
				i += 2
				continue
			}
			if c < 0x20 {
				return false, false
			}
			if c >= 0x80 {
				nonASCII = true
				elemSimple = false
			} else if elemSimple {
				if c >= 'a' && c <= 'z' {
					if elemDigits > 0 {
						elemSimple = false
					}
				} else if c >= '0' && c <= '9' {
					elemDigits++
				} else {
					elemSimple = false
				}
			}
			if c == ':' || c == '%' {
				hasColonOrPct = true
			}
			i++
		}
		if i >= n-1 || trimmed[i] != '"' {
			return false, false
		}
		elemRaw := trimmed[start:i]
		elemSimple = elemSimple && elemDigits >= 1 && elemDigits <= 4 && len(elemRaw)-elemDigits <= 16
		i++
		for i < n-1 && (trimmed[i] == ' ' || trimmed[i] == '\t' || trimmed[i] == '\n' || trimmed[i] == '\r') {
			i++
		}
		if i < n-1 {
			if trimmed[i] != ',' {
				return false, false
			}
			i++
			for i < n-1 && (trimmed[i] == ' ' || trimmed[i] == '\t' || trimmed[i] == '\n' || trimmed[i] == '\r') {
				i++
			}
			if i >= n-1 {
				return false, false // trailing comma -> malformed JSON
			}
		}

		totalElemCount++
		if hasEscape {
			// Fall back to standard JSON parser for escaped strings to ensure
			// exact RFC 8259 unescaping (\uXXXX, surrogates, \", \\).
			return false, false
		}
		if len(elemRaw) >= 12 || hasColonOrPct || (nonASCII && !utf8.ValidString(elemRaw)) {
			longOrEscaped = append(longOrEscaped, elemRaw)
			allShortSimple = false
		}
		if elemRaw != "" {
			if allShortSimple && !elemSimple {
				allShortSimple = false
				if shortSimpleStream.active {
					shortPlain, shortPlainBytes = shortSimpleStream.copyTail4(shortPlain[:0])
					shortSimpleStream.reset()
				}
			}
			if allShortSimple {
				if shortSimpleStream.active {
					shortSimpleStream.feed(elemRaw, slots)
				} else {
					shortPlain = append(shortPlain, elemRaw)
					shortPlainBytes += len(elemRaw)
					if len(shortPlain) == 64 {
						if shortSimpleStream.enter(shortPlain, slots) {
							shortPlain = shortPlain[:0]
							shortPlainBytes = 0
						} else {
							allShortSimple = false
						}
					}
				}
			} else if len(shortPlain) < maxShortPlainParts {
				shortPlain = append(shortPlain, elemRaw)
				shortPlainBytes += len(elemRaw)
			}
		}
	}
	if i != n-1 {
		return false, false
	}

	streamedSimple := shortSimpleStream.active
	if streamedSimple {
		shortSimpleStream.finish(slots)
	}
	if len(longOrEscaped) > 0 {
		for _, s := range longOrEscaped {
			appendReadOnlyTextSlot(s, false, slots)
			appendStringEncodedInspectionSlotsDepth(s, depth+1, trusted, slots)
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				return true, false
			}
		}
	}
	if len(shortPlain) >= 2 && isStrictMode3595(trusted) && totalElemCount <= maxJSONJoinBase64Parts3595 {
		inspectJSONStringGroup3595(shortPlain, trusted, slots)
	} else if len(shortPlain) >= 2 && isStrictMode3595(trusted) && shortPlainBytes >= 8 {
		// Still inspect first bounded window of non-simple short strings for P0-3.
		inspectJSONStringGroup3595(shortPlain, trusted, slots)
	}
	return true, allShortSimple && streamedSimple && len(longOrEscaped) == 0
}

// feedSimpleFlatJSONBatch3595 parses and Base64-streams consecutive flat JSON
// string array elements of the form `"lowerDigits",` in one register-local
// loop once shortSimpleStream has cleared its 18-byte magic/UTF-8 header.
func feedSimpleFlatJSONBatch3595(trimmed string, i int, s *simpleLowerWordDigitStream3595, slots *[]textSlot) (nextI int, fed int) {
	n := len(trimmed)
	qp, ql, pl, ps := s.qPack, s.qLen, s.printLen, s.printSmall
	var t0, t1, t2, t3 string
	pos := i
	for pos < n-1 {
		if trimmed[pos] != '"' || pos+3 >= n-1 || trimmed[pos+1] < 'a' || trimmed[pos+1] > 'z' {
			break
		}
		j := pos + 2
		for j < n-1 && trimmed[j] >= 'a' && trimmed[j] <= 'z' {
			j++
		}
		dStart := j
		for j < n-1 && trimmed[j] >= '0' && trimmed[j] <= '9' {
			j++
		}
		if j == dStart || j-dStart > 4 || dStart-(pos+1) > 16 || j >= n-1 || trimmed[j] != '"' {
			break
		}
		tok := trimmed[pos+1 : j]
		k := j + 1
		for k < n-1 && (trimmed[k] == ' ' || trimmed[k] == '\t' || trimmed[k] == '\n' || trimmed[k] == '\r') {
			k++
		}
		if k < n-1 {
			if trimmed[k] != ',' {
				break
			}
			k++
			for k < n-1 && (trimmed[k] == ' ' || trimmed[k] == '\t' || trimmed[k] == '\n' || trimmed[k] == '\r') {
				k++
			}
			if k >= n-1 {
				break // trailing comma -> let caller detect malformed JSON
			}
		}
		for m := 0; m < len(tok); m++ {
			v := b64ValConst3502[tok[m]]
			if v >= 64 {
				continue
			}
			qp = (qp << 6) | uint32(v)
			ql++
			if ql != 4 {
				continue
			}
			ql = 0
			b0, b1, b2 := byte(qp>>16), byte(qp>>8), byte(qp)
			qp = 0
			for _, b := range [3]byte{b0, b1, b2} {
				if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
					if pl < 6 {
						ps |= uint64(b) << uint(pl*8)
						pl++
					} else {
						feedSimpleStreamSlowPrint3595(b, s, slots, &pl, ps)
					}
				} else if pl > 0 {
					if pl >= 6 {
						s.printLen, s.printSmall = pl, ps
						s.emitPrintable(slots)
					}
					pl, ps = 0, 0
				}
			}
		}
		if fed < 4 {
			switch fed {
			case 0:
				t0 = tok
			case 1:
				t1 = tok
			case 2:
				t2 = tok
			default:
				t3 = tok
			}
		} else {
			t0, t1, t2, t3 = t1, t2, t3, tok
		}
		fed++
		pos = k
	}
	if fed > 0 {
		s.qPack, s.qLen, s.printLen, s.printSmall = qp, ql, pl, ps
		flushSimpleStreamTailRegs3595(s, t0, t1, t2, t3, fed)
	}
	return pos, fed
}

// isBenignFlatJSONStringArrayForOpaqueTree3595 proves in a single O(N) pass
// without allocating encoding/json tokens that a >4 KiB `[`-prefixed flat JSON
// string array contains no nested containers, escapes, data: URIs, or >2 MiB
// standalone Base64 blobs, skipping duplicate json.NewDecoder work in
// findStrictOpaqueStringTree.
func isBenignFlatJSONStringArrayForOpaqueTree3595(s string) bool {
	if len(s) <= 4096 || len(s) > base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes) {
		return false
	}
	trimmed := strings.TrimSpace(s)
	n := len(trimmed)
	if n < 2 || trimmed[0] != '[' || trimmed[n-1] != ']' {
		return false
	}
	if strings.IndexByte(trimmed, '\\') >= 0 ||
		strings.IndexByte(trimmed, '{') >= 0 ||
		strings.IndexByte(trimmed[1:], '[') >= 0 ||
		findNextDataSchemeASCII3338(trimmed, 0) >= 0 {
		return false
	}
	// Verify every byte outside ASCII whitespace/commas/quotes is clean ASCII
	// and there are no nested JSON strings starting with '"' inside quotes.
	i := 1
	for i < n-1 {
		for i < n-1 && (trimmed[i] == ' ' || trimmed[i] == '\t' || trimmed[i] == '\n' || trimmed[i] == '\r') {
			i++
		}
		if i >= n-1 {
			break
		}
		if trimmed[i] != '"' {
			return false
		}
		i++
		start := i
		for i < n-1 && trimmed[i] != '"' {
			if trimmed[i] < 0x20 {
				return false
			}
			i++
		}
		if i >= n-1 || trimmed[i] != '"' {
			return false
		}
		if i-start >= 256 {
			return false
		}
		i++
		for i < n-1 && (trimmed[i] == ' ' || trimmed[i] == '\t' || trimmed[i] == '\n' || trimmed[i] == '\r') {
			i++
		}
		if i < n-1 {
			if trimmed[i] != ',' {
				return false
			}
			i++
		}
	}
	return true
}
