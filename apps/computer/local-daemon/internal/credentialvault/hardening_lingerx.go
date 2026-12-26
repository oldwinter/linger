package credentialvault

import (
	"bytes"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	vaultfs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	maxFallbackKeyCreateRetries = 4
	maxStrictJSONDepth          = 32
)

// isNumericOrHexFinalLabel reports whether the rightmost label of host is an
// all-decimal or 0x-prefixed hexadecimal number (WHATWG URL Standard "ends in
// a number" check / RFC 3696 section 2). Browsers and OS resolvers interpret
// such hostnames as non-canonical IPv4 literals, so DNS validation must reject
// them to preserve the raw-IP restriction.
func isNumericOrHexFinalLabel(host string) bool {
	if host == "" {
		return false
	}
	last := host
	if idx := strings.LastIndexByte(host, '.'); idx >= 0 {
		last = host[idx+1:]
	}
	if last == "" {
		return false
	}
	allDigits := true
	for i := 0; i < len(last); i++ {
		if last[i] < '0' || last[i] > '9' {
			allDigits = false
			break
		}
	}
	if allDigits {
		return true
	}
	if len(last) >= 3 && last[0] == '0' && (last[1] == 'x' || last[1] == 'X') {
		for i := 2; i < len(last); i++ {
			c := last[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
		return true
	}
	return false
}

// canonicalizeVerifiedPort validates that rawPort (when non-empty) is a TCP
// port in 1..65535 and returns its canonical decimal representation, or the
// scheme default port when empty.
func canonicalizeVerifiedPort(scheme, rawPort string) (string, error) {
	p := strings.TrimSpace(rawPort)
	if p == "" {
		switch scheme {
		case "https":
			return "443", nil
		case "http":
			return "80", nil
		default:
			return "", fmt.Errorf("%w: unsupported URL scheme %q", ErrDomainMismatch, scheme)
		}
	}
	for i := 0; i < len(p); i++ {
		if p[i] < '0' || p[i] > '9' {
			return "", fmt.Errorf("%w: active browser page port is invalid", ErrDomainMismatch)
		}
	}
	portNum, err := strconv.Atoi(p)
	if err != nil || portNum < 1 || portNum > 65535 {
		return "", fmt.Errorf("%w: active browser page port is out of range", ErrDomainMismatch)
	}
	return strconv.Itoa(portNum), nil
}

// matchDomainQuery reports whether a normalized bare host or wildcard query
// matches at least one pattern in patterns while preserving wildcard apex
// exclusion semantics.
func matchDomainQuery(normQuery string, patterns []string) bool {
	queryWildcard := strings.HasPrefix(normQuery, "*.")
	for _, pat := range patterns {
		normPat, patErr := NormalizeDomainPattern(pat)
		if patErr != nil {
			continue
		}
		if queryWildcard {
			if normPat == normQuery {
				return true
			}
			patHost := strings.TrimPrefix(normPat, "*.")
			if hostMatchesPattern(patHost, normQuery) {
				return true
			}
			continue
		}
		if hostMatchesPattern(normQuery, normPat) || normPat == normQuery {
			return true
		}
	}
	return false
}

// parseStrictOtpauthQuery parses an otpauth:// query string fail-closed and
// rejects malformed percent-encoding or ambiguous duplicate critical params.
func parseStrictOtpauthQuery(rawQuery string) (url.Values, error) {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return nil, fmt.Errorf("%w: malformed otpauth query parameters", ErrInvalidTOTP)
	}
	for _, key := range []string{"secret", "digits", "period", "algorithm", "issuer"} {
		if len(values[key]) > 1 {
			return nil, fmt.Errorf("%w: duplicate %s parameter in otpauth URI", ErrInvalidTOTP, key)
		}
	}
	return values, nil
}

// decodeBase32SecretBytes normalizes and decodes a Base32 TOTP secret using
// mutable byte buffers so callers can zero both normalized and decoded secret
// bytes without creating immutable Go heap strings.
func decodeBase32SecretBytes(raw []byte) ([]byte, []byte, error) {
	cleaned := make([]byte, 0, len(raw))
	for _, b := range raw {
		switch b {
		case ' ', '-', '\t', '\n', '\r':
			continue
		}
		if b >= 'a' && b <= 'z' {
			b -= 'a' - 'A'
		}
		cleaned = append(cleaned, b)
	}
	if len(cleaned) == 0 {
		ZeroBytes(cleaned)
		return nil, nil, fmt.Errorf("%w: empty Base32 secret", ErrInvalidTOTP)
	}

	padCount := 0
	for padCount < len(cleaned) && cleaned[len(cleaned)-1-padCount] == '=' {
		padCount++
	}
	if padCount > 0 {
		// RFC 4648 Base32 padding is only valid when the padded length is a
		// multiple of 8 and the pad count is 1, 3, 4, or 6.
		if len(cleaned)%8 != 0 || (padCount != 1 && padCount != 3 && padCount != 4 && padCount != 6) {
			ZeroBytes(cleaned)
			return nil, nil, fmt.Errorf("%w: invalid Base32 padding", ErrInvalidTOTP)
		}
	}

	unpaddedLen := len(cleaned) - padCount
	unpadded := cleaned[:unpaddedLen]
	if len(unpadded) == 0 {
		ZeroBytes(cleaned)
		return nil, nil, fmt.Errorf("%w: empty Base32 secret", ErrInvalidTOTP)
	}

	enc := base32.StdEncoding.WithPadding(base32.NoPadding)
	decoded := make([]byte, enc.DecodedLen(len(unpadded)))
	n, err := enc.Decode(decoded, unpadded)
	if err != nil || n == 0 {
		ZeroBytes(decoded)
		ZeroBytes(cleaned)
		return nil, nil, fmt.Errorf("%w: secret is not valid Base32", ErrInvalidTOTP)
	}

	normCopy := make([]byte, len(unpadded))
	copy(normCopy, unpadded)
	ZeroBytes(cleaned)
	return normCopy, decoded[:n], nil
}

// zeroFullSliceCapacity zeroes the entire backing array capacity of an
// exclusively owned secret slice.
func zeroFullSliceCapacity(buf []byte) {
	if cap(buf) == 0 {
		return
	}
	ZeroBytes(buf[:cap(buf)])
}

// evictScrubberEntryForInsert zeroes and removes one eviction victim to make
// room for a new entry. Derived (non-primary) variants are NEVER allowed to
// evict any primary raw secret: if incomingIsPrimary is false and every slot is
// occupied by a primary secret, it returns (entries, false) so the caller skips
// the derived variant without dropping any primary secret.
func evictScrubberEntryForInsert(entries []scrubberEntry, incomingIsPrimary bool) ([]scrubberEntry, bool) {
	if len(entries) == 0 {
		return entries, true
	}
	victim := -1
	for i := range entries {
		if !incomingIsPrimary && entries[i].isPrimary {
			continue
		}
		if victim == -1 || scrubberEntryOlderForEviction(entries[i], entries[victim]) {
			victim = i
		}
	}
	if victim == -1 {
		return entries, false
	}
	ZeroBytes(entries[victim].raw)
	entries[victim].raw = nil
	copy(entries[victim:], entries[victim+1:])
	entries[len(entries)-1] = scrubberEntry{}
	return entries[:len(entries)-1], true
}

func scrubberEntryOlderForEviction(cand, cur scrubberEntry) bool {
	if cand.isPrimary != cur.isPrimary {
		return !cand.isPrimary
	}
	if !cand.expiresAt.Equal(cur.expiresAt) {
		return cand.expiresAt.Before(cur.expiresAt)
	}
	return cand.seq < cur.seq
}

func isValidUnlockBackend(backend StorageBackend) bool {
	switch backend {
	case "", BackendUnavailable, BackendSafeStorage, BackendKeychain, BackendPrivateFS:
		return true
	default:
		return false
	}
}

func isAllZeroBytes(buf []byte) bool {
	for _, b := range buf {
		if b != 0 {
			return false
		}
	}
	return true
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// hasDisallowedMultilineControlChars reports whether s contains NUL, DEL, CR,
// or any ASCII control byte other than '\n' and '\t'.
func hasDisallowedMultilineControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		b := s[i]
		if (b < 0x20 && b != '\n' && b != '\t') || b == 0x7f {
			return true
		}
	}
	return false
}

func validateSaveEntryMetadata(req SaveEntryRequest) error {
	if hasControlChars(req.VaultRef) {
		return newVaultError(http.StatusBadRequest, "INVALID_VAULT_REF", "vault_ref must not contain control characters")
	}
	if hasControlChars(req.Title) {
		return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Entry title must be 1 to 120 printable characters")
	}
	for _, domain := range req.Domains {
		if hasControlChars(domain) {
			return newVaultError(http.StatusBadRequest, "INVALID_DOMAIN", "Domain binding must not contain control characters")
		}
	}
	for _, tag := range req.Tags {
		if hasControlChars(tag) {
			return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Tags must not contain control characters")
		}
	}
	if hasControlChars(req.Username) {
		return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Username must not contain control characters")
	}
	if hasControlChars(req.Issuer) {
		return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Issuer must not contain control characters")
	}
	if hasControlChars(req.AccountLabel) {
		return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Account label must not contain control characters")
	}
	if hasDisallowedMultilineControlChars(req.Notes) {
		return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Notes contain disallowed control characters")
	}
	for _, k := range sortedMapKeys(req.ContactFields) {
		if hasControlChars(k) {
			return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Contact field name must not contain control characters")
		}
		if hasDisallowedMultilineControlChars(req.ContactFields[k]) {
			return newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Contact field value contains disallowed control characters")
		}
	}
	return nil
}

// verifyPrivateFSFallbackStatusLocked verifies that the on-disk privatefs
// fallback key is present (when a persisted vault exists), readable, non-zero,
// and cryptographically able to unlock the encrypted envelope. Returns an empty
// string when healthy or a sanitized degraded reason code otherwise.
func (s *Service) verifyPrivateFSFallbackStatusLocked(env *encryptedVaultDisk, hasEnv bool) string {
	path := filepath.Join(s.dir, fallbackKeyFile)
	raw, err := vaultfs.ReadFile(path, maxFallbackKeyBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if !hasEnv {
				return ""
			}
			return "fallback_key_missing"
		}
		return "fallback_key_unreadable"
	}
	key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	ZeroBytes(raw)
	defer ZeroBytes(key)
	if decErr != nil || len(key) != masterKeyBytes || isAllZeroBytes(key) {
		return "fallback_key_corrupt"
	}
	if hasEnv {
		if env.KeyFingerprint != "" && env.KeyFingerprint != fingerprintKey(key) {
			return "fallback_key_mismatch"
		}
		if _, loadErr := s.loadBundleLocked(key); loadErr != nil {
			var vErr *VaultError
			if errors.As(loadErr, &vErr) && vErr.Code == "VAULT_DECRYPT_FAILED" {
				return "fallback_key_mismatch"
			}
			return degradedReasonFromEnvelopeErr(loadErr)
		}
	}
	return ""
}

func (s *Service) loadExistingFallbackKeyLocked() ([]byte, error) {
	path := filepath.Join(s.dir, fallbackKeyFile)
	raw, err := vaultfs.ReadFile(path, maxFallbackKeyBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, newVaultError(http.StatusLocked, "VAULT_LOCKED", "Local credential vault fallback key is missing")
		}
		return nil, fmt.Errorf("read credential vault fallback key: %w", err)
	}
	key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	ZeroBytes(raw)
	if decErr != nil || len(key) != masterKeyBytes || isAllZeroBytes(key) {
		ZeroBytes(key)
		return nil, errors.New("corrupt credential vault fallback key")
	}
	return key, nil
}

func envelopeRequiresExternalKey(env *encryptedVaultDisk) bool {
	return env != nil && env.Backend != "" && env.Backend != BackendPrivateFS
}

func degradedReasonFromEnvelopeErr(err error) string {
	var vErr *VaultError
	if errors.As(err, &vErr) && vErr.Code != "" {
		return strings.ToLower(vErr.Code)
	}
	return "vault_unreadable"
}

func verifyVaultDirSafeForClear(dir string) error {
	err := vaultfs.CheckPath(dir, "directory", false)
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("unsafe credential vault directory: %w", err)
}

func sortedMapKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func checkVaultRequestSecurity(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Origin") != "" {
		writeJSONError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Cross-origin access to local credential vault is forbidden")
		return false
	}
	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))) {
	case "", "none", "same-origin":
		return true
	default:
		writeJSONError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Browser-initiated cross-site access to local credential vault is forbidden")
		return false
	}
}

func checkJSONContentType(w http.ResponseWriter, r *http.Request) bool {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		writeJSONError(w, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		writeJSONError(w, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false
	}
	return true
}

// readBoundedSecretBody enforces http.MaxBytesReader on r.Body while zeroing
// any intermediate buffers reallocated during reading so request secrets do not
// linger unzeroed on the heap.
func readBoundedSecretBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	if r.Body == nil {
		return nil, true
	}
	limited := http.MaxBytesReader(w, r.Body, limit)
	initialCap := 512
	if r.ContentLength > 0 && r.ContentLength <= limit {
		initialCap = int(r.ContentLength)
	}
	buf := make([]byte, 0, initialCap)
	var chunk [4096]byte
	defer ZeroBytes(chunk[:])

	for {
		n, err := limited.Read(chunk[:])
		if n > 0 {
			if len(buf)+n > cap(buf) {
				nextCap := cap(buf) * 2
				if nextCap < len(buf)+n {
					nextCap = len(buf) + n
				}
				if int64(nextCap) > limit {
					nextCap = int(limit)
				}
				if nextCap < len(buf)+n {
					nextCap = len(buf) + n
				}
				next := make([]byte, len(buf), nextCap)
				copy(next, buf)
				zeroFullSliceCapacity(buf)
				buf = next
			}
			buf = append(buf, chunk[:n]...)
		}
		if errors.Is(err, io.EOF) {
			return buf, true
		}
		if err != nil {
			zeroFullSliceCapacity(buf)
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Credential vault request exceeds limit")
				return nil, false
			}
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Failed to read request body")
			return nil, false
		}
	}
}

func validateNoDuplicateJSONKeys(raw []byte, maxDepth int) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if err := validateJSONToken(dec, tok, 0, maxDepth); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("trailing JSON token")
	}
	return nil
}

func validateJSONToken(dec *json.Decoder, tok json.Token, depth, maxDepth int) error {
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	if depth >= maxDepth {
		return errors.New("JSON nesting depth exceeded")
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return err
			}
			key, ok := keyTok.(string)
			if !ok {
				return errors.New("expected JSON object key")
			}
			folded := strings.ToLower(key)
			if _, dup := seen[folded]; dup {
				return errors.New("duplicate JSON object key")
			}
			seen[folded] = struct{}{}
			valTok, err := dec.Token()
			if err != nil {
				return err
			}
			if err := validateJSONToken(dec, valTok, depth+1, maxDepth); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim('}') {
			return errors.New("unterminated JSON object")
		}
	case '[':
		for dec.More() {
			elemTok, err := dec.Token()
			if err != nil {
				return err
			}
			if err := validateJSONToken(dec, elemTok, depth+1, maxDepth); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim(']') {
			return errors.New("unterminated JSON array")
		}
	}
	return nil
}

func decodeStrictJSONObject(w http.ResponseWriter, raw []byte, dst any) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Request body must be a JSON object")
		return false
	}
	if err := validateNoDuplicateJSONKeys(trimmed, maxStrictJSONDepth); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid JSON payload")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid JSON payload")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Unexpected trailing data in JSON payload")
		return false
	}
	return true
}

func decodeOptionalEmptyObject(w http.ResponseWriter, r *http.Request) bool {
	if !checkJSONContentType(w, r) {
		return false
	}
	raw, ok := readBoundedSecretBody(w, r, maxControlBodyBytes)
	if !ok {
		return false
	}
	defer zeroFullSliceCapacity(raw)
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	var payload struct{}
	return decodeStrictJSONObject(w, raw, &payload)
}

func writeMethodNotAllowedWithAllow(w http.ResponseWriter, allow string) {
	if allow != "" {
		w.Header().Set("Allow", allow)
	}
	writeMethodNotAllowed(w)
}
