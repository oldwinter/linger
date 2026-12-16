// Package webhookverify provides unified single-value header extraction,
// constant-time HMAC webhook signature verification, fail-closed replay-window
// validation, and signed payload deduplication keys across Linger services.
package webhookverify

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Provider identifies a supported webhook provider signature scheme.
type Provider string

const (
	// ProviderStandard represents Standard Webhooks (and simple timestamped HMAC).
	ProviderStandard Provider = "standard"
	// ProviderSlack represents Slack Events API webhooks.
	ProviderSlack Provider = "slack"
	// ProviderGitHub represents GitHub webhooks (X-Hub-Signature-256).
	ProviderGitHub Provider = "github"
	// ProviderLinear represents Linear webhooks (Linear-Signature + webhookTimestamp).
	ProviderLinear Provider = "linear"
	// ProviderSentry represents Sentry webhooks (Sentry-Hook-Signature).
	ProviderSentry Provider = "sentry"
	// ProviderPagerDuty represents PagerDuty v3 webhooks (X-PagerDuty-Signature).
	ProviderPagerDuty Provider = "pagerduty"
	// ProviderStripe represents Stripe webhooks (Stripe-Signature).
	ProviderStripe Provider = "stripe"
)

// DefaultReplayWindow is the default allowed clock skew for timestamped webhooks.
const DefaultReplayWindow = 5 * time.Minute

// MaxSignatureHeaderParts caps the number of signature tokens accepted in a
// multi-signature webhook header.
const MaxSignatureHeaderParts = 16

var (
	// ErrInvalidProvider reports an unsupported webhook provider.
	ErrInvalidProvider = errors.New("unsupported webhook provider")
	// ErrInvalidSignature reports a missing, ambiguous, or invalid signature.
	ErrInvalidSignature = errors.New("invalid webhook signature")
	// ErrTimestampReplay reports a missing, malformed, duplicate, or expired timestamp.
	ErrTimestampReplay = errors.New("webhook timestamp outside replay window")
)

// SingleHeaderValue returns the trimmed value of a single-valued security
// header and reports false when multiple header lines are present, preventing
// header smuggling ambiguity.
func SingleHeaderValue(headers http.Header, name string) (string, bool) {
	vals := headers.Values(name)
	if len(vals) > 1 {
		return "", false
	}
	if len(vals) == 0 {
		return "", true
	}
	return strings.TrimSpace(vals[0]), true
}

// VerifySignature verifies the provider-specific cryptographic HMAC signature
// and replay window (when applicable) using constant-time digest comparison.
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
	switch Provider(strings.ToLower(strings.TrimSpace(string(provider)))) {
	case ProviderStandard:
		return verifyStandardSignature(secret, headers, rawBody, now, replayWindow)
	case ProviderSlack:
		return verifySlackSignature(secret, headers, rawBody, now, replayWindow)
	case ProviderGitHub:
		return verifyGitHubSignature(secret, headers, rawBody)
	case ProviderLinear:
		return verifyLinearSignature(secret, headers, rawBody, now, replayWindow)
	case ProviderSentry:
		return verifySentrySignature(secret, headers, rawBody)
	case ProviderPagerDuty:
		return verifyPagerDutySignature(secret, headers, rawBody)
	case ProviderStripe:
		return verifyStripeSignature(secret, headers, rawBody, now, replayWindow)
	default:
		return ErrInvalidProvider
	}
}

func verifyStandardSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	sigHeader, okSigHeader := SingleHeaderValue(headers, "webhook-signature")
	if !okSigHeader {
		return ErrInvalidSignature
	}
	if sigHeader != "" {
		msgID, okID := SingleHeaderValue(headers, "webhook-id")
		tsRaw, okTS := SingleHeaderValue(headers, "webhook-timestamp")
		if !okID || !okTS || msgID == "" || tsRaw == "" {
			return ErrInvalidSignature
		}
		ts, err := parseUnixSeconds(tsRaw)
		if err != nil || !withinReplayWindow(ts, now, replayWindow) {
			return ErrTimestampReplay
		}
		key := StandardSigningKey(secret)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(msgID))
		mac.Write([]byte("."))
		mac.Write([]byte(tsRaw))
		mac.Write([]byte("."))
		mac.Write(rawBody)
		expected := mac.Sum(nil)

		tokens := strings.Fields(sigHeader)
		if len(tokens) == 0 || len(tokens) > MaxSignatureHeaderParts {
			return ErrInvalidSignature
		}
		for _, token := range tokens {
			version, encoded, ok := strings.Cut(token, ",")
			if !ok || version != "v1" || encoded == "" {
				continue
			}
			got, decErr := base64.StdEncoding.DecodeString(encoded)
			if decErr != nil {
				continue
			}
			if hmac.Equal(expected, got) {
				return nil
			}
		}
		return ErrInvalidSignature
	}

	// Simple timestamped HMAC fallback: X-Webhook-Timestamp + X-Webhook-Signature: sha256=<hex>.
	tsRaw, okTS := SingleHeaderValue(headers, "X-Webhook-Timestamp")
	sigRaw, okSig := SingleHeaderValue(headers, "X-Webhook-Signature")
	if !okTS || !okSig || tsRaw == "" || sigRaw == "" {
		return ErrInvalidSignature
	}
	ts, err := parseUnixSeconds(tsRaw)
	if err != nil || !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	hexSig, ok := cutPrefixFold(sigRaw, "sha256=")
	if !ok {
		return ErrInvalidSignature
	}
	got, err := DecodeHexSHA256(hexSig)
	if err != nil {
		return ErrInvalidSignature
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsRaw))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	if !hmac.Equal(mac.Sum(nil), got) {
		return ErrInvalidSignature
	}
	return nil
}

// StandardSigningKey decodes a "whsec_"-prefixed base64 Standard Webhooks
// signing key or falls back to the raw UTF-8 secret bytes.
func StandardSigningKey(secret string) []byte {
	if trimmed, ok := strings.CutPrefix(secret, "whsec_"); ok && trimmed != "" {
		if decoded, err := base64.StdEncoding.DecodeString(trimmed); err == nil && len(decoded) > 0 {
			return decoded
		}
	}
	return []byte(secret)
}

func verifySlackSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	tsRaw, okTS := SingleHeaderValue(headers, "X-Slack-Request-Timestamp")
	sigRaw, okSig := SingleHeaderValue(headers, "X-Slack-Signature")
	if !okTS || !okSig || tsRaw == "" || sigRaw == "" {
		return ErrInvalidSignature
	}
	ts, err := parseUnixSeconds(tsRaw)
	if err != nil || !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	hexSig, ok := cutPrefixFold(sigRaw, "v0=")
	if !ok {
		return ErrInvalidSignature
	}
	got, err := DecodeHexSHA256(hexSig)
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

func verifyGitHubSignature(secret string, headers http.Header, rawBody []byte) error {
	header, okHeader := SingleHeaderValue(headers, "X-Hub-Signature-256")
	if !okHeader || header == "" {
		return ErrInvalidSignature
	}
	hexSig, ok := cutPrefixFold(header, "sha256=")
	if !ok {
		return ErrInvalidSignature
	}
	got, err := DecodeHexSHA256(hexSig)
	if err != nil {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrInvalidSignature
	}
	return nil
}

func verifySentrySignature(secret string, headers http.Header, rawBody []byte) error {
	header, okHeader := SingleHeaderValue(headers, "Sentry-Hook-Signature")
	if !okHeader || header == "" {
		return ErrInvalidSignature
	}
	got, err := DecodeHexSHA256(header)
	if err != nil {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrInvalidSignature
	}
	return nil
}

func verifyLinearSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	header, okHeader := SingleHeaderValue(headers, "Linear-Signature")
	if !okHeader || header == "" {
		return ErrInvalidSignature
	}
	if trimmed, ok := cutPrefixFold(header, "sha256="); ok {
		header = trimmed
	}
	got, err := DecodeHexSHA256(header)
	if err != nil {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrInvalidSignature
	}
	return ValidateLinearWebhookTimestamp(rawBody, now, replayWindow)
}

// ValidateLinearWebhookTimestamp fails closed whenever webhookTimestamp is
// present in the top-level JSON object and is null, a string, a float,
// non-positive, duplicated, malformed, or outside replayWindow.
func ValidateLinearWebhookTimestamp(rawBody []byte, now time.Time, replayWindow time.Duration) error {
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	values, malformed := extractTopLevelJSONField(rawBody, "webhookTimestamp")
	if malformed || len(values) > 1 {
		return ErrTimestampReplay
	}
	if len(values) == 0 {
		return nil
	}
	trimmed := strings.TrimSpace(string(values[0]))
	if trimmed == "" || trimmed == "null" {
		return ErrTimestampReplay
	}
	rawTS, parseErr := strconv.ParseInt(trimmed, 10, 64)
	if parseErr != nil || rawTS <= 0 {
		return ErrTimestampReplay
	}
	var ts time.Time
	if rawTS >= 1_000_000_000_000 {
		ts = time.UnixMilli(rawTS).UTC()
	} else {
		ts = time.Unix(rawTS, 0).UTC()
	}
	if !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	return nil
}

func extractTopLevelJSONField(rawBody []byte, targetKey string) ([]json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return nil, true
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, true
	}
	var found []json.RawMessage
	for dec.More() {
		keyTok, keyErr := dec.Token()
		if keyErr != nil {
			return found, true
		}
		key, ok := keyTok.(string)
		if !ok {
			return found, true
		}
		var rawVal json.RawMessage
		if decErr := dec.Decode(&rawVal); decErr != nil {
			return found, true
		}
		if key == targetKey {
			found = append(found, rawVal)
		}
	}
	endTok, endErr := dec.Token()
	if endErr != nil {
		return found, true
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return found, true
	}
	// Reject trailing tokens after the JSON object.
	if _, trailingErr := dec.Token(); !errors.Is(trailingErr, io.EOF) {
		return found, true
	}
	return found, false
}

func verifyPagerDutySignature(secret string, headers http.Header, rawBody []byte) error {
	header, okHeader := SingleHeaderValue(headers, "X-PagerDuty-Signature")
	if !okHeader || header == "" {
		return ErrInvalidSignature
	}
	items := strings.Split(header, ",")
	if len(items) > MaxSignatureHeaderParts {
		return ErrInvalidSignature
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		hexSig, ok := cutPrefixFold(trimmed, "v1=")
		if !ok {
			continue
		}
		got, err := DecodeHexSHA256(hexSig)
		if err != nil {
			continue
		}
		if hmac.Equal(expected, got) {
			return nil
		}
	}
	return ErrInvalidSignature
}

func verifyStripeSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	header, okHeader := SingleHeaderValue(headers, "Stripe-Signature")
	if !okHeader || header == "" {
		return ErrInvalidSignature
	}
	parts := strings.Split(header, ",")
	if len(parts) > MaxSignatureHeaderParts {
		return ErrInvalidSignature
	}
	var tsRaw string
	var sigs [][]byte
	for _, part := range parts {
		key, val, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		switch strings.TrimSpace(key) {
		case "t":
			if tsRaw != "" {
				return ErrInvalidSignature
			}
			tsRaw = strings.TrimSpace(val)
		case "v1":
			if decoded, err := DecodeHexSHA256(strings.TrimSpace(val)); err == nil {
				sigs = append(sigs, decoded)
			}
		}
	}
	if tsRaw == "" || len(sigs) == 0 {
		return ErrInvalidSignature
	}
	ts, err := parseUnixSeconds(tsRaw)
	if err != nil || !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsRaw))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	expected := mac.Sum(nil)
	for _, got := range sigs {
		if hmac.Equal(expected, got) {
			return nil
		}
	}
	return ErrInvalidSignature
}

// SignedDedupeKey derives a tamper-resistant deduplication key bound strictly
// to HMAC-protected material, never to unsigned headers such as
// X-GitHub-Delivery, Linear-Delivery, Request-ID, or X-Webhook-Id.
func SignedDedupeKey(provider Provider, headers http.Header, rawBody []byte) string {
	return NormalizeDedupeKey(signedDedupeKey(provider, headers, rawBody))
}

// NormalizeDedupeKey bounds the same PostgreSQL text key for lookup and storage.
// Hash long or lossy IDs so distinct deliveries cannot collide on a shared prefix.
func NormalizeDedupeKey(key string) string {
	clean := strings.ToValidUTF8(strings.ReplaceAll(key, "\x00", ""), "")
	if clean != key || utf8.RuneCountInString(clean) > 256 {
		sum := sha256.Sum256([]byte(key))
		return "sha256:" + hex.EncodeToString(sum[:])
	}
	return clean
}

func signedDedupeKey(provider Provider, headers http.Header, rawBody []byte) string {
	switch Provider(strings.ToLower(strings.TrimSpace(string(provider)))) {
	case ProviderSlack:
		var env struct {
			EventID string `json:"event_id"`
		}
		if json.Unmarshal(rawBody, &env) == nil {
			if id := strings.TrimSpace(env.EventID); id != "" {
				return "slack:" + id
			}
		}
		return signedBodyDedupeKey("slack", rawBody)
	case ProviderGitHub:
		// X-Hub-Signature-256 covers only rawBody; X-GitHub-Delivery is unsigned.
		return signedBodyDedupeKey("gh", rawBody)
	case ProviderLinear:
		// Linear-Signature covers only rawBody; Linear-Delivery is unsigned.
		return signedBodyDedupeKey("linear", rawBody)
	case ProviderSentry:
		// Sentry-Hook-Signature covers only rawBody; Request-ID is unsigned.
		return signedBodyDedupeKey("sentry", rawBody)
	case ProviderPagerDuty:
		// PagerDuty signs rawBody; prefer signed event.id over unsigned X-Webhook-Id.
		var env struct {
			Event struct {
				ID string `json:"id"`
			} `json:"event"`
		}
		if json.Unmarshal(rawBody, &env) == nil {
			if id := strings.TrimSpace(env.Event.ID); id != "" {
				return "pd:" + id
			}
		}
		return signedBodyDedupeKey("pd", rawBody)
	case ProviderStripe:
		var env struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(rawBody, &env) == nil {
			if id := strings.TrimSpace(env.ID); id != "" {
				return "stripe:" + id
			}
		}
		return signedBodyDedupeKey("stripe", []byte(strings.TrimSpace(headers.Get("Stripe-Signature"))), rawBody)
	case ProviderStandard:
		// Standard Webhooks signs webhook-id into the MAC only when webhook-signature is used.
		if strings.TrimSpace(headers.Get("webhook-signature")) != "" {
			if msgID := strings.TrimSpace(headers.Get("webhook-id")); msgID != "" {
				return msgID
			}
		}
		var env struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(rawBody, &env) == nil {
			if id := strings.TrimSpace(env.ID); id != "" {
				return "std:" + id
			}
		}
		return signedBodyDedupeKey("std", []byte(strings.TrimSpace(headers.Get("X-Webhook-Timestamp"))), rawBody)
	default:
		prefix := strings.ToLower(strings.TrimSpace(string(provider)))
		if prefix == "" {
			prefix = "webhook"
		}
		return signedBodyDedupeKey(prefix, rawBody)
	}
}

func signedBodyDedupeKey(prefix string, parts ...[]byte) string {
	h := sha256.New()
	for i, part := range parts {
		if i > 0 {
			h.Write([]byte{0})
		}
		h.Write(part)
	}
	return prefix + ":" + hex.EncodeToString(h.Sum(nil))
}

func computeHMACSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

// DecodeHexSHA256 decodes a 64-character hex-encoded SHA-256 digest.
func DecodeHexSHA256(raw string) ([]byte, error) {
	if len(raw) != sha256.Size*2 {
		return nil, ErrInvalidSignature
	}
	decoded, err := hex.DecodeString(raw)
	if err != nil || len(decoded) != sha256.Size {
		return nil, ErrInvalidSignature
	}
	return decoded, nil
}

func parseUnixSeconds(raw string) (time.Time, error) {
	sec, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || sec <= 0 {
		return time.Time{}, ErrTimestampReplay
	}
	return time.Unix(sec, 0).UTC(), nil
}

func withinReplayWindow(ts, now time.Time, window time.Duration) bool {
	diff := now.UTC().Sub(ts.UTC())
	if diff < 0 {
		diff = -diff
	}
	return diff <= window
}

func cutPrefixFold(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(s[len(prefix):]), true
}
