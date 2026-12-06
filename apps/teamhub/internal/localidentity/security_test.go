package localidentity

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDecodeKeyAndValidNonceStrictCanonicalEncoding(t *testing.T) {
	validKey := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	if _, err := DecodeKey(validKey); err != nil {
		t.Fatalf("DecodeKey rejected valid key: %v", err)
	}
	// CRLF embedded in base64 or non-canonical trailing bits must be rejected.
	if _, err := DecodeKey(validKey[:20] + "\r\n" + validKey[20:]); err == nil {
		t.Fatal("DecodeKey accepted CRLF-embedded key")
	}
	// Standard base64 of 32 bytes ends in "=="; last data char (index 41) has 4 trailing bits that must be 0.
	nonCanonicalKey := validKey[:41] + "B=="
	if _, err := DecodeKey(nonCanonicalKey); err == nil {
		t.Fatalf("DecodeKey accepted non-canonical trailing bits: %q", nonCanonicalKey)
	}

	// ValidNonce must reject 43-char base64url strings with non-zero trailing 2 bits.
	canonicalNonce := strings.Repeat("A", 43)
	if !ValidNonce(canonicalNonce) {
		t.Fatal("ValidNonce rejected canonical 32-byte nonce")
	}
	for _, lastChar := range []string{"B", "C", "D"} {
		badNonce := strings.Repeat("A", 42) + lastChar
		if ValidNonce(badNonce) {
			t.Fatalf("ValidNonce accepted non-canonical trailing bits: %q", badNonce)
		}
	}
}

func TestVerifySessionProofFailsClosedOnInvalidInputs(t *testing.T) {
	key := bytes.Repeat([]byte{0x11}, 32)
	nonce := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x22}, 32))
	const ts int64 = 1700000000
	const origin = "http://localhost:3000"
	validProof := SessionProof(key, nonce, ts, origin)

	if !VerifySessionProof(key, nonce, ts, origin, validProof) {
		t.Fatal("VerifySessionProof rejected valid proof")
	}
	// Empty, short, or oversized keys must fail closed even if proof was computed with them.
	for _, badKey := range [][]byte{nil, {}, bytes.Repeat([]byte{1}, 16), bytes.Repeat([]byte{1}, 33)} {
		forged := SessionProof(badKey, nonce, ts, origin)
		if VerifySessionProof(badKey, nonce, ts, origin, forged) {
			t.Fatalf("VerifySessionProof accepted invalid key length %d", len(badKey))
		}
	}
	// Empty or newline-containing origin / malformed nonce must fail closed.
	for _, badOrigin := range []string{"", "http://localhost:3000\nfoo", "http://localhost:3000\r\n", "http://localhost\x00:3000"} {
		forged := SessionProof(key, nonce, ts, badOrigin)
		if VerifySessionProof(key, nonce, ts, badOrigin, forged) {
			t.Fatalf("VerifySessionProof accepted invalid origin %q", badOrigin)
		}
	}
	badNonce := "injected\n1700000000\nhttp://evil"
	if VerifySessionProof(key, badNonce, ts, origin, SessionProof(key, badNonce, ts, origin)) {
		t.Fatal("VerifySessionProof accepted delimiter-injected nonce")
	}
}

func TestNonceCacheFailClosedCapacityAndConcurrentReplay(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	nonce := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x55}, 32))

	var nilCache *NonceCache
	if nilCache.Consume(nonce, now, time.Minute) {
		t.Fatal("nil NonceCache accepted nonce")
	}
	cache := NewNonceCache()
	if cache.Consume("", now, time.Minute) {
		t.Fatal("NonceCache accepted empty nonce")
	}
	if cache.Consume("not-a-valid-nonce", now, time.Minute) {
		t.Fatal("NonceCache accepted malformed nonce")
	}
	if cache.Consume(nonce, now, 0) || cache.Consume(nonce, now, -time.Second) {
		t.Fatal("NonceCache accepted non-positive TTL")
	}
	if cache.Consume(nonce, time.Time{}, time.Minute) {
		t.Fatal("NonceCache accepted zero timestamp")
	}

	// Concurrent replay race: only 1 of 32 goroutines may consume the same nonce.
	var wins atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if cache.Consume(nonce, now, time.Minute) {
				wins.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("concurrent Consume wins = %d, want 1", wins.Load())
	}

	// Capacity cap rejects overflow once maxNonceCacheEntries live nonces exist.
	bounded := NewNonceCache()
	makeNonce := func(i uint32) string {
		var raw [32]byte
		binary.BigEndian.PutUint32(raw[:4], i)
		return base64.RawURLEncoding.EncodeToString(raw[:])
	}
	for i := uint32(0); i < maxNonceCacheEntries; i++ {
		if !bounded.Consume(makeNonce(i), now, time.Minute) {
			t.Fatalf("Consume failed before capacity at %d", i)
		}
	}
	if bounded.Consume(makeNonce(maxNonceCacheEntries+1), now, time.Minute) {
		t.Fatal("NonceCache exceeded maxNonceCacheEntries capacity")
	}
}
