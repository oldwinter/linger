package secretbox

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
)

// MaxSignedLength bounds the signed values Sign returns and Verify accepts.
const MaxSignedLength = 2048

// RunTokenDomain separates HMAC signatures for server-signed Agent Run Tokens
// from other signed values derived from the same TeamHub signing key.
const RunTokenDomain = "teamhub.run_token.v1" //nolint:gosec // G101: HMAC domain separation label, not a credential

// RunTokenPrefix identifies a server-signed short-lived Agent Run Token on the wire.
const RunTokenPrefix = "th_run_"

// ErrTooLong reports a payload whose signed value would exceed MaxSignedLength.
var ErrTooLong = errors.New("signed value exceeds the maximum length")

// ErrEmptyKey reports a signing attempt without an HMAC key.
var ErrEmptyKey = errors.New("signing key is empty")

// SignWithPrefix signs payload under domain and prepends prefix. Unlike Sign,
// it refuses an empty key rather than producing a value Verify would reject.
func SignWithPrefix(key []byte, domain, prefix string, payload any) (string, error) {
	if len(key) == 0 {
		return "", ErrEmptyKey
	}
	signed, err := Sign(key, domain, payload)
	if err != nil {
		return "", err
	}
	return prefix + signed, nil
}

// VerifyWithPrefix checks a prefixed signed token produced by SignWithPrefix
// and decodes its payload.
func VerifyWithPrefix(key []byte, domain, prefix, value string, payload any) bool {
	raw, ok := strings.CutPrefix(value, prefix)
	if !ok || raw == "" {
		return false
	}
	return Verify(key, domain, raw, payload)
}

// Sign encodes payload as base64url(JSON) "." base64url(HMAC-SHA256). The
// domain separates the uses of one key. The value has no "/" and fits one URL
// path segment. It returns ErrTooLong rather than a value Verify would reject.
func Sign(key []byte, domain string, payload any) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	value := encoded + "." + base64.RawURLEncoding.EncodeToString(signature(key, domain, encoded))
	if len(value) > MaxSignedLength {
		return "", ErrTooLong
	}
	return value, nil
}

// Verify checks a value from Sign and decodes its payload. It reports false
// for a malformed, oversized, or forged value, or when key is empty.
func Verify(key []byte, domain, value string, payload any) bool {
	if len(key) == 0 || len(value) > MaxSignedLength {
		return false
	}
	encoded, mac, found := strings.Cut(value, ".")
	if !found {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(mac)
	if err != nil || !hmac.Equal(got, signature(key, domain, encoded)) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	return err == nil && json.Unmarshal(raw, payload) == nil
}

func signature(key []byte, domain, encodedPayload string) []byte {
	hash := hmac.New(sha256.New, key)
	_, _ = hash.Write([]byte(domain + "\n" + encodedPayload))
	return hash.Sum(nil)
}
