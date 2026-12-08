package webhookverify

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Covers commits: 780b7adf7, c8126360c, 3a97db9d0
// Bug classes:
// - webhook-single-header-linear-timestamp-and-signed-dedupe
// - webhook-signature-header-bounds-and-linear-timestamp-fail-closed
// - secguard-go-webhookverify-signature-and-replay-hardening
// - secguard-go-webhookverify-signed-dedupe-key-independence

func signProviderRequest(
	provider Provider,
	secret string,
	rawBody []byte,
	ts time.Time,
	standardSimple bool,
) (http.Header, string) {
	h := make(http.Header)
	tsStr := strconv.FormatInt(ts.UTC().Unix(), 10)
	switch provider {
	case ProviderStandard:
		if standardSimple {
			mac := hmac.New(sha256.New, []byte(secret))
			mac.Write([]byte(tsStr))
			mac.Write([]byte("."))
			mac.Write(rawBody)
			h.Set("X-Webhook-Timestamp", tsStr)
			h.Set("X-Webhook-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
			return h, "X-Webhook-Signature"
		}
		msgID := "msg_test_123"
		key := StandardSigningKey(secret)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(msgID))
		mac.Write([]byte("."))
		mac.Write([]byte(tsStr))
		mac.Write([]byte("."))
		mac.Write(rawBody)
		h.Set("webhook-id", msgID)
		h.Set("webhook-timestamp", tsStr)
		h.Set("webhook-signature", "v1,"+base64.StdEncoding.EncodeToString(mac.Sum(nil)))
		return h, "webhook-signature"
	case ProviderSlack:
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte("v0:"))
		mac.Write([]byte(tsStr))
		mac.Write([]byte(":"))
		mac.Write(rawBody)
		h.Set("X-Slack-Request-Timestamp", tsStr)
		h.Set("X-Slack-Signature", "v0="+hex.EncodeToString(mac.Sum(nil)))
		return h, "X-Slack-Signature"
	case ProviderGitHub:
		mac := computeHMACSHA256([]byte(secret), rawBody)
		h.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac))
		return h, "X-Hub-Signature-256"
	case ProviderLinear:
		mac := computeHMACSHA256([]byte(secret), rawBody)
		h.Set("Linear-Signature", hex.EncodeToString(mac))
		return h, "Linear-Signature"
	case ProviderSentry:
		mac := computeHMACSHA256([]byte(secret), rawBody)
		h.Set("Sentry-Hook-Signature", hex.EncodeToString(mac))
		return h, "Sentry-Hook-Signature"
	case ProviderPagerDuty:
		mac := computeHMACSHA256([]byte(secret), rawBody)
		h.Set("X-PagerDuty-Signature", "v1="+hex.EncodeToString(mac))
		return h, "X-PagerDuty-Signature"
	case ProviderStripe:
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(tsStr))
		mac.Write([]byte("."))
		mac.Write(rawBody)
		h.Set("Stripe-Signature", fmt.Sprintf("t=%s,v1=%s", tsStr, hex.EncodeToString(mac.Sum(nil))))
		return h, "Stripe-Signature"
	default:
		panic("unexpected provider")
	}
}

func TestProperty_SingleHeaderValueAndDecodeHexAndSigningKey_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		name := rapid.SampledFrom([]string{"X-Hub-Signature-256", "Linear-Signature", "webhook-signature", "Stripe-Signature"}).Draw(t, "headerName")
		vals := rapid.SliceOfN(rapid.String(), 0, 5).Draw(t, "vals")
		h := make(http.Header)
		for _, v := range vals {
			h.Add(name, v)
		}
		got, ok := SingleHeaderValue(h, name)
		switch len(vals) {
		case 0:
			if !ok || got != "" {
				t.Fatalf("expected ('', true) for 0 headers, got (%q, %v)", got, ok)
			}
		case 1:
			if !ok || got != strings.TrimSpace(vals[0]) {
				t.Fatalf("expected (%q, true), got (%q, %v)", strings.TrimSpace(vals[0]), got, ok)
			}
		default:
			if ok || got != "" {
				t.Fatalf("expected ('', false) for %d duplicate headers, got (%q, %v)", len(vals), got, ok)
			}
		}

		// DecodeHexSHA256 round-trip and rejection of malformed inputs.
		var raw32 [sha256.Size]byte
		for i := range raw32 {
			raw32[i] = rapid.Byte().Draw(t, fmt.Sprintf("d_%d", i))
		}
		hexStr := hex.EncodeToString(raw32[:])
		if rapid.Bool().Draw(t, "upperHex") {
			hexStr = strings.ToUpper(hexStr)
		}
		decoded, err := DecodeHexSHA256(hexStr)
		if err != nil || string(decoded) != string(raw32[:]) {
			t.Fatalf("DecodeHexSHA256 failed on valid 64-hex: err=%v", err)
		}
		badHex := rapid.String().Draw(t, "badHex")
		if len(badHex) != sha256.Size*2 {
			if _, err := DecodeHexSHA256(badHex); !errors.Is(err, ErrInvalidSignature) {
				t.Fatalf("DecodeHexSHA256 accepted wrong length %d", len(badHex))
			}
		}

		// StandardSigningKey decodes whsec_ base64 and falls back to raw bytes otherwise.
		rawKey := rapid.SliceOfN(rapid.Byte(), 1, 48).Draw(t, "rawKey")
		whsec := "whsec_" + base64.StdEncoding.EncodeToString(rawKey)
		if string(StandardSigningKey(whsec)) != string(rawKey) {
			t.Fatalf("StandardSigningKey did not decode valid whsec_ key")
		}
		plainSecret := rapid.StringMatching(`[a-zA-Z0-9_-]{1,32}`).Draw(t, "plainSecret")
		if !strings.HasPrefix(plainSecret, "whsec_") && string(StandardSigningKey(plainSecret)) != plainSecret {
			t.Fatalf("StandardSigningKey altered non-whsec secret")
		}
	})
}

func TestProperty_VerifySignatureAllProvidersMutationsDupHeadersAndBounds_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	providers := []Provider{
		ProviderStandard,
		ProviderSlack,
		ProviderGitHub,
		ProviderLinear,
		ProviderSentry,
		ProviderPagerDuty,
		ProviderStripe,
	}

	rapid.Check(t, func(t *rapid.T) {
		prov := rapid.SampledFrom(providers).Draw(t, "provider")
		secret := rapid.StringMatching(`[A-Za-z0-9_-]{4,32}`).Draw(t, "secret")
		if prov == ProviderStandard && rapid.Bool().Draw(t, "useWhsec") {
			raw := rapid.SliceOfN(rapid.Byte(), 8, 32).Draw(t, "whsecBytes")
			secret = "whsec_" + base64.StdEncoding.EncodeToString(raw)
		}
		standardSimple := prov == ProviderStandard && rapid.Bool().Draw(t, "standardSimple")
		now := time.Unix(rapid.Int64Range(1_700_000_000, 1_900_000_000).Draw(t, "now"), 0).UTC()
		windowSec := rapid.Int64Range(30, 600).Draw(t, "windowSec")
		window := time.Duration(windowSec) * time.Second
		offsetSec := rapid.Int64Range(-windowSec, windowSec).Draw(t, "offsetSec")
		ts := now.Add(time.Duration(offsetSec) * time.Second)

		payload := rapid.StringMatching(`[A-Za-z0-9 _:-]{0,64}`).Draw(t, "payload")
		var rawBody []byte
		if prov == ProviderLinear {
			rawBody = []byte(fmt.Sprintf(`{"action":"update","data":%q,"webhookTimestamp":%d}`, payload, ts.UnixMilli()))
		} else {
			rawBody = []byte(fmt.Sprintf(`{"payload":%q}`, payload))
		}

		headers, sigHeaderName := signProviderRequest(prov, secret, rawBody, ts, standardSimple)

		// Valid signature within window must pass.
		if err := VerifySignature(prov, secret, headers, rawBody, now, window); err != nil {
			t.Fatalf("valid %s signature rejected: %v", prov, err)
		}

		// Empty secret must fail.
		if err := VerifySignature(prov, "", headers, rawBody, now, window); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("empty secret for %s returned %v, want ErrInvalidSignature", prov, err)
		}

		// Single-byte body mutation must fail.
		mutBody := append([]byte(nil), rawBody...)
		idx := rapid.IntRange(0, len(mutBody)-1).Draw(t, "mutBodyIdx")
		mutBody[idx] ^= 0x01
		if err := VerifySignature(prov, secret, headers, mutBody, now, window); err == nil {
			t.Fatalf("mutated body unexpectedly passed for %s", prov)
		}

		// Secret mutation must fail.
		mutSecret := secret + "X"
		if err := VerifySignature(prov, mutSecret, headers, rawBody, now, window); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("mutated secret for %s returned %v, want ErrInvalidSignature", prov, err)
		}

		// Duplicate security header must fail with ErrInvalidSignature.
		dupHeaders := headers.Clone()
		dupHeaders.Add(sigHeaderName, dupHeaders.Get(sigHeaderName))
		if err := VerifySignature(prov, secret, dupHeaders, rawBody, now, window); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("duplicate %s header for %s returned %v, want ErrInvalidSignature", sigHeaderName, prov, err)
		}

		// Out-of-window timestamps must fail with ErrTimestampReplay for timestamped providers.
		if prov == ProviderStandard || prov == ProviderSlack || prov == ProviderStripe || prov == ProviderLinear {
			signDir := int64(1)
			if rapid.Bool().Draw(t, "pastExpired") {
				signDir = -1
			}
			expiredTS := now.Add(time.Duration(signDir*(windowSec+rapid.Int64Range(1, 3600).Draw(t, "overSec"))) * time.Second)
			expBody := rawBody
			if prov == ProviderLinear {
				expBody = []byte(fmt.Sprintf(`{"action":"update","data":%q,"webhookTimestamp":%d}`, payload, expiredTS.UnixMilli()))
			}
			expHeaders, _ := signProviderRequest(prov, secret, expBody, expiredTS, standardSimple)
			if err := VerifySignature(prov, secret, expHeaders, expBody, now, window); !errors.Is(err, ErrTimestampReplay) {
				t.Fatalf("expired timestamp for %s returned %v, want ErrTimestampReplay", prov, err)
			}
		}

		// Unknown provider must fail with ErrInvalidProvider.
		if err := VerifySignature(Provider("unknown-provider"), secret, headers, rawBody, now, window); !errors.Is(err, ErrInvalidProvider) {
			t.Fatalf("unknown provider returned %v, want ErrInvalidProvider", err)
		}
	})
}

func TestProperty_SignatureHeaderPartCapAndStripeDuplicateTimestamp_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		secret := rapid.StringMatching(`[A-Za-z0-9]{8,24}`).Draw(t, "secret")
		body := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "body")
		now := time.Unix(1_750_000_000, 0).UTC()
		excess := rapid.IntRange(MaxSignatureHeaderParts+1, MaxSignatureHeaderParts+16).Draw(t, "excessParts")

		// Standard Webhooks > MaxSignatureHeaderParts must fail even with valid token present.
		stdHeaders, _ := signProviderRequest(ProviderStandard, secret, body, now, false)
		validStdToken := stdHeaders.Get("webhook-signature")
		stdParts := make([]string, 0, excess)
		for i := 0; i < excess-1; i++ {
			stdParts = append(stdParts, "v1,AAAA")
		}
		stdParts = append(stdParts, validStdToken)
		stdHeaders.Set("webhook-signature", strings.Join(stdParts, " "))
		if err := VerifySignature(ProviderStandard, secret, stdHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("standard webhook with %d parts returned %v, want ErrInvalidSignature", len(stdParts), err)
		}

		// PagerDuty > MaxSignatureHeaderParts must fail even with valid token present.
		pdHeaders, _ := signProviderRequest(ProviderPagerDuty, secret, body, now, false)
		validPDToken := pdHeaders.Get("X-PagerDuty-Signature")
		pdParts := make([]string, 0, excess)
		for i := 0; i < excess-1; i++ {
			pdParts = append(pdParts, "v1="+strings.Repeat("0", 64))
		}
		pdParts = append(pdParts, validPDToken)
		pdHeaders.Set("X-PagerDuty-Signature", strings.Join(pdParts, ","))
		if err := VerifySignature(ProviderPagerDuty, secret, pdHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("pagerduty webhook with %d parts returned %v, want ErrInvalidSignature", len(pdParts), err)
		}

		// Stripe > MaxSignatureHeaderParts must fail even with valid digest present.
		stripeHeaders, _ := signProviderRequest(ProviderStripe, secret, body, now, false)
		validStripe := stripeHeaders.Get("Stripe-Signature")
		stripeParts := []string{validStripe}
		for i := 0; i < excess-1; i++ {
			stripeParts = append(stripeParts, "v1="+strings.Repeat("0", 64))
		}
		stripeHeaders.Set("Stripe-Signature", strings.Join(stripeParts, ","))
		if err := VerifySignature(ProviderStripe, secret, stripeHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("stripe webhook with >%d parts returned %v, want ErrInvalidSignature", MaxSignatureHeaderParts, err)
		}

		// Stripe duplicate t= entries must always fail with ErrInvalidSignature.
		dupTSHeaders, _ := signProviderRequest(ProviderStripe, secret, body, now, false)
		dupTSHeaders.Set("Stripe-Signature", dupTSHeaders.Get("Stripe-Signature")+fmt.Sprintf(",t=%d", now.Unix()))
		if err := VerifySignature(ProviderStripe, secret, dupTSHeaders, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("stripe duplicate t= returned %v, want ErrInvalidSignature", err)
		}
	})
}

func TestProperty_ValidateLinearWebhookTimestampFailClosed_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		now := time.Unix(rapid.Int64Range(1_700_000_000, 1_900_000_000).Draw(t, "now"), 0).UTC()
		windowSec := rapid.Int64Range(10, 600).Draw(t, "windowSec")
		window := time.Duration(windowSec) * time.Second

		// Absent in valid JSON object -> nil.
		absentBody, err := json.Marshal(map[string]any{
			"type":   "Issue",
			"nested": map[string]any{"webhookTimestamp": "not-top-level"},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := ValidateLinearWebhookTimestamp(absentBody, now, window); err != nil {
			t.Fatalf("expected nil when top-level webhookTimestamp is absent, got %v", err)
		}

		// In-window Unix seconds or milliseconds -> nil.
		delta := rapid.Int64Range(-windowSec, windowSec).Draw(t, "delta")
		inWindowTS := now.Add(time.Duration(delta) * time.Second)
		var tsVal int64
		if rapid.Bool().Draw(t, "useMillis") {
			tsVal = inWindowTS.UnixMilli()
		} else {
			tsVal = inWindowTS.Unix()
		}
		validBody := []byte(fmt.Sprintf(`{"webhookTimestamp":%d,"ok":true}`, tsVal))
		if err := ValidateLinearWebhookTimestamp(validBody, now, window); err != nil {
			t.Fatalf("expected nil for in-window timestamp %d, got %v", tsVal, err)
		}

		// Out-of-window Unix seconds or milliseconds -> ErrTimestampReplay.
		over := windowSec + rapid.Int64Range(1, 7200).Draw(t, "over")
		if rapid.Bool().Draw(t, "negOver") {
			over = -over
		}
		outTS := now.Add(time.Duration(over) * time.Second)
		var outVal int64
		if rapid.Bool().Draw(t, "outMillis") {
			outVal = outTS.UnixMilli()
		} else {
			outVal = outTS.Unix()
		}
		outBody := []byte(fmt.Sprintf(`{"webhookTimestamp":%d}`, outVal))
		if err := ValidateLinearWebhookTimestamp(outBody, now, window); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay for out-of-window %d, got %v", outVal, err)
		}

		// Adversarial malformed/duplicate/bad-type cases must all fail closed with ErrTimestampReplay.
		nonPos := rapid.Int64Range(-1_000_000, 0).Draw(t, "nonPos")
		badBodies := [][]byte{
			[]byte(`{"webhookTimestamp":null}`),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":"%d"}`, now.UnixMilli())),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":%d.5}`, now.Unix())),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":%d}`, nonPos)),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":%d,"webhookTimestamp":%d}`, now.UnixMilli(), now.UnixMilli())),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":%d}{"extra":1}`, now.UnixMilli())),
			[]byte(fmt.Sprintf(`{"webhookTimestamp":%d} trailing`, now.UnixMilli())),
			[]byte(`{"webhookTimestamp":`),
			[]byte(`[1,2,3]`),
			[]byte(`"just a string"`),
		}
		bad := rapid.SampledFrom(badBodies).Draw(t, "badLinearBody")
		if err := ValidateLinearWebhookTimestamp(bad, now, window); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay for adversarial body %q, got %v", string(bad), err)
		}
	})
}

func TestProperty_SignedDedupeKeyHeaderIndependence_780b7adf7_3a97db9d0(t *testing.T) {
	headerIndependentProviders := []Provider{
		ProviderGitHub,
		ProviderLinear,
		ProviderSentry,
		ProviderSlack,
		ProviderPagerDuty,
	}

	rapid.Check(t, func(t *rapid.T) {
		prov := rapid.SampledFrom(headerIndependentProviders).Draw(t, "provider")
		rawBody := rapid.OneOf(
			rapid.SliceOfN(rapid.Byte(), 0, 128),
			rapid.Custom(func(t *rapid.T) []byte {
				id := rapid.StringMatching(`[A-Za-z0-9_-]{1,20}`).Draw(t, "id")
				return []byte(fmt.Sprintf(`{"event_id":%q,"event":{"id":%q},"id":%q}`, id, id, id))
			}),
		).Draw(t, "rawBody")

		h1 := make(http.Header)
		h2 := make(http.Header)
		h1.Set("X-GitHub-Delivery", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "gh1"))
		h1.Set("Linear-Delivery", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "lin1"))
		h1.Set("Request-ID", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "req1"))
		h1.Set("X-Webhook-Id", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "wh1"))

		h2.Set("X-GitHub-Delivery", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "gh2"))
		h2.Set("Linear-Delivery", rapid.StringMatching(`[a-z0-9-]{1,24}`).Draw(t, "lin2"))
		h2.Set("X-Custom-Spoof", rapid.String().Draw(t, "custom"))

		k1 := SignedDedupeKey(prov, h1, rawBody)
		k2 := SignedDedupeKey(prov, h2, rawBody)
		kEmpty := SignedDedupeKey(prov, nil, rawBody)

		if k1 == "" || k1 != k2 || k1 != kEmpty {
			t.Fatalf("SignedDedupeKey(%s) mutated with unsigned headers: k1=%q k2=%q kEmpty=%q", prov, k1, k2, kEmpty)
		}

		// Standard Webhooks uses webhook-id ONLY when webhook-signature is non-empty.
		msgID1 := rapid.StringMatching(`msg_[a-z0-9]{4,16}`).Draw(t, "msgID1")
		msgID2 := rapid.StringMatching(`msg_[a-z0-9]{4,16}`).Draw(t, "msgID2")
		stdNoSig1 := http.Header{"Webhook-Id": {msgID1}}
		stdNoSig2 := http.Header{"Webhook-Id": {msgID2}}
		ks1 := SignedDedupeKey(ProviderStandard, stdNoSig1, rawBody)
		ks2 := SignedDedupeKey(ProviderStandard, stdNoSig2, rawBody)
		if ks1 == "" || ks1 != ks2 {
			t.Fatalf("standard dedupe without webhook-signature depended on unsigned webhook-id: %q vs %q", ks1, ks2)
		}
		stdWithSig := http.Header{
			"Webhook-Signature": {"v1,AAAA"},
			"Webhook-Id":        {msgID1},
		}
		if got := SignedDedupeKey(ProviderStandard, stdWithSig, rawBody); got != msgID1 {
			t.Fatalf("standard dedupe with webhook-signature = %q, want %q", got, msgID1)
		}
	})
}
