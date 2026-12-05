package webhook

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const maxSignatureHeaderParts = 16

// VerifySignature verifies the cryptographic signature (and timestamp replay
// window, where applicable) of an inbound webhook request according to its
// configured adapter. All digest comparisons use constant-time hmac.Equal.
func VerifySignature(adapter Adapter, secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	if secret == "" {
		return ErrSignatureInvalid
	}
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	switch adapter {
	case AdapterStandard:
		return verifyStandardSignature(secret, headers, rawBody, now, replayWindow)
	case AdapterGitHub:
		return verifyGitHubSignature(secret, headers, rawBody)
	case AdapterSentry:
		return verifySentrySignature(secret, headers, rawBody)
	case AdapterLinear:
		return verifyLinearSignature(secret, headers, rawBody, now, replayWindow)
	case AdapterPagerDuty:
		return verifyPagerDutySignature(secret, headers, rawBody)
	case AdapterStripe:
		return verifyStripeSignature(secret, headers, rawBody, now, replayWindow)
	default:
		return ErrSignatureInvalid
	}
}

// verifyStandardSignature implements the Standard Webhooks HMAC-SHA256 spec:
// headers webhook-id, webhook-timestamp (Unix seconds), webhook-signature
// (space-delimited "v1,<base64>"), signing "<id>.<timestamp>.<body>".
// When webhook-signature is absent, it also accepts X-Webhook-Timestamp +
// X-Webhook-Signature ("sha256=<hex>" over "<timestamp>.<body>") with the same
// replay window check.
func verifyStandardSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	if sigHeader := strings.TrimSpace(headers.Get("webhook-signature")); sigHeader != "" {
		msgID, okID := singleHeaderValue(headers, "webhook-id")
		tsRaw, okTS := singleHeaderValue(headers, "webhook-timestamp")
		if !okID || !okTS || msgID == "" || tsRaw == "" {
			return ErrSignatureInvalid
		}
		ts, err := parseUnixSeconds(tsRaw)
		if err != nil {
			return ErrTimestampReplay
		}
		if !withinReplayWindow(ts, now, replayWindow) {
			return ErrTimestampReplay
		}
		key := standardSigningKey(secret)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(msgID))
		mac.Write([]byte("."))
		mac.Write([]byte(tsRaw))
		mac.Write([]byte("."))
		mac.Write(rawBody)
		expected := mac.Sum(nil)

		tokens := strings.Fields(sigHeader)
		if len(tokens) == 0 || len(tokens) > maxSignatureHeaderParts {
			return ErrSignatureInvalid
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
		return ErrSignatureInvalid
	}

	// Simple timestamped HMAC fallback: X-Webhook-Timestamp + X-Webhook-Signature: sha256=<hex>
	tsRaw, okTS := singleHeaderValue(headers, "X-Webhook-Timestamp")
	sigRaw, okSig := singleHeaderValue(headers, "X-Webhook-Signature")
	if !okTS || !okSig || tsRaw == "" || sigRaw == "" {
		return ErrSignatureInvalid
	}
	ts, err := parseUnixSeconds(tsRaw)
	if err != nil || !withinReplayWindow(ts, now, replayWindow) {
		return ErrTimestampReplay
	}
	hexSig, ok := cutPrefixFold(sigRaw, "sha256=")
	if !ok {
		return ErrSignatureInvalid
	}
	got, err := decodeHexSHA256(hexSig)
	if err != nil {
		return ErrSignatureInvalid
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsRaw))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	if !hmac.Equal(mac.Sum(nil), got) {
		return ErrSignatureInvalid
	}
	return nil
}

func standardSigningKey(secret string) []byte {
	if trimmed, ok := strings.CutPrefix(secret, "whsec_"); ok && trimmed != "" {
		if decoded, err := base64.StdEncoding.DecodeString(trimmed); err == nil && len(decoded) > 0 {
			return decoded
		}
	}
	return []byte(secret)
}

// verifyGitHubSignature verifies GitHub's X-Hub-Signature-256 ("sha256=<hex>").
func verifyGitHubSignature(secret string, headers http.Header, rawBody []byte) error {
	header, okHeader := singleHeaderValue(headers, "X-Hub-Signature-256")
	if !okHeader {
		return ErrSignatureInvalid
	}
	hexSig, ok := cutPrefixFold(header, "sha256=")
	if !ok {
		return ErrSignatureInvalid
	}
	got, err := decodeHexSHA256(hexSig)
	if err != nil {
		return ErrSignatureInvalid
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrSignatureInvalid
	}
	return nil
}

// verifySentrySignature verifies Sentry's Sentry-Hook-Signature (<hex>).
func verifySentrySignature(secret string, headers http.Header, rawBody []byte) error {
	header, okHeader := singleHeaderValue(headers, "Sentry-Hook-Signature")
	if !okHeader {
		return ErrSignatureInvalid
	}
	got, err := decodeHexSHA256(header)
	if err != nil {
		return ErrSignatureInvalid
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrSignatureInvalid
	}
	return nil
}

// verifyLinearSignature verifies Linear's Linear-Signature (<hex>) and, when
// the payload carries webhookTimestamp, enforces replay window protection.
func verifyLinearSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	header, okHeader := singleHeaderValue(headers, "Linear-Signature")
	if !okHeader {
		return ErrSignatureInvalid
	}
	got, err := decodeHexSHA256(header)
	if err != nil {
		return ErrSignatureInvalid
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	if !hmac.Equal(expected, got) {
		return ErrSignatureInvalid
	}
	// Fail closed on malformed, null, duplicate, or out-of-window webhookTimestamp
	// whenever the key is present in the top-level JSON object.
	if err := validateLinearWebhookTimestamp(rawBody, now, replayWindow); err != nil {
		return err
	}
	return nil
}

func validateLinearWebhookTimestamp(rawBody []byte, now time.Time, replayWindow time.Duration) error {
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
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, false
	}
	var found []json.RawMessage
	for dec.More() {
		keyTok, keyErr := dec.Token()
		if keyErr != nil {
			return found, false
		}
		key, ok := keyTok.(string)
		if !ok {
			return found, false
		}
		var rawVal json.RawMessage
		if decErr := dec.Decode(&rawVal); decErr != nil {
			if key == targetKey {
				return found, true
			}
			return found, false
		}
		if key == targetKey {
			found = append(found, rawVal)
		}
	}
	return found, false
}

// verifyPagerDutySignature verifies PagerDuty v3 X-PagerDuty-Signature
// (comma-separated "v1=<hex>" digests).
func verifyPagerDutySignature(secret string, headers http.Header, rawBody []byte) error {
	header := strings.TrimSpace(headers.Get("X-PagerDuty-Signature"))
	if header == "" {
		return ErrSignatureInvalid
	}
	items := strings.Split(header, ",")
	if len(items) > maxSignatureHeaderParts {
		return ErrSignatureInvalid
	}
	expected := computeHMACSHA256([]byte(secret), rawBody)
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		hexSig, ok := cutPrefixFold(trimmed, "v1=")
		if !ok {
			continue
		}
		got, err := decodeHexSHA256(hexSig)
		if err != nil {
			continue
		}
		if hmac.Equal(expected, got) {
			return nil
		}
	}
	return ErrSignatureInvalid
}

// verifyStripeSignature verifies Stripe's Stripe-Signature header
// ("t=<unix_seconds>,v1=<hex>[,v1=<hex>...]") with timestamp replay check.
func verifyStripeSignature(secret string, headers http.Header, rawBody []byte, now time.Time, replayWindow time.Duration) error {
	header, okHeader := singleHeaderValue(headers, "Stripe-Signature")
	if !okHeader || header == "" {
		return ErrSignatureInvalid
	}
	parts := strings.Split(header, ",")
	if len(parts) > maxSignatureHeaderParts {
		return ErrSignatureInvalid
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
				return ErrSignatureInvalid
			}
			tsRaw = strings.TrimSpace(val)
		case "v1":
			if decoded, err := decodeHexSHA256(strings.TrimSpace(val)); err == nil {
				sigs = append(sigs, decoded)
			}
		}
	}
	if tsRaw == "" || len(sigs) == 0 {
		return ErrSignatureInvalid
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
	return ErrSignatureInvalid
}

func computeHMACSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func decodeHexSHA256(raw string) ([]byte, error) {
	if len(raw) != 64 {
		return nil, ErrSignatureInvalid
	}
	decoded, err := hex.DecodeString(raw)
	if err != nil || len(decoded) != sha256.Size {
		return nil, ErrSignatureInvalid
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
	return s[len(prefix):], true
}

// singleHeaderValue returns the trimmed value of a single-valued security header
// and reports false if multiple header lines are present (preventing header
// smuggling ambiguity).
func singleHeaderValue(headers http.Header, name string) (string, bool) {
	vals := headers.Values(name)
	if len(vals) > 1 {
		return "", false
	}
	if len(vals) == 0 {
		return "", true
	}
	return strings.TrimSpace(vals[0]), true
}
