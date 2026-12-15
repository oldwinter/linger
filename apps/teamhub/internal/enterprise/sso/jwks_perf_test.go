package sso

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func buildTestJWKSBytes(t *testing.T, kid string) []byte {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	jwk, err := MarshalPublicJWK(kid, pub)
	if err != nil {
		t.Fatalf("MarshalPublicJWK: %v", err)
	}
	raw, err := MarshalJWKS(jwk)
	if err != nil {
		t.Fatalf("MarshalJWKS: %v", err)
	}
	return raw
}

func TestJWKSCacheSingleflightStampedeEvictionAndKeepAliveDrain(t *testing.T) {
	t.Parallel()

	rawJWKS := buildTestJWKSBytes(t, "ed-stampede-1")
	var hits atomic.Int64
	var failMode atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if failMode.Load() {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(strings.Repeat("upstream-error-body-", 20)))
			return
		}
		time.Sleep(20 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(rawJWKS)
	}))
	t.Cleanup(srv.Close)

	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	cache := NewJWKSCache(srv.Client(), 5*time.Minute, nowFn)

	const concurrency = 32
	runStampede := func(uri string) {
		t.Helper()
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				ks, err := cache.Get(context.Background(), uri, false)
				if err != nil {
					t.Errorf("JWKSCache.Get: %v", err)
					return
				}
				if ks.Len() != 1 {
					t.Errorf("unexpected KeySet len=%d", ks.Len())
				}
			}()
		}
		close(start)
		wg.Wait()
	}

	// 1. Cold cache stampede: 32 concurrent callers -> 1 HTTP fetch.
	uri := srv.URL + "/jwks"
	runStampede(uri)
	if got := hits.Load(); got != 1 {
		t.Fatalf("cold stampede HTTP hits=%d, want 1", got)
	}

	// 2. TTL expiry stampede: advance past 5m TTL -> 32 concurrent callers -> 1 additional HTTP fetch.
	clockMu.Lock()
	curTime = curTime.Add(6 * time.Minute)
	clockMu.Unlock()
	runStampede(uri)
	if got := hits.Load(); got != 2 {
		t.Fatalf("TTL expiry stampede HTTP hits=%d, want 2", got)
	}

	// 3. Expired-entry eviction and max-capacity cap.
	evictCache := NewJWKSCache(srv.Client(), time.Minute, nowFn)
	// Fast server without sleep for eviction check.
	fastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(rawJWKS)
	}))
	t.Cleanup(fastSrv.Close)
	evictCache.httpClient = fastSrv.Client()

	for i := 0; i < 10; i++ {
		if _, err := evictCache.Get(context.Background(), fmt.Sprintf("%s/old-%d", fastSrv.URL, i), false); err != nil {
			t.Fatalf("seed old-%d: %v", i, err)
		}
	}
	clockMu.Lock()
	curTime = curTime.Add(2 * time.Minute)
	clockMu.Unlock()
	if _, err := evictCache.Get(context.Background(), fastSrv.URL+"/fresh", false); err != nil {
		t.Fatalf("fetch fresh: %v", err)
	}
	evictCache.mu.RLock()
	afterEvict := len(evictCache.entries)
	evictCache.mu.RUnlock()
	if afterEvict != 1 {
		t.Fatalf("expected expired entries to be evicted leaving 1 entry, got %d", afterEvict)
	}

	// Exceeding maxJWKSCacheEntries keeps map strictly bounded.
	for i := 0; i < maxJWKSCacheEntries+25; i++ {
		if _, err := evictCache.Get(context.Background(), fmt.Sprintf("%s/cap-%d", fastSrv.URL, i), false); err != nil {
			t.Fatalf("fetch cap-%d: %v", i, err)
		}
	}
	evictCache.mu.RLock()
	cappedLen := len(evictCache.entries)
	evictCache.mu.RUnlock()
	if cappedLen > maxJWKSCacheEntries {
		t.Fatalf("JWKSCache entries=%d exceeds max %d", cappedLen, maxJWKSCacheEntries)
	}

	// 4. Non-200 responses drain up to 4 KiB so keep-alive TCP connections are reused.
	failMode.Store(true)
	var reusedCount atomic.Int64
	traceCtx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Reused {
				reusedCount.Add(1)
			}
		},
	})
	drainCache := NewJWKSCache(srv.Client(), time.Minute, nowFn)
	for i := 0; i < 3; i++ {
		_, err := drainCache.Get(traceCtx, fmt.Sprintf("%s/err-%d", srv.URL, i), false)
		if !errors.Is(err, ErrJWKSFetchFailed) {
			t.Fatalf("expected ErrJWKSFetchFailed on 503, got %v", err)
		}
	}
	if reusedCount.Load() < 1 {
		t.Fatalf("expected HTTP keep-alive connection reuse across non-200 JWKS responses, got reused=%d", reusedCount.Load())
	}
}
