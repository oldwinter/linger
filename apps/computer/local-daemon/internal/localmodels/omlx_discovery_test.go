package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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
	if outcome := probeOMLXHealthLoopback(context.Background(), srv.URL, 300*time.Millisecond, nil); outcome.status != OMLXProbeHealthy {
		t.Fatalf("attached server became unreachable after Close(): %+v", outcome)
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

type scriptedOMLXRoundTripper struct {
	calls atomic.Int32
	fn    func(attempt int, req *http.Request) (*http.Response, error)
}

func (s *scriptedOMLXRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	attempt := int(s.calls.Add(1))
	return s.fn(attempt, req)
}

type omlxDiscoveryFixture struct {
	homeDir      string
	settingsPath string
	settingsRaw  []byte
	stateDir     string
	modelDir     string
	fakeBin      string
	candidateURL string
}

func newOMLXDiscoveryFixture(t *testing.T, settingsAPIKey string) omlxDiscoveryFixture {
	t.Helper()
	root := t.TempDir()
	homeDir := filepath.Join(root, "home")
	omlxDir := filepath.Join(homeDir, ".omlx")
	if err := os.MkdirAll(omlxDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const port = 18451
	doc := map[string]any{
		"server": map[string]any{"host": "127.0.0.1", "port": port},
	}
	if settingsAPIKey != "" {
		doc["auth"] = map[string]any{"api_key": settingsAPIKey}
	}
	settingsRaw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(omlxDir, "settings.json")
	if err := os.WriteFile(settingsPath, settingsRaw, 0o600); err != nil {
		t.Fatal(err)
	}

	// Keep stateDir non-existent initially so any unintended file or directory
	// creation is immediately caught by os.Stat(stateDir).
	stateDir := filepath.Join(root, "state-dir")
	modelDir := filepath.Join(root, "seed-models")
	if err := os.MkdirAll(filepath.Join(modelDir, "Qwen3.5-9B-MLX-4bit"), 0o700); err != nil {
		t.Fatal(err)
	}
	binDir := filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(binDir, "fake-omlx-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return omlxDiscoveryFixture{
		homeDir:      homeDir,
		settingsPath: settingsPath,
		settingsRaw:  settingsRaw,
		stateDir:     stateDir,
		modelDir:     modelDir,
		fakeBin:      fakeBin,
		candidateURL: "http://127.0.0.1:" + strconv.Itoa(port),
	}
}

func (f omlxDiscoveryFixture) options(rt http.RoundTripper, probeTimeout time.Duration, extraEnv map[string]string) OMLXDiscoveryOptions {
	env := map[string]string{"HOME": f.homeDir}
	for k, v := range extraEnv {
		env[k] = v
	}
	var client *http.Client
	if rt != nil {
		client = &http.Client{Transport: rt}
	}
	return OMLXDiscoveryOptions{
		Environment:      env,
		HomeDir:          f.homeDir,
		StateDirectory:   f.stateDir,
		ModelDir:         f.modelDir,
		AppBundleCLIPath: f.fakeBin,
		TotalMemoryBytes: 24 << 30,
		ProbeTimeout:     probeTimeout,
		HTTPClient:       client,
		SkipStartManaged: true,
	}
}

func (f omlxDiscoveryFixture) assertSettingsUntouched(t *testing.T) {
	t.Helper()
	got, err := os.ReadFile(f.settingsPath)
	if err != nil {
		t.Fatalf("read settings.json: %v", err)
	}
	if string(got) != string(f.settingsRaw) {
		t.Fatalf("settings.json mutated: got %q, want %q", string(got), string(f.settingsRaw))
	}
}

func (f omlxDiscoveryFixture) assertZeroStateDirSideEffects(t *testing.T) {
	t.Helper()
	f.assertSettingsUntouched(t)
	if _, err := os.Stat(f.stateDir); !errors.Is(err, os.ErrNotExist) {
		entries, _ := os.ReadDir(f.stateDir)
		t.Fatalf("expected zero stateDir side effects (%s should not exist), stat err=%v entries=%v", f.stateDir, err, entries)
	}
}

func (f omlxDiscoveryFixture) assertZeroManagedSubdirSideEffects(t *testing.T) {
	t.Helper()
	f.assertSettingsUntouched(t)
	managedBase := filepath.Join(f.stateDir, "omlx")
	if _, err := os.Stat(managedBase); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected zero managed basePath side effects (%s should not exist), stat err=%v", managedBase, err)
	}
}

func makeOMLXHTTPResponse(req *http.Request, status int, contentType, body string) *http.Response {
	hdr := make(http.Header)
	if contentType != "" {
		hdr.Set("Content-Type", contentType)
	}
	return &http.Response{
		StatusCode: status,
		Status:     strconv.Itoa(status) + " " + http.StatusText(status),
		Header:     hdr,
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}
}

func assertUnauthenticatedProbeRequest(t *testing.T, req *http.Request) {
	t.Helper()
	if req.Method != http.MethodGet || req.URL.Path != "/health" {
		t.Errorf("unexpected probe request: %s %s", req.Method, req.URL.String())
	}
	if auth := req.Header.Get("Authorization"); auth != "" {
		t.Errorf("probe attached unexpected Authorization header: %q", auth)
	}
	if len(req.Cookies()) != 0 {
		t.Errorf("probe attached unexpected cookies: %v", req.Cookies())
	}
	if got := req.Header.Get(OMLXCacheStoreHeader); got != OMLXCacheStoreOff {
		t.Errorf("probe header %s = %q, want %q", OMLXCacheStoreHeader, got, OMLXCacheStoreOff)
	}
}

func TestDiscoverOrCreateOMLXBackendProbeMatrixAndFailSafe(t *testing.T) {
	t.Run("a_healthy_first_probe_200_attaches_in_one_request", func(t *testing.T) {
		for _, bodyCase := range []struct {
			name        string
			contentType string
			body        string
		}{
			{name: "json", contentType: "application/json", body: `{"status":"ok"}`},
			{name: "plain_text", contentType: "text/plain; charset=utf-8", body: "ok"},
			{name: "empty_body", contentType: "", body: ""},
		} {
			t.Run(bodyCase.name, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				rt := &scriptedOMLXRoundTripper{
					fn: func(_ int, req *http.Request) (*http.Response, error) {
						assertUnauthenticatedProbeRequest(t, req)
						return makeOMLXHTTPResponse(req, http.StatusOK, bodyCase.contentType, bodyCase.body), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, map[string]string{
					OMLXAPIKeyEnvKey: "sk-explicit-env-must-not-leak-to-probe",
				}))
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if got := rt.calls.Load(); got != 1 {
					t.Fatalf("probe calls = %d, want 1", got)
				}
				if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != fx.candidateURL {
					t.Fatalf("unexpected result: %+v", res)
				}
				if res.Backend.Config().BasePath != "" || strings.HasPrefix(res.Backend.Config().APIKey, "omlx-") {
					t.Fatalf("expected attached external config without managed BasePath/ephemeral key, got %+v", res.Backend.Config())
				}
				fx.assertZeroManagedSubdirSideEffects(t)
			})
		}
	})

	t.Run("b_econnrefused_selects_managed_fallback", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				return nil, &net.OpError{
					Op:  "dial",
					Net: "tcp",
					Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
				}
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
		if err != nil {
			t.Fatalf("unexpected error on ECONNREFUSED: %v", err)
		}
		if got := rt.calls.Load(); got != 1 {
			t.Fatalf("probe calls = %d, want 1 (no retry on confirmed ECONNREFUSED)", got)
		}
		if res.Mode != OMLXDiscoveryManaged || res.Backend == nil || res.BaseURL == fx.candidateURL {
			t.Fatalf("expected isolated managed fallback on ECONNREFUSED, got %+v", res)
		}
		fx.assertSettingsUntouched(t)
	})

	t.Run("c_timeout_then_200_attaches_without_duplicate_managed_launch", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "")
		rt := &scriptedOMLXRoundTripper{
			fn: func(attempt int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				if attempt == 1 {
					<-req.Context().Done()
					return nil, req.Context().Err()
				}
				return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
		if err != nil {
			t.Fatalf("unexpected error on timeout->200: %v", err)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2", got)
		}
		if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != fx.candidateURL {
			t.Fatalf("expected attached mode after retry, got mode=%q base=%q", res.Mode, res.BaseURL)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("d_503_then_200_attaches_without_duplicate_managed_launch", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "")
		rt := &scriptedOMLXRoundTripper{
			fn: func(attempt int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				if attempt == 1 {
					return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
				}
				return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
		if err != nil {
			t.Fatalf("unexpected error on 503->200: %v", err)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2", got)
		}
		if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != fx.candidateURL {
			t.Fatalf("expected attached mode after 503->200 retry, got mode=%q", res.Mode)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("e_429_and_conn_reset_then_200_attach", func(t *testing.T) {
		for _, firstFailure := range []struct {
			name string
			fn   func(req *http.Request) (*http.Response, error)
		}{
			{
				name: "http_429",
				fn: func(req *http.Request) (*http.Response, error) {
					return makeOMLXHTTPResponse(req, http.StatusTooManyRequests, "application/json", `{"error":"rate_limited"}`), nil
				},
			},
			{
				name: "econnreset",
				fn: func(_ *http.Request) (*http.Response, error) {
					return nil, syscall.ECONNRESET
				},
			},
			{
				name: "unexpected_eof",
				fn: func(_ *http.Request) (*http.Response, error) {
					return nil, io.ErrUnexpectedEOF
				},
			},
		} {
			t.Run(firstFailure.name, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						assertUnauthenticatedProbeRequest(t, req)
						if attempt == 1 {
							return firstFailure.fn(req)
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
				if err != nil {
					t.Fatalf("unexpected error on %s->200: %v", firstFailure.name, err)
				}
				if got := rt.calls.Load(); got != 2 {
					t.Fatalf("probe calls = %d, want 2", got)
				}
				if res.Mode != OMLXDiscoveryAttached || res.Backend == nil {
					t.Fatalf("expected attached mode after %s->200 retry, got %+v", firstFailure.name, res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}
	})

	t.Run("f_consecutive_timeout_fails_safe_without_spawning_managed", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				<-req.Context().Done()
				return nil, req.Context().Err()
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 90*time.Millisecond, nil))
		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			t.Fatalf("probe timeout error %v must not masquerade as caller context cancellation/deadline", err)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 2 || probeErr.BaseURL != fx.candidateURL {
			t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2", got)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on consecutive timeouts, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("g_consecutive_503_fails_safe_without_spawning_managed", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"loading"}`), nil
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
			t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2", got)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on consecutive 503, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("h_401_and_403_fail_safe_immediately", func(t *testing.T) {
		for _, statusCode := range []int{http.StatusUnauthorized, http.StatusForbidden} {
			t.Run(strconv.Itoa(statusCode), func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				rt := &scriptedOMLXRoundTripper{
					fn: func(_ int, req *http.Request) (*http.Response, error) {
						assertUnauthenticatedProbeRequest(t, req)
						return makeOMLXHTTPResponse(req, statusCode, "application/json", `{"error":"auth"}`), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable on HTTP %d (res=%+v)", err, statusCode, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeAuthRejected || probeErr.HTTPStatus != statusCode || probeErr.Attempts != 1 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if got := rt.calls.Load(); got != 1 {
					t.Fatalf("probe calls = %d, want 1", got)
				}
				if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
					t.Fatalf("expected zero backend on HTTP %d, got %+v", statusCode, res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}
	})

	t.Run("i_html_200_rejected_without_attaching_or_spawning_managed", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			contentType string
			body        string
		}{
			{name: "content_type_text_html", contentType: "text/html; charset=utf-8", body: "<h1>Local Dev Server</h1>"},
			{name: "sniff_doctype_html", contentType: "text/plain", body: "  \n<!DOCTYPE html><html><body>hi</body></html>"},
			{name: "sniff_doctype_tab_mixed_case", contentType: "text/plain", body: "<!DoCtYpE\tHtMl><html>"},
			{name: "sniff_doctype_multi_space", contentType: "text/plain", body: "<!DOCTYPE  html><html>"},
			{name: "sniff_whitespace_before_bom_html", contentType: "text/plain", body: " \t\xef\xbb\xbf<HTml>"},
			{name: "sniff_comment_bom_formfeed_doctype", contentType: "text/plain", body: "<!-- pre --> \r\n\xef\xbb\xbf<!doctype\r\n\f html PUBLIC \"-//W3C//DTD HTML 4.01//EN\"><html>"},
			{name: "sniff_html_tag", contentType: "", body: "\t<html lang=\"en\"><head></head></html>"},
			{name: "sniff_comment_then_html", contentType: "", body: "<!-- banner -->\n<html><body>app</body></html>"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				rt := &scriptedOMLXRoundTripper{
					fn: func(_ int, req *http.Request) (*http.Response, error) {
						assertUnauthenticatedProbeRequest(t, req)
						return makeOMLXHTTPResponse(req, http.StatusOK, tc.contentType, tc.body), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable on HTML 200 (%s), got res=%+v", err, tc.name, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedHTML || probeErr.HTTPStatus != http.StatusOK || probeErr.Attempts != 1 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if got := rt.calls.Load(); got != 1 {
					t.Fatalf("probe calls = %d, want 1", got)
				}
				if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
					t.Fatalf("expected zero attach and zero managed backend on HTML 200, got %+v", res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}
	})

	t.Run("l_auto_start_disabled_after_econnrefused_has_zero_side_effects", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, _ *http.Request) (*http.Response, error) {
				return nil, syscall.ECONNREFUSED
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "false",
		}))
		if err != nil {
			t.Fatalf("unexpected error when auto-start disabled: %v", err)
		}
		if got := rt.calls.Load(); got != 1 {
			t.Fatalf("probe calls = %d, want 1", got)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected OMLXDiscoveryNone, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("m_explicit_url_priority_skips_settings_probe", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, _ *http.Request) (*http.Response, error) {
				return nil, errors.New("probe transport must not be called when explicit URL is configured")
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, map[string]string{
			OMLXBaseURLEnvKey: "http://127.0.0.1:18999",
		}))
		if err != nil {
			t.Fatalf("unexpected error for explicit URL: %v", err)
		}
		if got := rt.calls.Load(); got != 0 {
			t.Fatalf("probe calls = %d, want 0", got)
		}
		if res.Mode != OMLXDiscoveryExplicit || res.Backend == nil || res.BaseURL != "http://127.0.0.1:18999" {
			t.Fatalf("unexpected explicit result: %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})
}

func TestDiscoverOrCreateOMLXBackendContextCancelAndBudgetCap(t *testing.T) {
	t.Run("j_cancel_during_probe_exits_immediately_with_zero_side_effects", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		entered := make(chan struct{})
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				close(entered)
				<-req.Context().Done()
				return nil, req.Context().Err()
			},
		}
		go func() {
			<-entered
			cancel()
		}()
		start := time.Now()
		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 2*time.Second, nil))
		elapsed := time.Since(start)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
		}
		if got := rt.calls.Load(); got != 1 {
			t.Fatalf("probe calls = %d, want 1", got)
		}
		if elapsed >= 1*time.Second {
			t.Fatalf("expected immediate cancellation exit, took %s", elapsed)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on context cancel, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("j_cancel_during_backoff_exits_immediately_without_second_probe", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		rt := &scriptedOMLXRoundTripper{
			fn: func(attempt int, req *http.Request) (*http.Response, error) {
				if attempt == 1 {
					time.AfterFunc(10*time.Millisecond, cancel)
					return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
				}
				return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
			},
		}
		// Default ProbeTimeout (0) uses 50ms backoff; cancelling at 10ms interrupts backoff before attempt 2.
		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 0, nil))
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
		}
		if got := rt.calls.Load(); got != 1 {
			t.Fatalf("probe calls = %d, want 1 (must cancel during backoff before retry)", got)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on backoff cancel, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("k_explicit_probe_timeout_honored_as_total_cap", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		const budget = 120 * time.Millisecond
		var mu sync.Mutex
		var deadlines []time.Time
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				dl, ok := req.Context().Deadline()
				if !ok {
					t.Error("expected probe request context to carry a deadline")
				} else {
					mu.Lock()
					deadlines = append(deadlines, dl)
					mu.Unlock()
				}
				<-req.Context().Done()
				return nil, req.Context().Err()
			},
		}
		start := time.Now()
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, budget, nil))
		elapsed := time.Since(start)
		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable, got res=%+v", err, res)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 2 {
			t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2 partitioned within ProbeTimeout", got)
		}
		mu.Lock()
		gotDeadlines := append([]time.Time(nil), deadlines...)
		mu.Unlock()
		if len(gotDeadlines) != 2 {
			t.Fatalf("captured %d deadlines, want 2", len(gotDeadlines))
		}
		// Both attempts must share one anchored absolute probe deadline (budget/3 then budget).
		wantSpan := budget - (budget / 3)
		if gotSpan := gotDeadlines[1].Sub(gotDeadlines[0]); gotSpan != wantSpan {
			t.Fatalf("attempt deadline span = %s, want exact %s without drift", gotSpan, wantSpan)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("ProbeTimeout=120ms was not honored as total cap: elapsed=%s", elapsed)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("j_already_canceled_parent_ctx_makes_zero_probe_calls", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, _ *http.Request) (*http.Response, error) {
				return nil, errors.New("probe must not execute when parent ctx is already canceled")
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 120*time.Millisecond, nil))
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
		}
		if errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("canceled context error %v must not match ErrOMLXAttachEndpointUnavailable", err)
		}
		if got := rt.calls.Load(); got != 0 {
			t.Fatalf("probe calls = %d, want 0", got)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("parent_deadline_shorter_than_default_budget_clamps_partition", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "")
		// Parent deadline (180ms) is shorter than default first-attempt timeout (300ms);
		// clamping partitions attempt 1 (~60ms) + backoff (~10ms) so attempt 2 still attaches in time.
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Millisecond)
		defer cancel()
		rt := &scriptedOMLXRoundTripper{
			fn: func(attempt int, req *http.Request) (*http.Response, error) {
				if attempt == 1 {
					<-req.Context().Done()
					return nil, req.Context().Err()
				}
				return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 0, nil))
		if err != nil {
			t.Fatalf("expected attach within clamped parent deadline, got err=%v", err)
		}
		if got := rt.calls.Load(); got != 2 {
			t.Fatalf("probe calls = %d, want 2", got)
		}
		if res.Mode != OMLXDiscoveryAttached || res.Backend == nil {
			t.Fatalf("expected OMLXDiscoveryAttached, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})
}

func TestProbeOMLXHealthLoopbackClassification(t *testing.T) {
	if outcome := probeOMLXHealthLoopback(context.Background(), "http://192.168.1.10:8000", 50*time.Millisecond, nil); outcome.status != OMLXProbeInvalidEndpoint {
		t.Fatalf("non-loopback outcome = %+v, want %q", outcome, OMLXProbeInvalidEndpoint)
	}
	if !isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connectex", wsaeConnRefused)}, "windows") {
		t.Fatal("expected Windows WSAECONNREFUSED (10061) to classify as connection refused")
	}
	if !isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connectex", windowsErrorConnectionRefused)}, "windows") {
		t.Fatal("expected Windows ERROR_CONNECTION_REFUSED (1225) to classify as connection refused")
	}
	if isOMLXProbeConnRefusedForOS(&net.OpError{Op: "read", Net: "tcp", Err: os.NewSyscallError("wsarecv", wsaeConnRefused)}, "windows") {
		t.Fatal("post-connect read OpError must not classify as dial connection refused")
	}
	if !isOMLXProbeConnResetOrEOFForOS(&net.OpError{Op: "read", Net: "tcp", Err: os.NewSyscallError("wsarecv", windowsWSAECONNRESET)}, "windows") {
		t.Fatal("expected Windows WSAECONNRESET (10054) to classify as connection reset")
	}
	if !isOMLXProbeConnResetOrEOFForOS(&net.OpError{Op: "read", Net: "tcp", Err: os.NewSyscallError("wsarecv", windowsErrorNetnameDeleted)}, "windows") {
		t.Fatal("expected Windows ERROR_NETNAME_DELETED (64) to classify as connection reset")
	}
}

func TestResolveOMLXBinaryPathSkipsNonExecutableShadowing(t *testing.T) {
	t.Run("windows_same_dir_exe_over_shim", func(t *testing.T) {
		winPathDir := t.TempDir()
		winShim := filepath.Join(winPathDir, "omlx")
		winExe := filepath.Join(winPathDir, "omlx.exe")
		if err := os.WriteFile(winShim, []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(winExe, []byte("MZ"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := lookupOMLXInPathForOS("omlx", winPathDir, "windows"); got != winExe {
			t.Fatalf("lookupOMLXInPathForOS(windows) = %q, want %q", got, winExe)
		}
	})

	t.Run("windows_later_dir_runnable_ext_over_earlier_bare_shim", func(t *testing.T) {
		winDirA := t.TempDir()
		winDirB := t.TempDir()
		if err := os.WriteFile(filepath.Join(winDirA, "omlx"), []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(winDirA, "omlx.exe"), 0o755); err != nil {
			t.Fatal(err)
		}
		winCmdB := filepath.Join(winDirB, "omlx.cmd")
		if err := os.WriteFile(winCmdB, []byte("@echo off\r\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, sep := range []string{string(os.PathListSeparator), ";"} {
			joined := winDirA + sep + winDirB
			if got := lookupOMLXInPathForOS("omlx", joined, "windows"); got != winCmdB {
				t.Fatalf("lookupOMLXInPathForOS(windows, sep=%q) = %q, want %q", sep, got, winCmdB)
			}
		}
		if got := lookupOMLXInPathForOS("omlx", winDirA, "windows"); got != filepath.Join(winDirA, "omlx") {
			t.Fatalf("lookupOMLXInPathForOS(windows bare fallback) = %q, want %q", got, filepath.Join(winDirA, "omlx"))
		}

		// PATHEXT custom extension precedence is honored across directories.
		t.Setenv("PATHEXT", ".PS1;.CMD")
		winPs1B := filepath.Join(winDirB, "omlx.ps1")
		if err := os.WriteFile(winPs1B, []byte("exit 0\r\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := lookupOMLXInPathForOS("omlx", winDirA+";"+winDirB, "windows"); got != winPs1B {
			t.Fatalf("lookupOMLXInPathForOS(windows PATHEXT) = %q, want %q", got, winPs1B)
		}
	})

	if runtime.GOOS == "windows" {
		t.Skip("POSIX execute-bit shadowing test applies to Unix platforms")
	}

	t.Run("unix_non_executable_and_permission_class_and_non_regular", func(t *testing.T) {
		homeDir := t.TempDir()
		appDir := t.TempDir()
		pathDir := t.TempDir()

		staleAppCLI := filepath.Join(appDir, "omlx-cli")
		if err := os.WriteFile(staleAppCLI, []byte("#!/bin/sh\nexit 0\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		staleWrapper := filepath.Join(homeDir, ".omlx", "bin", "omlx")
		if err := os.MkdirAll(filepath.Dir(staleWrapper), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staleWrapper, []byte("#!/bin/sh\nexit 0\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		validPathBin := filepath.Join(pathDir, "omlx")
		if err := os.WriteFile(validPathBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}

		if got := resolveOMLXBinaryPathWithApp("", homeDir, staleAppCLI, pathDir); got != validPathBin {
			t.Fatalf("resolveOMLXBinaryPathWithApp = %q, want valid PATH binary %q (stale non-executable files must not shadow)", got, validPathBin)
		}

		// Non-regular files (such as Unix domain sockets with execute bits) must never be accepted.
		sockDir, err := os.MkdirTemp("", "omlx-sock-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockAppCLI := filepath.Join(sockDir, "s")
		ln, err := net.Listen("unix", sockAppCLI)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		if err := os.Chmod(sockAppCLI, 0o755); err != nil {
			t.Fatal(err)
		}
		if isOMLXExecutableFile(sockAppCLI) {
			t.Errorf("expected non-regular Unix socket %q to be rejected by isOMLXExecutableFile", sockAppCLI)
		}

		// Mode 0655 owned by the current non-root user lacks owner execute access
		// even though group/other execute bits are set.
		if os.Geteuid() != 0 {
			if err := os.Chmod(staleWrapper, 0o655); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(validPathBin, 0o700); err != nil {
				t.Fatal(err)
			}
			if got := resolveOMLXBinaryPathWithApp("", homeDir, staleAppCLI, pathDir); got != validPathBin {
				t.Fatalf("resolveOMLXBinaryPathWithApp with 0655 wrapper = %q, want 0700 PATH binary %q", got, validPathBin)
			}
		}

		stateDir := filepath.Join(t.TempDir(), "state")
		modelDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(modelDir, "Qwen3.5-9B-MLX-4bit"), 0o700); err != nil {
			t.Fatal(err)
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
			Environment: map[string]string{
				"HOME": homeDir,
				"PATH": pathDir,
			},
			HomeDir:          homeDir,
			StateDirectory:   stateDir,
			ModelDir:         modelDir,
			AppBundleCLIPath: staleAppCLI,
			SkipStartManaged: true,
		})
		if err != nil {
			t.Fatalf("DiscoverOrCreateOMLXBackend with non-executable wrapper: %v", err)
		}
		if res.Mode != OMLXDiscoveryManaged || res.Binary != validPathBin {
			t.Fatalf("DiscoverOrCreateOMLXBackend selected %+v, want managed with PATH binary %q", res, validPathBin)
		}
	})
}

type testTimeoutNetError struct{}

func (testTimeoutNetError) Error() string   { return "simulated i/o timeout" }
func (testTimeoutNetError) Timeout() bool   { return true }
func (testTimeoutNetError) Temporary() bool { return true }

type trackingProbeReadCloser struct {
	data       string
	offset     int
	readCalls  atomic.Int32
	readBytes  atomic.Int32
	closeCalls atomic.Int32
}

func (b *trackingProbeReadCloser) Read(p []byte) (int, error) {
	b.readCalls.Add(1)
	if b.offset >= len(b.data) {
		return 0, io.EOF
	}
	n := copy(p, b.data[b.offset:])
	b.offset += n
	b.readBytes.Add(int32(n))
	return n, nil
}

func (b *trackingProbeReadCloser) Close() error {
	b.closeCalls.Add(1)
	return nil
}

func TestDiscoverOrCreateOMLXBackendProtocolSwitchDoesNotBlock(t *testing.T) {
	runUpgradeCase := func(t *testing.T, cancelAfterHeaders time.Duration) {
		t.Helper()
		headersFlushed := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(release) }) }

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Connection", "Upgrade")
			w.Header().Set("Upgrade", "test")
			w.WriteHeader(http.StatusSwitchingProtocols)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case <-headersFlushed:
			default:
				close(headersFlushed)
			}
			<-release
		}))
		defer func() {
			closeRelease()
			srv.Close()
		}()

		parsed, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		port, err := strconv.Atoi(parsed.Port())
		if err != nil {
			t.Fatal(err)
		}

		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		settingsJSON, err := json.Marshal(map[string]any{
			"server": map[string]any{"host": "127.0.0.1", "port": port},
			"auth":   map[string]any{"api_key": "sk-user-external"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fx.settingsPath, settingsJSON, 0o600); err != nil {
			t.Fatal(err)
		}
		fx.settingsRaw = settingsJSON

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		if cancelAfterHeaders > 0 {
			go func() {
				select {
				case <-headersFlushed:
					timer := time.NewTimer(cancelAfterHeaders)
					defer timer.Stop()
					select {
					case <-timer.C:
						cancel()
					case <-release:
					}
				case <-release:
				}
			}()
		}

		var releasedByWatchdog atomic.Bool
		watchdog := time.AfterFunc(350*time.Millisecond, func() {
			releasedByWatchdog.Store(true)
			closeRelease()
		})
		defer watchdog.Stop()

		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(nil, 150*time.Millisecond, nil))
		watchdog.Stop()
		if releasedByWatchdog.Load() {
			t.Fatal("HTTP 101 upgrade blocked probe past budget until server handler exited")
		}
		closeRelease()

		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedResponse || probeErr.HTTPStatus != http.StatusSwitchingProtocols || probeErr.Attempts != 1 {
			t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on HTTP 101, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	}

	t.Run("uncancelled_101_upgrade", func(t *testing.T) {
		runUpgradeCase(t, 0)
	})
	t.Run("cancelled_20ms_after_101_headers", func(t *testing.T) {
		runUpgradeCase(t, 20*time.Millisecond)
	})
	t.Run("non_200_and_html_media_type_close_once_without_reading_body", func(t *testing.T) {
		largePayload := strings.Repeat("x", 10000)
		for _, tc := range []struct {
			name        string
			status      int
			contentType string
			wantRead    bool
			wantStatus  OMLXProbeStatus
		}{
			{name: "101_upgrade", status: http.StatusSwitchingProtocols, contentType: "", wantRead: false, wantStatus: OMLXProbeUnexpectedResponse},
			{name: "302_redirect", status: http.StatusFound, contentType: "text/html", wantRead: false, wantStatus: OMLXProbeUnexpectedResponse},
			{name: "401_unauthorized", status: http.StatusUnauthorized, contentType: "application/json", wantRead: false, wantStatus: OMLXProbeAuthRejected},
			{name: "503_busy", status: http.StatusServiceUnavailable, contentType: "application/json", wantRead: false, wantStatus: OMLXProbeBusyStatus},
			{name: "200_html_header", status: http.StatusOK, contentType: "text/html; charset=utf-8", wantRead: false, wantStatus: OMLXProbeUnexpectedHTML},
			{name: "200_json_bounded_read", status: http.StatusOK, contentType: "application/json", wantRead: true, wantStatus: OMLXProbeHealthy},
		} {
			t.Run(tc.name, func(t *testing.T) {
				body := &trackingProbeReadCloser{data: largePayload}
				rt := &scriptedOMLXRoundTripper{
					fn: func(_ int, req *http.Request) (*http.Response, error) {
						hdr := make(http.Header)
						if tc.contentType != "" {
							hdr.Set("Content-Type", tc.contentType)
						}
						return &http.Response{
							StatusCode: tc.status,
							Status:     strconv.Itoa(tc.status),
							Header:     hdr,
							Body:       body,
							Request:    req,
						}, nil
					},
				}
				outcome := probeOMLXHealthLoopback(context.Background(), "http://127.0.0.1:18451", 100*time.Millisecond, &http.Client{Transport: rt})
				if outcome.status != tc.wantStatus {
					t.Fatalf("status = %q, want %q", outcome.status, tc.wantStatus)
				}
				if gotClose := body.closeCalls.Load(); gotClose != 1 {
					t.Fatalf("body Close() calls = %d, want 1", gotClose)
				}
				if !tc.wantRead && body.readCalls.Load() != 0 {
					t.Fatalf("expected 0 body Read() calls for %s, got %d", tc.name, body.readCalls.Load())
				}
				if tc.wantRead && (body.readBytes.Load() <= 0 || body.readBytes.Load() > maxOMLXAttachProbeBodyBytes) {
					t.Fatalf("readBytes = %d, want in (0, %d]", body.readBytes.Load(), maxOMLXAttachProbeBodyBytes)
				}
			})
		}
	})
}

func TestDiscoverOrCreateOMLXBackendPreCanceledExplicitURLRejected(t *testing.T) {
	for _, envKey := range []string{OMLXBaseURLEnvKey, OMLXLegacyBaseURLEnvKey} {
		t.Run(envKey, func(t *testing.T) {
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			rt := &scriptedOMLXRoundTripper{
				fn: func(_ int, _ *http.Request) (*http.Response, error) {
					return nil, errors.New("probe must not run for pre-cancelled explicit discovery")
				},
			}
			res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 120*time.Millisecond, map[string]string{
				envKey: "http://127.0.0.1:1234",
			}))
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
			}
			if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
				t.Fatalf("expected zero backend on pre-cancelled explicit discovery, got %+v", res)
			}
			if got := rt.calls.Load(); got != 0 {
				t.Fatalf("probe calls = %d, want 0", got)
			}
			fx.assertZeroStateDirSideEffects(t)
		})
	}
}

func TestDiscoverOrCreateOMLXBackendWrappedAndWindowsTimeoutsRetry(t *testing.T) {
	const wsaETimedOut = syscall.Errno(10060)
	for _, tc := range []struct {
		name string
		err  error
	}{
		{
			name: "wrapped_net_error_timeout",
			err:  fmt.Errorf("wrapped: %w", testTimeoutNetError{}),
		},
		{
			name: "windows_wsaetimedout_bare",
			err:  wsaETimedOut,
		},
		{
			name: "windows_wsaetimedout_wrapped_op_syscall",
			err: fmt.Errorf("transport wrap: %w", &net.OpError{
				Op:  "dial",
				Net: "tcp",
				Err: os.NewSyscallError("connectex", wsaETimedOut),
			}),
		},
		{
			name: "joined_nested_timeout",
			err:  errors.Join(errors.New("outer"), fmt.Errorf("inner: %w", testTimeoutNetError{})),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newOMLXDiscoveryFixture(t, "")
			rt := &scriptedOMLXRoundTripper{
				fn: func(attempt int, req *http.Request) (*http.Response, error) {
					assertUnauthenticatedProbeRequest(t, req)
					if attempt == 1 {
						return nil, tc.err
					}
					return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
				},
			}
			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
			if err != nil {
				t.Fatalf("unexpected error on %s->200: %v", tc.name, err)
			}
			if got := rt.calls.Load(); got != 2 {
				t.Fatalf("probe calls = %d, want 2", got)
			}
			if res.Mode != OMLXDiscoveryAttached || res.Backend == nil {
				t.Fatalf("expected OMLXDiscoveryAttached after retry, got %+v", res)
			}
			fx.assertZeroStateDirSideEffects(t)
		})
	}
}

func TestProbeOMLXAttachLoopbackTinyWindowRetryAndDeadlineCap(t *testing.T) {
	for _, tc := range []struct {
		budget time.Duration
		runs   int
	}{
		{budget: 1 * time.Millisecond, runs: 40},
		{budget: 5 * time.Millisecond, runs: 40},
		{budget: 50 * time.Millisecond, runs: 10},
		{budget: 100 * time.Millisecond, runs: 10},
		{budget: 200 * time.Millisecond, runs: 10},
	} {
		t.Run("configured_budget_"+tc.budget.String(), func(t *testing.T) {
			wantSpan := tc.budget - (tc.budget / 3)
			for i := 0; i < tc.runs; i++ {
				var attemptDeadlines [2]time.Time
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if dl, ok := req.Context().Deadline(); ok && attempt >= 1 && attempt <= 2 {
							attemptDeadlines[attempt-1] = dl
						}
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
					},
				}
				outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://127.0.0.1:18451", tc.budget, &http.Client{Transport: rt})
				if outcome.status != OMLXProbeHealthy || attempts != 2 {
					t.Fatalf("run %d (%s): outcome=%+v attempts=%d, want healthy in 2 attempts", i, tc.budget, outcome, attempts)
				}
				for idx, dl := range attemptDeadlines {
					if dl.IsZero() {
						t.Fatalf("run %d: missing deadline on attempt %d", i, idx+1)
					}
				}
				if gotSpan := attemptDeadlines[1].Sub(attemptDeadlines[0]); gotSpan != wantSpan {
					t.Fatalf("run %d (%s): attempt deadline span = %s, want exact %s", i, tc.budget, gotSpan, wantSpan)
				}
			}
		})
		t.Run("parent_deadline_"+tc.budget.String(), func(t *testing.T) {
			for i := 0; i < tc.runs; i++ {
				var attemptDeadlines [2]time.Time
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if dl, ok := req.Context().Deadline(); ok && attempt >= 1 && attempt <= 2 {
							attemptDeadlines[attempt-1] = dl
						}
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
					},
				}
				parentCtx, cancel := context.WithTimeout(context.Background(), tc.budget)
				parentDeadline, _ := parentCtx.Deadline()
				outcome, attempts := probeOMLXAttachLoopback(parentCtx, "http://127.0.0.1:18451", tc.budget, &http.Client{Transport: rt})
				cancel()
				if outcome.status != OMLXProbeHealthy || attempts != 2 {
					t.Fatalf("run %d (%s): outcome=%+v attempts=%d, want healthy in 2 attempts", i, tc.budget, outcome, attempts)
				}
				for idx, dl := range attemptDeadlines {
					if dl.IsZero() {
						t.Fatalf("run %d: missing deadline on attempt %d", i, idx+1)
					}
					if dl.After(parentDeadline) {
						t.Fatalf("run %d: attempt %d deadline %v exceeded probe cap %v by %s", i, idx+1, dl, parentDeadline, dl.Sub(parentDeadline))
					}
				}
			}
		})
	}
}
