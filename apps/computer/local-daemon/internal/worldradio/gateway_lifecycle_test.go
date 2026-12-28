package worldradio

import (
	"bufio"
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

func assertWorldRadioHealthOK(t *testing.T, gw *Gateway) {
	t.Helper()
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/world-radio/health", nil)
	if err != nil {
		t.Fatalf("new health request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET health failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET health status = %d, want 200", resp.StatusCode)
	}
	var body struct {
		OK bool `json:"ok"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || !body.OK {
		t.Fatalf("unexpected health payload: ok=%v err=%v", body.OK, err)
	}
}

func assertWorldRadioURLUnreachable(t *testing.T, baseURL, token string) {
	t.Helper()
	client := &http.Client{Timeout: time.Second}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, baseURL+"/v0/world-radio/health", nil)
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

	gw, err := NewGateway(GatewayOptions{
		StateDirectory: stateDir,
		AirGap:         NewAirGapController(AirGapOptions{Getenv: func(string) string { return "" }}),
	})
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	})

	// Stop before initial Start must be a reversible no-op.
	if err := gw.Stop(t.Context()); err != nil {
		t.Fatalf("pre-start Stop: %v", err)
	}
	if gw.Closed() {
		t.Fatal("pre-start Stop marked gateway permanently closed")
	}

	// Multiple Start -> HTTP 200 -> Stop -> unreachable cycles must succeed.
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
		assertWorldRadioHealthOK(t, gw)

		stopCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		err = gw.Stop(stopCtx)
		cancel()
		if err != nil {
			t.Fatalf("cycle %d Stop: %v", cycle, err)
		}
		if gw.Closed() {
			t.Fatalf("cycle %d Stop marked gateway closed", cycle)
		}
		if gw.BaseURL() != "" {
			t.Fatalf("cycle %d BaseURL = %q after Stop, want empty", cycle, gw.BaseURL())
		}
		if _, err := os.Lstat(descPath); !os.IsNotExist(err) {
			t.Fatalf("cycle %d expected gateway.json removed on Stop, err=%v", cycle, err)
		}
		assertWorldRadioURLUnreachable(t, url, gw.BearerToken())
	}

	// Permanent Close prevents future Start; Stop after Close never revives it.
	if err := gw.Start(); err != nil {
		t.Fatalf("Start before Close: %v", err)
	}
	lastURL := gw.BaseURL()
	closeCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	err = gw.Close(closeCtx)
	cancel()
	if err != nil {
		t.Fatalf("Close: %v", err)
	}
	if !gw.Closed() {
		t.Fatal("expected Closed() == true after Close")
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
	assertWorldRadioURLUnreachable(t, lastURL, gw.BearerToken())
}

func TestGatewayStopUnblocksSSEAndRestartAcceptsFreshSSE(t *testing.T) {
	t.Parallel()
	gw, err := NewGateway(GatewayOptions{
		StateDirectory: t.TempDir(),
		AirGap:         NewAirGapController(AirGapOptions{Getenv: func(string) string { return "" }}),
	})
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	})

	connectSSE := func(sessionID string) (*http.Response, func()) {
		t.Helper()
		client := &http.Client{}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/world-radio/icy-events?session_id="+sessionID+"&token="+gw.BearerToken(), nil)
		if err != nil {
			t.Fatalf("new SSE request: %v", err)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("SSE connect failed: %v", err)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			t.Fatalf("SSE status = %d, want 200", resp.StatusCode)
		}
		reader := bufio.NewReader(resp.Body)
		line, err := reader.ReadString('\n')
		if err != nil || !strings.Contains(line, ": connected") {
			_ = resp.Body.Close()
			t.Fatalf("SSE initial line = (%q, %v)", line, err)
		}
		return resp, func() {
			_ = resp.Body.Close()
			client.CloseIdleConnections()
		}
	}

	if err := gw.Start(); err != nil {
		t.Fatalf("Start 1: %v", err)
	}
	resp1, cleanup1 := connectSSE("sess-1")
	defer cleanup1()

	stopCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	err = gw.Stop(stopCtx)
	cancel()
	if err != nil {
		t.Fatalf("Stop with active SSE: %v", err)
	}
	_ = resp1.Body.Close()

	// Restarting must install a fresh runContext so SSE stays open and receives events.
	if err := gw.Start(); err != nil {
		t.Fatalf("Start 2: %v", err)
	}
	resp2, cleanup2 := connectSSE("sess-2")
	defer cleanup2()

	gw.hub.PublishICYTitle("sess-2", ICYMetadata{StreamTitle: "Restarted Track"})
	reader := bufio.NewReader(resp2.Body)
	deadline := time.Now().Add(2 * time.Second)
	found := false
	for time.Now().Before(deadline) {
		line, readErr := reader.ReadString('\n')
		if strings.Contains(line, "Restarted Track") {
			found = true
			break
		}
		if readErr != nil {
			break
		}
	}
	if !found {
		t.Fatal("expected SSE event after gateway Stop -> Start restart")
	}
}

func TestGatewayLifecycleConcurrentRace(t *testing.T) {
	t.Parallel()
	gw, err := NewGateway(GatewayOptions{
		StateDirectory: t.TempDir(),
		AirGap:         NewAirGapController(AirGapOptions{Getenv: func(string) string { return "" }}),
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
		assertWorldRadioHealthOK(t, gw)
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
