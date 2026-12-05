package webhookverify

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func hmacHex(secret string, parts ...[]byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	for _, p := range parts {
		mac.Write(p)
	}
	return hex.EncodeToString(mac.Sum(nil))
}

func TestVerifySignatureAllProviders(t *testing.T) {
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	secret := "super-secret-signing-key-1234"
	body := []byte(`{"id":"evt_1","type":"test","webhookTimestamp":` + strconv.FormatInt(now.UnixMilli(), 10) + `}`)

	// Slack
	tsStr := strconv.FormatInt(now.Unix(), 10)
	slackHeaders := http.Header{
		"X-Slack-Request-Timestamp": []string{tsStr},
		"X-Slack-Signature":         []string{"v0=" + hmacHex(secret, []byte("v0:"+tsStr+":"), body)},
	}
	if err := VerifySignature(ProviderSlack, secret, slackHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("Slack verify failed: %v", err)
	}
	// Duplicate header smuggling rejected
	slackHeaders.Add("X-Slack-Signature", "v0=deadbeef")
	if err := VerifySignature(ProviderSlack, secret, slackHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("duplicate Slack signature header = %v, want ErrInvalidSignature", err)
	}

	// GitHub
	ghHeaders := http.Header{
		"X-Hub-Signature-256": []string{"sha256=" + hmacHex(secret, body)},
	}
	if err := VerifySignature(ProviderGitHub, secret, ghHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("GitHub verify failed: %v", err)
	}
	ghHeaders.Add("X-Hub-Signature-256", "sha256=deadbeef")
	if err := VerifySignature(ProviderGitHub, secret, ghHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("duplicate GitHub signature header = %v, want ErrInvalidSignature", err)
	}

	// Linear
	linHeaders := http.Header{
		"Linear-Signature": []string{hmacHex(secret, body)},
	}
	if err := VerifySignature(ProviderLinear, secret, linHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("Linear verify failed: %v", err)
	}

	// Sentry
	sentryHeaders := http.Header{
		"Sentry-Hook-Signature": []string{hmacHex(secret, body)},
	}
	if err := VerifySignature(ProviderSentry, secret, sentryHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("Sentry verify failed: %v", err)
	}

	// PagerDuty
	pdHeaders := make(http.Header)
	pdHeaders.Set("X-PagerDuty-Signature", "v1="+hmacHex(secret, body))
	if err := VerifySignature(ProviderPagerDuty, secret, pdHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("PagerDuty verify failed: %v", err)
	}
	pdHeaders.Add("X-PagerDuty-Signature", "v1=bad")
	if err := VerifySignature(ProviderPagerDuty, secret, pdHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("duplicate PagerDuty header = %v, want ErrInvalidSignature", err)
	}

	// Stripe
	stripeMac := hmacHex(secret, []byte(tsStr+"."), body)
	stripeHeaders := http.Header{
		"Stripe-Signature": []string{fmt.Sprintf("t=%s,v1=%s", tsStr, stripeMac)},
	}
	if err := VerifySignature(ProviderStripe, secret, stripeHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("Stripe verify failed: %v", err)
	}

	// Standard Webhooks
	rawKey := []byte("0123456789abcdef0123456789abcdef")
	whsec := "whsec_" + base64.StdEncoding.EncodeToString(rawKey)
	mac := hmac.New(sha256.New, rawKey)
	mac.Write([]byte("msg_1." + tsStr + "."))
	mac.Write(body)
	stdHeaders := http.Header{
		"Webhook-Id":        []string{"msg_1"},
		"Webhook-Timestamp": []string{tsStr},
		"Webhook-Signature": []string{"v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil))},
	}
	if err := VerifySignature(ProviderStandard, whsec, stdHeaders, body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("Standard Webhooks verify failed: %v", err)
	}
}

func TestLinearWebhookTimestampFailClosed(t *testing.T) {
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	secret := "linear-secret-1234"
	cases := []struct {
		name string
		body string
	}{
		{"string timestamp", fmt.Sprintf(`{"webhookTimestamp":"%d"}`, now.UnixMilli())},
		{"float timestamp", fmt.Sprintf(`{"webhookTimestamp":%d.5}`, now.UnixMilli())},
		{"null timestamp", `{"webhookTimestamp":null}`},
		{"zero timestamp", `{"webhookTimestamp":0}`},
		{"negative timestamp", `{"webhookTimestamp":-100}`},
		{"duplicate keys", fmt.Sprintf(`{"webhookTimestamp":1,"webhookTimestamp":%d}`, now.UnixMilli())},
		{"expired timestamp", fmt.Sprintf(`{"webhookTimestamp":%d}`, now.Add(-10*time.Minute).UnixMilli())},
		{"malformed json", `{"webhookTimestamp":123`},
		{"trailing garbage", fmt.Sprintf(`{"webhookTimestamp":%d}{"extra":1}`, now.UnixMilli())},
		{"non-object json", `["not","an","object"]`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(tc.body)
			h := http.Header{"Linear-Signature": []string{hmacHex(secret, raw)}}
			err := VerifySignature(ProviderLinear, secret, h, raw, now, DefaultReplayWindow)
			if !errors.Is(err, ErrTimestampReplay) {
				t.Fatalf("VerifySignature(%s) = %v, want ErrTimestampReplay", tc.name, err)
			}
		})
	}
}

func TestSignedDedupeKeyIgnoresUnsignedHeaders(t *testing.T) {
	ghBody := []byte(`{"action":"created","comment":{"id":42}}`)
	h1 := http.Header{"X-GitHub-Delivery": []string{"del-1"}}
	h2 := http.Header{"X-GitHub-Delivery": []string{"del-spoofed-2"}}
	k1 := SignedDedupeKey(ProviderGitHub, h1, ghBody)
	k2 := SignedDedupeKey(ProviderGitHub, h2, ghBody)
	if k1 == "" || k1 != k2 {
		t.Fatalf("GitHub dedupe key changed when unsigned header changed: %q vs %q", k1, k2)
	}

	linBody := []byte(`{"type":"Comment","action":"create","data":{"id":"c1"}}`)
	lh1 := http.Header{"Linear-Delivery": []string{"lin-1"}}
	lh2 := http.Header{"Linear-Delivery": []string{"lin-spoofed-2"}}
	lk1 := SignedDedupeKey(ProviderLinear, lh1, linBody)
	lk2 := SignedDedupeKey(ProviderLinear, lh2, linBody)
	if lk1 == "" || lk1 != lk2 {
		t.Fatalf("Linear dedupe key changed when unsigned header changed: %q vs %q", lk1, lk2)
	}

	slackBody := []byte(`{"type":"event_callback","event_id":"Ev123"}`)
	if got := SignedDedupeKey(ProviderSlack, http.Header{}, slackBody); got != "slack:Ev123" {
		t.Fatalf("Slack dedupe key = %q, want slack:Ev123", got)
	}
}
