package googleoauth

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	maxAPIErrorBodyBytes   = 64 * 1024 // 64 KiB cap for non-2xx API/token error bodies
	defaultMaxErrorBytes   = maxAPIErrorBodyBytes
	maxErrorCodeRunes      = 64
	maxErrorMessageRunes   = 300
	maxEmailSubjectBytes   = 998
	maxRFC2047WordBytes    = 75
	maxTransientGetRetries = 2
	baseTransientBackoff   = 100 * time.Millisecond
	maxTransientRetryWait  = 2 * time.Second
)

var (
	secretJSONFieldPattern        = regexp.MustCompile(`(?i)"(access_token|refresh_token|client_secret|id_token|code_verifier)"\s*:\s*"(?:\\.|[^"\\])*"`)
	secretEscapedJSONFieldPattern = regexp.MustCompile(`(?i)\\"(access_token|refresh_token|client_secret|id_token|code_verifier)\\"\s*:\s*\\"(?:\\\\\\"|\\\\|\\[^"]|[^"\\])*\\"`)
	secretEncodedJSONFieldPattern = regexp.MustCompile(`(?i)%22(access_token|refresh_token|client_secret|id_token|code_verifier)%22(?:\s|%20)*%3[Aa](?:\s|%20)*%22(?:%5[Cc]%[0-9a-fA-F]{2}|%5[Cc].|[^%"]|%(?:[^2]|2[^2]))*%22`)
	bearerPrefixPattern           = regexp.MustCompile(`(?i)Bearer(?:\s+|%20|\+)+`)
	formSecretPrefixPattern       = regexp.MustCompile(`(?i)(access_token|refresh_token|client_secret|code_verifier|id_token|token|code)(?:=|%3[Dd])`)
	googleTokenPrefixStartPattern = regexp.MustCompile(`(?:ya29(?:\.|%2[Ee])|1(?:/|%2[Ff]){2}|GOCSPX(?:-|%2[Dd]))`)
)

func isHexByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func hexVal(b byte) byte {
	switch {
	case b >= '0' && b <= '9':
		return b - '0'
	case b >= 'a' && b <= 'f':
		return b - 'a' + 10
	default:
		return b - 'A' + 10
	}
}

func isWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func isSecretDelimiterByte(b byte) bool {
	if b <= 0x20 || b == 0x7f {
		return true
	}
	switch b {
	case '&', '"', '\'', ',', ';', '}', ']', '[', '{', '<', '>', ')', '(', '\\':
		return true
	default:
		return false
	}
}

// hasSecretBoundaryBefore reports whether position pos in s is preceded by
// start-of-string, a non-word character, or a percent-encoded non-word
// delimiter (such as %20, %26, %3A, %3D, %3F).
func hasSecretBoundaryBefore(s string, pos int) bool {
	if pos <= 0 {
		return true
	}
	if !isWordByte(s[pos-1]) {
		return true
	}
	if pos >= 3 && s[pos-3] == '%' && isHexByte(s[pos-2]) && isHexByte(s[pos-1]) {
		decoded := (hexVal(s[pos-2]) << 4) | hexVal(s[pos-1])
		return !isWordByte(decoded)
	}
	return false
}

// consumeSecretTokenValue scans forward from start through a raw or
// percent-encoded secret value, stopping at the first raw or percent-encoded
// delimiter.
func consumeSecretTokenValue(s string, start int) int {
	i := start
	for i < len(s) {
		if s[i] == '%' && i+2 < len(s) && isHexByte(s[i+1]) && isHexByte(s[i+2]) {
			decoded := (hexVal(s[i+1]) << 4) | hexVal(s[i+2])
			if isSecretDelimiterByte(decoded) {
				break
			}
			i += 3
			continue
		}
		if isSecretDelimiterByte(s[i]) {
			break
		}
		i++
	}
	return i
}

func redactBearerTokens(text string) string {
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for pos < len(text) {
		loc := bearerPrefixPattern.FindStringIndex(text[pos:])
		if loc == nil {
			b.WriteString(text[pos:])
			break
		}
		matchStart := pos + loc[0]
		valStart := pos + loc[1]
		if !hasSecretBoundaryBefore(text, matchStart) {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		valEnd := consumeSecretTokenValue(text, valStart)
		if valEnd-valStart < 4 {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		b.WriteString(text[pos:matchStart])
		b.WriteString("Bearer [REDACTED]")
		pos = valEnd
	}
	return b.String()
}

func redactFormSecretParams(text string) string {
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for pos < len(text) {
		loc := formSecretPrefixPattern.FindStringSubmatchIndex(text[pos:])
		if loc == nil {
			b.WriteString(text[pos:])
			break
		}
		matchStart := pos + loc[0]
		keyEnd := pos + loc[3]
		valStart := pos + loc[1]
		if !hasSecretBoundaryBefore(text, matchStart) {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		key := text[matchStart:keyEnd]
		valEnd := consumeSecretTokenValue(text, valStart)
		minLen := 1
		if strings.EqualFold(key, "code") {
			minLen = 6
		}
		if valEnd-valStart < minLen {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		b.WriteString(text[pos:valStart])
		b.WriteString("[REDACTED]")
		pos = valEnd
	}
	return b.String()
}

func redactGoogleTokenPrefixes(text string) string {
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for pos < len(text) {
		loc := googleTokenPrefixStartPattern.FindStringIndex(text[pos:])
		if loc == nil {
			b.WriteString(text[pos:])
			break
		}
		matchStart := pos + loc[0]
		valStart := pos + loc[1]
		if !hasSecretBoundaryBefore(text, matchStart) {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		valEnd := consumeSecretTokenValue(text, valStart)
		if valEnd-valStart < 4 {
			b.WriteString(text[pos:valStart])
			pos = valStart
			continue
		}
		b.WriteString(text[pos:matchStart])
		b.WriteString("[REDACTED]")
		pos = valEnd
	}
	return b.String()
}

// redactErrorSecrets scrubs OAuth bearer tokens, Google token prefixes, and
// sensitive JSON/form fields (raw and URL percent-encoded) so upstream or proxy
// error echoes never leak credentials into logs, CLI output, or synced error
// telemetry.
func redactErrorSecrets(text string) string {
	redacted := secretJSONFieldPattern.ReplaceAllString(text, `"$1":"[REDACTED]"`)
	redacted = secretEscapedJSONFieldPattern.ReplaceAllString(redacted, `\"$1\":\"[REDACTED]\"`)
	redacted = secretEncodedJSONFieldPattern.ReplaceAllString(redacted, `%22$1%22%3A%22[REDACTED]%22`)
	redacted = redactBearerTokens(redacted)
	redacted = redactFormSecretParams(redacted)
	redacted = redactGoogleTokenPrefixes(redacted)
	return redacted
}

// readBoundedErrorBody reads at most maxAPIErrorBodyBytes (64 KiB) from a
// non-2xx HTTP response body without triggering OOM or discarding the
// structured HTTP error status on oversized proxy responses.
func readBoundedErrorBody(r io.Reader) ([]byte, error) {
	return io.ReadAll(io.LimitReader(r, maxAPIErrorBodyBytes))
}

// sanitizeErrorText redacts secrets, removes ASCII control characters, collapses
// whitespace newlines, and truncates safely on UTF-8 rune boundaries.
func sanitizeErrorText(text string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = maxErrorMessageRunes
	}
	var b strings.Builder
	b.Grow(len(text))
	for _, r := range text {
		switch {
		case r == '\r' || r == '\n' || r == '\t':
			b.WriteByte(' ')
		case r < 0x20 || r == 0x7f:
			continue
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(redactErrorSecrets(b.String()))
	if utf8.RuneCountInString(cleaned) <= maxRunes {
		return cleaned
	}
	runes := []rune(cleaned)
	return string(runes[:maxRunes]) + "..."
}

func sanitizeErrorCode(code string) string {
	return sanitizeErrorText(code, maxErrorCodeRunes)
}

func hasASCIIControl(s string) bool {
	for i := range len(s) {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func validateClientSecret(clientSecret string) error {
	if len(clientSecret) > 512 || hasASCIIControl(clientSecret) {
		return fmt.Errorf("%w: invalid client secret", ErrInvalidInput)
	}
	return nil
}

func sameOAuthClient(existingID, incomingID string) bool {
	existingTrimmed := strings.TrimSpace(existingID)
	incomingTrimmed := strings.TrimSpace(incomingID)
	return existingTrimmed != "" && existingTrimmed == incomingTrimmed
}

func setLoopbackSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'")
}

func (m *Manager) tokenSemaphore() chan struct{} {
	m.tokenLockOnce.Do(func() {
		m.tokenLock = make(chan struct{}, 1)
	})
	return m.tokenLock
}

// acquireTokenLock acquires Manager's exclusive token-state lock while honoring
// ctx cancellation so callers never hang behind a slow token refresh HTTP call.
func (m *Manager) acquireTokenLock(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	sem := m.tokenSemaphore()
	select {
	case sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) releaseTokenLock() {
	<-m.tokenSemaphore()
}

// withTokenLock executes fn while holding Manager's exclusive token-state lock
// and guarantees release via defer even if a custom Store panics and is
// recovered by an upstream caller.
func (m *Manager) withTokenLock(ctx context.Context, fn func() error) error {
	if err := m.acquireTokenLock(ctx); err != nil {
		return err
	}
	defer m.releaseTokenLock()
	return fn()
}

// keychainBackendOps abstracts platform Keychain I/O so split-brain and
// errSecItemNotFound semantics are deterministically unit-testable on all OSes.
type keychainBackendOps struct {
	read   func(ctx context.Context) (key []byte, found bool, err error)
	write  func(ctx context.Context, key []byte) error
	delete func(ctx context.Context) error
}

type keychainBackedKeyProvider struct {
	dir      string
	fallback *PrivateFSKeyProvider
	ops      keychainBackendOps
}

func newKeychainBackedKeyProvider(dir string, ops keychainBackendOps) *keychainBackedKeyProvider {
	return &keychainBackedKeyProvider{
		dir:      dir,
		fallback: NewPrivateFSKeyProvider(dir),
		ops:      ops,
	}
}

func (p *keychainBackedKeyProvider) LoadExistingKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	key, found, readErr := p.ops.read(ctx)
	if found {
		return key, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	// When Keychain is reachable and explicitly reports errSecItemNotFound
	// (readErr == nil), never resurrect a stale privatefs fallback key file.
	if readErr == nil {
		return nil, "", errors.New("local Google OAuth master key not found in Keychain")
	}
	if existing, backend, err := p.fallback.LoadExistingKey(ctx); err == nil {
		return existing, backend, nil
	}
	return nil, "", readErr
}

func (p *keychainBackedKeyProvider) LoadOrCreateKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	key, found, readErr := p.ops.read(ctx)
	if found {
		_ = p.fallback.DeleteKey(ctx)
		return key, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	// When Keychain is unavailable/locked (readErr != nil), preserve an
	// existing privatefs fallback key if present, or fail closed if an
	// encrypted store already exists without a fallback key.
	if readErr != nil {
		if existing, backend, err := p.fallback.LoadExistingKey(ctx); err == nil {
			return existing, backend, nil
		}
		if shouldRefuseFallbackKey(readErr, p.dir) {
			return nil, "", readErr
		}
		return p.fallback.LoadOrCreateKey(ctx)
	}
	// Keychain is accessible and explicitly reported errSecItemNotFound:
	// generate a fresh Keychain key instead of resurrecting any stale fallback
	// file, and deterministically remove stale fallback key files on success.
	newKey := make([]byte, masterKeySize)
	if _, err := rand.Read(newKey); err != nil {
		return nil, "", err
	}
	writeErr := p.ops.write(ctx, newKey)
	if writeErr == nil {
		_ = p.fallback.DeleteKey(ctx)
		return newKey, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	if shouldRefuseFallbackKey(writeErr, p.dir) {
		return nil, "", writeErr
	}
	return p.fallback.LoadOrCreateKey(ctx)
}

func (p *keychainBackedKeyProvider) DeleteKey(ctx context.Context) error {
	var keychainErr error
	if p.ops.delete != nil {
		keychainErr = p.ops.delete(ctx)
	}
	fallbackErr := p.fallback.DeleteKey(ctx)
	return errors.Join(keychainErr, fallbackErr)
}

// shouldRefuseFallbackKey prevents macOS Keychain split-brain key creation:
// when Keychain access failed transiently (e.g. locked) rather than reporting
// errSecItemNotFound AND an encrypted store already exists on disk without a
// fallback key file, creating a brand-new privatefs key would brick decryption
// once Keychain unlocks.
func shouldRefuseFallbackKey(readErr error, dir string) bool {
	if readErr == nil {
		return false
	}
	_, err := os.Lstat(filepath.Join(dir, recordFileName))
	return err == nil
}

func isPrintableASCII(s string) bool {
	for i := range len(s) {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func encodeQByte(dst []byte, b byte) []byte {
	const upperHex = "0123456789ABCDEF"
	switch {
	case b == ' ':
		return append(dst, '_')
	case b >= '!' && b <= '~' && b != '=' && b != '?' && b != '_':
		return append(dst, b)
	default:
		return append(dst, '=', upperHex[b>>4], upperHex[b&0x0f])
	}
}

// encodeRFC2047Subject leaves pure printable ASCII subjects unchanged and
// encodes non-ASCII UTF-8 subjects into RFC 2047 Q-encoded words (each <= 75
// ASCII bytes, split strictly on UTF-8 rune boundaries) joined by RFC 5322
// folded whitespace ("\r\n ") so every physical header line stays well below
// the 998-byte RFC 5322 hard limit.
func encodeRFC2047Subject(subject string) string {
	if subject == "" || isPrintableASCII(subject) {
		return subject
	}
	const (
		wordPrefix = "=?utf-8?q?"
		wordSuffix = "?="
		overhead   = len(wordPrefix) + len(wordSuffix)
	)
	// First line also carries "Subject: " (9 bytes); keep first line <= 78 bytes
	// and every encoded-word <= 75 ASCII bytes.
	firstMaxPayload := min(maxRFC2047WordBytes-overhead, 78-len("Subject: ")-overhead)
	contMaxPayload := maxRFC2047WordBytes - overhead

	maxPayload := firstMaxPayload
	var words []string
	var cur []byte
	var runeBuf [utf8.UTFMax]byte
	var encodedRune [utf8.UTFMax * 3]byte

	flush := func() {
		if len(cur) == 0 {
			return
		}
		words = append(words, wordPrefix+string(cur)+wordSuffix)
		cur = cur[:0]
		maxPayload = contMaxPayload
	}

	for _, r := range subject {
		runeBytes := utf8.AppendRune(runeBuf[:0], r)
		enc := encodedRune[:0]
		for _, b := range runeBytes {
			enc = encodeQByte(enc, b)
		}
		if len(cur) > 0 && len(cur)+len(enc) > maxPayload {
			flush()
		}
		cur = append(cur, enc...)
	}
	flush()
	return strings.Join(words, "\r\n ")
}

func validateSubjectHeaderLines(encodedSubject string) error {
	header := "Subject: " + encodedSubject
	for _, line := range strings.Split(header, "\r\n") {
		if len(line) > maxEmailSubjectBytes {
			return fmt.Errorf("%w: encoded draft subject line exceeds %d bytes", ErrInvalidInput, maxEmailSubjectBytes)
		}
		if strings.ContainsAny(line, "\r\n") {
			return fmt.Errorf("%w: draft subject contains unescaped newline", ErrInvalidInput)
		}
	}
	return nil
}

func validateEndpointNoQuery(raw string) error {
	trimmed := strings.TrimSpace(raw)
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("%w: malformed URL: %w", ErrUnsafeEndpoint, err)
	}
	if parsed.User != nil {
		return fmt.Errorf("%w: userinfo is not allowed in endpoint URL", ErrUnsafeEndpoint)
	}
	if parsed.Fragment != "" || strings.Contains(trimmed, "#") {
		return fmt.Errorf("%w: fragment is not allowed in endpoint URL", ErrUnsafeEndpoint)
	}
	if parsed.RawQuery != "" || parsed.ForceQuery {
		return fmt.Errorf("%w: query string is not allowed in endpoint URL", ErrUnsafeEndpoint)
	}
	return nil
}

func isTransientRetryable(method string, statusCode int) bool {
	if method != http.MethodGet {
		return false
	}
	switch statusCode {
	case http.StatusTooManyRequests,
		http.StatusInternalServerError,
		http.StatusBadGateway,
		http.StatusServiceUnavailable,
		http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

func parseRetryAfterHeader(raw string, now time.Time) (time.Duration, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	if secs, err := strconv.Atoi(trimmed); err == nil {
		if secs <= 0 {
			return 0, true
		}
		return min(time.Duration(secs)*time.Second, maxTransientRetryWait), true
	}
	if ts, err := http.ParseTime(trimmed); err == nil {
		delta := ts.Sub(now)
		if delta <= 0 {
			return 0, true
		}
		return min(delta, maxTransientRetryWait), true
	}
	return 0, false
}

func transientRetryDelay(attempt int, retryAfter time.Duration, hasRetryAfter bool) time.Duration {
	if hasRetryAfter {
		return min(max(retryAfter, 0), maxTransientRetryWait)
	}
	backoff := baseTransientBackoff << attempt
	return min(backoff, maxTransientRetryWait)
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		if ctx != nil {
			return ctx.Err()
		}
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
