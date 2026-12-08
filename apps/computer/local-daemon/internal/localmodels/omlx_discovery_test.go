package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDiscoverOrCreateOMLXBackendExplicitTierAndValidation(t *testing.T) {
	// Non-loopback explicit override is rejected.
	if _, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment: map[string]string{
			OMLXBaseURLEnvKey: "http://192.168.1.99:8000",
		},
	}); err == nil {
		t.Fatal("expected error for non-loopback LINGER_OMLX_BASE_URL")
	}

	stateDir := t.TempDir()
	res, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment: map[string]string{
			OMLXBaseURLEnvKey:          "http://127.0.0.1:18123/v1",
			OMLXLegacyBaseURLEnvKey:    "http://127.0.0.1:19999",
			OMLXAPIKeyEnvKey:           "secret-explicit-key",
			OMLXMaxContextTokensEnvKey: "49152",
		},
		StateDirectory:   stateDir,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend explicit: %v", err)
	}
	if res.Mode != OMLXDiscoveryExplicit || res.Backend == nil || res.BaseURL != "http://127.0.0.1:18123" {
		t.Fatalf("unexpected explicit result: %+v", res)
	}
	if res.Backend.Config().MaxContextTokens != 49152 {
		t.Fatalf("MaxContextTokens = %d, want 49152", res.Backend.Config().MaxContextTokens)
	}
	wantDesc := filepath.Join(stateDir, omlxRuntimeDescriptorFilename)
	if res.Backend.Config().RuntimeDescriptorPath != wantDesc {
		t.Fatalf("RuntimeDescriptorPath = %q, want %q", res.Backend.Config().RuntimeDescriptorPath, wantDesc)
	}
	// Legacy OMLX_BASE_URL fallback works when LINGER_OMLX_BASE_URL is unset.
	fallbackRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment: map[string]string{
			OMLXLegacyBaseURLEnvKey: "http://127.0.0.1:18222",
		},
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend legacy fallback: %v", err)
	}
	if fallbackRes.Mode != OMLXDiscoveryExplicit || fallbackRes.BaseURL != "http://127.0.0.1:18222" {
		t.Fatalf("unexpected fallback result: %+v", fallbackRes)
	}
}

func TestDiscoverOrCreateOMLXBackendAttachesLiveUserInstanceWithoutKilling(t *testing.T) {
	const testKey = "sk-user-live-omlx-test-token"
	var healthHits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			healthHits++
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			if r.Header.Get("Authorization") != "Bearer "+testKey {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"models":[{"id":"Qwen3.5-9B-MLX-4bit","model_type":"llm","loaded":true,"max_model_len":262144,"actual_size":5800000000}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	parsed, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatal(err)
	}

	homeDir := t.TempDir()
	omlxDir := filepath.Join(homeDir, ".omlx")
	if err := os.MkdirAll(omlxDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settingsJSON, err := json.Marshal(map[string]any{
		"server": map[string]any{"host": "127.0.0.1", "port": port},
		"auth":   map[string]any{"api_key": testKey},
	})
	if err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(omlxDir, "settings.json")
	if err := os.WriteFile(settingsPath, settingsJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	stateDir := t.TempDir()
	res, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment:      map[string]string{"HOME": homeDir},
		HomeDir:          homeDir,
		StateDirectory:   stateDir,
		TotalMemoryBytes: 24 << 30,
		ProbeTimeout:     300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend attached: %v", err)
	}
	if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || healthHits == 0 {
		t.Fatalf("unexpected attached result: mode=%q backend=%v healthHits=%d", res.Mode, res.Backend != nil, healthHits)
	}
	if res.Backend.Running() {
		t.Fatal("attached backend must not report a supervised subprocess running")
	}

	// Verify ~/.omlx/settings.json was untouched.
	afterSettings, err := os.ReadFile(settingsPath)
	if err != nil || string(afterSettings) != string(settingsJSON) {
		t.Fatalf("settings.json was mutated or unreadable: err=%v", err)
	}

	// Verify private key file was written with 0600 on Unix.
	keyFile := res.Backend.Config().APIKeyFile
	if keyFile == "" {
		t.Fatal("expected APIKeyFile persisted in stateDir")
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(keyFile)
		if statErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("keyFile mode = %v (err=%v), want 0600", info.Mode().Perm(), statErr)
		}
	}

	// Close() must not kill or disrupt the attached server.
	if err := res.Backend.Close(context.Background()); err != nil {
		t.Fatalf("Close attached backend: %v", err)
	}
	if !probeOMLXHealthLoopback(context.Background(), srv.URL, 300*time.Millisecond, nil) {
		t.Fatal("attached server became unreachable after Close()")
	}

	// Non-loopback host in settings.json must be ignored.
	badSettings, _ := json.Marshal(map[string]any{
		"server": map[string]any{"host": "0.0.0.0", "port": port},
		"auth":   map[string]any{"api_key": testKey},
	})
	if err := os.WriteFile(settingsPath, badSettings, 0o600); err != nil {
		t.Fatal(err)
	}
	nonLoopRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment:      map[string]string{"HOME": homeDir, OMLXAutoStartEnvKey: "false"},
		HomeDir:          homeDir,
		AppBundleCLIPath: filepath.Join(homeDir, "missing-omlx-cli"),
	})
	if err != nil {
		t.Fatalf("unexpected error for non-loopback settings.json: %v", err)
	}
	if nonLoopRes.Mode != OMLXDiscoveryNone || nonLoopRes.Backend != nil {
		t.Fatalf("expected non-loopback settings.json to be skipped, got %+v", nonLoopRes)
	}
}

func TestDiscoverOrCreateOMLXBackendBinaryPrecedenceAndManagedIsolation(t *testing.T) {
	homeDir := t.TempDir()
	stateDir := t.TempDir()
	binDir := t.TempDir()

	appCLI := filepath.Join(binDir, "app-omlx-cli")
	wrapperCLI := filepath.Join(homeDir, ".omlx", "bin", "omlx")
	overrideCLI := filepath.Join(binDir, "override-omlx-cli")
	if err := os.MkdirAll(filepath.Dir(wrapperCLI), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{appCLI, wrapperCLI, overrideCLI} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// CD-11: app bundle omlx-cli MUST be preferred over ~/.omlx/bin/omlx wrapper.
	if got := resolveOMLXBinaryPathWithApp("", homeDir, appCLI, ""); got != appCLI {
		t.Fatalf("resolveOMLXBinaryPathWithApp = %q, want app bundle %q", got, appCLI)
	}
	// Explicit LINGER_OMLX_BIN wins over app bundle.
	if got := resolveOMLXBinaryPathWithApp(overrideCLI, homeDir, appCLI, ""); got != overrideCLI {
		t.Fatalf("resolveOMLXBinaryPathWithApp override = %q, want %q", got, overrideCLI)
	}
	// Missing app bundle falls back to ~/.omlx/bin/omlx wrapper.
	if got := resolveOMLXBinaryPathWithApp("", homeDir, filepath.Join(binDir, "missing"), ""); got != wrapperCLI {
		t.Fatalf("resolveOMLXBinaryPathWithApp wrapper fallback = %q, want %q", got, wrapperCLI)
	}

	// Empty isolated model dir with unset LINGER_OMLX_AUTO_START does not spawn.
	idleRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment:      map[string]string{"HOME": homeDir},
		HomeDir:          homeDir,
		StateDirectory:   stateDir,
		AppBundleCLIPath: appCLI,
		TotalMemoryBytes: 24 << 30,
		SkipStartManaged: true,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend empty model dir: %v", err)
	}
	if idleRes.Mode != OMLXDiscoveryNone || idleRes.Backend != nil {
		t.Fatalf("expected no managed instance when model dir is empty, got %+v", idleRes)
	}

	// Explicit LINGER_OMLX_AUTO_START=false disables managed launch even when models exist.
	modelDir := filepath.Join(stateDir, "omlx", "models")
	if err := os.MkdirAll(filepath.Join(modelDir, "Qwen3.5-9B-MLX-4bit"), 0o700); err != nil {
		t.Fatal(err)
	}
	disabledRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment: map[string]string{
			"HOME":              homeDir,
			OMLXAutoStartEnvKey: "false",
		},
		HomeDir:          homeDir,
		StateDirectory:   stateDir,
		AppBundleCLIPath: appCLI,
		TotalMemoryBytes: 24 << 30,
		SkipStartManaged: true,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend disabled: %v", err)
	}
	if disabledRes.Mode != OMLXDiscoveryNone {
		t.Fatalf("expected OMLXDiscoveryNone when disabled, got %+v", disabledRes)
	}

	// With a model subdir present, managed isolated config includes --base-path,
	// ephemeral --api-key (CD-01), and --no-hf-cache (CD-11).
	managedRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment:      map[string]string{"HOME": homeDir},
		HomeDir:          homeDir,
		StateDirectory:   stateDir,
		AppBundleCLIPath: appCLI,
		TotalMemoryBytes: 24 << 30,
		SkipStartManaged: true,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend managed: %v", err)
	}
	if managedRes.Mode != OMLXDiscoveryManaged || managedRes.Backend == nil || managedRes.Binary != appCLI {
		t.Fatalf("unexpected managed result: %+v", managedRes)
	}
	cfg := managedRes.Backend.Config()
	if cfg.APIKey == "" || !strings.HasPrefix(cfg.APIKey, "omlx-") {
		t.Fatal("expected non-empty ephemeral random API key for managed oMLX")
	}
	if !cfg.NoHFCache {
		t.Fatal("expected NoHFCache=true for isolated managed oMLX")
	}
	args, err := cfg.ServeArgs()
	if err != nil {
		t.Fatalf("ServeArgs managed: %v", err)
	}
	for _, pair := range [][2]string{
		{"--base-path", filepath.Join(stateDir, "omlx")},
		{"--model-dir", modelDir},
		{"--api-key", cfg.APIKey},
		{"--memory-guard", "safe"},
		{"--memory-guard-gb", "15"},
	} {
		idx := slices.Index(args, pair[0])
		if idx < 0 || idx+1 >= len(args) || args[idx+1] != pair[1] {
			t.Fatalf("missing flag %s in args %v", pair[0], args)
		}
	}
	if !slices.Contains(args, "--no-hf-cache") {
		t.Fatalf("missing --no-hf-cache in args %v", args)
	}

	// LINGER_OMLX_AUTO_START=true creates managed instance even with empty model dir.
	emptyState := t.TempDir()
	forcedRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
		Environment: map[string]string{
			"HOME":              homeDir,
			OMLXAutoStartEnvKey: "true",
		},
		HomeDir:          homeDir,
		StateDirectory:   emptyState,
		AppBundleCLIPath: appCLI,
		TotalMemoryBytes: 24 << 30,
		SkipStartManaged: true,
	})
	if err != nil {
		t.Fatalf("DiscoverOrCreateOMLXBackend forced auto-start: %v", err)
	}
	if forcedRes.Mode != OMLXDiscoveryManaged || forcedRes.Backend == nil {
		t.Fatalf("expected managed mode with LINGER_OMLX_AUTO_START=true, got %+v", forcedRes)
	}
}
