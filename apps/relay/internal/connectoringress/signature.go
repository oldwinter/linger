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
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/webhookverify"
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
const DefaultReplayWindow = webhookverify.DefaultReplayWindow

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
// inbound webhook request using constant-time comparison via secguard-go.
func VerifySignature(
	provider Provider,
	secret string,
	headers http.Header,
	rawBody []byte,
	now time.Time,
	replayWindow time.Duration,
) error {
	var wp webhookverify.Provider
	switch provider {
	case ProviderSlack:
		wp = webhookverify.ProviderSlack
	case ProviderGitHub:
		wp = webhookverify.ProviderGitHub
	case ProviderLinear:
		wp = webhookverify.ProviderLinear
	default:
		return ErrInvalidProvider
	}
	err := webhookverify.VerifySignature(wp, secret, headers, rawBody, now, replayWindow)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, webhookverify.ErrTimestampReplay):
		return ErrTimestampReplay
	case errors.Is(err, webhookverify.ErrInvalidProvider):
		return ErrInvalidProvider
	default:
		return ErrInvalidSignature
	}
}

// SignedDedupeKey derives a spoof-resistant deduplication key exclusively from
// cryptographically signed payload content via secguard-go/webhookverify.
// Unsigned delivery headers such as X-GitHub-Delivery and Linear-Delivery are
// never used, preventing replay flooding or queue exhaustion via header
// mutation or omission.
func SignedDedupeKey(provider Provider, rawBody []byte) string {
	return webhookverify.SignedDedupeKey(webhookverify.Provider(provider), nil, rawBody)
}

func signedBodyDedupeKey(prefix string, rawBody []byte) string {
	sum := sha256.Sum256(rawBody)
	return prefix + ":sha256:" + hex.EncodeToString(sum[:])
}

func cutPrefixFold(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(s[len(prefix):]), true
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
	got, err := webhookverify.DecodeHexSHA256(strings.TrimSpace(token))
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, ingressKey)
	mac.Write([]byte(hostTokenDomainPrefix))
	mac.Write([]byte(hostID))
	return hmac.Equal(mac.Sum(nil), got)
}
