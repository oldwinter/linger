package localmodels

import (
	"bufio"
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
	"testing/synctest"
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
				synctest.Test(t, func(t *testing.T) {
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
			})
		}
	})

	t.Run("b_econnrefused_selects_managed_fallback", func(t *testing.T) {
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				return nil, &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				}
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 500*time.Millisecond, nil))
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
		synctest.Test(t, func(t *testing.T) {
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
	})

	t.Run("d_503_then_200_attaches_without_duplicate_managed_launch", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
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
				synctest.Test(t, func(t *testing.T) {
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
			})
		}
	})

	t.Run("f_consecutive_timeout_fails_safe_without_spawning_managed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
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
	})

	t.Run("g_consecutive_503_fails_safe_without_spawning_managed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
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
	})

	t.Run("h_401_and_403_fail_safe_immediately", func(t *testing.T) {
		for _, statusCode := range []int{http.StatusUnauthorized, http.StatusForbidden} {
			t.Run(strconv.Itoa(statusCode), func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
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
				synctest.Test(t, func(t *testing.T) {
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
			})
		}
	})

	t.Run("l_auto_start_disabled_after_econnrefused_has_zero_side_effects", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			rt := &scriptedOMLXRoundTripper{
				fn: func(_ int, req *http.Request) (*http.Response, error) {
					assertUnauthenticatedProbeRequest(t, req)
					return nil, &net.OpError{
						Op:   "dial",
						Net:  "tcp",
						Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451},
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					}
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
		synctest.Test(t, func(t *testing.T) {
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
	})

	t.Run("j_cancel_during_backoff_exits_immediately_without_second_probe", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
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
	})

	t.Run("k_explicit_probe_timeout_honored_as_total_cap", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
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
			if elapsed > budget {
				t.Fatalf("ProbeTimeout=120ms was not honored as total cap: elapsed=%s", elapsed)
			}
			fx.assertZeroStateDirSideEffects(t)
		})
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
		synctest.Test(t, func(t *testing.T) {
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
	})
}

func TestProbeOMLXHealthLoopbackClassification(t *testing.T) {
	if outcome := probeOMLXHealthLoopback(context.Background(), "http://192.168.1.10:8000", 50*time.Millisecond, nil); outcome.status != OMLXProbeInvalidEndpoint {
		t.Fatalf("non-loopback outcome = %+v, want %q", outcome, OMLXProbeInvalidEndpoint)
	}
	v4Addr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451}
	if !isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp", Addr: v4Addr, Err: os.NewSyscallError("connectex", wsaeConnRefused)}, "windows") {
		t.Fatal("expected Windows WSAECONNREFUSED (10061) with loopback TCPAddr to classify as connection refused")
	}
	if !isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp4", Addr: v4Addr, Err: os.NewSyscallError("connectex", windowsErrorConnectionRefused)}, "windows") {
		t.Fatal("expected Windows ERROR_CONNECTION_REFUSED (1225) with loopback TCPAddr to classify as connection refused")
	}
	if isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connectex", wsaeConnRefused)}, "windows") {
		t.Fatal("addressless dial OpError must not classify as dial connection refused")
	}
	if isOMLXProbeConnRefusedForOS(&net.OpError{Op: "dial", Net: "tcp6", Addr: v4Addr, Err: os.NewSyscallError("connectex", wsaeConnRefused)}, "windows") {
		t.Fatal("cross-family tcp6 dial OpError with IPv4 TCPAddr must not classify as dial connection refused")
	}
	if isOMLXProbeConnRefusedForOS(&net.OpError{Op: "read", Net: "tcp", Addr: v4Addr, Err: os.NewSyscallError("wsarecv", wsaeConnRefused)}, "windows") {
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
		t.Setenv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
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
		t.Setenv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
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

type testStringNetAddr struct {
	network string
	addr    string
}

func (a testStringNetAddr) Network() string { return a.network }
func (a testStringNetAddr) String() string  { return a.addr }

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

type cancelOn101Body struct {
	io.ReadCloser
	cancel    context.CancelFunc
	readCalls atomic.Int32
}

func (b *cancelOn101Body) Read(p []byte) (int, error) {
	b.readCalls.Add(1)
	b.cancel()
	return b.ReadCloser.Read(p)
}

func (b *cancelOn101Body) Close() error {
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}

type cancelAfter101RoundTripper struct {
	base           *http.Transport
	cancel         context.CancelFunc
	headersHandled chan struct{}
	body           atomic.Pointer[cancelOn101Body]
}

func (rt *cancelAfter101RoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := rt.base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusSwitchingProtocols && resp.Body != nil {
		wrapped := &cancelOn101Body{ReadCloser: resp.Body, cancel: rt.cancel}
		rt.body.Store(wrapped)
		resp.Body = wrapped
		select {
		case <-rt.headersHandled:
		default:
			close(rt.headersHandled)
		}
	}
	return resp, nil
}

func TestDiscoverOrCreateOMLXBackendProtocolSwitchDoesNotBlock(t *testing.T) {
	runUpgradeCase := func(t *testing.T, cancelAfterHeaders bool) {
		t.Helper()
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

		var rt http.RoundTripper
		var cancelRT *cancelAfter101RoundTripper
		if cancelAfterHeaders {
			tr := http.DefaultTransport.(*http.Transport).Clone()
			tr.Proxy = nil
			tr.DisableKeepAlives = true
			tr.DialContext = dialOMLXDiscoveryLoopback(900*time.Millisecond, nil)
			defer tr.CloseIdleConnections()
			cancelRT = &cancelAfter101RoundTripper{
				base:           tr,
				cancel:         cancel,
				headersHandled: make(chan struct{}),
			}
			rt = cancelRT
		}

		var releasedByWatchdog atomic.Bool
		watchdog := time.AfterFunc(5*time.Second, func() {
			releasedByWatchdog.Store(true)
			closeRelease()
		})
		defer watchdog.Stop()

		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(rt, 900*time.Millisecond, nil))
		watchdog.Stop()
		if releasedByWatchdog.Load() {
			t.Fatal("HTTP 101 upgrade blocked probe past budget until server handler exited")
		}
		closeRelease()

		if cancelRT != nil {
			select {
			case <-cancelRT.headersHandled:
			default:
				t.Fatal("expected client transport to observe HTTP 101 response headers")
			}
			if !errors.Is(ctx.Err(), context.Canceled) {
				t.Fatalf("ctx.Err() = %v, want context.Canceled after closing 101 body", ctx.Err())
			}
			if wrapped := cancelRT.body.Load(); wrapped == nil || wrapped.readCalls.Load() != 0 {
				var reads int32
				if wrapped != nil {
					reads = wrapped.readCalls.Load()
				}
				t.Fatalf("101 response body Read() calls = %d, want 0", reads)
			}
		}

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
		runUpgradeCase(t, false)
	})
	t.Run("cancelled_after_101_headers", func(t *testing.T) {
		runUpgradeCase(t, true)
	})
	t.Run("cancelled_before_101_headers", func(t *testing.T) {
		requestArrived := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(release) }) }

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			select {
			case <-requestArrived:
			default:
				close(requestArrived)
			}
			<-release
			w.Header().Set("Connection", "Upgrade")
			w.Header().Set("Upgrade", "test")
			w.WriteHeader(http.StatusSwitchingProtocols)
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
		go func() {
			select {
			case <-requestArrived:
				cancel()
			case <-release:
			}
		}()

		res, err := DiscoverOrCreateOMLXBackend(ctx, fx.options(nil, 2*time.Second, nil))
		closeRelease()
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
		}
		if errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("pre-header canceled error %v must not match ErrOMLXAttachEndpointUnavailable", err)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero backend on pre-header cancel, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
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
			{name: "200_xml_header", status: http.StatusOK, contentType: "text/xml; charset=utf-8", wantRead: false, wantStatus: OMLXProbeUnexpectedHTML},
			{name: "200_svg_xml_header", status: http.StatusOK, contentType: "image/svg+xml", wantRead: false, wantStatus: OMLXProbeUnexpectedHTML},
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
			synctest.Test(t, func(t *testing.T) {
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
		})
	}
}

func TestProbeOMLXAttachLoopbackTinyWindowRetryAndDeadlineCap(t *testing.T) {
	for _, tc := range []struct {
		budget    time.Duration
		wantSleep time.Duration
	}{
		{budget: 1 * time.Millisecond, wantSleep: 0},
		{budget: 2 * time.Millisecond, wantSleep: 0},
		{budget: 3 * time.Millisecond, wantSleep: 0},
		{budget: 4 * time.Millisecond, wantSleep: 0},
		{budget: 5 * time.Millisecond, wantSleep: 0},
		{budget: 35 * time.Millisecond, wantSleep: 0},
		{budget: 36 * time.Millisecond, wantSleep: 2 * time.Millisecond},
		{budget: 50 * time.Millisecond, wantSleep: 50 * time.Millisecond / 18},
		{budget: 100 * time.Millisecond, wantSleep: 100 * time.Millisecond / 18},
		{budget: 200 * time.Millisecond, wantSleep: 200 * time.Millisecond / 18},
	} {
		t.Run("configured_budget_"+tc.budget.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				wantSpan := tc.budget - (tc.budget / 3)
				start := time.Now()
				var attemptDeadlines [2]time.Time
				var attemptStarts [2]time.Time
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt >= 1 && attempt <= 2 {
							attemptStarts[attempt-1] = time.Now()
							if dl, ok := req.Context().Deadline(); ok {
								attemptDeadlines[attempt-1] = dl
							}
						}
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
					},
				}
				outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://127.0.0.1:18451", tc.budget, &http.Client{Transport: rt})
				if outcome.status != OMLXProbeHealthy || attempts != 2 {
					t.Fatalf("(%s): outcome=%+v attempts=%d, want healthy in 2 attempts", tc.budget, outcome, attempts)
				}
				for idx, dl := range attemptDeadlines {
					if dl.IsZero() {
						t.Fatalf("missing deadline on attempt %d", idx+1)
					}
				}
				if gotSpan := attemptDeadlines[1].Sub(attemptDeadlines[0]); gotSpan != wantSpan {
					t.Fatalf("(%s): attempt deadline span = %s, want exact %s", tc.budget, gotSpan, wantSpan)
				}
				if gotCap := attemptDeadlines[1].Sub(start); gotCap != tc.budget {
					t.Fatalf("(%s): attempt 2 deadline offset = %s, want exact %s", tc.budget, gotCap, tc.budget)
				}
				if gotSleep := attemptStarts[1].Sub(attemptStarts[0]); gotSleep != tc.wantSleep {
					t.Fatalf("(%s): retry backoff sleep = %s, want %s", tc.budget, gotSleep, tc.wantSleep)
				}
			})
		})
		t.Run("parent_deadline_"+tc.budget.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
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
				defer cancel()
				parentDeadline, _ := parentCtx.Deadline()
				outcome, attempts := probeOMLXAttachLoopback(parentCtx, "http://127.0.0.1:18451", 0, &http.Client{Transport: rt})
				if outcome.status != OMLXProbeHealthy || attempts != 2 {
					t.Fatalf("(%s): outcome=%+v attempts=%d, want healthy in 2 attempts", tc.budget, outcome, attempts)
				}
				for idx, dl := range attemptDeadlines {
					if dl.IsZero() {
						t.Fatalf("missing deadline on attempt %d", idx+1)
					}
					if dl.After(parentDeadline) {
						t.Fatalf("attempt %d deadline %v exceeded probe cap %v by %s", idx+1, dl, parentDeadline, dl.Sub(parentDeadline))
					}
				}
			})
		})
	}

	t.Run("real_clock_1ms_safe_expiration_and_deadline_cap", func(t *testing.T) {
		const budget = 1 * time.Millisecond
		for i := 0; i < 20; i++ {
			var mu sync.Mutex
			var observedDeadlines []time.Time
			var secondServedAt time.Time
			rt := &scriptedOMLXRoundTripper{
				fn: func(attempt int, req *http.Request) (*http.Response, error) {
					if dl, ok := req.Context().Deadline(); ok {
						mu.Lock()
						observedDeadlines = append(observedDeadlines, dl)
						mu.Unlock()
					}
					if attempt == 1 {
						return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
					}
					mu.Lock()
					secondServedAt = time.Now()
					mu.Unlock()
					return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
				},
			}
			parentCtx, cancel := context.WithTimeout(context.Background(), budget)
			parentDeadline, _ := parentCtx.Deadline()
			outcome, attempts := probeOMLXAttachLoopback(parentCtx, "http://127.0.0.1:18451", budget, &http.Client{Transport: rt})
			cancel()
			if attempts < 0 || attempts > 2 {
				t.Fatalf("run %d: unexpected attempts=%d", i, attempts)
			}
			mu.Lock()
			dls := append([]time.Time(nil), observedDeadlines...)
			served := secondServedAt
			mu.Unlock()
			for idx, dl := range dls {
				if dl.After(parentDeadline) {
					t.Fatalf("run %d: attempt %d deadline %v exceeded parentDeadline %v", i, idx+1, dl, parentDeadline)
				}
			}
			switch outcome.status {
			case OMLXProbeHealthy:
				if attempts != 2 || !served.Before(parentDeadline) {
					t.Fatalf("run %d: healthy outcome accepted outside budget (attempts=%d served=%v deadline=%v)", i, attempts, served, parentDeadline)
				}
			case OMLXProbeCanceled, OMLXProbeTimeout, OMLXProbeBusyStatus:
			default:
				t.Fatalf("run %d: unexpected real-clock 1ms outcome=%+v attempts=%d", i, outcome, attempts)
			}
		}
	})
}

type delayedEOFBody struct {
	ctx     context.Context
	payload string
	done    bool
}

func (b *delayedEOFBody) Read(p []byte) (int, error) {
	if b.done {
		return 0, io.EOF
	}
	<-b.ctx.Done()
	b.done = true
	n := copy(p, b.payload)
	return n, io.EOF
}

func (b *delayedEOFBody) Close() error {
	return nil
}

func TestDiscoverOrCreateOMLXBackendR2RegressionSuite(t *testing.T) {
	t.Run("p2_1_long_html_comments_truncated_preambles_fragments_and_xhtml_rejected", func(t *testing.T) {
		cases := []struct {
			name string
			body string
		}{
			{
				name: "comment_exceeds_sample_window",
				body: "<!--" + strings.Repeat("A", 4096) + "--><!doctype html><title>Local</title>",
			},
			{
				name: "comment_ends_at_exact_cap_before_doctype",
				body: "<!--" + strings.Repeat("A", 4089) + "--><!doctype html><title>Local</title>",
			},
			{
				name: "comment_ends_with_single_angle_bracket_at_cap",
				body: "<!--" + strings.Repeat("A", 4088) + "--><!doctype html><title>Local</title>",
			},
			{
				name: "comment_ends_with_partial_doctype_at_cap_4084",
				body: "<!--" + strings.Repeat("A", 4084) + "--><!doctype html><title>Local</title>",
			},
			{
				name: "comment_ends_with_doctype_whitespace_partial_html_token",
				body: "<!--" + strings.Repeat("A", 4077) + "--><!doctype html><title>Local</title>",
			},
			{
				name: "comment_ends_with_partial_bom_at_cap",
				body: "<!--" + strings.Repeat("A", 4087) + "-->\xef\xbb\xbf<!doctype html><title>Local</title>",
			},
			{
				name: "whitespace_exceeds_sample_window_before_doctype",
				body: strings.Repeat(" ", 4096) + "<!doctype html><title>Local</title>",
			},
			{
				name: "abrupt_empty_comment_before_doctype_and_later_comment",
				body: "<!--><!doctype html><!-- trailing -->ok",
			},
			{
				name: "bang_closed_comment_before_doctype_and_later_comment",
				body: "<!-- header --!><!doctype html><!-- trailing -->ok",
			},
			{
				name: "comment_followed_by_head_without_html_tag",
				body: "<!-- main --><head><title>Local server</title></head><body>App</body>",
			},
			{
				name: "body_fragment_without_doctype_or_html",
				body: "<body><h1>Local server</h1></body>",
			},
			{
				name: "xml_declaration_followed_by_xhtml_plain_text",
				body: `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Local</title></head><body>App</body></html>`,
			},
			{
				name: "xml_declaration_followed_by_xhtml_root_without_doctype",
				body: `<?xml version="1.0" encoding="utf-8"?>` + "\n" + `<html xmlns="http://www.w3.org/1999/xhtml"><body>App</body></html>`,
			},
			{
				name: "xml_declaration_followed_by_namespaced_xhtml_root",
				body: `<?xml version="1.0" encoding="utf-8"?><xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>App</xhtml:body></xhtml:html>`,
			},
			{
				name: "unclosed_xml_declaration_exceeds_sample_window",
				body: `<?xml version="1.0" ` + strings.Repeat(" ", 4096) + `?><html xmlns="http://www.w3.org/1999/xhtml"></html>`,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "text/plain")
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(tc.body))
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
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				settingsRaw, err := json.Marshal(map[string]any{
					"server": map[string]any{"host": "127.0.0.1", "port": port},
					"auth":   map[string]any{"api_key": "sk-user-external"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
					t.Fatal(err)
				}
				fx.settingsRaw = settingsRaw

				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 0, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedHTML || probeErr.Attempts != 1 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
					t.Fatalf("expected zero backend on %s, got %+v", tc.name, res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}
	})

	t.Run("p2_2_late_healthy_response_after_deadline_rejected_and_in_budget_retry_preserved", func(t *testing.T) {
		t.Run("transport_returns_200_after_attempt_ctx_done", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", "busy"), nil
						}
						<-req.Context().Done()
						return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 5*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 2 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("body_read_finishes_after_attempt_ctx_done", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", "busy"), nil
						}
						hdr := make(http.Header)
						hdr.Set("Content-Type", "text/plain")
						return &http.Response{
							StatusCode: http.StatusOK,
							Status:     "200 OK",
							Header:     hdr,
							Body:       &delayedEOFBody{ctx: req.Context(), payload: "ok"},
							Request:    req,
						}, nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 5*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 2 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("attempt1_late_200_retries_while_total_deadline_permits", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							<-req.Context().Done()
							return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
					},
				}
				outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://127.0.0.1:18451", 90*time.Millisecond, &http.Client{Transport: rt})
				if outcome.status != OMLXProbeHealthy || attempts != 2 {
					t.Fatalf("outcome=%+v attempts=%d, want healthy on attempt 2 while total budget remains", outcome, attempts)
				}
			})
		})

		t.Run("attempt1_late_200_past_total_deadline_does_not_retry", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							time.Sleep(100 * time.Millisecond)
							return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
					},
				}
				outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://127.0.0.1:18451", 90*time.Millisecond, &http.Client{Transport: rt})
				if outcome.status != OMLXProbeTimeout || attempts != 1 {
					t.Fatalf("outcome=%+v attempts=%d, want timeout after 1 attempt when total deadline already elapsed", outcome, attempts)
				}
			})
		})

		t.Run("parent_deadline_expiry_during_late_200_reports_caller_deadline", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				parentCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
				defer cancel()
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", "busy"), nil
						}
						<-req.Context().Done()
						return makeOMLXHTTPResponse(req, http.StatusOK, "text/plain", "ok"), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(parentCtx, fx.options(rt, 90*time.Millisecond, nil))
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("err = %v, want context.DeadlineExceeded (res=%+v)", err, res)
				}
				if errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("caller deadline error %v must not masquerade as ErrOMLXAttachEndpointUnavailable", err)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("live_http_server_late_body_never_accepted", func(t *testing.T) {
			for _, budget := range []time.Duration{3 * time.Millisecond, 5 * time.Millisecond} {
				for trial := 0; trial < 40; trial++ {
					var first atomic.Pointer[time.Time]
					srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						w.Header().Set("Content-Type", "text/plain")
						now := time.Now()
						if first.CompareAndSwap(nil, &now) {
							w.WriteHeader(http.StatusServiceUnavailable)
							return
						}
						w.Header().Set("Content-Length", "2")
						w.WriteHeader(http.StatusOK)
						if flusher, ok := w.(http.Flusher); ok {
							flusher.Flush()
						}
						time.Sleep(time.Until(first.Load().Add(budget)))
						_, _ = w.Write([]byte("ok"))
					}))
					out, _ := probeOMLXAttachLoopback(context.Background(), srv.URL, budget, nil)
					srv.Close()
					if out.status == OMLXProbeHealthy {
						t.Fatalf("budget %s trial %d: accepted a late body after absolute probe deadline", budget, trial)
					}
				}
			}
		})
	})

	t.Run("p2_3_joined_timeout_and_non_dial_or_mixed_refusal_never_fall_back_to_managed", func(t *testing.T) {
		targetAddr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451}
		dialTimeout := &net.OpError{Op: "dial", Net: "tcp", Addr: targetAddr, Err: syscall.ETIMEDOUT}
		readRefused := &net.OpError{Op: "read", Net: "tcp", Addr: targetAddr, Err: syscall.ECONNREFUSED}
		dialRefused := &net.OpError{Op: "dial", Net: "tcp", Addr: targetAddr, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
		readReset := &net.OpError{Op: "read", Net: "tcp", Addr: targetAddr, Err: syscall.ECONNRESET}
		nestedDialOverReadRefused := &net.OpError{Op: "dial", Net: "tcp", Addr: targetAddr, Err: readRefused}
		for _, tc := range []struct {
			name       string
			err        error
			wantStatus OMLXProbeStatus
			wantCalls  int32
		}{
			{
				name:       "dial_timeout_joined_with_read_refused",
				err:        errors.Join(dialTimeout, readRefused),
				wantStatus: OMLXProbeTimeout,
				wantCalls:  2,
			},
			{
				name:       "read_refused_joined_with_dial_timeout",
				err:        errors.Join(readRefused, dialTimeout),
				wantStatus: OMLXProbeTimeout,
				wantCalls:  2,
			},
			{
				name:       "dial_refused_joined_with_dial_timeout_mixed_outcome",
				err:        errors.Join(dialRefused, dialTimeout),
				wantStatus: OMLXProbeTimeout,
				wantCalls:  2,
			},
			{
				name:       "dial_refused_joined_with_read_reset_mixed_outcome",
				err:        errors.Join(dialRefused, readReset),
				wantStatus: OMLXProbeConnReset,
				wantCalls:  2,
			},
			{
				name:       "dial_refused_joined_with_read_refused_mixed_outcome",
				err:        errors.Join(dialRefused, readRefused),
				wantStatus: OMLXProbeUnexpectedResponse,
				wantCalls:  1,
			},
			{
				name:       "nested_dial_op_wrapping_read_op_refused",
				err:        nestedDialOverReadRefused,
				wantStatus: OMLXProbeUnexpectedResponse,
				wantCalls:  1,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					fx := newOMLXDiscoveryFixture(t, "fixture")
					rt := &scriptedOMLXRoundTripper{
						fn: func(_ int, req *http.Request) (*http.Response, error) {
							assertUnauthenticatedProbeRequest(t, req)
							return nil, tc.err
						},
					}
					res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, nil))
					if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
						t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
					}
					var probeErr *OMLXAttachProbeError
					if !errors.As(err, &probeErr) || probeErr.Status != tc.wantStatus || probeErr.Attempts != int(tc.wantCalls) {
						t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
					}
					if got := rt.calls.Load(); got != tc.wantCalls {
						t.Fatalf("probe calls = %d, want %d", got, tc.wantCalls)
					}
					if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
						t.Fatalf("expected zero backend (no managed fallback), got %+v", res)
					}
					fx.assertZeroStateDirSideEffects(t)
				})
			})
		}

		// When all joined branches are genuine dial refusals matching the probed target,
		// managed fallback remains eligible.
		joinedMatchingIPv4Refused := errors.Join(
			&net.OpError{Op: "dial", Net: "tcp4", Addr: targetAddr, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)},
			&net.OpError{Op: "dial", Net: "tcp", Addr: targetAddr, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)},
		)
		fx := newOMLXDiscoveryFixture(t, "fixture")
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				return nil, joinedMatchingIPv4Refused
			},
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 500*time.Millisecond, nil))
		if err != nil {
			t.Fatalf("unexpected error when all branches are matching dial refusals: %v", err)
		}
		if res.Mode != OMLXDiscoveryManaged || res.Backend == nil || rt.calls.Load() != 1 {
			t.Fatalf("expected managed fallback in 1 call on matching joined dial refusal, got res=%+v calls=%d", res, rt.calls.Load())
		}
	})

	t.Run("p3_4_windows_bare_shim_deferred_across_candidates_and_direct_wrappers", func(t *testing.T) {
		t.Setenv("PATHEXT", ".CMD;.EXE")
		homeDir := t.TempDir()
		appDir := t.TempDir()
		dirA := t.TempDir()
		dirB := t.TempDir()

		bareApp := filepath.Join(appDir, "omlx-cli")
		if err := os.WriteFile(bareApp, []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		bareWrapper := filepath.Join(homeDir, ".omlx", "bin", "omlx")
		if err := os.MkdirAll(filepath.Dir(bareWrapper), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(bareWrapper, []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		barePathCLI := filepath.Join(dirA, "omlx-cli")
		if err := os.WriteFile(barePathCLI, []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		winExeB := filepath.Join(dirB, "omlx.exe")
		if err := os.WriteFile(winExeB, []byte("MZ"), 0o644); err != nil {
			t.Fatal(err)
		}

		// Bare app CLI, bare home wrapper, and bare dirA/omlx-cli must all defer to dirB/omlx.exe.
		if got := resolveOMLXBinaryPathWithAppForOS("", homeDir, bareApp, dirA+";"+dirB, "windows"); got != winExeB {
			t.Fatalf("resolveOMLXBinaryPathWithAppForOS(windows) = %q, want runnable %q", got, winExeB)
		}
		if resolved, bare := lookupOMLXCandidatesInPathForOS([]string{"omlx-cli", "omlx"}, dirA+";"+dirB, "windows"); resolved != winExeB || bare != "" {
			t.Fatalf("lookupOMLXCandidatesInPathForOS(windows) = (%q, %q), want (%q, \"\")", resolved, bare, winExeB)
		}

		// When home wrapper has a PATHEXT companion (.cmd), it still wins over PATH.
		wrapperCmd := bareWrapper + ".cmd"
		if err := os.WriteFile(wrapperCmd, []byte("@echo off\r\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := resolveOMLXBinaryPathWithAppForOS("", homeDir, bareApp, dirA+";"+dirB, "windows"); got != wrapperCmd {
			t.Fatalf("resolveOMLXBinaryPathWithAppForOS(windows wrapper .cmd) = %q, want %q", got, wrapperCmd)
		}
		if err := os.Remove(wrapperCmd); err != nil {
			t.Fatal(err)
		}

		// When no runnable PATHEXT candidate exists anywhere, bare fallback preserves stage priority.
		if got := resolveOMLXBinaryPathWithAppForOS("", homeDir, "", dirA, "windows"); got != bareWrapper {
			t.Fatalf("resolveOMLXBinaryPathWithAppForOS(windows bare wrapper fallback) = %q, want %q", got, bareWrapper)
		}
		if got := resolveOMLXBinaryPathWithAppForOS("", "", "", dirA, "windows"); got != barePathCLI {
			t.Fatalf("resolveOMLXBinaryPathWithAppForOS(windows bare PATH fallback) = %q, want %q", got, barePathCLI)
		}
	})
}

func TestDiscoverOrCreateOMLXBackendMarkupRefusalAndBudgetInvariants(t *testing.T) {
	t.Run("structural_markup_and_xml_media_types_never_attach", func(t *testing.T) {
		const xmlDecl = `<?xml version="1.0"?>`
		type markupCase struct {
			name         string
			contentTypes []string
			body         string
		}
		cases := []markupCase{
			{
				name:         "button_fragment_plain_text",
				contentTypes: []string{"text/plain"},
				body:         `<button type="button">Continue</button>`,
			},
			{
				name:         "button_fragment_sniffed_content_type",
				contentTypes: nil,
				body:         `<button type="button">Continue</button>`,
			},
			{
				name:         "comment_input_div_fragment",
				contentTypes: []string{"text/plain"},
				body:         `<!-- main --><input type="text"><div>Local</div>`,
			},
			{
				name:         "textarea_fragment",
				contentTypes: []string{"text/plain; charset=utf-8"},
				body:         `<textarea rows="3">Local</textarea>`,
			},
			{
				name:         "address_fragment",
				contentTypes: []string{"text/plain"},
				body:         `<address>127.0.0.1</address>`,
			},
			{
				name:         "svg_fragment",
				contentTypes: []string{"text/plain"},
				body:         `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`,
			},
			{
				name:         "xml_decl_namespaced_doctype_xhtml",
				contentTypes: []string{"text/plain"},
				body:         `<?xml version="1.0"?><!DOCTYPE xhtml:html><xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>Local</xhtml:body></xhtml:html>`,
			},
			{
				name:         "detect_content_type_xml_omitted_header",
				contentTypes: nil,
				body:         `<?xml version="1.0"?><status>ok</status>`,
			},
			{
				name:         "control_chars_vtab_nbsp_bom_before_tag",
				contentTypes: []string{"text/plain"},
				body:         "\x00\v\f\t\r\n\xc2\xa0\xef\xbb\xbf<button>Continue</button>",
			},
			{
				name:         "utf16le_bom_html_fragment",
				contentTypes: []string{"application/octet-stream"},
				body:         "\xff\xfe<\x00b\x00u\x00t\x00t\x00o\x00n\x00>\x00",
			},
			{
				name:         "utf16be_bom_html_fragment",
				contentTypes: []string{"application/octet-stream"},
				body:         "\xfe\xff\x00<\x00b\x00u\x00t\x00t\x00o\x00n\x00>",
			},
			{
				name:         "partial_utf8_bom_1byte_at_4096_cap",
				contentTypes: []string{"text/plain"},
				body:         strings.Repeat(" ", maxOMLXAttachProbeBodyBytes-1) + "\xef\xbb\xbf<html></html>",
			},
			{
				name:         "partial_utf8_bom_2bytes_at_4096_cap",
				contentTypes: []string{"text/plain"},
				body:         strings.Repeat(" ", maxOMLXAttachProbeBodyBytes-2) + "\xef\xbb\xbf<html></html>",
			},
			{
				name:         "media_type_text_xml_with_non_markup_body",
				contentTypes: []string{"text/xml; charset=utf-8"},
				body:         "ok",
			},
			{
				name:         "media_type_application_xml_with_non_markup_body",
				contentTypes: []string{"application/xml"},
				body:         "ok",
			},
			{
				name:         "media_type_svg_plus_xml_with_non_markup_body",
				contentTypes: []string{"image/svg+xml"},
				body:         "ok",
			},
			{
				name:         "media_type_malformed_charset_quote",
				contentTypes: []string{`text/html; charset="utf-8`},
				body:         "ok",
			},
			{
				name:         "multiple_content_type_headers_second_is_html",
				contentTypes: []string{"text/plain", "application/xhtml+xml"},
				body:         "ok",
			},
		}
		for n := 1; n <= 10; n++ {
			cases = append(cases,
				markupCase{
					name:         fmt.Sprintf("xml_decl_namespace_split_at_cap_n_%d", n),
					contentTypes: []string{"text/plain"},
					body: xmlDecl + strings.Repeat(" ", maxOMLXAttachProbeBodyBytes-len(xmlDecl)-n) +
						`<xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>Local</xhtml:body></xhtml:html>`,
				},
				markupCase{
					name:         fmt.Sprintf("whitespace_namespace_split_at_cap_n_%d", n),
					contentTypes: []string{"text/plain"},
					body: strings.Repeat(" ", maxOMLXAttachProbeBodyBytes-n) +
						`<xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"><xhtml:body>Local</xhtml:body></xhtml:html>`,
				},
			)
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					for idx, ct := range tc.contentTypes {
						if idx == 0 {
							w.Header().Set("Content-Type", ct)
						} else {
							w.Header().Add("Content-Type", ct)
						}
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(tc.body))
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
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				settingsRaw, err := json.Marshal(map[string]any{
					"server": map[string]any{"host": "127.0.0.1", "port": port},
					"auth":   map[string]any{"api_key": "sk-user-external"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
					t.Fatal(err)
				}
				fx.settingsRaw = settingsRaw

				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 0, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedHTML || probeErr.HTTPStatus != http.StatusOK || probeErr.Attempts != 1 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
					t.Fatalf("expected zero backend on %s, got %+v", tc.name, res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}

		// Positive controls: empty body, whitespace-only short body, plain-text ok,
		// UTF-8 BOM JSON, and oversized >4 KiB JSON still attach in one request.
		for _, okCase := range []struct {
			name        string
			contentType string
			body        string
		}{
			{name: "empty", contentType: "", body: ""},
			{name: "short_whitespace", contentType: "text/plain", body: "  \r\n\t "},
			{name: "plain_ok", contentType: "text/plain", body: "ok\n"},
			{name: "bom_json", contentType: "application/json", body: "\xef\xbb\xbf" + `{"status":"ok"}`},
			{name: "oversized_json", contentType: "application/json", body: `{"status":"ok","pad":"` + strings.Repeat("z", 8192) + `"}`},
		} {
			t.Run("healthy_control_"+okCase.name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					if okCase.contentType != "" {
						w.Header().Set("Content-Type", okCase.contentType)
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(okCase.body))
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
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				settingsRaw, err := json.Marshal(map[string]any{
					"server": map[string]any{"host": "127.0.0.1", "port": port},
					"auth":   map[string]any{"api_key": "sk-user-external"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
					t.Fatal(err)
				}
				fx.settingsRaw = settingsRaw

				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 0, nil))
				if err != nil {
					t.Fatalf("healthy control %s failed: %v", okCase.name, err)
				}
				if res.Mode != OMLXDiscoveryAttached || res.Backend == nil {
					t.Fatalf("healthy control %s returned %+v, want attached", okCase.name, res)
				}
				fx.assertZeroManagedSubdirSideEffects(t)
			})
		}
	})

	t.Run("unproven_or_conflicting_refusal_branches_never_authorize_managed_fallback", func(t *testing.T) {
		targetV4Addr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451}
		targetV6Addr := &net.TCPAddr{IP: net.IPv6loopback, Port: 18451}
		good := &net.OpError{
			Op:   "dial",
			Net:  "tcp",
			Addr: targetV4Addr,
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}
		pathReadRefused := &os.PathError{
			Op:   "read",
			Path: "local",
			Err:  syscall.ECONNREFUSED,
		}
		for _, tc := range []struct {
			name string
			err  error
		}{
			{
				name: "addressless_tcp6_connect_refused",
				err: &net.OpError{
					Op:  "dial",
					Net: "tcp6",
					Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "addressless_tcp4_connect_refused",
				err: &net.OpError{
					Op:  "dial",
					Net: "tcp4",
					Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "addressless_tcp_connect_refused",
				err: &net.OpError{
					Op:  "dial",
					Net: "tcp",
					Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "cross_family_tcp6_net_with_ipv4_addr_on_ipv4_target",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: targetV4Addr,
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "ipv6_loopback_tcp6_refused_on_ipv4_target",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: targetV6Addr,
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "joined_valid_ipv4_and_addressless_tcp6_refused",
				err: errors.Join(
					good,
					&net.OpError{
						Op:  "dial",
						Net: "tcp6",
						Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				),
			},
			{
				name: "joined_valid_ipv4_and_ipv6_loopback_refused",
				err: errors.Join(
					good,
					&net.OpError{
						Op:   "dial",
						Net:  "tcp6",
						Addr: targetV6Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				),
			},
			{
				name: "mismatched_ipv4_loopback_127_0_0_2_on_127_0_0_1_target",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 2), Port: 18451},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "custom_addr_tcp6_network_with_ipv4_hostport",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: testStringNetAddr{network: "tcp6", addr: "127.0.0.1:18451"},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "custom_addr_ipv4_mapped_ipv6_on_ipv4_target",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: testStringNetAddr{network: "tcp", addr: "[::ffff:127.0.0.1]:18451"},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "ipv4_tcp_addr_with_unexpected_ipv6_zone",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451, Zone: "lo0"},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "typed_nil_tcp_addr_on_dial_op",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: (*net.TCPAddr)(nil),
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "unresolved_localhost_hostport_addr_on_dial_op",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: testStringNetAddr{network: "tcp", addr: "localhost:18451"},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "joined_good_then_path_read_refused",
				err:  errors.Join(good, pathReadRefused),
			},
			{
				name: "joined_path_read_refused_then_good",
				err:  errors.Join(pathReadRefused, good),
			},
			{
				name: "path_read_refused_alone",
				err:  pathReadRefused,
			},
			{
				name: "path_error_wrapping_good",
				err:  &os.PathError{Op: "read", Path: "local", Err: good},
			},
			{
				name: "bare_econnrefused_errno",
				err:  syscall.ECONNREFUSED,
			},
			{
				name: "fmt_wrapped_bare_econnrefused",
				err:  fmt.Errorf("read health: %w", syscall.ECONNREFUSED),
			},
			{
				name: "connect_syscall_without_tcp_dial_op",
				err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
			},
			{
				name: "tcp_dial_op_without_connect_syscall",
				err:  &net.OpError{Op: "dial", Net: "tcp", Addr: targetV4Addr, Err: syscall.ECONNREFUSED},
			},
			{
				name: "split_dial_and_connect_across_top_level_join",
				err: errors.Join(
					&net.OpError{Op: "dial", Net: "tcp", Addr: targetV4Addr, Err: syscall.ECONNREFUSED},
					os.NewSyscallError("connect", syscall.ECONNREFUSED),
				),
			},
			{
				name: "split_connect_and_bare_errno_inside_dial_op",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: targetV4Addr,
					Err:  errors.Join(syscall.ECONNREFUSED, os.NewSyscallError("connect", syscall.ECONNREFUSED)),
				},
			},
			{
				name: "inverted_connect_syscall_outside_dial_op",
				err: &os.SyscallError{
					Syscall: "connect",
					Err:     &net.OpError{Op: "dial", Net: "tcp", Addr: targetV4Addr, Err: syscall.ECONNREFUSED},
				},
			},
			{
				name: "udp_dial_with_connect_syscall",
				err: &net.OpError{
					Op:   "dial",
					Net:  "udp",
					Addr: targetV4Addr,
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "unix_dial_with_connect_syscall",
				err: &net.OpError{
					Op:   "dial",
					Net:  "unix",
					Addr: &net.UnixAddr{Name: "/tmp/omlx.sock", Net: "unix"},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "proxyconnect_op_wrapping_good",
				err: &net.OpError{
					Op:   "proxyconnect",
					Net:  "tcp",
					Addr: targetV4Addr,
					Err:  good,
				},
			},
			{
				name: "wrong_loopback_port_on_dial_addr",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3128},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "non_loopback_ip_on_dial_addr",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: &net.TCPAddr{IP: net.IPv4(10, 0, 0, 2), Port: 18451},
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "mismatched_loopback_family_on_dial_addr",
				err: &net.OpError{
					Op:   "dial",
					Net:  "tcp",
					Addr: targetV6Addr,
					Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
				},
			},
			{
				name: "mismatched_url_error_target",
				err: &url.Error{
					Op:  "Get",
					URL: "http://127.0.0.1:3128/health",
					Err: good,
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					fx := newOMLXDiscoveryFixture(t, "fixture")
					rt := &scriptedOMLXRoundTripper{
						fn: func(_ int, req *http.Request) (*http.Response, error) {
							assertUnauthenticatedProbeRequest(t, req)
							return nil, tc.err
						},
					}
					res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, map[string]string{
						OMLXAutoStartEnvKey: "true",
					}))
					if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
						t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
					}
					var probeErr *OMLXAttachProbeError
					if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedResponse || probeErr.Attempts != 1 {
						t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
					}
					if got := rt.calls.Load(); got != 1 {
						t.Fatalf("probe calls = %d, want 1", got)
					}
					if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
						t.Fatalf("expected zero backend (no managed fallback), got %+v", res)
					}
					fx.assertZeroStateDirSideEffects(t)
				})
			})
		}

		t.Run("ipv6_target_rejects_addressless_and_cross_family_refusals", func(t *testing.T) {
			for _, tc := range []struct {
				name string
				err  error
			}{
				{
					name: "addressless_tcp6",
					err: &net.OpError{
						Op:  "dial",
						Net: "tcp6",
						Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "cross_family_tcp4_net_with_ipv6_addr",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: targetV6Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "ipv4_addr_on_ipv6_target",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: targetV4Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "wrong_port_ipv6_addr",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp6",
						Addr: &net.TCPAddr{IP: net.IPv6loopback, Port: 3128},
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
			} {
				t.Run(tc.name, func(t *testing.T) {
					synctest.Test(t, func(t *testing.T) {
						fx := newOMLXDiscoveryFixture(t, "fixture")
						settingsRaw, err := json.Marshal(map[string]any{
							"server": map[string]any{"host": "::1", "port": 18451},
							"auth":   map[string]any{"api_key": "fixture"},
						})
						if err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
							t.Fatal(err)
						}
						fx.settingsRaw = settingsRaw

						rt := &scriptedOMLXRoundTripper{
							fn: func(_ int, req *http.Request) (*http.Response, error) {
								assertUnauthenticatedProbeRequest(t, req)
								return nil, tc.err
							},
						}
						res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 120*time.Millisecond, map[string]string{
							OMLXAutoStartEnvKey: "true",
						}))
						if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
							t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
						}
						var probeErr *OMLXAttachProbeError
						if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedResponse || probeErr.Attempts != 1 {
							t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
						}
						if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
							t.Fatalf("expected zero backend on %s, got %+v", tc.name, res)
						}
						fx.assertZeroStateDirSideEffects(t)
					})
				})
			}
		})

		t.Run("localhost_dual_stack_refusal_controls", func(t *testing.T) {
			for _, badCase := range []struct {
				name string
				err  error
			}{
				{
					name: "addressless_tcp6_on_localhost",
					err: &net.OpError{
						Op:  "dial",
						Net: "tcp6",
						Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "addressless_tcp4_on_localhost",
					err: &net.OpError{
						Op:  "dial",
						Net: "tcp4",
						Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "cross_family_tcp6_with_ipv4_addr_on_localhost",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp6",
						Addr: targetV4Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "cross_family_tcp4_with_ipv6_addr_on_localhost",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: targetV6Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "non_canonical_127_0_0_2_on_localhost",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 2), Port: 18451},
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "wrong_port_on_localhost",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 3128},
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					},
				},
				{
					name: "joined_valid_ipv6_and_addressless_tcp4_on_localhost",
					err: errors.Join(
						&net.OpError{
							Op:   "dial",
							Net:  "tcp6",
							Addr: targetV6Addr,
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
						&net.OpError{
							Op:  "dial",
							Net: "tcp4",
							Err: os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
					),
				},
				{
					name: "nested_conflicting_ipv4_wrapping_ipv6_dial_ops_on_localhost",
					err: &net.OpError{
						Op:   "dial",
						Net:  "tcp4",
						Addr: targetV4Addr,
						Err: &net.OpError{
							Op:   "dial",
							Net:  "tcp6",
							Addr: targetV6Addr,
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
					},
				},
			} {
				t.Run("reject_"+badCase.name, func(t *testing.T) {
					synctest.Test(t, func(t *testing.T) {
						rt := &scriptedOMLXRoundTripper{
							fn: func(_ int, req *http.Request) (*http.Response, error) {
								assertUnauthenticatedProbeRequest(t, req)
								return nil, badCase.err
							},
						}
						outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://localhost:18451", 120*time.Millisecond, &http.Client{Transport: rt})
						if outcome.status != OMLXProbeUnexpectedResponse || attempts != 1 {
							t.Fatalf("outcome=%+v attempts=%d, want %q in 1 attempt", outcome, attempts, OMLXProbeUnexpectedResponse)
						}
					})
				})
			}

			for _, okCase := range []struct {
				name string
				err  error
			}{
				{
					name: "dual_stack_tcp_addrs",
					err: errors.Join(
						&net.OpError{
							Op:   "dial",
							Net:  "tcp6",
							Addr: targetV6Addr,
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
						&net.OpError{
							Op:   "dial",
							Net:  "tcp4",
							Addr: targetV4Addr,
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
					),
				},
				{
					name: "dual_stack_parseable_hostport_addrs",
					err: errors.Join(
						&net.OpError{
							Op:   "dial",
							Net:  "tcp6",
							Addr: testStringNetAddr{network: "tcp6", addr: "[::1]:18451"},
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
						&net.OpError{
							Op:   "dial",
							Net:  "tcp4",
							Addr: testStringNetAddr{network: "tcp4", addr: "127.0.0.1:18451"},
							Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
						},
					),
				},
			} {
				t.Run("accept_"+okCase.name, func(t *testing.T) {
					synctest.Test(t, func(t *testing.T) {
						rt := &scriptedOMLXRoundTripper{
							fn: func(_ int, req *http.Request) (*http.Response, error) {
								assertUnauthenticatedProbeRequest(t, req)
								return nil, okCase.err
							},
						}
						outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://localhost:18451", 120*time.Millisecond, &http.Client{Transport: rt})
						if outcome.status != OMLXProbeConnRefused || attempts != 1 {
							t.Fatalf("outcome=%+v attempts=%d, want %q in 1 attempt", outcome, attempts, OMLXProbeConnRefused)
						}
					})
				})
			}

			// Single-family refusal on dual-stack localhost must fail closed because
			// the sibling loopback family could still host a live oMLX listener.
			v4Only := &net.OpError{
				Op:   "dial",
				Net:  "tcp4",
				Addr: targetV4Addr,
				Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
			}
			v6Only := &net.OpError{
				Op:   "dial",
				Net:  "tcp6",
				Addr: targetV6Addr,
				Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
			}
			if isOMLXProbeConnRefusedAtEndpointWithFamilies(v4Only, "http://localhost:18451/health", "darwin", true, true) {
				t.Fatal("single-family IPv4 refusal must not classify as confirmed refusal on dual-stack localhost")
			}
			if isOMLXProbeConnRefusedAtEndpointWithFamilies(v6Only, "http://localhost:18451/health", "darwin", true, true) {
				t.Fatal("single-family IPv6 refusal must not classify as confirmed refusal on dual-stack localhost")
			}
			if !isOMLXProbeConnRefusedAtEndpointWithFamilies(errors.Join(v4Only, v6Only), "http://localhost:18451/health", "darwin", true, true) {
				t.Fatal("dual-stack IPv4+IPv6 refusal must classify as confirmed refusal on dual-stack localhost")
			}
		})

		t.Run("real_closed_loopback_tcp_port_authorizes_managed_in_one_call", func(t *testing.T) {
			t.Run("host_127.0.0.1", func(t *testing.T) {
				closedPort := pickClosedLoopbackPortForFamilies(t, true, false)
				fx := newOMLXDiscoveryFixture(t, "fixture")
				settingsRaw, err := json.Marshal(map[string]any{
					"server": map[string]any{"host": "127.0.0.1", "port": closedPort},
					"auth":   map[string]any{"api_key": "fixture"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
					t.Fatal(err)
				}
				fx.settingsRaw = settingsRaw

				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 200*time.Millisecond, nil))
				if err != nil {
					t.Fatalf("closed IPv4 loopback TCP port (127.0.0.1) error = %v, want managed fallback", err)
				}
				if res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
					t.Fatalf("expected managed fallback on real closed IPv4 loopback port (127.0.0.1), got %+v", res)
				}
				fx.assertSettingsUntouched(t)
			})

			t.Run("host_localhost", func(t *testing.T) {
				hasV4, hasV6 := detectOMLXLocalhostFamilies()
				// Tier 3 managed port allocation binds 127.0.0.1:0, so require tcp4 plus any active localhost family.
				closedPort := pickClosedLoopbackPortForFamilies(t, true, hasV6)
				if !hasV4 {
					t.Skip("skipping live localhost->managed fallback test: host has no canonical 127.0.0.1 loopback address")
				}
				fx := newOMLXDiscoveryFixture(t, "fixture")
				settingsRaw, err := json.Marshal(map[string]any{
					"server": map[string]any{"host": "localhost", "port": closedPort},
					"auth":   map[string]any{"api_key": "fixture"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
					t.Fatal(err)
				}
				fx.settingsRaw = settingsRaw

				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 200*time.Millisecond, nil))
				if err != nil {
					t.Fatalf("closed loopback TCP port (localhost) error = %v, want managed fallback", err)
				}
				if res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
					t.Fatalf("expected managed fallback on real closed loopback port (localhost), got %+v", res)
				}
				fx.assertSettingsUntouched(t)
			})
		})

		t.Run("real_closed_ipv6_loopback_tcp_port_authorizes_managed_in_one_call", func(t *testing.T) {
			// Always exercise IPv6 [::1]:port refusal deterministically on every host, even single-stack containers.
			rt := &scriptedOMLXRoundTripper{
				fn: func(_ int, req *http.Request) (*http.Response, error) {
					assertUnauthenticatedProbeRequest(t, req)
					return nil, &net.OpError{
						Op:   "dial",
						Net:  "tcp6",
						Addr: targetV6Addr,
						Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
					}
				},
			}
			outcome, attempts := probeOMLXAttachLoopback(context.Background(), "http://[::1]:18451", 200*time.Millisecond, &http.Client{Transport: rt})
			if outcome.status != OMLXProbeConnRefused || attempts != 1 || rt.calls.Load() != 1 {
				t.Fatalf("scripted IPv6 [::1] refusal outcome=%+v attempts=%d calls=%d, want %q in 1 attempt", outcome, attempts, rt.calls.Load(), OMLXProbeConnRefused)
			}

			// Live-socket [::1] refusal -> Tier 3 managed launch requires both tcp6 (Tier 2 probe) and tcp4 (Tier 3 port allocation),
			// plus outbound tcp6 loopback dial not blocked by host WFP/firewall policy.
			requireLoopbackFamilyDialable(t, "tcp6", "::1")
			closedPort := pickClosedDualStackLoopbackPort(t)
			fx := newOMLXDiscoveryFixture(t, "fixture")
			settingsRaw, err := json.Marshal(map[string]any{
				"server": map[string]any{"host": "::1", "port": closedPort},
				"auth":   map[string]any{"api_key": "fixture"},
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
				t.Fatal(err)
			}
			fx.settingsRaw = settingsRaw

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 200*time.Millisecond, nil))
			if err != nil {
				t.Fatalf("closed IPv6 loopback TCP port error = %v, want managed fallback", err)
			}
			if res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
				t.Fatalf("expected managed fallback on real closed IPv6 loopback port, got %+v", res)
			}
			fx.assertSettingsUntouched(t)
		})
	})

	t.Run("out_of_budget_and_expired_refusals_never_authorize_managed_fallback", func(t *testing.T) {
		good := &net.OpError{
			Op:   "dial",
			Net:  "tcp",
			Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 18451},
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}

		t.Run("classifier_rejects_equal_deadline_and_expired_probe_ctx", func(t *testing.T) {
			dl := time.Unix(1_700_000_000, 0)
			equalOutcome := classifyOMLXProbeTransportError(context.Background(), context.Background(), dl, dl, "http://127.0.0.1:18451/health", good)
			if equalOutcome.status != OMLXProbeTimeout {
				t.Fatalf("now == attemptDeadline outcome = %+v, want %q", equalOutcome, OMLXProbeTimeout)
			}

			expiredProbeCtx, cancel := context.WithCancel(context.Background())
			cancel()
			futureDL := dl.Add(time.Second)
			ctxOutcome := classifyOMLXProbeTransportError(context.Background(), expiredProbeCtx, futureDL, dl, "http://127.0.0.1:18451/health", good)
			if ctxOutcome.status != OMLXProbeTimeout {
				t.Fatalf("expired probeCtx outcome = %+v, want %q", ctxOutcome, OMLXProbeTimeout)
			}
		})

		t.Run("retry_refusal_at_attempt_ctx_done_fails_closed_as_timeout", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "fixture")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", ""), nil
						}
						<-req.Context().Done()
						return nil, good
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 5*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				if errors.Is(err, syscall.ECONNREFUSED) {
					t.Fatalf("expired attempt timeout error %v must not unwrap to ECONNREFUSED", err)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 2 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
					t.Fatalf("expected zero backend on expired refusal, got %+v", res)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("attempt1_expired_refusal_retries_when_total_budget_remains", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "fixture")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							<-req.Context().Done()
							return nil, good
						}
						return makeOMLXHTTPResponse(req, http.StatusOK, "application/json", `{"status":"ok"}`), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 90*time.Millisecond, nil))
				if err != nil {
					t.Fatalf("expected retry attach after expired first-attempt refusal, got err=%v", err)
				}
				if got := rt.calls.Load(); got != 2 {
					t.Fatalf("probe calls = %d, want 2", got)
				}
				if res.Mode != OMLXDiscoveryAttached || res.Backend == nil {
					t.Fatalf("expected attached backend after retry, got %+v", res)
				}
				fx.assertZeroManagedSubdirSideEffects(t)
			})
		})

		t.Run("attempt1_refusal_past_total_budget_fails_closed_without_retry_or_managed", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "fixture")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, _ *http.Request) (*http.Response, error) {
						if attempt == 1 {
							time.Sleep(100 * time.Millisecond)
							return nil, good
						}
						return makeOMLXHTTPResponse(nil, http.StatusOK, "text/plain", "ok"), nil
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 90*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeTimeout || probeErr.Attempts != 1 {
					t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
				}
				if got := rt.calls.Load(); got != 1 {
					t.Fatalf("probe calls = %d, want 1", got)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("parent_deadline_wins_over_late_refusal", func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "fixture")
				parentCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
				defer cancel()
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", ""), nil
						}
						<-req.Context().Done()
						return nil, good
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(parentCtx, fx.options(rt, 90*time.Millisecond, nil))
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("err = %v, want context.DeadlineExceeded (res=%+v)", err, res)
				}
				if errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("caller deadline error %v must not match ErrOMLXAttachEndpointUnavailable", err)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		})

		t.Run("single_proc_spin_past_deadline_never_starts_managed", func(t *testing.T) {
			previous := runtime.GOMAXPROCS(1)
			defer runtime.GOMAXPROCS(previous)
			for trial := 0; trial < 20; trial++ {
				fx := newOMLXDiscoveryFixture(t, "fixture")
				rt := &scriptedOMLXRoundTripper{
					fn: func(attempt int, req *http.Request) (*http.Response, error) {
						if attempt == 1 {
							return makeOMLXHTTPResponse(req, http.StatusServiceUnavailable, "text/plain", ""), nil
						}
						dl, _ := req.Context().Deadline()
						for time.Now().Before(dl) {
						}
						return nil, good
					},
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(rt, 3*time.Millisecond, nil))
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("trial %d: err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", trial, err, res)
				}
				if res.Mode == OMLXDiscoveryManaged || res.Backend != nil {
					t.Fatalf("trial %d: out-of-budget refusal started managed discovery: %+v", trial, res)
				}
				fx.assertZeroStateDirSideEffects(t)
			}
		})
	})
}

func canBindLoopbackFamily(network, host string) (bool, error) {
	ln, err := net.Listen(network, net.JoinHostPort(host, "0"))
	if err != nil {
		return false, err
	}
	_ = ln.Close()
	return true, nil
}

func requireLoopbackFamilyBindable(t *testing.T, network, host string) {
	t.Helper()
	if ok, err := canBindLoopbackFamily(network, host); !ok {
		t.Skipf("skipping %s loopback live-listener test: host cannot bind %s:0: %v", network, host, err)
	}
}

func isLoopbackDialPolicyBlockedForOS(err error, goos string) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM) || errors.Is(err, windowsWSAEACCES) {
		return true
	}
	return goos == "windows" && errors.Is(err, windowsErrorAccessDenied)
}

func requireLoopbackFamilyDialable(t *testing.T, network, host string) {
	t.Helper()
	ln, err := net.Listen(network, net.JoinHostPort(host, "0"))
	if err != nil {
		t.Skipf("skipping %s loopback live-listener test: host cannot bind %s:0: %v", network, host, err)
	}
	accepted := make(chan struct{})
	go func() {
		defer close(accepted)
		if srvConn, acceptErr := ln.Accept(); acceptErr == nil && srvConn != nil {
			_ = srvConn.Close()
		}
	}()
	conn, dialErr := net.DialTimeout(network, ln.Addr().String(), 250*time.Millisecond)
	if conn != nil {
		_ = conn.Close()
	}
	_ = ln.Close()
	<-accepted
	if dialErr != nil {
		if isLoopbackDialPolicyBlockedForOS(dialErr, runtime.GOOS) {
			t.Skipf("skipping %s loopback live-listener test: host policy blocked outbound dial to %s: %v", network, ln.Addr().String(), dialErr)
		}
		t.Fatalf("probe loopback dial %s %s failed unexpectedly: %v", network, ln.Addr().String(), dialErr)
	}
}

func listenSingleFamilyLoopbackHTTPServer(t *testing.T, network, host string, handler http.Handler) (*httptest.Server, int) {
	t.Helper()
	requireLoopbackFamilyDialable(t, network, host)
	otherNetwork := "tcp4"
	otherHost := "127.0.0.1"
	if network == "tcp4" {
		otherNetwork = "tcp6"
		otherHost = "::1"
	}
	checkSibling, _ := canBindLoopbackFamily(otherNetwork, otherHost)
	var chosen net.Listener
	var port int
	for attempt := 0; attempt < 32; attempt++ {
		lnPrimary, err := net.Listen(network, net.JoinHostPort(host, "0"))
		if err != nil {
			t.Fatalf("listen %s %s:0: %v", network, host, err)
		}
		candidatePort := lnPrimary.Addr().(*net.TCPAddr).Port
		if !checkSibling {
			chosen = lnPrimary
			port = candidatePort
			break
		}
		lnOther, otherErr := net.Listen(otherNetwork, net.JoinHostPort(otherHost, strconv.Itoa(candidatePort)))
		if otherErr == nil {
			_ = lnOther.Close()
			chosen = lnPrimary
			port = candidatePort
			break
		}
		_ = lnPrimary.Close()
	}
	if chosen == nil {
		t.Fatalf("failed to allocate port with closed sibling loopback family for %s %s", network, host)
	}
	srv := &httptest.Server{
		Listener: chosen,
		Config:   &http.Server{Handler: handler},
	}
	srv.Start()
	t.Cleanup(srv.Close)
	return srv, port
}

func pickClosedLoopbackPortForFamilies(t *testing.T, needV4, needV6 bool) int {
	t.Helper()
	if !needV4 && !needV6 {
		t.Fatal("pickClosedLoopbackPortForFamilies requires at least one loopback family")
	}
	if needV4 {
		requireLoopbackFamilyBindable(t, "tcp4", "127.0.0.1")
	}
	if needV6 {
		requireLoopbackFamilyBindable(t, "tcp6", "::1")
	}
	for attempt := 0; attempt < 32; attempt++ {
		if needV4 {
			ln4, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("listen tcp4 127.0.0.1:0: %v", err)
			}
			port := ln4.Addr().(*net.TCPAddr).Port
			if needV6 {
				ln6, err6 := net.Listen("tcp6", net.JoinHostPort("::1", strconv.Itoa(port)))
				if err6 != nil {
					_ = ln4.Close()
					continue
				}
				_ = ln6.Close()
			}
			_ = ln4.Close()
			return port
		}
		ln6, err := net.Listen("tcp6", "[::1]:0")
		if err != nil {
			t.Fatalf("listen tcp6 [::1]:0: %v", err)
		}
		port := ln6.Addr().(*net.TCPAddr).Port
		_ = ln6.Close()
		return port
	}
	t.Fatalf("failed to allocate closed loopback port (needV4=%v needV6=%v)", needV4, needV6)
	return 0
}

func pickClosedDualStackLoopbackPort(t *testing.T) int {
	t.Helper()
	return pickClosedLoopbackPortForFamilies(t, true, true)
}

type stubbedTCPAddrConn struct {
	net.Conn
	local  *net.TCPAddr
	remote *net.TCPAddr
}

func (c *stubbedTCPAddrConn) LocalAddr() net.Addr  { return c.local }
func (c *stubbedTCPAddrConn) RemoteAddr() net.Addr { return c.remote }

func dialStubbedLoopbackHTTPConn(remoteIP net.IP, port, statusCode int, contentType, body string) net.Conn {
	clientEnd, serverEnd := net.Pipe()
	go func() {
		defer func() { _ = serverEnd.Close() }()
		_ = serverEnd.SetDeadline(time.Now().Add(2 * time.Second))
		req, err := http.ReadRequest(bufio.NewReader(serverEnd))
		if err != nil {
			return
		}
		if req.Body != nil {
			_, _ = io.Copy(io.Discard, req.Body)
			_ = req.Body.Close()
		}
		statusText := http.StatusText(statusCode)
		if statusText == "" {
			statusText = "Status"
		}
		resp := fmt.Sprintf(
			"HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			statusCode,
			statusText,
			contentType,
			len(body),
			body,
		)
		_, _ = io.WriteString(serverEnd, resp)
	}()
	return &stubbedTCPAddrConn{
		Conn:   clientEnd,
		local:  &net.TCPAddr{IP: remoteIP, Port: 54321},
		remote: &net.TCPAddr{IP: remoteIP, Port: port},
	}
}

func TestDiscoverOrCreateOMLXBackendIPv6AndLocalhostRealListener(t *testing.T) {
	writeHostPortSettings := func(t *testing.T, fx *omlxDiscoveryFixture, host string, port int) {
		t.Helper()
		settingsRaw, err := json.Marshal(map[string]any{
			"server": map[string]any{"host": host, "port": port},
			"auth":   map[string]any{"api_key": "sk-user-external"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		fx.settingsRaw = settingsRaw
	}

	t.Run("deterministic_dual_stack_and_single_stack_refusal_all_hosts", func(t *testing.T) {
		const stubPort = 18451
		v4Addr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort}
		v6Addr := &net.TCPAddr{IP: net.IPv6loopback, Port: stubPort}
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: v4Addr,
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}
		v6Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp6",
			Addr: v6Addr,
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}

		t.Run("dual_stack_both_families_refused", func(t *testing.T) {
			var v4Dials, v6Dials atomic.Int32
			outcome, attempts := probeOMLXAttachLoopbackWithHooks(
				context.Background(),
				fmt.Sprintf("http://localhost:%d", stubPort),
				300*time.Millisecond,
				nil,
				func() (bool, bool) { return true, true },
				func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
					switch {
					case network == "tcp4" && addr == "127.0.0.1:18451":
						v4Dials.Add(1)
						return nil, v4Refused
					case network == "tcp6" && addr == "[::1]:18451":
						v6Dials.Add(1)
						return nil, v6Refused
					default:
						return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
					}
				},
			)
			if outcome.status != OMLXProbeConnRefused || attempts != 1 {
				t.Fatalf("dual-stack refusal outcome=%+v attempts=%d, want %q in 1 attempt", outcome, attempts, OMLXProbeConnRefused)
			}
			if v4Dials.Load() != 1 || v6Dials.Load() != 1 {
				t.Fatalf("dials v4=%d v6=%d, want 1 and 1", v4Dials.Load(), v6Dials.Load())
			}
		})

		t.Run("single_stack_ipv4_only_refused", func(t *testing.T) {
			var v4Dials, v6Dials atomic.Int32
			outcome, attempts := probeOMLXAttachLoopbackWithHooks(
				context.Background(),
				fmt.Sprintf("http://localhost:%d", stubPort),
				300*time.Millisecond,
				nil,
				func() (bool, bool) { return true, false },
				func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
					if network == "tcp4" && addr == "127.0.0.1:18451" {
						v4Dials.Add(1)
						return nil, v4Refused
					}
					v6Dials.Add(1)
					return nil, fmt.Errorf("unexpected non-IPv4 dial %s %s", network, addr)
				},
			)
			if outcome.status != OMLXProbeConnRefused || attempts != 1 || v4Dials.Load() != 1 || v6Dials.Load() != 0 {
				t.Fatalf("IPv4-only refusal outcome=%+v attempts=%d v4=%d v6=%d", outcome, attempts, v4Dials.Load(), v6Dials.Load())
			}
		})

		t.Run("single_stack_ipv6_only_refused", func(t *testing.T) {
			var v4Dials, v6Dials atomic.Int32
			outcome, attempts := probeOMLXAttachLoopbackWithHooks(
				context.Background(),
				fmt.Sprintf("http://localhost:%d", stubPort),
				300*time.Millisecond,
				nil,
				func() (bool, bool) { return false, true },
				func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
					if network == "tcp6" && addr == "[::1]:18451" {
						v6Dials.Add(1)
						return nil, v6Refused
					}
					v4Dials.Add(1)
					return nil, fmt.Errorf("unexpected non-IPv6 dial %s %s", network, addr)
				},
			)
			if outcome.status != OMLXProbeConnRefused || attempts != 1 || v4Dials.Load() != 0 || v6Dials.Load() != 1 {
				t.Fatalf("IPv6-only refusal outcome=%+v attempts=%d v4=%d v6=%d", outcome, attempts, v4Dials.Load(), v6Dials.Load())
			}
		})

		t.Run("dual_stack_ipv4_refused_ipv6_wsaacces_authorizes_managed_fallback", func(t *testing.T) {
			v6PolicyDenied := &net.OpError{
				Op:   "dial",
				Net:  "tcp6",
				Addr: v6Addr,
				Err:  os.NewSyscallError("connectex", windowsWSAEACCES),
			}
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "localhost", stubPort)
			opts := fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			})
			opts.detectLocalhostFamilies = func() (bool, bool) { return true, true }
			opts.dialLoopback = func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
				if network == "tcp4" && addr == "127.0.0.1:18451" {
					return nil, v4Refused
				}
				if network == "tcp6" && addr == "[::1]:18451" {
					return nil, v6PolicyDenied
				}
				return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
			}
			res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
			if err != nil || res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
				t.Fatalf("dual-stack localhost IPv4 refused + IPv6 WSAEACCES res=%+v err=%v, want managed fallback", res, err)
			}
			fx.assertSettingsUntouched(t)
		})

		t.Run("dual_stack_ipv4_refused_ipv6_200_attaches_to_bracketed_ipv6", func(t *testing.T) {
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "localhost", stubPort)
			opts := fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			})
			opts.detectLocalhostFamilies = func() (bool, bool) { return true, true }
			opts.dialLoopback = func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
				if network == "tcp4" && addr == "127.0.0.1:18451" {
					return nil, v4Refused
				}
				if network == "tcp6" && addr == "[::1]:18451" {
					return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusOK, "application/json", `{"status":"ok"}`), nil
				}
				return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
			}
			res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
			if err != nil {
				t.Fatalf("stubbed dual-stack localhost->[::1] 200 unexpected error: %v", err)
			}
			if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != "http://[::1]:18451" {
				t.Fatalf("stubbed dual-stack localhost->[::1] 200 result = %+v, want attached http://[::1]:18451", res)
			}
			fx.assertZeroManagedSubdirSideEffects(t)
		})
	})

	t.Run("ipv6_listener", func(t *testing.T) {
		var statusCode atomic.Int32
		var healthHits atomic.Int32
		statusCode.Store(http.StatusOK)

		_, ipv6Port := listenSingleFamilyLoopbackHTTPServer(t, "tcp6", "::1", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			healthHits.Add(1)
			code := int(statusCode.Load())
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			if code == http.StatusOK {
				_, _ = w.Write([]byte(`{"status":"ok"}`))
				return
			}
			_, _ = w.Write([]byte(`{"error":"busy"}`))
		}))
		wantIPv6BaseURL := fmt.Sprintf("http://[::1]:%d", ipv6Port)

		t.Run("::1_200", func(t *testing.T) {
			statusCode.Store(http.StatusOK)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "::1", ipv6Port)

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if err != nil {
				t.Fatalf("::1_200 unexpected error: %v", err)
			}
			if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != wantIPv6BaseURL {
				t.Fatalf("::1_200 result = %+v, want attached %q", res, wantIPv6BaseURL)
			}
			if got := healthHits.Load(); got != 1 {
				t.Fatalf("::1_200 health hits = %d, want 1", got)
			}
			if !res.Backend.Healthy(context.Background()) {
				t.Fatal("::1_200 attached backend Healthy() returned false")
			}
			fx.assertZeroManagedSubdirSideEffects(t)
		})

		t.Run("::1_503", func(t *testing.T) {
			statusCode.Store(http.StatusServiceUnavailable)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "::1", ipv6Port)

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 180*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
				t.Fatalf("::1_503 err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
			}
			var probeErr *OMLXAttachProbeError
			if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
				t.Fatalf("::1_503 unexpected OMLXAttachProbeError: %+v", probeErr)
			}
			if got := healthHits.Load(); got != 2 {
				t.Fatalf("::1_503 health hits = %d, want 2", got)
			}
			if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
				t.Fatalf("::1_503 expected zero backend (0 managed launches), got %+v", res)
			}
			fx.assertZeroStateDirSideEffects(t)
		})

		t.Run("localhost_200", func(t *testing.T) {
			statusCode.Store(http.StatusOK)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "localhost", ipv6Port)

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if err != nil {
				t.Fatalf("localhost_200 unexpected error: %v", err)
			}
			if res.Mode != OMLXDiscoveryAttached || res.Backend == nil || res.BaseURL != wantIPv6BaseURL {
				t.Fatalf("localhost_200 result = %+v, want attached %q", res, wantIPv6BaseURL)
			}
			if got := healthHits.Load(); got != 1 {
				t.Fatalf("localhost_200 health hits = %d, want 1", got)
			}
			if !res.Backend.Healthy(context.Background()) {
				t.Fatal("localhost_200 attached backend Healthy() returned false")
			}
			fx.assertZeroManagedSubdirSideEffects(t)

			// Direct probeOMLXHealthLoopback via http://localhost:<port> must also reach the IPv6 listener.
			directOutcome := probeOMLXHealthLoopback(context.Background(), fmt.Sprintf("http://localhost:%d", ipv6Port), 300*time.Millisecond, nil)
			if directOutcome.status != OMLXProbeHealthy {
				t.Fatalf("probeOMLXHealthLoopback(localhost) = %+v, want healthy", directOutcome)
			}
		})

		t.Run("localhost_503", func(t *testing.T) {
			statusCode.Store(http.StatusServiceUnavailable)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "localhost", ipv6Port)

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 180*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
				t.Fatalf("localhost_503 err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
			}
			var probeErr *OMLXAttachProbeError
			if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
				t.Fatalf("localhost_503 unexpected OMLXAttachProbeError: %+v", probeErr)
			}
			if got := healthHits.Load(); got != 2 {
				t.Fatalf("localhost_503 health hits = %d, want 2", got)
			}
			if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
				t.Fatalf("localhost_503 expected zero backend (0 managed launches), got %+v", res)
			}
			fx.assertZeroStateDirSideEffects(t)
		})

		t.Run("bracketed_ipv6_host_200_and_503", func(t *testing.T) {
			statusCode.Store(http.StatusOK)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "[::1]", ipv6Port)

			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, nil))
			if err != nil || res.Mode != OMLXDiscoveryAttached || res.BaseURL != wantIPv6BaseURL {
				t.Fatalf("bracketed [::1] 200 res=%+v err=%v, want attached %q", res, err, wantIPv6BaseURL)
			}

			statusCode.Store(http.StatusServiceUnavailable)
			healthHits.Store(0)
			fxBusy := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fxBusy, "[::1]", ipv6Port)
			resBusy, errBusy := DiscoverOrCreateOMLXBackend(context.Background(), fxBusy.options(nil, 180*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if !errors.Is(errBusy, ErrOMLXAttachEndpointUnavailable) || resBusy.Backend != nil || healthHits.Load() != 2 {
				t.Fatalf("bracketed [::1] 503 res=%+v err=%v hits=%d", resBusy, errBusy, healthHits.Load())
			}
			fxBusy.assertZeroStateDirSideEffects(t)
		})

		t.Run("explicit_localhost_url_reaches_ipv6_only_listener", func(t *testing.T) {
			statusCode.Store(http.StatusOK)
			healthHits.Store(0)
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			explicitURL := fmt.Sprintf("http://localhost:%d", ipv6Port)
			res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXBaseURLEnvKey: explicitURL,
			}))
			if err != nil {
				t.Fatalf("explicit localhost error: %v", err)
			}
			if res.Mode != OMLXDiscoveryExplicit || res.Backend == nil || res.BaseURL != explicitURL {
				t.Fatalf("explicit localhost result = %+v, want explicit %q", res, explicitURL)
			}
			if got := healthHits.Load(); got != 0 {
				t.Fatalf("explicit discovery must not probe before Healthy(), got %d hits", got)
			}
			if !res.Backend.Healthy(context.Background()) {
				t.Fatal("explicit localhost backend Healthy() failed to reach IPv6-only listener")
			}
			fx.assertZeroStateDirSideEffects(t)
		})
	})

	t.Run("single_family_ipv4_listener_via_localhost_200_and_503", func(t *testing.T) {
		var v4Status atomic.Int32
		var v4Hits atomic.Int32
		v4Status.Store(http.StatusOK)
		_, ipv4Port := listenSingleFamilyLoopbackHTTPServer(t, "tcp4", "127.0.0.1", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			v4Hits.Add(1)
			code := int(v4Status.Load())
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		wantIPv4BaseURL := fmt.Sprintf("http://127.0.0.1:%d", ipv4Port)

		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeHostPortSettings(t, &fx, "localhost", ipv4Port)
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		}))
		if err != nil || res.Mode != OMLXDiscoveryAttached || res.BaseURL != wantIPv4BaseURL || v4Hits.Load() != 1 {
			t.Fatalf("localhost->ipv4 200 res=%+v err=%v hits=%d, want attached %q", res, err, v4Hits.Load(), wantIPv4BaseURL)
		}
		fx.assertZeroManagedSubdirSideEffects(t)

		v4Status.Store(http.StatusServiceUnavailable)
		v4Hits.Store(0)
		fxBusy := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeHostPortSettings(t, &fxBusy, "localhost", ipv4Port)
		resBusy, errBusy := DiscoverOrCreateOMLXBackend(context.Background(), fxBusy.options(nil, 180*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		}))
		if !errors.Is(errBusy, ErrOMLXAttachEndpointUnavailable) || resBusy.Backend != nil || v4Hits.Load() != 2 {
			t.Fatalf("localhost->ipv4 503 res=%+v err=%v hits=%d, want ErrOMLXAttachEndpointUnavailable in 2 hits", resBusy, errBusy, v4Hits.Load())
		}
		fxBusy.assertZeroStateDirSideEffects(t)
	})

	t.Run("dual_stack_closed_port_localhost_authorizes_managed_fallback", func(t *testing.T) {
		closedPort := pickClosedDualStackLoopbackPort(t)
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeHostPortSettings(t, &fx, "localhost", closedPort)
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), fx.options(nil, 300*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		}))
		if err != nil {
			t.Fatalf("dual-stack closed port localhost error: %v", err)
		}
		if res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
			t.Fatalf("dual-stack closed port localhost result = %+v, want managed fallback", res)
		}
		fx.assertSettingsUntouched(t)
	})
}

func TestDiscoverOrCreateOMLXBackendLocalhostFamilyTransitions(t *testing.T) {
	writeLocalhostSettings := func(t *testing.T, fx *omlxDiscoveryFixture, port int) {
		t.Helper()
		settingsRaw, err := json.Marshal(map[string]any{
			"server": map[string]any{"host": "localhost", "port": port},
			"auth":   map[string]any{"api_key": "sk-user-external"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		fx.settingsRaw = settingsRaw
	}

	t.Run("detect_localhost_families_from_addrs_never_caches", func(t *testing.T) {
		v4Net := &net.IPNet{IP: net.IPv4(127, 0, 0, 1), Mask: net.CIDRMask(8, 32)}
		v6Addr := &net.IPAddr{IP: net.IPv6loopback}
		nonCanonicalV4 := &net.IPNet{IP: net.IPv4(127, 0, 0, 2), Mask: net.CIDRMask(8, 32)}

		var step int
		listFn := func() ([]net.Addr, error) {
			step++
			switch step {
			case 1:
				return []net.Addr{v4Net}, nil
			case 2:
				return []net.Addr{v4Net, v6Addr}, nil
			case 3:
				return []net.Addr{v6Addr}, nil
			case 4:
				return []net.Addr{nonCanonicalV4}, nil
			default:
				return nil, errors.New("interface query failed")
			}
		}

		for idx, want := range [][2]bool{
			{true, false},
			{true, true},
			{false, true},
			{true, true},
			{true, true},
		} {
			gotV4, gotV6 := detectOMLXLocalhostFamiliesFromAddrs(listFn)
			if gotV4 != want[0] || gotV6 != want[1] {
				t.Fatalf("call %d: detectOMLXLocalhostFamiliesFromAddrs() = (%v, %v), want (%v, %v)", idx+1, gotV4, gotV6, want[0], want[1])
			}
		}
	})

	t.Run("within_call_attempt1_ipv4_only_to_attempt2_dual_stack_stubbed_ipv6_503", func(t *testing.T) {
		const stubPort = 18451
		v4Addr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort}
		v4Reset := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: v4Addr,
			Err:  os.NewSyscallError("connect", syscall.ECONNRESET),
		}
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: v4Addr,
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}

		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx, stubPort)

		var detectCalls atomic.Int32
		var v4Dials, v6Dials atomic.Int32
		opts := fx.options(nil, 500*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		})
		opts.detectLocalhostFamilies = func() (bool, bool) {
			if detectCalls.Add(1) == 1 {
				return true, false
			}
			return true, true
		}
		opts.dialLoopback = func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
			switch {
			case network == "tcp4" && addr == "127.0.0.1:18451":
				if v4Dials.Add(1) == 1 {
					return nil, v4Reset
				}
				return nil, v4Refused
			case network == "tcp6" && addr == "[::1]:18451":
				v6Dials.Add(1)
				return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
			default:
				return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
			}
		}

		res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("within-call transition err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
			t.Fatalf("within-call transition OMLXAttachProbeError = %+v", probeErr)
		}
		if detectCalls.Load() != 2 || v4Dials.Load() != 2 || v6Dials.Load() != 1 {
			t.Fatalf("counts detect=%d v4Dials=%d v6Dials=%d, want 2, 2, 1", detectCalls.Load(), v4Dials.Load(), v6Dials.Load())
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero managed launches after transition to IPv6 503, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("across_calls_same_process_ipv4_only_to_dual_stack_stubbed_ipv6_503", func(t *testing.T) {
		const stubPort = 18451
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort},
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}

		var dualStack atomic.Bool
		var detectCalls, v4Dials, v6Dials atomic.Int32
		detectFn := func() (bool, bool) {
			detectCalls.Add(1)
			if dualStack.Load() {
				return true, true
			}
			return true, false
		}
		dialFn := func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
			switch {
			case network == "tcp4" && addr == "127.0.0.1:18451":
				v4Dials.Add(1)
				return nil, v4Refused
			case network == "tcp6" && addr == "[::1]:18451":
				v6Dials.Add(1)
				return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
			default:
				return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
			}
		}

		// Call 1: host initially sees IPv4-only loopback.
		fx1 := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx1, stubPort)
		opts1 := fx1.options(nil, 300*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "false",
		})
		opts1.detectLocalhostFamilies = detectFn
		opts1.dialLoopback = dialFn
		res1, err1 := DiscoverOrCreateOMLXBackend(context.Background(), opts1)
		if err1 != nil || res1.Mode != OMLXDiscoveryNone || res1.Backend != nil {
			t.Fatalf("call 1 (IPv4-only) res=%+v err=%v, want none/nil", res1, err1)
		}
		if detectCalls.Load() != 1 || v4Dials.Load() != 1 || v6Dials.Load() != 0 {
			t.Fatalf("call 1 counts detect=%d v4=%d v6=%d, want 1, 1, 0", detectCalls.Load(), v4Dials.Load(), v6Dials.Load())
		}
		fx1.assertZeroStateDirSideEffects(t)

		// Call 2 in the same process: host transitions to dual-stack while IPv6 serves 503.
		dualStack.Store(true)
		fx2 := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx2, stubPort)
		opts2 := fx2.options(nil, 500*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		})
		opts2.detectLocalhostFamilies = detectFn
		opts2.dialLoopback = dialFn
		res2, err2 := DiscoverOrCreateOMLXBackend(context.Background(), opts2)
		if !errors.Is(err2, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("call 2 (dual-stack IPv6 503) err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err2, res2)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err2, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
			t.Fatalf("call 2 OMLXAttachProbeError = %+v", probeErr)
		}
		if detectCalls.Load() != 3 || v4Dials.Load() != 3 || v6Dials.Load() != 2 {
			t.Fatalf("total counts detect=%d v4=%d v6=%d, want 3, 3, 2", detectCalls.Load(), v4Dials.Load(), v6Dials.Load())
		}
		if res2.Mode != OMLXDiscoveryNone || res2.Backend != nil {
			t.Fatalf("call 2 expected zero managed launches, got %+v", res2)
		}
		fx2.assertZeroStateDirSideEffects(t)
	})

	t.Run("single_attempt_shares_snapshot_between_dial_and_refusal_validation", func(t *testing.T) {
		const stubPort = 18451
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort},
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}

		// Detector returns IPv4-only on call 1 and dual-stack on any subsequent call.
		// A single attempt must invoke the detector once and share that exact snapshot across
		// dialing and refusal validation.
		var detectCalls atomic.Int32
		outcome, attempts := probeOMLXAttachLoopbackWithHooks(
			context.Background(),
			"http://localhost:18451",
			300*time.Millisecond,
			nil,
			func() (bool, bool) {
				if detectCalls.Add(1) == 1 {
					return true, false
				}
				return true, true
			},
			func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
				if network == "tcp4" && addr == "127.0.0.1:18451" {
					return nil, v4Refused
				}
				return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
			},
		)
		if outcome.status != OMLXProbeConnRefused || attempts != 1 || detectCalls.Load() != 1 {
			t.Fatalf("shared snapshot outcome=%+v attempts=%d detectCalls=%d, want %q in 1 attempt with 1 snapshot", outcome, attempts, detectCalls.Load(), OMLXProbeConnRefused)
		}

		// Conversely, when the attempt snapshot is dual-stack, an IPv4-only refusal from a custom
		// RoundTripper must fail closed without authorizing managed launch.
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx, stubPort)
		rt := &scriptedOMLXRoundTripper{
			fn: func(_ int, req *http.Request) (*http.Response, error) {
				assertUnauthenticatedProbeRequest(t, req)
				return nil, v4Refused
			},
		}
		opts := fx.options(rt, 300*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		})
		opts.detectLocalhostFamilies = func() (bool, bool) { return true, true }
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
		if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("dual-stack snapshot with IPv4-only refusal err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err, res)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedResponse || probeErr.Attempts != 1 {
			t.Fatalf("unexpected OMLXAttachProbeError: %+v", probeErr)
		}
		if res.Mode != OMLXDiscoveryNone || res.Backend != nil {
			t.Fatalf("expected zero managed launches, got %+v", res)
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("explicit_localhost_backend_refreshes_families_across_healthy_dials", func(t *testing.T) {
		const stubPort = 18451
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort},
			Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
		}
		var dualStack atomic.Bool
		fx := newOMLXDiscoveryFixture(t, "sk-user-external")
		opts := fx.options(nil, 300*time.Millisecond, map[string]string{
			OMLXBaseURLEnvKey: "http://localhost:18451",
		})
		opts.detectLocalhostFamilies = func() (bool, bool) {
			if dualStack.Load() {
				return true, true
			}
			return true, false
		}
		opts.dialLoopback = func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
			if network == "tcp4" && addr == "127.0.0.1:18451" {
				return nil, v4Refused
			}
			if network == "tcp6" && addr == "[::1]:18451" {
				return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusOK, "application/json", `{"status":"ok"}`), nil
			}
			return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
		}
		res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
		if err != nil || res.Mode != OMLXDiscoveryExplicit || res.Backend == nil {
			t.Fatalf("explicit discovery res=%+v err=%v", res, err)
		}
		if res.Backend.Healthy(context.Background()) {
			t.Fatal("expected Healthy() == false while host is IPv4-only and IPv4 refuses")
		}
		dualStack.Store(true)
		if !res.Backend.Healthy(context.Background()) {
			t.Fatal("expected Healthy() == true after localhost families transition to dual-stack with IPv6 200")
		}
		fx.assertZeroStateDirSideEffects(t)
	})

	t.Run("live_ipv6_503_listener_after_ipv4_only_to_dual_stack_transition", func(t *testing.T) {
		requireLoopbackFamilyBindable(t, "tcp4", "127.0.0.1")
		var healthHits atomic.Int32
		_, ipv6Port := listenSingleFamilyLoopbackHTTPServer(t, "tcp6", "::1", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			healthHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"busy"}`))
		}))

		var dualStack atomic.Bool
		detectFn := func() (bool, bool) {
			if dualStack.Load() {
				return true, true
			}
			return true, false
		}

		// Call 1: IPv4-only snapshot does not dial [::1].
		fx1 := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx1, ipv6Port)
		opts1 := fx1.options(nil, 200*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "false",
		})
		opts1.detectLocalhostFamilies = detectFn
		res1, err1 := DiscoverOrCreateOMLXBackend(context.Background(), opts1)
		if err1 != nil || res1.Backend != nil || healthHits.Load() != 0 {
			t.Fatalf("live call 1 (IPv4-only) res=%+v err=%v hits=%d, want nil/0", res1, err1, healthHits.Load())
		}
		fx1.assertZeroStateDirSideEffects(t)

		// Call 2 in the same process: dual-stack snapshot must probe [::1] 503 and fail closed.
		dualStack.Store(true)
		fx2 := newOMLXDiscoveryFixture(t, "sk-user-external")
		writeLocalhostSettings(t, &fx2, ipv6Port)
		opts2 := fx2.options(nil, 300*time.Millisecond, map[string]string{
			OMLXAutoStartEnvKey: "true",
		})
		opts2.detectLocalhostFamilies = detectFn
		res2, err2 := DiscoverOrCreateOMLXBackend(context.Background(), opts2)
		if !errors.Is(err2, ErrOMLXAttachEndpointUnavailable) {
			t.Fatalf("live call 2 (dual-stack IPv6 503) err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", err2, res2)
		}
		var probeErr *OMLXAttachProbeError
		if !errors.As(err2, &probeErr) || probeErr.Status != OMLXProbeBusyStatus || probeErr.HTTPStatus != http.StatusServiceUnavailable || probeErr.Attempts != 2 {
			t.Fatalf("live call 2 OMLXAttachProbeError = %+v", probeErr)
		}
		if got := healthHits.Load(); got != 2 {
			t.Fatalf("live IPv6 503 health hits = %d, want 2", got)
		}
		if res2.Mode != OMLXDiscoveryNone || res2.Backend != nil {
			t.Fatalf("live call 2 expected zero managed launches, got %+v", res2)
		}
		fx2.assertZeroStateDirSideEffects(t)
	})
}

func TestDiscoverOrCreateOMLXBackendWin11WFPAndIPv4MappedLoopback(t *testing.T) {
	const stubPort = 18451
	const simWSAEACCES = syscall.Errno(10013)
	const simWinAccessDenied = syscall.Errno(5)

	v4Addr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: stubPort}
	v6Addr := &net.TCPAddr{IP: net.IPv6loopback, Port: stubPort}

	writeHostPortSettings := func(t *testing.T, fx *omlxDiscoveryFixture, host string, port int) {
		t.Helper()
		settingsRaw, err := json.Marshal(map[string]any{
			"server": map[string]any{"host": host, "port": port},
			"auth":   map[string]any{"api_key": "sk-user-external"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fx.settingsPath, settingsRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		fx.settingsRaw = settingsRaw
	}

	t.Run("dial_policy_blocked_helper_classification", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			err  error
			goos string
			want bool
		}{
			{name: "nil", err: nil, goos: "windows", want: false},
			{name: "windows_wsaacces_10013", err: os.NewSyscallError("connectex", simWSAEACCES), goos: "windows", want: true},
			{name: "darwin_wsaacces_10013", err: os.NewSyscallError("connectex", simWSAEACCES), goos: "darwin", want: true},
			{name: "windows_error_access_denied_5", err: os.NewSyscallError("connectex", simWinAccessDenied), goos: "windows", want: true},
			{name: "unix_errno_5_eio_not_policy_blocked", err: os.NewSyscallError("connect", simWinAccessDenied), goos: "linux", want: false},
			{name: "unix_eacces", err: os.NewSyscallError("connect", syscall.EACCES), goos: "darwin", want: true},
			{name: "unix_eperm", err: os.NewSyscallError("connect", syscall.EPERM), goos: "linux", want: true},
			{name: "econnrefused_not_policy_blocked", err: os.NewSyscallError("connect", syscall.ECONNREFUSED), goos: "darwin", want: false},
		} {
			if got := isLoopbackDialPolicyBlockedForOS(tc.err, tc.goos); got != tc.want {
				t.Fatalf("%s: isLoopbackDialPolicyBlockedForOS(%v, %q) = %v, want %v", tc.name, tc.err, tc.goos, got, tc.want)
			}
		}
	})

	t.Run("defect1_localhost_ipv4_refused_and_ipv6_policy_denied_authorizes_managed_fallback", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			v4Syscall  string
			v4Errno    syscall.Errno
			v6Syscall  string
			v6Errno    syscall.Errno
			classifier string
		}{
			{
				name:       "win11_wsaacces_10013_with_wsaeconnrefused",
				v4Syscall:  "connectex",
				v4Errno:    wsaeConnRefused,
				v6Syscall:  "connectex",
				v6Errno:    simWSAEACCES,
				classifier: "windows",
			},
			{
				name:       "win11_error_access_denied_5_with_error_connection_refused_1225",
				v4Syscall:  "connectex",
				v4Errno:    windowsErrorConnectionRefused,
				v6Syscall:  "connectex",
				v6Errno:    simWinAccessDenied,
				classifier: "windows",
			},
			{
				name:       "unix_eacces_with_econnrefused",
				v4Syscall:  "connect",
				v4Errno:    syscall.ECONNREFUSED,
				v6Syscall:  "connect",
				v6Errno:    syscall.EACCES,
				classifier: "darwin",
			},
			{
				name:       "unix_eperm_with_econnrefused",
				v4Syscall:  "connect",
				v4Errno:    syscall.ECONNREFUSED,
				v6Syscall:  "connect",
				v6Errno:    syscall.EPERM,
				classifier: "linux",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				v4Err := &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: v4Addr,
					Err:  os.NewSyscallError(tc.v4Syscall, tc.v4Errno),
				}
				v6Err := &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: v6Addr,
					Err:  os.NewSyscallError(tc.v6Syscall, tc.v6Errno),
				}
				joined := errors.Join(v4Err, v6Err)
				if !isOMLXProbeConnRefusedAtEndpointWithFamilies(joined, "http://localhost:18451/health", tc.classifier, true, true) {
					t.Fatalf("expected %s joined error to classify as confirmed refusal on dual-stack localhost", tc.name)
				}
				if tc.v6Errno == simWinAccessDenied {
					// On Unix, errno 5 is EIO rather than ERROR_ACCESS_DENIED and must fail closed.
					if isOMLXProbeConnRefusedAtEndpointWithFamilies(joined, "http://localhost:18451/health", "linux", true, true) {
						t.Fatal("errno 5 (EIO) on Unix must not classify as policy-blocked loopback refusal")
					}
					return
				}

				var v4Dials, v6Dials atomic.Int32
				dialFn := func(_ context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
					switch {
					case network == "tcp4" && addr == "127.0.0.1:18451":
						v4Dials.Add(1)
						return nil, v4Err
					case network == "tcp6" && addr == "[::1]:18451":
						v6Dials.Add(1)
						return nil, v6Err
					default:
						return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
					}
				}
				outcome, attempts := probeOMLXAttachLoopbackWithHooks(
					context.Background(),
					"http://localhost:18451",
					300*time.Millisecond,
					nil,
					func() (bool, bool) { return true, true },
					dialFn,
				)
				if outcome.status != OMLXProbeConnRefused || attempts != 1 {
					t.Fatalf("outcome=%+v attempts=%d, want %q in 1 attempt", outcome, attempts, OMLXProbeConnRefused)
				}
				if v4Dials.Load() != 1 || v6Dials.Load() != 1 {
					t.Fatalf("dials v4=%d v6=%d, want 1 and 1", v4Dials.Load(), v6Dials.Load())
				}

				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				writeHostPortSettings(t, &fx, "localhost", stubPort)
				opts := fx.options(nil, 300*time.Millisecond, map[string]string{
					OMLXAutoStartEnvKey: "true",
				})
				opts.detectLocalhostFamilies = func() (bool, bool) { return true, true }
				opts.dialLoopback = dialFn
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
				if err != nil {
					t.Fatalf("DiscoverOrCreateOMLXBackend error = %v, want managed fallback", err)
				}
				if res.Mode != OMLXDiscoveryManaged || res.Backend == nil {
					t.Fatalf("DiscoverOrCreateOMLXBackend result = %+v, want managed fallback", res)
				}
				fx.assertSettingsUntouched(t)
			})
		}
	})

	t.Run("defect1_negative_fail_closed_controls", func(t *testing.T) {
		v4Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: v4Addr,
			Err:  os.NewSyscallError("connectex", wsaeConnRefused),
		}
		v6Refused := &net.OpError{
			Op:   "dial",
			Net:  "tcp6",
			Addr: v6Addr,
			Err:  os.NewSyscallError("connectex", wsaeConnRefused),
		}
		v4Denied := &net.OpError{
			Op:   "dial",
			Net:  "tcp4",
			Addr: v4Addr,
			Err:  os.NewSyscallError("connectex", simWSAEACCES),
		}
		v6Denied := &net.OpError{
			Op:   "dial",
			Net:  "tcp6",
			Addr: v6Addr,
			Err:  os.NewSyscallError("connectex", simWSAEACCES),
		}

		// Explicit [::1] and 127.0.0.1 targets must still fail closed on WSAEACCES/EACCES.
		for _, explicitHost := range []string{"::1", "[::1]", "127.0.0.1"} {
			t.Run("explicit_host_"+strings.Trim(explicitHost, "[]")+"_fails_closed", func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				writeHostPortSettings(t, &fx, explicitHost, stubPort)
				opts := fx.options(nil, 300*time.Millisecond, map[string]string{
					OMLXAutoStartEnvKey: "true",
				})
				opts.dialLoopback = func(_ context.Context, _ time.Duration, network, _ string) (net.Conn, error) {
					if network == "tcp4" {
						return nil, v4Denied
					}
					return nil, v6Denied
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("explicit %s err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", explicitHost, err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != OMLXProbeUnexpectedResponse || probeErr.Attempts != 1 {
					t.Fatalf("explicit %s probeErr = %+v, want unexpected_response in 1 attempt", explicitHost, probeErr)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}

		// IPv6-only localhost (needV4=false, needV6=true) with [::1] WSAEACCES must fail closed.
		t.Run("ipv6_only_localhost_wsaacces_fails_closed", func(t *testing.T) {
			fx := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fx, "localhost", stubPort)
			opts := fx.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			})
			opts.detectLocalhostFamilies = func() (bool, bool) { return false, true }
			opts.dialLoopback = func(_ context.Context, _ time.Duration, _, _ string) (net.Conn, error) {
				return nil, v6Denied
			}
			res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
			if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) || res.Backend != nil {
				t.Fatalf("IPv6-only localhost WSAEACCES res=%+v err=%v, want fail-closed", res, err)
			}
			fx.assertZeroStateDirSideEffects(t)
		})

		// Live [::1] 503 / timeout / HTML alongside 127.0.0.1 ECONNREFUSED must still fail closed!
		for _, liveV6 := range []struct {
			name         string
			dialV6       func(ctx context.Context) (net.Conn, error)
			wantStatus   OMLXProbeStatus
			wantAttempts int
		}{
			{
				name: "ipv6_503_with_ipv4_refused",
				dialV6: func(_ context.Context) (net.Conn, error) {
					return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusServiceUnavailable, "application/json", `{"error":"busy"}`), nil
				},
				wantStatus:   OMLXProbeBusyStatus,
				wantAttempts: 2,
			},
			{
				name: "ipv6_timeout_with_ipv4_refused",
				dialV6: func(ctx context.Context) (net.Conn, error) {
					<-ctx.Done()
					return nil, &net.OpError{Op: "dial", Net: "tcp6", Addr: v6Addr, Err: testTimeoutNetError{}}
				},
				wantStatus:   OMLXProbeTimeout,
				wantAttempts: 2,
			},
			{
				name: "ipv6_html_with_ipv4_refused",
				dialV6: func(_ context.Context) (net.Conn, error) {
					return dialStubbedLoopbackHTTPConn(net.IPv6loopback, stubPort, http.StatusOK, "text/html; charset=utf-8", "<html><body>other app</body></html>"), nil
				},
				wantStatus:   OMLXProbeUnexpectedHTML,
				wantAttempts: 1,
			},
		} {
			t.Run(liveV6.name, func(t *testing.T) {
				fx := newOMLXDiscoveryFixture(t, "sk-user-external")
				writeHostPortSettings(t, &fx, "localhost", stubPort)
				opts := fx.options(nil, 180*time.Millisecond, map[string]string{
					OMLXAutoStartEnvKey: "true",
				})
				opts.detectLocalhostFamilies = func() (bool, bool) { return true, true }
				opts.dialLoopback = func(ctx context.Context, _ time.Duration, network, addr string) (net.Conn, error) {
					if network == "tcp4" && addr == "127.0.0.1:18451" {
						return nil, v4Refused
					}
					if network == "tcp6" && addr == "[::1]:18451" {
						return liveV6.dialV6(ctx)
					}
					return nil, fmt.Errorf("unexpected dial %s %s", network, addr)
				}
				res, err := DiscoverOrCreateOMLXBackend(context.Background(), opts)
				if !errors.Is(err, ErrOMLXAttachEndpointUnavailable) {
					t.Fatalf("%s err = %v, want ErrOMLXAttachEndpointUnavailable (res=%+v)", liveV6.name, err, res)
				}
				var probeErr *OMLXAttachProbeError
				if !errors.As(err, &probeErr) || probeErr.Status != liveV6.wantStatus || probeErr.Attempts != liveV6.wantAttempts {
					t.Fatalf("%s probeErr = %+v, want status=%q attempts=%d", liveV6.name, probeErr, liveV6.wantStatus, liveV6.wantAttempts)
				}
				fx.assertZeroStateDirSideEffects(t)
			})
		}

		// Malformed, unproven, cross-family, wrong-port, or IPv4-denied combinations must fail closed.
		for _, bad := range []struct {
			name string
			err  error
		}{
			{
				name: "ipv4_denied_and_ipv6_refused",
				err:  errors.Join(v4Denied, v6Refused),
			},
			{
				name: "both_ipv4_and_ipv6_denied",
				err:  errors.Join(v4Denied, v6Denied),
			},
			{
				name: "only_ipv6_denied_without_ipv4_refusal",
				err:  v6Denied,
			},
			{
				name: "addressless_tcp6_eacces_with_ipv4_refused",
				err: errors.Join(v4Refused, &net.OpError{
					Op:  "dial",
					Net: "tcp6",
					Err: os.NewSyscallError("connectex", simWSAEACCES),
				}),
			},
			{
				name: "cross_family_tcp4_net_with_ipv6_addr_eacces",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "dial",
					Net:  "tcp4",
					Addr: v6Addr,
					Err:  os.NewSyscallError("connectex", simWSAEACCES),
				}),
			},
			{
				name: "cross_family_tcp6_net_with_ipv4_addr_eacces",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: v4Addr,
					Err:  os.NewSyscallError("connectex", simWSAEACCES),
				}),
			},
			{
				name: "wrong_port_ipv6_eacces_with_ipv4_refused",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: &net.TCPAddr{IP: net.IPv6loopback, Port: 3128},
					Err:  os.NewSyscallError("connectex", simWSAEACCES),
				}),
			},
			{
				name: "non_connect_syscall_socket_eacces_with_ipv4_refused",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: v6Addr,
					Err:  os.NewSyscallError("socket", syscall.EACCES),
				}),
			},
			{
				name: "read_op_eacces_with_ipv4_refused",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "read",
					Net:  "tcp6",
					Addr: v6Addr,
					Err:  os.NewSyscallError("connect", syscall.EACCES),
				}),
			},
			{
				name: "bare_eacces_inside_dial_op_without_connect_syscall",
				err: errors.Join(v4Refused, &net.OpError{
					Op:   "dial",
					Net:  "tcp6",
					Addr: v6Addr,
					Err:  syscall.EACCES,
				}),
			},
			{
				name: "conflicting_ipv6_refused_and_ipv6_denied_in_same_join",
				err:  errors.Join(v4Refused, v6Refused, v6Denied),
			},
		} {
			t.Run(bad.name, func(t *testing.T) {
				if isOMLXProbeConnRefusedAtEndpointWithFamilies(bad.err, "http://localhost:18451/health", "windows", true, true) {
					t.Fatalf("%s unexpectedly classified as confirmed refusal", bad.name)
				}
			})
		}
	})

	t.Run("defect2_direct_ipv4_mapped_ipv6_loopback_probe_and_live_listener", func(t *testing.T) {
		// Non-loopback IPv4-mapped IPv6 must still be rejected as invalid_endpoint.
		if out, attempts := probeOMLXAttachLoopback(context.Background(), "http://[::ffff:192.168.1.10]:18451", 100*time.Millisecond, nil); out.status != OMLXProbeInvalidEndpoint || attempts != 0 {
			t.Fatalf("non-loopback IPv4-mapped outcome=%+v attempts=%d, want %q/0", out, attempts, OMLXProbeInvalidEndpoint)
		}

		// Real unused IPv4 loopback port via http://[::ffff:127.0.0.1]:<unused> must classify ECONNREFUSED cleanly.
		closedPort := pickClosedLoopbackPortForFamilies(t, true, false)
		for _, mappedURL := range []string{
			fmt.Sprintf("http://[::ffff:127.0.0.1]:%d", closedPort),
			fmt.Sprintf("http://[::FFFF:127.0.0.1]:%d", closedPort),
			fmt.Sprintf("http://[::ffff:7f00:1]:%d", closedPort),
		} {
			outcome, attempts := probeOMLXAttachLoopback(context.Background(), mappedURL, 250*time.Millisecond, nil)
			if outcome.status != OMLXProbeConnRefused || attempts != 1 {
				t.Fatalf("probeOMLXAttachLoopback(%q) = (%+v, %d), want (%q, 1)", mappedURL, outcome, attempts, OMLXProbeConnRefused)
			}
			healthOut := probeOMLXHealthLoopback(context.Background(), mappedURL, 250*time.Millisecond, nil)
			if healthOut.status != OMLXProbeConnRefused {
				t.Fatalf("probeOMLXHealthLoopback(%q) = %+v, want %q", mappedURL, healthOut, OMLXProbeConnRefused)
			}
		}

		// Direct parseOMLXDialTarget and classifier parity for IPv4-mapped IPv6 endpoint URLs.
		target, ok := parseOMLXDialTarget("http://[::ffff:127.0.0.1]:18451/health")
		if !ok || !target.hasTarget || !target.isIPv4 || !target.ip.Equal(net.IPv4(127, 0, 0, 1)) || target.endpoint != "http://127.0.0.1:18451/health" {
			t.Fatalf("parseOMLXDialTarget([::ffff:127.0.0.1]) = (%+v, %v), want canonical IPv4 127.0.0.1", target, ok)
		}
		mappedURLErr := &url.Error{
			Op:  "Get",
			URL: "http://[::ffff:127.0.0.1]:18451/health",
			Err: &net.OpError{
				Op:   "dial",
				Net:  "tcp4",
				Addr: v4Addr,
				Err:  os.NewSyscallError("connect", syscall.ECONNREFUSED),
			},
		}
		if !isOMLXProbeConnRefusedAtEndpointForOS(mappedURLErr, "http://[::ffff:127.0.0.1]:18451/health", "darwin") {
			t.Fatal("expected IPv4-mapped url.Error + IPv4 dial refusal to classify as connection_refused")
		}

		// Real live listener bound on tcp4 127.0.0.1:<port> probed via http://[::ffff:127.0.0.1]:<port>.
		var v4Status atomic.Int32
		v4Status.Store(http.StatusOK)
		_, livePort := listenSingleFamilyLoopbackHTTPServer(t, "tcp4", "127.0.0.1", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			code := int(v4Status.Load())
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			if code == http.StatusOK {
				_, _ = w.Write([]byte(`{"status":"ok"}`))
				return
			}
			_, _ = w.Write([]byte(`{"error":"busy"}`))
		}))
		mappedLiveURL := fmt.Sprintf("http://[::ffff:127.0.0.1]:%d", livePort)
		wantCanonicalBase := fmt.Sprintf("http://127.0.0.1:%d", livePort)

		liveOut, liveAttempts := probeOMLXAttachLoopback(context.Background(), mappedLiveURL, 300*time.Millisecond, nil)
		if liveOut.status != OMLXProbeHealthy || liveAttempts != 1 || liveOut.resolvedBaseURL != wantCanonicalBase {
			t.Fatalf("probeOMLXAttachLoopback(live %q) = (%+v, %d), want healthy/%q in 1 attempt", mappedLiveURL, liveOut, liveAttempts, wantCanonicalBase)
		}

		v4Status.Store(http.StatusServiceUnavailable)
		busyOut, busyAttempts := probeOMLXAttachLoopback(context.Background(), mappedLiveURL, 180*time.Millisecond, nil)
		if busyOut.status != OMLXProbeBusyStatus || busyOut.httpStatus != http.StatusServiceUnavailable || busyAttempts != 2 {
			t.Fatalf("probeOMLXAttachLoopback(busy %q) = (%+v, %d), want busy 503 in 2 attempts", mappedLiveURL, busyOut, busyAttempts)
		}

		// Tier 1 explicit LINGER_OMLX_BASE_URL with [::ffff:127.0.0.1] normalizes cleanly and reaches live 127.0.0.1 listener.
		v4Status.Store(http.StatusOK)
		explicitRes, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
			Environment: map[string]string{
				OMLXBaseURLEnvKey: mappedLiveURL + "/v1",
			},
		})
		if err != nil || explicitRes.Mode != OMLXDiscoveryExplicit || explicitRes.Backend == nil || explicitRes.BaseURL != wantCanonicalBase {
			t.Fatalf("explicit IPv4-mapped res=%+v err=%v, want explicit %q", explicitRes, err, wantCanonicalBase)
		}
		if !explicitRes.Backend.Healthy(context.Background()) {
			t.Fatal("explicit IPv4-mapped backend Healthy() failed against live 127.0.0.1 listener")
		}

		// Tier 2 settings.json with ::ffff:127.0.0.1 / [::ffff:127.0.0.1] attaches to live 127.0.0.1 and falls back on closed port.
		for _, hostSetting := range []string{"::ffff:127.0.0.1", "[::ffff:127.0.0.1]"} {
			fxLive := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fxLive, hostSetting, livePort)
			resLive, errLive := DiscoverOrCreateOMLXBackend(context.Background(), fxLive.options(nil, 300*time.Millisecond, nil))
			if errLive != nil || resLive.Mode != OMLXDiscoveryAttached || resLive.BaseURL != wantCanonicalBase {
				t.Fatalf("Tier 2 live %q res=%+v err=%v, want attached %q", hostSetting, resLive, errLive, wantCanonicalBase)
			}
			fxLive.assertZeroManagedSubdirSideEffects(t)

			fxClosed := newOMLXDiscoveryFixture(t, "sk-user-external")
			writeHostPortSettings(t, &fxClosed, hostSetting, closedPort)
			resClosed, errClosed := DiscoverOrCreateOMLXBackend(context.Background(), fxClosed.options(nil, 300*time.Millisecond, map[string]string{
				OMLXAutoStartEnvKey: "true",
			}))
			if errClosed != nil || resClosed.Mode != OMLXDiscoveryManaged || resClosed.Backend == nil {
				t.Fatalf("Tier 2 closed %q res=%+v err=%v, want managed fallback", hostSetting, resClosed, errClosed)
			}
			fxClosed.assertSettingsUntouched(t)
		}
	})
}
