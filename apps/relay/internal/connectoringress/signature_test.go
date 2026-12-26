package connectoringress

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func signSlack(secret string, ts int64, body []byte) http.Header {
	tsStr := strconv.FormatInt(ts, 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v0:" + tsStr + ":"))
	mac.Write(body)
	h := http.Header{}
	h.Set("X-Slack-Request-Timestamp", tsStr)
	h.Set("X-Slack-Signature", "v0="+hex.EncodeToString(mac.Sum(nil)))
	return h
}

func signGitHub(secret string, body []byte) http.Header {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	h := http.Header{}
	h.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	return h
}

func signLinear(secret string, body []byte) http.Header {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	h := http.Header{}
	h.Set("Linear-Signature", hex.EncodeToString(mac.Sum(nil)))
	return h
}

func TestVerifySignatureSlack(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_750_000_000, 0).UTC()
	secret := "slack_test_" + "signing_key_123456"
	body := []byte(`{"type":"event_callback","event_id":"Ev01","event":{"type":"app_mention"}}`)

	if err := VerifySignature(ProviderSlack, secret, signSlack(secret, now.Unix(), body), body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Slack signature, got %v", err)
	}

	// Expired timestamp rejected.
	stale := signSlack(secret, now.Add(-10*time.Minute).Unix(), body)
	if err := VerifySignature(ProviderSlack, secret, stale, body, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
		t.Fatalf("expected ErrTimestampReplay, got %v", err)
	}

	// Tampered payload rejected.
	if err := VerifySignature(ProviderSlack, secret, signSlack(secret, now.Unix(), body), []byte(`{"tampered":true}`), now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	// Wrong secret rejected.
	if err := VerifySignature(ProviderSlack, "wrong_secret_value", signSlack(secret, now.Unix(), body), body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for wrong secret, got %v", err)
	}

	// Duplicate signature or timestamp header rejected (header smuggling protection).
	dupSig := signSlack(secret, now.Unix(), body)
	dupSig.Add("X-Slack-Signature", "v0=0000000000000000000000000000000000000000000000000000000000000000")
	if err := VerifySignature(ProviderSlack, secret, dupSig, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for duplicate X-Slack-Signature, got %v", err)
	}
	dupTS := signSlack(secret, now.Unix(), body)
	dupTS.Add("X-Slack-Request-Timestamp", strconv.FormatInt(now.Unix(), 10))
	if err := VerifySignature(ProviderSlack, secret, dupTS, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for duplicate X-Slack-Request-Timestamp, got %v", err)
	}
}

func TestVerifySignatureGitHub(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_750_000_000, 0).UTC()
	secret := "github_test_" + "webhook_key_123456"
	body := []byte(`{"action":"created","issue":{"number":42}}`)

	if err := VerifySignature(ProviderGitHub, secret, signGitHub(secret, body), body, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid GitHub signature, got %v", err)
	}

	h := signGitHub(secret, body)
	h.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(make([]byte, 32)))
	if err := VerifySignature(ProviderGitHub, secret, h, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	dup := signGitHub(secret, body)
	dup.Add("X-Hub-Signature-256", "sha256="+hex.EncodeToString(make([]byte, 32)))
	if err := VerifySignature(ProviderGitHub, secret, dup, body, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for duplicate X-Hub-Signature-256, got %v", err)
	}
}

func TestVerifySignatureLinear(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_750_000_000, 0).UTC()
	secret := "linear_test_" + "webhook_key_123456"
	freshBody := []byte(fmt.Sprintf(`{"type":"Comment","action":"create","webhookTimestamp":%d}`, now.UnixMilli()))

	if err := VerifySignature(ProviderLinear, secret, signLinear(secret, freshBody), freshBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Linear signature, got %v", err)
	}

	// Unix-seconds timestamp within window and payloads without webhookTimestamp stay accepted.
	secBody := []byte(fmt.Sprintf(`{"type":"Comment","action":"create","webhookTimestamp":%d}`, now.Unix()))
	if err := VerifySignature(ProviderLinear, secret, signLinear(secret, secBody), secBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Unix-seconds Linear timestamp, got %v", err)
	}
	noTSBody := []byte(`{"type":"Comment","action":"create"}`)
	if err := VerifySignature(ProviderLinear, secret, signLinear(secret, noTSBody), noTSBody, now, DefaultReplayWindow); err != nil {
		t.Fatalf("expected valid Linear payload without webhookTimestamp, got %v", err)
	}

	staleBody := []byte(fmt.Sprintf(`{"type":"Comment","action":"create","webhookTimestamp":%d}`, now.Add(-15*time.Minute).UnixMilli()))
	if err := VerifySignature(ProviderLinear, secret, signLinear(secret, staleBody), staleBody, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
		t.Fatalf("expected ErrTimestampReplay, got %v", err)
	}

	if err := VerifySignature(ProviderLinear, secret, signLinear("other_key_value", freshBody), freshBody, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	// Duplicate Linear-Signature header must be rejected.
	dupHdr := signLinear(secret, freshBody)
	dupHdr.Add("Linear-Signature", hex.EncodeToString(make([]byte, 32)))
	if err := VerifySignature(ProviderLinear, secret, dupHdr, freshBody, now, DefaultReplayWindow); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for duplicate Linear-Signature, got %v", err)
	}

	// Fail closed on null, string, float, boolean, duplicate, non-positive, future, or malformed JSON webhookTimestamp.
	badLinearBodies := []struct {
		name string
		body string
	}{
		{"null", `{"type":"Comment","webhookTimestamp":null}`},
		{"string", fmt.Sprintf(`{"type":"Comment","webhookTimestamp":"%d"}`, now.UnixMilli())},
		{"float", fmt.Sprintf(`{"type":"Comment","webhookTimestamp":%d.5}`, now.Unix())},
		{"boolean", `{"type":"Comment","webhookTimestamp":true}`},
		{"object", `{"type":"Comment","webhookTimestamp":{}}`},
		{"zero", `{"type":"Comment","webhookTimestamp":0}`},
		{"negative", `{"type":"Comment","webhookTimestamp":-100}`},
		{"future", fmt.Sprintf(`{"type":"Comment","webhookTimestamp":%d}`, now.Add(15*time.Minute).UnixMilli())},
		{"duplicate stale then fresh", fmt.Sprintf(`{"webhookTimestamp":1,"webhookTimestamp":%d}`, now.UnixMilli())},
		{"duplicate fresh then stale", fmt.Sprintf(`{"webhookTimestamp":%d,"webhookTimestamp":1}`, now.UnixMilli())},
		{"malformed json", fmt.Sprintf(`{"webhookTimestamp":%d`, now.UnixMilli())},
		{"non-object json", `["not","an","object"]`},
		{"trailing concatenated json", fmt.Sprintf(`{"type":"Comment"}{"webhookTimestamp":%d}`, now.UnixMilli())},
	}
	for _, tc := range badLinearBodies {
		raw := []byte(tc.body)
		err := VerifySignature(ProviderLinear, secret, signLinear(secret, raw), raw, now, DefaultReplayWindow)
		if !errors.Is(err, ErrTimestampReplay) {
			t.Errorf("Linear %s: got err=%v, want ErrTimestampReplay", tc.name, err)
		}
	}
}

func TestHostTokenDerivationAndIsolation(t *testing.T) {
	t.Parallel()
	key := []byte("0123456789abcdef0123456789abcdef")
	tokA := DeriveHostToken(key, "host_alpha")
	tokB := DeriveHostToken(key, "host_beta")
	if tokA == tokB {
		t.Fatal("distinct hosts must derive distinct tokens")
	}
	if !VerifyHostToken(key, "host_alpha", tokA) {
		t.Fatal("expected valid token for host_alpha")
	}
	if VerifyHostToken(key, "host_beta", tokA) {
		t.Fatal("token for host_alpha must not authenticate host_beta")
	}
	if VerifyHostToken(key, "host_alpha", "not-hex") {
		t.Fatal("malformed token must be rejected")
	}
}
