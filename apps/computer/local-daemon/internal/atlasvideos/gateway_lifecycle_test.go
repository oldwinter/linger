package atlasvideos

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type spyFaviconHandler struct {
	airGapped atomic.Bool
	closes    atomic.Int32
	requests  atomic.Int32
}

func (s *spyFaviconHandler) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	s.requests.Add(1)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok"))
}

func (s *spyFaviconHandler) SetAirGapped(enabled bool) {
	s.airGapped.Store(enabled)
}

func (s *spyFaviconHandler) Close() {
	s.closes.Add(1)
}

func assertAtlasVideosStatusOK(t *testing.T, gw *Gateway) {
	t.Helper()
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/atlas-videos/status", nil)
	if err != nil {
		t.Fatalf("new status request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET status failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", resp.StatusCode)
	}
	var body StatusResponse
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || !body.OK {
		t.Fatalf("unexpected status payload: ok=%v err=%v", body.OK, err)
	}
}

func assertAtlasVideosFaviconOK(t *testing.T, gw *Gateway) {
	t.Helper()
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/citation-favicons", nil)
	if err != nil {
		t.Fatalf("new favicon request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET favicon failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET favicon status = %d, want 200", resp.StatusCode)
	}
}

func assertAtlasVideosURLUnreachable(t *testing.T, baseURL, token string) {
	t.Helper()
	client := &http.Client{Timeout: time.Second}
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, baseURL+"/v0/atlas-videos/status", nil)
	if err != nil {
		t.Fatalf("new probe request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatalf("expected stopped gateway %s to refuse requests, got status %d", baseURL, resp.StatusCode)
	}
}

func TestGatewayReversibleStopRestartAndTerminalClose(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	descPath := filepath.Join(stateDir, gatewayDirName, gatewayFileName)
	favicons := &spyFaviconHandler{}

	gw, err := NewGateway(GatewayOptions{
		StateDirectory: stateDir,
		FaviconHandler: favicons,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	})

	// Stop before initial Start must be a reversible no-op and must not close FaviconHandler.
	if err := gw.Stop(t.Context()); err != nil {
		t.Fatalf("pre-start Stop: %v", err)
	}
	if gw.Closed() || favicons.closes.Load() != 0 {
		t.Fatalf("pre-start Stop unexpectedly closed gateway (%v) or favicons (%d)", gw.Closed(), favicons.closes.Load())
	}

	for cycle := range 3 {
		if err := gw.Start(); err != nil {
			t.Fatalf("cycle %d Start: %v", cycle, err)
		}
		if err := gw.Start(); err != nil {
			t.Fatalf("cycle %d idempotent Start: %v", cycle, err)
		}
		url := gw.BaseURL()
		if url == "" {
			t.Fatalf("cycle %d BaseURL is empty after Start", cycle)
		}
		if _, err := os.Stat(descPath); err != nil {
			t.Fatalf("cycle %d gateway.json missing: %v", cycle, err)
		}
		assertAtlasVideosStatusOK(t, gw)
		assertAtlasVideosFaviconOK(t, gw)

		stopCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		err = gw.Stop(stopCtx)
		cancel()
		if err != nil {
			t.Fatalf("cycle %d Stop: %v", cycle, err)
		}
		if gw.Closed() {
			t.Fatalf("cycle %d Stop marked gateway closed", cycle)
		}
		if favicons.closes.Load() != 0 {
			t.Fatalf("cycle %d Stop closed injected FaviconHandler", cycle)
		}
		if gw.BaseURL() != "" {
			t.Fatalf("cycle %d BaseURL = %q after Stop, want empty", cycle, gw.BaseURL())
		}
		if _, err := os.Lstat(descPath); !os.IsNotExist(err) {
			t.Fatalf("cycle %d expected gateway.json removed on Stop, err=%v", cycle, err)
		}
		assertAtlasVideosURLUnreachable(t, url, gw.BearerToken())
	}

	// Permanent Close closes FaviconHandler exactly once even on repeated Close calls.
	if err := gw.Start(); err != nil {
		t.Fatalf("Start before Close: %v", err)
	}
	lastURL := gw.BaseURL()
	closeCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	err = gw.Close(closeCtx)
	cancel()
	if err != nil {
		t.Fatalf("Close 1: %v", err)
	}
	if err := gw.Close(t.Context()); err != nil {
		t.Fatalf("Close 2: %v", err)
	}
	if !gw.Closed() || favicons.closes.Load() != 1 {
		t.Fatalf("after Close: closed=%v faviconCloses=%d, want true and 1", gw.Closed(), favicons.closes.Load())
	}
	if err := gw.Stop(t.Context()); err != nil {
		t.Fatalf("Stop after Close: %v", err)
	}
	if !gw.Closed() {
		t.Fatal("Stop cleared Closed() state")
	}
	if err := gw.Start(); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatalf("Start after Close = %v, want closed error", err)
	}
	assertAtlasVideosURLUnreachable(t, lastURL, gw.BearerToken())
}

func TestGatewayLifecycleConcurrentRace(t *testing.T) {
	t.Parallel()
	favicons := &spyFaviconHandler{}
	gw, err := NewGateway(GatewayOptions{
		StateDirectory: t.TempDir(),
		FaviconHandler: favicons,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	})

	var stop atomic.Bool
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				_ = gw.BaseURL()
				_ = gw.Closed()
				_ = gw.IsAirGapped()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		flag := false
		for !stop.Load() {
			flag = !flag
			gw.SetAirGapped(flag)
			time.Sleep(time.Millisecond)
		}
	}()

	for range 5 {
		if err := gw.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		assertAtlasVideosStatusOK(t, gw)
		stopCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		err := gw.Stop(stopCtx)
		cancel()
		if err != nil {
			t.Fatalf("Stop: %v", err)
		}
	}

	stop.Store(true)
	wg.Wait()
}
