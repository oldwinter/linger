// Package connectoringress implements a stateless, self-hostable external
// channel webhook ingress and bounded 24-hour offline queue for Linger Relay.
// External providers (Slack Events API, GitHub App webhooks, Linear webhooks)
// post signed events to the Relay, which verifies HMAC signatures in constant
// time and forwards verified envelopes to local TeamHub instances over an
// outbound WebSocket or HTTP long-poll tunnel with two-phase ACK.
package connectoringress

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Provider identifies an external channel webhook provider supported by
// connector-ingress.
type Provider string

const (
	// ProviderSlack represents the Slack Events API ingress adapter.
	ProviderSlack Provider = "slack"
	// ProviderGitHub represents the GitHub App webhook ingress adapter.
	ProviderGitHub Provider = "github"
	// ProviderLinear represents the Linear webhook ingress adapter.
	ProviderLinear Provider = "linear"
)

// DefaultReplayWindow is the maximum allowed clock skew for signed timestamps.
const DefaultReplayWindow = 5 * time.Minute

const hostTokenDomainPrefix = "linger-connector-host/v1:"

var (
	// ErrInvalidProvider reports an unsupported external channel provider.
	ErrInvalidProvider = errors.New("unsupported connector provider")
	// ErrInvalidSignature reports a missing or invalid cryptographic signature.
	ErrInvalidSignature = errors.New("invalid connector webhook signature")
	// ErrTimestampReplay reports a signed timestamp outside the replay window.
	ErrTimestampReplay = errors.New("connector webhook timestamp outside replay window")
)

// ParseProvider validates and normalizes a provider name.
func ParseProvider(raw string) (Provider, error) {
	switch Provider(strings.ToLower(strings.TrimSpace(raw))) {
	case ProviderSlack:
		return ProviderSlack, nil
	case ProviderGitHub:
		return ProviderGitHub, nil
	case ProviderLinear:
		return ProviderLinear, nil
	default:
		return "", ErrInvalidProvider
	}
}

// VerifySignature validates the provider-specific HMAC-SHA256 signature on an
// inbound webhook request using constant-time comparison.
func VerifySignature(
	provider Provider,
	secret string,
	headers http.Header,
	rawBody []byte,
	now time.Time,
	replayWindow time.Duration,
) error {
	if secret == "" {
		return ErrInvalidSignature
	}
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	switch provider {
	case ProviderSlack:
		return verifySlackSignature(secret, headers, rawBody, now, replayWindow)
	case ProviderGitHub:
		return verifyGitHubSignature(secret, headers, rawBody)
	case ProviderLinear:
		return verifyLinearSignature(secret, headers, rawBody, now, replayWindow)
	default:
		return ErrInvalidProvider
	}
}

// verifySlackSignature verifies Slack's X-Slack-Signature ("v0=<hex>") and
// X-Slack-Request-Timestamp header over "v0:<timestamp>:<body>".
func verifySlackSignature(
	secret string,
	headers http.Header,
	rawBody []byte,
	now time.Time,
	replayWindow time.Duration,
) error {
	tsRaw := strings.TrimSpace(headers.Get("X-Slack-Request-Timestamp"))
	sigRaw := strings.TrimSpace(headers.Get("X-Slack-Signature"))
	if tsRaw == "" || sigRaw == "" {
		return ErrInvalidSignature
	}
	ts, err := parseUnixSeconds(tsRaw)
	if err != nil {
		return ErrTimestampReplay
	}
	if !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	hexSig, ok := cutPrefixFold(sigRaw, "v0=")
	if !ok {
		return ErrInvalidSignature
	}
	got, err := decodeHexSHA256(hexSig)
	if err != nil {
		return ErrInvalidSignature
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v0:"))
	mac.Write([]byte(tsRaw))
	mac.Write([]byte(":"))
	mac.Write(rawBody)
	if !hmac.Equal(mac.Sum(nil), got) {
		return ErrInvalidSignature
	}
	return nil
}

// verifyGitHubSignature verifies GitHub's X-Hub-Signature-256 ("sha256=<hex>").
func verifyGitHubSignature(secret string, headers http.Header, rawBody []byte) error {
	sigRaw := strings.TrimSpace(headers.Get("X-Hub-Signature-256"))
	hexSig, ok := cutPrefixFold(sigRaw, "sha256=")
	if !ok {
		return ErrInvalidSignature
	}
	got, err := decodeHexSHA256(hexSig)
	if err != nil {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrInvalidSignature
	}
	return nil
}

// verifyLinearSignature verifies Linear's Linear-Signature header (HMAC-SHA256
// hex over the raw payload) and enforces the replay window when a JSON
// webhookTimestamp field is present.
func verifyLinearSignature(
	secret string,
	headers http.Header,
	rawBody []byte,
	now time.Time,
	replayWindow time.Duration,
) error {
	sigRaw := strings.TrimSpace(headers.Get("Linear-Signature"))
	if sigRaw == "" {
		return ErrInvalidSignature
	}
	if trimmed, ok := cutPrefixFold(sigRaw, "sha256="); ok {
		sigRaw = trimmed
	}
	got, err := decodeHexSHA256(sigRaw)
	if err != nil {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrInvalidSignature
	}
	var envelope struct {
		WebhookTimestamp *int64 `json:"webhookTimestamp"`
	}
	if err := json.Unmarshal(rawBody, &envelope); err == nil && envelope.WebhookTimestamp != nil {
		ts := *envelope.WebhookTimestamp
		var eventTime time.Time
		if ts > 1_000_000_000_000 {
			eventTime = time.UnixMilli(ts)
		} else {
			eventTime = time.Unix(ts, 0)
		}
		if !withinReplayWindow(eventTime, now, replayWindow) {
			return ErrTimestampReplay
		}
	}
	return nil
}

// ExtractSlackURLVerification parses a Slack Events API url_verification
// payload and returns its challenge string when present. Callers must verify
// the Slack HMAC signature before calling this function.
func ExtractSlackURLVerification(rawBody []byte) (string, bool) {
	var body struct {
		Type      string `json:"type"`
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(rawBody, &body); err != nil {
		return "", false
	}
	if body.Type != "url_verification" || strings.TrimSpace(body.Challenge) == "" {
		return "", false
	}
	return body.Challenge, true
}

// DeriveHostToken derives the stateless per-host bearer token from the Relay's
// connector ingress key and hostID.
func DeriveHostToken(ingressKey []byte, hostID string) string {
	mac := hmac.New(sha256.New, ingressKey)
	mac.Write([]byte(hostTokenDomainPrefix))
	mac.Write([]byte(hostID))
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifyHostToken reports whether token matches the per-host token derived
// from ingressKey and hostID using constant-time comparison.
func VerifyHostToken(ingressKey []byte, hostID, token string) bool {
	if len(ingressKey) == 0 || hostID == "" || token == "" {
		return false
	}
	got, err := decodeHexSHA256(strings.TrimSpace(token))
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, ingressKey)
	mac.Write([]byte(hostTokenDomainPrefix))
	mac.Write([]byte(hostID))
	return hmac.Equal(mac.Sum(nil), got)
}

func computeHMACSHA256(key, payload []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(payload)
	return mac.Sum(nil)
}

func decodeHexSHA256(raw string) ([]byte, error) {
	if len(raw) != sha256.Size*2 {
		return nil, ErrInvalidSignature
	}
	decoded, err := hex.DecodeString(raw)
	if err != nil || len(decoded) != sha256.Size {
		return nil, ErrInvalidSignature
	}
	return decoded, nil
}

func cutPrefixFold(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(s[len(prefix):]), true
}

func parseUnixSeconds(raw string) (time.Time, error) {
	secs, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || secs <= 0 {
		return time.Time{}, ErrTimestampReplay
	}
	return time.Unix(secs, 0), nil
}

func withinReplayWindow(ts, now time.Time, window time.Duration) bool {
	diff := now.Sub(ts)
	if diff < 0 {
		diff = -diff
	}
	return diff <= window && !math.IsNaN(diff.Seconds())
}
