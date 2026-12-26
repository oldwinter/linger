package googleoauth

import (
	"context"
	"fmt"
	"mime"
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
	defaultMaxErrorBytes   = 64 * 1024 // 64 KiB cap for non-2xx API error bodies
	maxErrorCodeRunes      = 64
	maxErrorMessageRunes   = 300
	maxEmailSubjectBytes   = 998
	maxTransientGetRetries = 2
	baseTransientBackoff   = 100 * time.Millisecond
	maxTransientRetryWait  = 2 * time.Second
)

var (
	bearerTokenPattern       = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{6,}`)
	secretJSONFieldPattern   = regexp.MustCompile(`(?i)"(access_token|refresh_token|client_secret|id_token|code_verifier)"\s*:\s*"[^"]*"`)
	secretFormParamPattern   = regexp.MustCompile(`(?i)\b(access_token|refresh_token|client_secret|code_verifier|id_token|token)=([^&\s"',;}\]]+)`)
	oauthCodeParamPattern    = regexp.MustCompile(`(?i)\bcode=([^&\s"',;}\]]{6,})`)
	googleTokenPrefixPattern = regexp.MustCompile(`\b(?:ya29\.[A-Za-z0-9._~+/-]{6,}|1//[A-Za-z0-9._~+/-]{6,}|GOCSPX-[A-Za-z0-9._~+/-]{6,})`)
)

// redactErrorSecrets scrubs OAuth bearer tokens, Google token prefixes, and
// sensitive JSON/form fields so upstream or proxy error echoes never leak
// credentials into logs, CLI output, or synced error telemetry.
func redactErrorSecrets(text string) string {
	redacted := bearerTokenPattern.ReplaceAllString(text, "Bearer [REDACTED]")
	redacted = secretJSONFieldPattern.ReplaceAllString(redacted, `"$1":"[REDACTED]"`)
	redacted = secretFormParamPattern.ReplaceAllString(redacted, `$1=[REDACTED]`)
	redacted = oauthCodeParamPattern.ReplaceAllString(redacted, `code=[REDACTED]`)
	redacted = googleTokenPrefixPattern.ReplaceAllString(redacted, `[REDACTED]`)
	return redacted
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

func encodeRFC2047Subject(subject string) string {
	return mime.QEncoding.Encode("utf-8", subject)
}

func validateEndpointNoQuery(raw string) error {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("%w: malformed URL: %w", ErrUnsafeEndpoint, err)
	}
	if parsed.RawQuery != "" {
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
