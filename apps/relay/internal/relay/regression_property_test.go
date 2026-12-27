package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"pgregory.net/rapid"
)

// Covers commits: 995aa77f8, d696855a7, 5c55ee18e
// Bug classes:
// - relay-server-post-shutdown-upgrade-rejection
// - relay-static-challenge-signature-and-endpoint-binding
// - relay-ratelimit-bound-and-clock-safety

func TestProperty_StaticChallengeSignatureAndEndpointBinding_d696855a7(t *testing.T) {
	t.Parallel()
	otherSeed := bytes.Repeat([]byte{0x5a}, ed25519.SeedSize)
	otherPub := ed25519.NewKeyFromSeed(otherSeed).Public().(ed25519.PublicKey)
	rapid.Check(t, func(t *rapid.T) {
		seed1 := rapid.SliceOfN(rapid.Byte(), ed25519.SeedSize, ed25519.SeedSize).Draw(t, "seed1")
		priv := ed25519.NewKeyFromSeed(seed1)
		pub := priv.Public().(ed25519.PublicKey)

		relayPub := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "relayPub")
		nonce := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "nonce")

		// Canonical endpoint generation and verification.
		isV6 := rapid.Bool().Draw(t, "isV6")
		var hostBase string
		if isV6 {
			hostBase = "[2001:db8::1]"
		} else {
			hostBase = rapid.StringMatching(`[A-Za-z][A-Za-z0-9-]{0,12}\.[A-Za-z]{2,6}`).Draw(t, "domain")
		}
		portChoice := rapid.SampledFrom([]string{"", "80", "443", "8443", "9090"}).Draw(t, "port")
		rawHost := hostBase
		if portChoice != "" {
			rawHost = hostBase + ":" + portChoice
		}
		rawPath := rapid.SampledFrom([]string{"", "/v1/host", "/custom/v1/host"}).Draw(t, "path")
		req := &http.Request{
			Host: " " + rawHost + " ",
			URL:  &url.URL{Path: rawPath},
		}
		ep := challengeHostEndpoint(req)

		wantHost := strings.ToLower(hostBase)
		if portChoice != "" && portChoice != "80" && portChoice != "443" {
			wantHost += ":" + portChoice
		}
		wantPath := rawPath
		if wantPath == "" {
			wantPath = "/v1/host"
		}
		if ep != wantHost+wantPath {
			t.Fatalf("challengeHostEndpoint(%q, %q) = %q, want %q", rawHost, rawPath, ep, wantHost+wantPath)
		}

		sig := signChallenge(priv, relayPub, nonce, ep)
		if !VerifyChallengeSignature(pub, relayPub, nonce, ep, sig) {
			t.Fatalf("valid challenge signature rejected")
		}

		// Flipping any byte in relayPub, nonce, ep, or sig must fail verification.
		mutPub := append([]byte(nil), relayPub...)
		mutPub[rapid.IntRange(0, len(mutPub)-1).Draw(t, "mutPubIdx")] ^= 0x01
		if VerifyChallengeSignature(pub, mutPub, nonce, ep, sig) {
			t.Fatalf("mutated relayPublic accepted")
		}

		mutNonce := append([]byte(nil), nonce...)
		mutNonce[rapid.IntRange(0, len(mutNonce)-1).Draw(t, "mutNonceIdx")] ^= 0x01
		if VerifyChallengeSignature(pub, relayPub, mutNonce, ep, sig) {
			t.Fatalf("mutated nonce accepted")
		}

		if VerifyChallengeSignature(pub, relayPub, nonce, ep+"x", sig) {
			t.Fatalf("mutated hostEndpoint accepted")
		}

		mutSig := append([]byte(nil), sig...)
		mutSig[rapid.IntRange(0, len(mutSig)-1).Draw(t, "mutSigIdx")] ^= 0x01
		if VerifyChallengeSignature(pub, relayPub, nonce, ep, mutSig) {
			t.Fatalf("mutated signature accepted")
		}

		if !bytes.Equal(pub, otherPub) && VerifyChallengeSignature(otherPub, relayPub, nonce, ep, sig) {
			t.Fatalf("wrong public key accepted signature")
		}

		// Wrong-length pub/sig must return false without panicking.
		if VerifyChallengeSignature(pub[:16], relayPub, nonce, ep, sig) {
			t.Fatalf("short public key accepted")
		}
		if VerifyChallengeSignature(pub, relayPub, nonce, ep, sig[:32]) {
			t.Fatalf("short signature accepted")
		}

		// Injectivity of challengeSignatureInput across concatenation boundary shifts.
		splitA := rapid.SliceOfN(rapid.Byte(), 0, 16).Draw(t, "splitA")
		splitB := rapid.SliceOfN(rapid.Byte(), 1, 16).Draw(t, "splitB")
		splitC := rapid.SliceOfN(rapid.Byte(), 0, 16).Draw(t, "splitC")
		in1 := challengeSignatureInput(append(append([]byte(nil), splitA...), splitB...), splitC, ep)
		in2 := challengeSignatureInput(splitA, append(append([]byte(nil), splitB...), splitC...), ep)
		if bytes.Equal(in1, in2) {
			t.Fatalf("challengeSignatureInput collided across length boundary shift")
		}
	})
}

func TestProperty_LimiterBoundAndClockSafety_5c55ee18e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		perMinute := rapid.IntRange(1, 10).Draw(t, "perMinute")
		maxBuckets := rapid.IntRange(1, 12).Draw(t, "maxBuckets")
		lim := newBoundedLimiter(perMinute, maxBuckets)

		now := time.Unix(1_750_000_000, 0).UTC()
		steps := rapid.IntRange(1, 80).Draw(t, "steps")
		keys := make([]string, maxBuckets*3)
		for i := range keys {
			keys[i] = fmt.Sprintf("ip-%d", i)
		}

		for i := 0; i < steps; i++ {
			key := rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("k_%d", i))
			deltaSec := rapid.Int64Range(-120, 120).Draw(t, fmt.Sprintf("dt_%d", i))
			now = now.Add(time.Duration(deltaSec) * time.Second)

			// Snapshot bucket before backward step to verify no token drain or backward updated timestamp.
			var hadBefore bool
			var tokensBefore float64
			var updatedBefore time.Time
			if b, ok := lim.buckets[key]; ok {
				hadBefore = true
				tokensBefore = b.tokens
				updatedBefore = b.updated
			}

			allowed := lim.allow(key, now)

			if len(lim.buckets) > maxBuckets {
				t.Fatalf("step %d: len(buckets)=%d exceeded maxBuckets=%d", i, len(lim.buckets), maxBuckets)
			}
			for bk, b := range lim.buckets {
				if b.tokens < 0 || b.tokens > lim.perMinute {
					t.Fatalf("step %d: bucket %s tokens=%v out of [0, %v]", i, bk, b.tokens, lim.perMinute)
				}
			}
			if hadBefore && now.Before(updatedBefore) {
				if b, ok := lim.buckets[key]; ok {
					if b.updated.Before(updatedBefore) {
						t.Fatalf("step %d: backward clock step moved b.updated backwards: %v < %v", i, b.updated, updatedBefore)
					}
					if allowed {
						if b.tokens < tokensBefore-1-1e-9 {
							t.Fatalf("step %d: backward clock step drained extra tokens: before=%v after=%v", i, tokensBefore, b.tokens)
						}
					} else if b.tokens < tokensBefore-1e-9 {
						t.Fatalf("step %d: denied backward clock step drained tokens: before=%v after=%v", i, tokensBefore, b.tokens)
					}
				}
			}
		}

		// Fixed-timestamp burst invariant: a single key gets at most perMinute permits.
		fixedLim := newBoundedLimiter(perMinute, maxBuckets)
		fixedNow := time.Unix(1_760_000_000, 0).UTC()
		granted := 0
		for i := 0; i < perMinute+5; i++ {
			if fixedLim.allow("single-client", fixedNow) {
				granted++
			}
		}
		if granted != perMinute {
			t.Fatalf("fixed-timestamp burst granted=%d, want %d", granted, perMinute)
		}

		// Expired buckets (>=1m old) are swept before live buckets when full.
		evictLim := newBoundedLimiter(2, 2)
		t0 := time.Unix(1_770_000_000, 0).UTC()
		evictLim.allow("stale", t0)
		evictLim.allow("fresh", t0.Add(30*time.Second))
		evictLim.allow("newest", t0.Add(65*time.Second))
		if _, hasStale := evictLim.buckets["stale"]; hasStale {
			t.Fatalf("expired bucket 'stale' should have been swept before evicting live buckets")
		}
		if _, hasFresh := evictLim.buckets["fresh"]; !hasFresh {
			t.Fatalf("live bucket 'fresh' should survive when expired bucket can be swept")
		}
	})
}

func TestProperty_ServerPostShutdownUpgradeRejection_995aa77f8(t *testing.T) {
	t.Parallel()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		nWorkers := rapid.IntRange(2, 8).Draw(t, "nWorkers")
		shutdownAfterIdx := rapid.IntRange(0, nWorkers).Draw(t, "shutdownAfterIdx")

		srv := New(Options{Logger: logger})
		srv.hostDials = newLimiter(1000)
		srv.closeGrace = 10 * time.Millisecond
		srv.helloTimeout = 100 * time.Millisecond

		ts := httptest.NewServer(srv.Handler())
		defer ts.Close()
		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/host"

		var wg sync.WaitGroup
		shutdownStarted := make(chan struct{})
		var triggerOnce sync.Once
		triggerShutdown := func() {
			triggerOnce.Do(func() {
				close(shutdownStarted)
			})
		}

		shutdownDone := make(chan error, 1)
		go func() {
			<-shutdownStarted
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			shutdownDone <- srv.Shutdown(ctx)
		}()

		for i := 0; i < nWorkers; i++ {
			if i == shutdownAfterIdx {
				triggerShutdown()
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
				if err == nil {
					_ = conn.Close()
					return
				}
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
			}()
		}
		triggerShutdown()

		if err := <-shutdownDone; err != nil {
			t.Fatalf("Server.Shutdown failed: %v", err)
		}
		wg.Wait()

		// After Shutdown completes, every subsequent accept()/upgrade MUST return HTTP 503 without upgrading.
		for j := 0; j < 3; j++ {
			conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
			if err == nil {
				_ = conn.Close()
				t.Fatalf("post-shutdown WebSocket upgrade unexpectedly succeeded")
			}
			if resp == nil {
				t.Fatalf("expected HTTP 503 response after shutdown, got nil response (err=%v)", err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("post-shutdown upgrade status = %d, want 503", resp.StatusCode)
			}
		}
	})
}
