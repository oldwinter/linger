package computerconfig

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"strings"
	"sync/atomic"
	"testing"
)

func resetLoopbackProxyHooksForTest(t *testing.T) {
	t.Helper()
	origTimeout := loopbackProxyDialTimeout
	origTTL := loopbackProxyCacheTTL
	origNow := loopbackProxyNow
	origDial := loopbackProxyDialContext
	ClearRuntimeProxyOverride()
	t.Cleanup(func() {
		ClearRuntimeProxyOverride()
		loopbackProxyMu.Lock()
		loopbackProxyDialTimeout = origTimeout
		loopbackProxyCacheTTL = origTTL
		loopbackProxyNow = origNow
		loopbackProxyDialContext = origDial
		clear(loopbackProxyCache)
		loopbackProxyMu.Unlock()
	})
}

func TestRuntimeProxyOverrideTakesPrecedenceOverEnv(t *testing.T) {
	resetLoopbackProxyHooksForTest(t)
	t.Setenv("LINGER_RUNTIME_HTTPS_PROXY", "http://linger:envpass@127.0.0.1:11111")
	t.Setenv("LINGER_RUNTIME_HTTP_PROXY", "http://linger:envpass@127.0.0.1:11111")
	t.Setenv("LINGER_RUNTIME_NO_PROXY", "localhost,127.0.0.1")

	fromEnv := RuntimeProxyEnvironment()
	if fromEnv["HTTPS_PROXY"] != "http://linger:envpass@127.0.0.1:11111" {
		t.Fatalf("expected env HTTPS_PROXY, got %+v", fromEnv)
	}
	if fromEnv["NO_PROXY"] != "localhost,127.0.0.1" {
		t.Fatalf("expected env NO_PROXY, got %+v", fromEnv)
	}

	SetRuntimeProxyOverride(RuntimeProxyOverride{
		HTTPSProxy: "http://linger:bridgepass@127.0.0.1:22222",
		HTTPProxy:  "http://linger:bridgepass@127.0.0.1:22222",
		NoProxy:    "localhost,127.0.0.1,::1",
	})
	fromOverride := RuntimeProxyEnvironment()
	if fromOverride["HTTPS_PROXY"] != "http://linger:bridgepass@127.0.0.1:22222" {
		t.Fatalf("expected override HTTPS_PROXY, got %+v", fromOverride)
	}
	if fromOverride["HTTP_PROXY"] != "http://linger:bridgepass@127.0.0.1:22222" {
		t.Fatalf("expected override HTTP_PROXY, got %+v", fromOverride)
	}
	if fromOverride["NO_PROXY"] != "localhost,127.0.0.1,::1" {
		t.Fatalf("expected override NO_PROXY, got %+v", fromOverride)
	}

	ClearRuntimeProxyOverride()
	restored := RuntimeProxyEnvironment()
	if restored["HTTPS_PROXY"] != "http://linger:envpass@127.0.0.1:11111" {
		t.Fatalf("expected env fallback after clear, got %+v", restored)
	}
}

func TestSanitizeProxyURLForLogStripsCredentials(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"http://linger:super-secret-token@127.0.0.1:64268", "http://127.0.0.1:64268"},
		{"https://user:pass@proxy.internal:8443/path?token=abc#frag", "https://proxy.internal:8443/path"},
		{"http://localhost:8080", "http://localhost:8080"},
		{"", ""},
		{"not a valid url ://", ""},
	}
	for _, tc := range cases {
		got := SanitizeProxyURLForLog(tc.raw)
		if got != tc.want {
			t.Fatalf("SanitizeProxyURLForLog(%q) = %q, want %q", tc.raw, got, tc.want)
		}
		if strings.Contains(got, "super-secret-token") || strings.Contains(got, "pass") || strings.Contains(got, "token=abc") {
			t.Fatalf("SanitizeProxyURLForLog(%q) leaked secret: %q", tc.raw, got)
		}
	}
}

func TestResolveHealthyRuntimeProxyEnvironmentStripsDeadLoopbackAndCachesLiveness(t *testing.T) {
	resetLoopbackProxyHooksForTest(t)

	// Start a live ephemeral loopback listener.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	liveURL := "http://linger:top-secret-password@" + addr

	var dials atomic.Int32
	origDial := loopbackProxyDialContext
	loopbackProxyMu.Lock()
	loopbackProxyDialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		dials.Add(1)
		return origDial(ctx, network, address)
	}
	loopbackProxyMu.Unlock()

	SetRuntimeProxyOverride(RuntimeProxyOverride{
		HTTPSProxy: liveURL,
		HTTPProxy:  liveURL,
		NoProxy:    "localhost,127.0.0.1",
	})

	// Live proxy is retained and cached across repeat calls.
	healthy := ResolveHealthyRuntimeProxyEnvironment(context.Background())
	if healthy["HTTPS_PROXY"] != liveURL || healthy["HTTP_PROXY"] != liveURL {
		t.Fatalf("expected live loopback proxy to be retained, got %+v", healthy)
	}
	_ = ResolveHealthyRuntimeProxyEnvironment(context.Background())
	if got := dials.Load(); got != 1 {
		t.Fatalf("expected 5s liveness cache to reuse 1 dial, got %d", got)
	}

	// Close the listener to create a deterministic ECONNREFUSED dead proxy.
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	// Updating runtime proxy immediately invalidates cached liveness.
	SetRuntimeProxyOverride(RuntimeProxyOverride{
		HTTPSProxy: liveURL,
		HTTPProxy:  liveURL,
		NoProxy:    "localhost,127.0.0.1",
	})

	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	stripped := ResolveHealthyRuntimeProxyEnvironment(context.Background())
	if _, exists := stripped["HTTPS_PROXY"]; exists {
		t.Fatalf("expected dead loopback HTTPS_PROXY to be stripped, got %+v", stripped)
	}
	if _, exists := stripped["HTTP_PROXY"]; exists {
		t.Fatalf("expected dead loopback HTTP_PROXY to be stripped, got %+v", stripped)
	}
	if stripped["NO_PROXY"] != "localhost,127.0.0.1" {
		t.Fatalf("expected NO_PROXY to remain intact, got %+v", stripped)
	}

	logOutput := logBuf.String()
	if !strings.Contains(logOutput, "runner.runtime_proxy.loopback_dead") {
		t.Fatalf("expected runner.runtime_proxy.loopback_dead warning, got %q", logOutput)
	}
	if !strings.Contains(logOutput, addr) {
		t.Fatalf("expected sanitized host:port %q in warning log, got %q", addr, logOutput)
	}
	if strings.Contains(logOutput, "top-secret-password") || strings.Contains(logOutput, "linger:") {
		t.Fatalf("warning log leaked proxy credentials: %q", logOutput)
	}
}

func TestStripDeadLoopbackProxyFromEnvPreservesHealthyAndNonLoopback(t *testing.T) {
	resetLoopbackProxyHooksForTest(t)

	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := deadLn.Addr().String()
	_ = deadLn.Close()

	liveLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = liveLn.Close() }()
	liveAddr := liveLn.Addr().String()

	env := map[string]string{
		"HTTPS_PROXY": "http://linger:secret@" + deadAddr,
		"HTTP_PROXY":  "http://" + liveAddr,
		"ALL_PROXY":   "http://proxy.corp.example:3128",
		"PATH":        "/usr/bin",
	}
	removed := StripDeadLoopbackProxyFromEnv(context.Background(), env)
	if !removed {
		t.Fatal("expected dead loopback HTTPS_PROXY to be removed")
	}
	if _, exists := env["HTTPS_PROXY"]; exists {
		t.Fatalf("expected HTTPS_PROXY removed, got %+v", env)
	}
	if env["HTTP_PROXY"] != "http://"+liveAddr {
		t.Fatalf("expected live HTTP_PROXY preserved, got %+v", env)
	}
	if env["ALL_PROXY"] != "http://proxy.corp.example:3128" {
		t.Fatalf("expected non-loopback ALL_PROXY preserved, got %+v", env)
	}
}
