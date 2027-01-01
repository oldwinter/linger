package api

import (
	"context"
	"encoding/json"
	"fmt"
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
		reqErr := client.DoJSON(ctx, http.MethodGet, "/v0/stale", nil, &out)
		staleDone.Store(true)
		staleErrCh <- reqErr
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

func TestV2R12_6SnapshotTokenAndAuthEpochIsAtomic(t *testing.T) {
	t.Parallel()

	client, err := NewClient(ClientConfig{
		BaseURL:        "http://127.0.0.1:18080",
		Mode:           AuthModeDirect,
		Token:          "tok_1",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })

	if tok, ep := client.snapshotTokenAndAuthEpoch(); tok != "tok_1" || ep != 1 {
		t.Fatalf("initial snapshot = (%q, %d), want (tok_1, 1)", tok, ep)
	}

	const writerSteps = 2000
	stop := make(chan struct{})
	var (
		wg      sync.WaitGroup
		errOnce sync.Once
		readErr error
	)
	recordErr := func(err error) {
		errOnce.Do(func() { readErr = err })
	}

	// Concurrent readers verifying both snapshotTokenAndAuthEpoch and
	// buildRequestWithAuthEpoch never observe a split (token, authEpoch) pair.
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx := context.Background()
			for {
				select {
				case <-stop:
					return
				default:
				}
				tok, ep := client.snapshotTokenAndAuthEpoch()
				wantTok := fmt.Sprintf("tok_%d", ep)
				if tok != wantTok {
					recordErr(fmt.Errorf("snapshotTokenAndAuthEpoch split read: tok=%q epoch=%d want=%q", tok, ep, wantTok))
					return
				}
				req, reqEp, err := client.buildRequestWithAuthEpoch(ctx, http.MethodGet, "http://127.0.0.1:18080/v0/me", nil, nil)
				if err != nil {
					recordErr(fmt.Errorf("buildRequestWithAuthEpoch: %w", err))
					return
				}
				wantCookie := fmt.Sprintf("%s=tok_%d", SessionCookieName, reqEp)
				if got := req.Header.Get("Cookie"); got != wantCookie {
					recordErr(fmt.Errorf("buildRequestWithAuthEpoch split read: Cookie=%q reqAuthEpoch=%d want=%q", got, reqEp, wantCookie))
					return
				}
			}
		}()
	}

	for i := uint64(2); i <= writerSteps; i++ {
		gotEpoch := client.BumpAuthEpochAndSetTokenSilent(0, fmt.Sprintf("tok_%d", i), true)
		if gotEpoch != i {
			close(stop)
			wg.Wait()
			t.Fatalf("BumpAuthEpochAndSetTokenSilent returned %d, want %d", gotEpoch, i)
		}
	}
	close(stop)
	wg.Wait()

	if readErr != nil {
		t.Fatalf("R12 #6 P2 regression: %v", readErr)
	}
	if tok, ep := client.snapshotTokenAndAuthEpoch(); tok != fmt.Sprintf("tok_%d", writerSteps) || ep != writerSteps {
		t.Fatalf("final snapshot = (%q, %d), want (tok_%d, %d)", tok, ep, writerSteps, writerSteps)
	}
}
