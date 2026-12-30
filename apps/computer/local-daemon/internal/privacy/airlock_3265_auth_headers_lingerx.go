package privacy

import (
	"bytes"
	"slices"
	"strings"
)

// classifySingleAuthHeaderValue validates a single-value LLM auth header
// (Bearer <tok> for Authorization, or a single compact token for X-Api-Key,
// X-Goog-Api-Key, and Api-Key). It chains bounded percent-decoding with
// multi-layer bounded Base64 decoding (up to maxBase64DecodeDepth), sk- suffix
// and JWT segment inspection, all deterministic secret/PII detectors, and
// strict opaque-binary checks on the same normalized state. When disallowed
// content is found, forceStrictBlock is true so Strict mode fails closed 403.
func classifySingleAuthHeaderValue(lowerName, trimmed string) (benign bool, forceStrictBlock bool) {
	tok := trimmed
	if lowerName == "authorization" {
		scheme, rest, ok := strings.Cut(trimmed, " ")
		if !ok || !equalFoldASCII(strings.TrimSpace(scheme), "bearer") {
			if authHeaderInspectNonStandardValue3338(lowerName, trimmed) {
				return false, true
			}
			return false, false
		}
		tok = strings.TrimSpace(rest)
		if tok == "" {
			return false, false
		}
	}
	if len(tok) > 512 || strings.ContainsAny(tok, " \t\r\n,;") {
		if authHeaderInspectNonStandardValue3338(lowerName, trimmed) {
			return false, true
		}
		return false, false
	}
	if authTokenInspectSingleValueLayers3338(lowerName, tok) {
		return false, true
	}
	if !isStrictBenignAuthTokenCharset3290(tok) {
		return false, false
	}
	return true, false
}

func authTokenInspectCandidate3265(lowerName, cand string) bool {
	if containsDataSchemeASCII(cand) || needsInvisibleOrFullwidthNormalize(cand) {
		return true
	}
	if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, cand) {
		return true
	}

	if strings.ContainsAny(cand, " \t") {
		for _, field := range strings.Fields(cand) {
			if field != cand && authTokenInspectCandidate3265(lowerName, field) {
				return true
			}
		}
	}

	// Inspect valid 3-segment JWT headers/payloads/signatures explicitly when
	// carried in Authorization: Bearer so benign non-PII JWTs stay allowed
	// while JWTs smuggling PII/secrets/PEM/internal IPs/binary fail closed.
	if lowerName == "authorization" {
		if cat, _, _ := classifyKnownToken(cand); cat == CategoryJWT {
			return authTokenInspectJWT3265(lowerName, cand)
		}
	}

	// Inspect every compact sub-slot with the full detector set AND bounded
	// multi-layer Base64 decoding (covers prefixed/delimited payloads). Never
	// pass synthetic whitespace-substituted sub-slots into Base64 decoding:
	// decodeBoundedBase64 strips whitespace and would re-glue benign hyphenated
	// slugs (e.g. magpie-lingerx-dsh-3265-verify) into false-positive RawURL
	// binary blobs.
	allowOpaque := isAllowedOpaqueProviderAuthToken3265(lowerName, cand)
	var subSlots []textSlot
	appendCompactTokenSubScans(cand, nil, &subSlots)
	for _, sl := range subSlots {
		sub := sl.get()
		if sub == "" || sub == cand {
			continue
		}
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, sub) {
			return true
		}
		if !strings.ContainsAny(sub, " \t\r\n") && len(sub) >= 12 &&
			authTokenCheckBase64Layers3265(lowerName, sub, allowOpaque, 0) {
			return true
		}
	}

	// Scan delimiter-prefixed, multi-'=', single-delimiter-preserving, and
	// modulo-4-shifted Base64/secret sub-candidates across all RFC-6750 and
	// non-Base64 punctuation boundaries.
	if authTokenInspectSubCandidates3305(lowerName, cand, allowOpaque) {
		return true
	}

	// Explicitly inspect suffixes after provider key prefixes (sk-, sk-proj-,
	// sk-ant-, pk-, rk-) even when the suffix contains RawURL '-' or '_'.
	if suffix, hasPrefix := stripAuthProviderKeyPrefix3265(cand); hasPrefix && len(suffix) >= 8 {
		if authTokenHasDirectDisallowedSecretOrPII3265(lowerName, suffix) {
			return true
		}
		if authTokenCheckBase64Layers3265(lowerName, suffix, allowOpaque, 0) {
			return true
		}
		if authTokenInspectProviderSuffixShifts3305(lowerName, suffix, allowOpaque) {
			return true
		}
	}

	// Inspect the candidate itself across multi-layer bounded Base64 + binary checks.
	if len(cand) >= 12 {
		if authTokenCheckBase64Layers3265(lowerName, cand, allowOpaque, 0) {
			return true
		}
	}
	return false
}

func isAllowedOpaqueProviderAuthToken3265(lowerName, tok string) bool {
	if strings.ContainsAny(tok, "+/=") {
		return false
	}
	switch lowerName {
	case "authorization", "x-api-key":
		return (strings.HasPrefix(tok, "sk-") || strings.HasPrefix(tok, "pk-") || strings.HasPrefix(tok, "rk-")) && len(tok) >= 19
	case "x-goog-api-key":
		return strings.HasPrefix(tok, "AIza") && len(tok) == 39
	default:
		return false
	}
}

func stripAuthProviderKeyPrefix3265(tok string) (string, bool) {
	for _, pfx := range []string{"sk-proj-", "sk-ant-api03-", "sk-ant-", "sk-svcacct-", "sk-", "pk-", "rk-", "AIza"} {
		if strings.HasPrefix(tok, pfx) && len(tok) > len(pfx) {
			return tok[len(pfx):], true
		}
	}
	return "", false
}

func authTokenInspectJWT3265(lowerName, tok string) bool {
	return authTokenInspectJWT3305(lowerName, tok)
}

func authTokenHasDirectDisallowedSecretOrPII3265(lowerName, s string) bool {
	if authTokenMatchDirectDetectors3265(lowerName, s) {
		return true
	}
	if needsInvisibleOrFullwidthNormalize(s) {
		if norm := normalizeInvisibleAndFullwidth(s); norm != "" && norm != s {
			if authTokenMatchDirectDetectors3265(lowerName, norm) {
				return true
			}
		}
	}
	return false
}

func authTokenMatchDirectDetectors3265(lowerName, s string) bool {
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
	return false
}

func authTokenCheckBase64Layers3265(lowerName, raw string, allowOpaqueProviderKey bool, depth int) bool {
	if raw == "" {
		return false
	}
	if depth >= maxBase64DecodeDepth {
		return authTokenCheckBase64AtDepthLimit3290(raw)
	}
	decoded, ok := decodeBoundedBase64(raw)
	if !ok {
		return false
	}
	if hasBinaryFileMagic(decoded) {
		return true
	}
	if isValidAuditableTextBytes(decoded) {
		if allowOpaqueProviderKey {
			return authTokenInspectDecodedTextDeterministic3366(lowerName, string(decoded), depth+1)
		}
		return authTokenInspectDecodedText3265(lowerName, string(decoded), depth+1)
	}
	if utf16Text, ok16 := decodeUTF16TextIfLikely(decoded); ok16 {
		if allowOpaqueProviderKey {
			if authTokenInspectDecodedTextDeterministic3366(lowerName, utf16Text, depth+1) {
				return true
			}
		} else if authTokenInspectDecodedText3265(lowerName, utf16Text, depth+1) {
			return true
		}
	}
	if utf32Text, ok32 := decodeUTF32TextIfLikely(decoded); ok32 {
		if allowOpaqueProviderKey {
			if authTokenInspectDecodedTextDeterministic3366(lowerName, utf32Text, depth+1) {
				return true
			}
		} else if authTokenInspectDecodedText3265(lowerName, utf32Text, depth+1) {
			return true
		}
	}
	if allowOpaqueProviderKey {
		if authTokenInspectPrintableBytesDeterministic3366(lowerName, decoded, depth+1) {
			return true
		}
		// Even on sk-/AIza-prefixed tokens, reject explicit NUL-heavy/dense-
		// control binary or non-URL-safe base64 symbols without false-blocking
		// random bytes in legitimate opaque API keys.
		if strings.ContainsAny(raw, "+/=") {
			return isStrictOpaqueBinaryBase64(raw, decoded)
		}
		return hasOpaqueProviderKeyExplicitBinary3366(decoded)
	}
	if authTokenInspectPrintableBytes3338(lowerName, decoded, depth+1) {
		return true
	}
	return isStrictOpaqueBinaryBase64(raw, decoded)
}

func authTokenInspectDecodedText3265(lowerName, text string, depth int) bool {
	return authTokenInspectDecodedText3290(lowerName, text, depth)
}

// checkComputerCallOutputValueOpaque3265 recursively inspects OpenAI Responses
// computer_call_output output payloads across both map[string]any and []any
// (plus nested containers) so opaque file_id, url, image_url, or
// computer_screenshot references cannot bypass Strict mode in array form.
func checkComputerCallOutputValueOpaque3265(val any, prefix string, depth int) (string, bool) {
	if val == nil || depth > maxStrictJSONDepth {
		return "", false
	}
	switch typed := val.(type) {
	case map[string]any:
		if field, opaque := checkOpaqueScreenshotFields(typed, prefix); opaque {
			return field, true
		}
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			sub := typed[k]
			switch sub.(type) {
			case map[string]any, []any:
				if field, opaque := checkComputerCallOutputValueOpaque3265(sub, prefix+"."+k, depth+1); opaque {
					return field, true
				}
			}
		}
	case []any:
		for _, item := range typed {
			if field, opaque := checkComputerCallOutputValueOpaque3265(item, prefix, depth+1); opaque {
				return field, true
			}
		}
	}
	return "", false
}

// hasExplicitControlHeavyBinary3265 reports whether decoded bytes contain an
// explicit NUL byte AND at least one-third non-whitespace control bytes (e.g.
// 0x00..0x0f, UTF-16LE/BE, or UTF-32LE/BE), distinguishing deliberate binary
// exfiltration from random alphanumeric provider IDs.
func hasExplicitControlHeavyBinary3265(decoded []byte) bool {
	if len(decoded) < minShortRawURLBinaryAutoBlockBytes || bytes.IndexByte(decoded, 0) < 0 {
		return false
	}
	controlNonWhitespace := 0
	for _, c := range decoded {
		if c == 0 || (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			controlNonWhitespace++
		}
	}
	return controlNonWhitespace*3 >= len(decoded)
}
