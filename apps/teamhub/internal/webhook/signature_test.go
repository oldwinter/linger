package webhook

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

	"github.com/simplexai-labs/linger/secguard-go/webhookverify"
)

func signHex(secret string, data []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

func signBase64(key, data []byte) string {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func TestVerifySignatureAllSixAdapters(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	body := []byte(`{"action":"opened","pull_request":{"number":42}}`)
	tampered := []byte(`{"action":"closed","pull_request":{"number":42}}`)
	secret := "whsec_" + base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	plainSecret := "super-secret-signing-key-for-webhooks"

	t.Run("standard webhooks spec", func(t *testing.T) {
		ts := strconv.FormatInt(now.Unix(), 10)
		msgID := "msg_12345"
		sigInput := []byte(msgID + "." + ts + "." + string(body))
		sig := "v1," + signBase64(webhookverify.StandardSigningKey(secret), sigInput)

		hdr := http.Header{}
		hdr.Set("webhook-id", msgID)
		hdr.Set("webhook-timestamp", ts)
		hdr.Set("webhook-signature", "v1,invalid== "+sig)

		if err := VerifySignature(AdapterStandard, secret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid standard signature, got %v", err)
		}
		if err := VerifySignature(AdapterStandard, secret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}
		if err := VerifySignature(AdapterStandard, "wrong-secret", hdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on wrong secret, got %v", err)
		}

		// Expired timestamp (6 minutes old > 5m replay window)
		expiredTS := strconv.FormatInt(now.Add(-6*time.Minute).Unix(), 10)
		expiredHdr := http.Header{}
		expiredHdr.Set("webhook-id", msgID)
		expiredHdr.Set("webhook-timestamp", expiredTS)
		expiredHdr.Set("webhook-signature", "v1,"+signBase64(webhookverify.StandardSigningKey(secret), []byte(msgID+"."+expiredTS+"."+string(body))))
		if err := VerifySignature(AdapterStandard, secret, expiredHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay on expired timestamp, got %v", err)
		}

		// Future-skewed timestamp (+10 minutes)
		futureTS := strconv.FormatInt(now.Add(10*time.Minute).Unix(), 10)
		futureHdr := http.Header{}
		futureHdr.Set("webhook-id", msgID)
		futureHdr.Set("webhook-timestamp", futureTS)
		futureHdr.Set("webhook-signature", "v1,"+signBase64(webhookverify.StandardSigningKey(secret), []byte(msgID+"."+futureTS+"."+string(body))))
		if err := VerifySignature(AdapterStandard, secret, futureHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay on future timestamp, got %v", err)
		}
	})

	t.Run("standard fallback X-Webhook-Signature", func(t *testing.T) {
		ts := strconv.FormatInt(now.Unix(), 10)
		hdr := http.Header{}
		hdr.Set("X-Webhook-Timestamp", ts)
		hdr.Set("X-Webhook-Signature", "sha256="+signHex(plainSecret, []byte(ts+"."+string(body))))

		if err := VerifySignature(AdapterStandard, plainSecret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid X-Webhook-Signature, got %v", err)
		}
		if err := VerifySignature(AdapterStandard, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}
		hdr.Set("X-Webhook-Timestamp", strconv.FormatInt(now.Add(-10*time.Minute).Unix(), 10))
		if err := VerifySignature(AdapterStandard, plainSecret, hdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay on stale timestamp, got %v", err)
		}
	})

	t.Run("github", func(t *testing.T) {
		hdr := http.Header{}
		hdr.Set("X-Hub-Signature-256", "sha256="+signHex(plainSecret, body))

		if err := VerifySignature(AdapterGitHub, plainSecret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid GitHub signature, got %v", err)
		}
		if err := VerifySignature(AdapterGitHub, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}
		if err := VerifySignature(AdapterGitHub, plainSecret, http.Header{}, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on missing header, got %v", err)
		}
	})

	t.Run("sentry", func(t *testing.T) {
		hdr := http.Header{}
		hdr.Set("Sentry-Hook-Signature", signHex(plainSecret, body))

		if err := VerifySignature(AdapterSentry, plainSecret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid Sentry signature, got %v", err)
		}
		if err := VerifySignature(AdapterSentry, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}
	})

	t.Run("linear with replay check", func(t *testing.T) {
		freshBody := []byte(fmt.Sprintf(`{"action":"create","type":"Issue","webhookTimestamp":%d}`, now.UnixMilli()))
		hdr := http.Header{}
		hdr.Set("Linear-Signature", signHex(plainSecret, freshBody))

		if err := VerifySignature(AdapterLinear, plainSecret, hdr, freshBody, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid Linear signature, got %v", err)
		}
		if err := VerifySignature(AdapterLinear, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}

		staleBody := []byte(fmt.Sprintf(`{"action":"create","type":"Issue","webhookTimestamp":%d}`, now.Add(-15*time.Minute).UnixMilli()))
		staleHdr := http.Header{}
		staleHdr.Set("Linear-Signature", signHex(plainSecret, staleBody))
		if err := VerifySignature(AdapterLinear, plainSecret, staleHdr, staleBody, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay on stale Linear webhookTimestamp, got %v", err)
		}
	})

	t.Run("pagerduty v3 multi-signature", func(t *testing.T) {
		goodSig := signHex(plainSecret, body)
		badSig := signHex("other-key", body)
		hdr := http.Header{}
		hdr.Set("X-PagerDuty-Signature", "v1="+badSig+",v1="+goodSig)

		if err := VerifySignature(AdapterPagerDuty, plainSecret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid PagerDuty signature, got %v", err)
		}
		if err := VerifySignature(AdapterPagerDuty, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}
	})

	t.Run("stripe with replay check", func(t *testing.T) {
		ts := strconv.FormatInt(now.Unix(), 10)
		sig := signHex(plainSecret, []byte(ts+"."+string(body)))
		hdr := http.Header{}
		hdr.Set("Stripe-Signature", "t="+ts+",v1=0000000000000000000000000000000000000000000000000000000000000000,v1="+sig)

		if err := VerifySignature(AdapterStripe, plainSecret, hdr, body, now, DefaultReplayWindow); err != nil {
			t.Fatalf("expected valid Stripe signature, got %v", err)
		}
		if err := VerifySignature(AdapterStripe, plainSecret, hdr, tampered, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("expected ErrSignatureInvalid on tampered body, got %v", err)
		}

		staleTS := strconv.FormatInt(now.Add(-6*time.Minute).Unix(), 10)
		staleSig := signHex(plainSecret, []byte(staleTS+"."+string(body)))
		staleHdr := http.Header{}
		staleHdr.Set("Stripe-Signature", "t="+staleTS+",v1="+staleSig)
		if err := VerifySignature(AdapterStripe, plainSecret, staleHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
			t.Fatalf("expected ErrTimestampReplay on stale Stripe timestamp, got %v", err)
		}
	})
}

func TestVerifySignatureAdversarialHardening(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	plainSecret := "adversarial-webhook-signing-key"

	t.Run("linear malformed webhookTimestamp fails closed", func(t *testing.T) {
		for _, badBody := range [][]byte{
			[]byte(`{"action":"create","webhookTimestamp":"not-a-number"}`),
			[]byte(`{"action":"create","webhookTimestamp":12345.67}`),
			[]byte(`{"action":"create","webhookTimestamp":0}`),
			[]byte(`{"action":"create","webhookTimestamp":-5}`),
		} {
			hdr := http.Header{}
			hdr.Set("Linear-Signature", signHex(plainSecret, badBody))
			if err := VerifySignature(AdapterLinear, plainSecret, hdr, badBody, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
				t.Errorf("Linear body=%s err=%v, want ErrTimestampReplay", string(badBody), err)
			}
		}
	})

	t.Run("stripe duplicate timestamp rejected", func(t *testing.T) {
		body := []byte(`{"id":"evt_1"}`)
		ts := strconv.FormatInt(now.Unix(), 10)
		staleTS := strconv.FormatInt(now.Add(-10*time.Minute).Unix(), 10)
		sig := signHex(plainSecret, []byte(ts+"."+string(body)))
		hdr := http.Header{}
		hdr.Set("Stripe-Signature", "t="+staleTS+",t="+ts+",v1="+sig)
		if err := VerifySignature(AdapterStripe, plainSecret, hdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate Stripe t= err=%v, want ErrSignatureInvalid", err)
		}
	})

	t.Run("excessive signature parts rejected across adapters", func(t *testing.T) {
		body := []byte(`{"ok":true}`)
		ts := strconv.FormatInt(now.Unix(), 10)
		manySigs := ""
		for range webhookverify.MaxSignatureHeaderParts + 1 {
			if manySigs != "" {
				manySigs += " "
			}
			manySigs += "v1,AAAA"
		}
		stdHdr := http.Header{}
		stdHdr.Set("webhook-id", "msg_flood")
		stdHdr.Set("webhook-timestamp", ts)
		stdHdr.Set("webhook-signature", manySigs)
		if err := VerifySignature(AdapterStandard, plainSecret, stdHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("excessive standard signatures err=%v, want ErrSignatureInvalid", err)
		}

		pdMany := ""
		for range webhookverify.MaxSignatureHeaderParts + 1 {
			if pdMany != "" {
				pdMany += ","
			}
			pdMany += "v1=0000000000000000000000000000000000000000000000000000000000000000"
		}
		pdHdr := http.Header{}
		pdHdr.Set("X-PagerDuty-Signature", pdMany)
		if err := VerifySignature(AdapterPagerDuty, plainSecret, pdHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("excessive PagerDuty signatures err=%v, want ErrSignatureInvalid", err)
		}

		stripeHdr := http.Header{}
		stripeHdr.Set("Stripe-Signature", "t="+ts+","+pdMany)
		if err := VerifySignature(AdapterStripe, plainSecret, stripeHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("excessive Stripe parts err=%v, want ErrSignatureInvalid", err)
		}
	})

	t.Run("linear null and duplicate webhookTimestamp keys fail closed", func(t *testing.T) {
		fresh := strconv.FormatInt(now.UnixMilli(), 10)
		stale := strconv.FormatInt(now.Add(-20*time.Minute).UnixMilli(), 10)
		for _, badBody := range [][]byte{
			[]byte(`{"action":"create","webhookTimestamp":null}`),
			[]byte(`{"action":"create","webhookTimestamp":` + stale + `,"webhookTimestamp":` + fresh + `}`),
			[]byte(`{"action":"create","webhookTimestamp":` + fresh + `,"webhookTimestamp":` + stale + `}`),
		} {
			hdr := http.Header{}
			hdr.Set("Linear-Signature", signHex(plainSecret, badBody))
			if err := VerifySignature(AdapterLinear, plainSecret, hdr, badBody, now, DefaultReplayWindow); !errors.Is(err, ErrTimestampReplay) {
				t.Errorf("Linear body=%s err=%v, want ErrTimestampReplay", string(badBody), err)
			}
		}
	})

	t.Run("duplicate single-value security headers fail closed", func(t *testing.T) {
		body := []byte(`{"ok":true}`)
		ts := strconv.FormatInt(now.Unix(), 10)

		ghHdr := http.Header{}
		ghHdr.Add("X-Hub-Signature-256", "sha256="+signHex(plainSecret, body))
		ghHdr.Add("X-Hub-Signature-256", "sha256="+signHex("other", body))
		if err := VerifySignature(AdapterGitHub, plainSecret, ghHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate GitHub signature header err=%v, want ErrSignatureInvalid", err)
		}

		stdHdr := http.Header{}
		stdHdr.Add("X-Webhook-Timestamp", ts)
		stdHdr.Add("X-Webhook-Timestamp", strconv.FormatInt(now.Add(-10*time.Minute).Unix(), 10))
		stdHdr.Set("X-Webhook-Signature", "sha256="+signHex(plainSecret, []byte(ts+"."+string(body))))
		if err := VerifySignature(AdapterStandard, plainSecret, stdHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate Standard timestamp header err=%v, want ErrSignatureInvalid", err)
		}

		stripeHdr := http.Header{}
		stripeHdr.Add("Stripe-Signature", "t="+ts+",v1="+signHex(plainSecret, []byte(ts+"."+string(body))))
		stripeHdr.Add("Stripe-Signature", "t=1,v1=0000000000000000000000000000000000000000000000000000000000000000")
		if err := VerifySignature(AdapterStripe, plainSecret, stripeHdr, body, now, DefaultReplayWindow); !errors.Is(err, ErrSignatureInvalid) {
			t.Fatalf("duplicate Stripe-Signature header err=%v, want ErrSignatureInvalid", err)
		}
	})
}
