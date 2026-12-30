package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestV2R11_1ClientAuthEpochDropsStaleSetCookieRenewal(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	release := make(chan struct{})
	freeRelease := sync.OnceFunc(func() { close(release) })
	t.Cleanup(freeRelease)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/stale":
			close(entered)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			http.SetCookie(w, &http.Cookie{Name: SessionCookieName, Value: "stale_cookie", Path: "/"})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"ok": "stale"})
		case "/v0/fresh":
			http.SetCookie(w, &http.Cookie{Name: SessionCookieName, Value: "fresh_cookie", Path: "/"})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"ok": "fresh"})
		}
	}))
	t.Cleanup(srv.Close)

	var (
		cbMu     sync.Mutex
		cbTokens []string
		cbEpochs []uint64
	)
	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeDirect,
		Token:          "orig_cookie",
		AllowPlainHTTP: true,
		OnTokenChangedWithEpoch: func(tok string, epoch uint64) {
			cbMu.Lock()
			cbTokens = append(cbTokens, tok)
			cbEpochs = append(cbEpochs, epoch)
			cbMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	var staleDone atomic.Bool
	staleErrCh := make(chan error, 1)
	go func() {
		var out map[string]string
		staleErrCh <- client.DoJSON(ctx, http.MethodGet, "/v0/stale", nil, &out)
		staleDone.Store(true)
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stale request")
	}

	// Bump authEpoch across expiry/re-verify, then issue a fresh renewal.
	newEpoch := client.BumpAuthEpoch()
	var freshOut map[string]string
	if err := client.DoJSON(ctx, http.MethodGet, "/v0/fresh", nil, &freshOut); err != nil {
		t.Fatalf("fresh request: %v", err)
	}
	if got := client.Token(); got != "fresh_cookie" {
		t.Fatalf("expected fresh_cookie after fresh renewal, got %q", got)
	}

	// Release stale pre-epoch response; its Set-Cookie MUST be dropped.
	freeRelease()
	if err := <-staleErrCh; err != nil {
		t.Fatalf("stale request: %v", err)
	}
	if !staleDone.Load() {
		t.Fatal("expected stale request completion")
	}
	if got := client.Token(); got != "fresh_cookie" {
		t.Fatalf("R11 #1 api regression: stale Set-Cookie overwrote token to %q, want fresh_cookie", got)
	}
	cbMu.Lock()
	defer cbMu.Unlock()
	if len(cbTokens) != 1 || cbTokens[0] != "fresh_cookie" || cbEpochs[0] != newEpoch {
		t.Fatalf("R11 #1 api regression: unexpected callback history tokens=%v epochs=%v want=[fresh_cookie] [%d]",
			cbTokens, cbEpochs, newEpoch)
	}
}
