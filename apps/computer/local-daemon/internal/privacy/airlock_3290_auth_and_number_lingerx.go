package privacy

const (
	authInnerHighEntropyMinLen = 24
	authInnerHighEntropyMin    = 3.8
	jsonNumberMinZeroGapSplit  = 6
	jsonNumberMinChunkDigits   = 8
	jsonNumberMaxChunkLen      = 64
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
		if containsDataSchemeASCII(run) || authTokenHasInnerDisallowedSecretOrPII3290(run) {
			return true
		}
		if decRun, pctChanged, _ := lenientPercentDecode(run, false); pctChanged &&
			(containsDataSchemeASCII(decRun) || authTokenHasInnerDisallowedSecretOrPII3290(decRun)) {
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

// authTokenInspectDecodedText3290 delegates to the unified 3305 bounded
// fixpoint inspector for decoded Base64 and JWT inner text payloads.
func authTokenInspectDecodedText3290(lowerName, text string, depth int) bool {
	return authTokenInspectDecodedText3305(lowerName, text, depth)
}

// emitJSONNumberInspectionStrings3290 delegates to the unified 3305 streaming
// mantissa + exponent inspector (zero middle-chunk eviction, O(N) time, O(1)
// extra memory).
func emitJSONNumberInspectionStrings3290(raw string, emit func(string)) {
	emitJSONNumberInspectionStrings3305(raw, emit)
}
