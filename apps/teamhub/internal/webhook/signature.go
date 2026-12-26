package webhook

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/webhookverify"
)

// VerifySignature verifies the cryptographic signature (and timestamp replay
// window, where applicable) of an inbound webhook request according to its
// configured adapter. All digest comparisons use constant-time hmac.Equal
// through the shared secguard-go/webhookverify primitive.
func VerifySignature(adapter Adapter, secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	if strings.TrimSpace(secret) == "" {
		return ErrSignatureInvalid
	}
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	var provider webhookverify.Provider
	switch adapter {
	case AdapterStandard:
		provider = webhookverify.ProviderStandard
	case AdapterGitHub:
		provider = webhookverify.ProviderGitHub
	case AdapterSentry:
		provider = webhookverify.ProviderSentry
	case AdapterLinear:
		provider = webhookverify.ProviderLinear
	case AdapterPagerDuty:
		provider = webhookverify.ProviderPagerDuty
	case AdapterStripe:
		provider = webhookverify.ProviderStripe
	default:
		return ErrSignatureInvalid
	}
	normalizedHeaders := canonicalizeHeaders(headers)
	if hasOversizedSignatureHeader(adapter, normalizedHeaders) {
		return ErrSignatureInvalid
	}
	err := webhookverify.VerifySignature(provider, secret, normalizedHeaders, rawBody, now, replayWindow)
	if err == nil {
		return nil
	}
	if errors.Is(err, webhookverify.ErrTimestampReplay) {
		return ErrTimestampReplay
	}
	return ErrSignatureInvalid
}

// canonicalizeHeaders copies headers using canonical MIME keys so mixed-case
// programmatic callers resolve consistently and smuggled duplicate headers with
// different casing collapse into one key and fail SingleHeaderValue checks.
func canonicalizeHeaders(headers http.Header) http.Header {
	if len(headers) == 0 {
		return nil
	}
	out := make(http.Header, len(headers))
	for name, values := range headers {
		trimmedName := strings.TrimSpace(name)
		if trimmedName == "" {
			continue
		}
		for _, v := range values {
			out.Add(trimmedName, v)
		}
	}
	return out
}
