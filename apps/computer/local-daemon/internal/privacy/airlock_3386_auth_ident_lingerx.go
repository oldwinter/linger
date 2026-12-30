package privacy

import (
	"bytes"
	"strings"
)

const (
	maxCompactShiftedTokens3386 = 32
	maxCompactShiftedProbes3386 = 256
	maxCompactShiftedRawLen3386 = 8192

	// strictJSONNumberCapOverflowMarker3386 is an unforgeable raw invalid-UTF-8
	// sentinel emitted by harvestAllJSONStrings when json.Number streaming PII
	// hits its cap, since both JSON decoders replace invalid UTF-8 with U+FFFD.
	strictJSONNumberCapOverflowMarker3386 = "\xff\xfejson_number_pii_cap_exceeded\xfe\xff"

	strictModeQueryKind3386 opaqueTokenKind = "strict_mode_query_3386"
)

// visitMod4ShiftTrims3386 enumerates every bounded (offset 0..3, trimTail 0..3)
// sub-slice of seg with len >= 12 and len%4 != 1, returning true early if
// visit returns true. This closes asymmetric prefix/suffix mod-4 shift gaps
// (including 1-char 'x' and 3-char 'xxx' suffixes) across all auth, JWT,
// header, model, and provider-ID inspectors.
func visitMod4ShiftTrims3386(
	seg string,
	includeOffset0 bool,
	rejectTrailingURLSep bool,
	visit func(cand string, offset int) bool,
) bool {
	m := len(seg)
	if m < 12 {
		return false
	}
	for offset := 0; offset <= 3 && m-offset >= 12; offset++ {
		if offset > 0 && (seg[offset] == '-' || seg[offset] == '_') {
			continue
		}
		for trimTail := 0; trimTail <= 3; trimTail++ {
			if offset == 0 && trimTail == 0 && !includeOffset0 {
				continue
			}
			end := m - trimTail
			if end-offset < 12 {
				break
			}
			cand := seg[offset:end]
			if len(cand)%4 == 1 {
				continue
			}
			if trimTail > 0 && rejectTrailingURLSep {
				last := cand[len(cand)-1]
				if last == '-' || last == '_' {
					continue
				}
			}
			if visit(cand, offset) {
				return true
			}
		}
	}
	return false
}

type compactShiftTok3386 struct {
	tok            string
	includeOffset0 bool
}

func isBenignCompactShiftToken3386(tok string) bool {
	return isOrdinaryProseWord(tok) || isAllUpperASCIIWord(tok) ||
		isUpperSnakeCaseIdentifier(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) ||
		isCamelCaseCodeIdentifier(tok) || isBenignStructuredAlphaWord3386(tok) ||
		isSingleCaseWordDigitToken3378(tok) || isSimpleStructuredIdentToken3378(tok) ||
		(isLowercaseBenignPathSlug(tok) && !hasEdgeOrConsecutiveSlugSep(tok)) ||
		allASCIIBase10(tok) || isUUIDShape(tok) || isGitSHAShape(tok) ||
		isPureHexString(tok) || isDatedProtocolTag(tok) || isBenignModelPathSegment(tok)
}

func isCompactBase64OrEqToken3386(s string) bool {
	if len(s) < 12 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isEmbeddedBase64Byte(s[i]) {
			return false
		}
	}
	return true
}

// appendCompactShiftedBase64Slots3386 delegates to
// appendCompactShiftedBase64Slots3432 closing non-Base64 delimiter blind spots.
func appendCompactShiftedBase64Slots3386(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendCompactShiftedBase64Slots3432(raw, trusted, slots)
}

func emitCompactShiftedDecodedText3386(text string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if text == "" {
		return
	}
	startIdx := len(*slots)
	defer func() {
		for k := startIdx; k < len(*slots); k++ {
			(*slots)[k].structuredOnly = true
		}
	}()

	seen := map[string]struct{}{text: {}}
	frontier := []string{text}

	inspectTextState := func(s string) {
		appendReadOnlyTextSlot(s, true, slots)
		if depth >= maxBase64DecodeDepth {
			return
		}
		trimmed := strings.TrimSpace(s)
		if len(trimmed) >= 12 && looksLikeStandaloneBase64(trimmed) {
			appendStandaloneBase64InspectionSlotsDepth(trimmed, depth+1, nil, slots)
		}
		appendEmbeddedBase64InspectionSlots(s, depth+1, nil, slots)
		appendMultilineWrappedBase64Slots(s, depth+1, nil, slots)
		appendSpaceSplitBase64Slots3366(s, depth+1, nil, slots)
		appendDelimitedOrQuotedBase64Slots3378(s, depth+1, nil, slots)
	}

	for iter := 0; iter < authInnerFixpointMaxIters3305 && len(frontier) > 0; iter++ {
		nextFrontier := make([]string, 0, len(frontier))
		queued := make(map[string]struct{}, len(frontier))
		enqueue := func(s string) {
			if s == "" {
				return
			}
			if _, ok := seen[s]; ok {
				return
			}
			if _, ok := queued[s]; ok {
				return
			}
			if len(seen)+len(queued) >= maxDecodedTextFixpointStates3338 {
				if trusted != nil {
					trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
				}
				return
			}
			queued[s] = struct{}{}
			nextFrontier = append(nextFrontier, s)
		}

		for _, cand := range frontier {
			if iter > 0 {
				if _, dup := seen[cand]; dup {
					continue
				}
				seen[cand] = struct{}{}
			}
			inspectTextState(cand)
			if needsInvisibleOrFullwidthNormalize(cand) {
				if norm := normalizeInvisibleAndFullwidth(cand); norm != "" && norm != cand {
					enqueue(norm)
				}
			}
			if strings.IndexByte(cand, '\\') >= 0 {
				if unescaped, changed := unescapeJSONStringEscapes3338(cand); changed && unescaped != cand {
					enqueue(unescaped)
				}
			}
			if strings.IndexByte(cand, '%') >= 0 {
				dec, pctChanged, sawInvalid := lenientPercentDecodeCheckInvalid3338(cand)
				if pctChanged && dec != cand {
					enqueue(dec)
				}
				if sawInvalid {
					emitInvalidPercentBreakVariants3290(cand, false, func(broken string) {
						if broken != cand {
							enqueue(broken)
						}
					})
				}
			}
		}
		frontier = nextFrontier
	}

	for _, rem := range frontier {
		if _, dup := seen[rem]; dup {
			continue
		}
		seen[rem] = struct{}{}
		inspectTextState(rem)
		if trusted != nil && len(text) >= 12 {
			if _, pctChanged, _ := lenientPercentDecodeCheckInvalid3338(rem); pctChanged {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			} else if _, uChanged := unescapeJSONStringEscapes3338(rem); uChanged {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
		}
	}
}

func inspectCompactShiftedCandidate3386(
	cand string,
	seen map[string]struct{},
	probes *int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	if len(cand) < 12 || *probes >= maxCompactShiftedProbes3386 {
		return
	}
	if !isSyntacticallyDecodableBase643378(cand) {
		return
	}
	if _, dup := seen[cand]; dup {
		return
	}
	seen[cand] = struct{}{}
	*probes++

	dec, ok := decodeBoundedBase64(cand)
	if !ok || len(dec) == 0 {
		return
	}
	if isValidAuditableTextBytes(dec) {
		emitCompactShiftedDecodedText3386(string(dec), 0, trusted, slots)
		return
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
		emitCompactShiftedDecodedText3386(utf16Text, 0, nil, slots)
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
		emitCompactShiftedDecodedText3386(utf32Text, 0, nil, slots)
	}
	for _, run := range extractPrintableTextRuns(dec) {
		emitCompactShiftedDecodedText3386(run, 1, nil, slots)
	}
	appendStrippedPrintableBase64Slot3378(dec, 1, slots)
}

// isPlausibleLowRatioEmail3386 delegates to isPlausibleLowRatioEmail3432.
func isPlausibleLowRatioEmail3386(email string) bool {
	return isPlausibleLowRatioEmail3432(email)
}

// hasInteriorDigitAlphaSeg3386 reports whether an UPPER_SNAKE_CASE segment
// sandwiches digits between uppercase letters (e.g. A1B, C2E, D3F).
func hasInteriorDigitAlphaSeg3386(seg string) bool {
	seenAlpha := false
	seenDigitAfterAlpha := false
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		if c >= 'A' && c <= 'Z' {
			if seenDigitAfterAlpha {
				return true
			}
			seenAlpha = true
		} else if c >= '0' && c <= '9' && seenAlpha {
			seenDigitAfterAlpha = true
		}
	}
	return false
}

// findGluedKnownSecret3386 matches known underscore/hyphen-prefixed secret
// tokens glued directly onto an alphanumeric prefix without a separator (e.g.
// prefixghp_000..., prefixsk_live_000..., prefixgithub_pat_000...,
// prefixglpat-000..., prefixxoxb-000..., prefixsk-proj-000...) while avoiding
// false positives on ordinary snake_case identifiers.
func findGluedKnownSecret3386(atom string) (relStart, relEnd int, cat EntityCategory, label string, risk RiskLevel, ok bool) {
	n := len(atom)
	if n < 16 || !strings.ContainsAny(atom, "_-") {
		return 0, 0, "", "", "", false
	}

	type gluedSpec struct {
		prefix       string
		minTotalLen  int
		minAlnumBody int
		requireDigit bool
		cat          EntityCategory
		label        string
	}
	specs := [...]gluedSpec{
		{"github_pat_", 24, 13, true, CategoryAPIKey, "GITHUB_PAT"},
		{"sk_live_", 24, 16, true, CategoryAPIKey, "STRIPE_LIVE_KEY"},
		{"rk_live_", 24, 16, true, CategoryAPIKey, "STRIPE_LIVE_KEY"},
		{"ghp_", 24, 20, true, CategoryAPIKey, "GITHUB_TOKEN"},
		{"gho_", 24, 20, true, CategoryAPIKey, "GITHUB_TOKEN"},
		{"ghu_", 24, 20, true, CategoryAPIKey, "GITHUB_TOKEN"},
		{"ghs_", 24, 20, true, CategoryAPIKey, "GITHUB_TOKEN"},
		{"ghr_", 24, 20, true, CategoryAPIKey, "GITHUB_TOKEN"},
		{"glpat-", 26, 20, true, CategoryAPIKey, "GITLAB_TOKEN"},
		{"sk-proj-", 24, 16, true, CategoryAPIKey, "API_KEY"},
		{"sk-ant-api03-", 28, 15, true, CategoryAPIKey, "API_KEY"},
		{"sk-svcacct-", 26, 15, true, CategoryAPIKey, "API_KEY"},
		{"xoxb-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxp-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxo-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxr-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxa-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxs-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xoxe-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
		{"xapp-", 15, 10, true, CategoryAPIKey, "SLACK_TOKEN"},
	}

	for _, sp := range specs {
		if n < sp.minTotalLen {
			continue
		}
		searchFrom := 0
		for searchFrom+sp.minTotalLen <= n {
			rel := strings.Index(atom[searchFrom:], sp.prefix)
			if rel < 0 {
				break
			}
			idx := searchFrom + rel
			bodyStart := idx + len(sp.prefix)
			end := bodyStart
			switch sp.label {
			case "GITHUB_TOKEN", "STRIPE_LIVE_KEY":
				// Require contiguous alphanumeric body with no '_' or '-' so
				// benign snake_case words like highp_config_value_01 never match.
				for end < n && isAlphaNum(atom[end]) {
					end++
				}
			default:
				for end < n && atom[end] != '.' && atom[end] != '/' && atom[end] != ':' && isTokenWordByte(atom[end]) {
					end++
				}
			}
			body := atom[bodyStart:end]
			if end-idx >= sp.minTotalLen && len(body) >= sp.minAlnumBody && (!sp.requireDigit || hasDigit3290(body)) {
				return idx, end, sp.cat, sp.label, RiskHigh, true
			}
			searchFrom = idx + 1
		}
	}
	return 0, 0, "", "", "", false
}

// allowStrippedPrintableCount3386 permits 6..10-byte stripped printable
// projections when they contain '@' (short emails like ceo@x.io) or >=3 dots
// (short internal IPs like 10.0.0.1) without raising false positives on
// random binary blobs.
func allowStrippedPrintableCount3386(decoded []byte, printableCount int) bool {
	if printableCount >= 11 {
		return true
	}
	if printableCount >= 6 && bytes.IndexByte(decoded, '@') >= 0 {
		return true
	}
	if printableCount >= 8 && (printableCount*4 >= len(decoded)*3 || bytes.Count(decoded, []byte{'.'}) >= 3) {
		return true
	}
	return false
}
