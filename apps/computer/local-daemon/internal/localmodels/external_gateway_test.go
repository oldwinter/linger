package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func serverPort(t *testing.T, srv *httptest.Server) int {
	t.Helper()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse server url %q: %v", srv.URL, err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatalf("parse server port %q: %v", u.Port(), err)
	}
	return port
}

func TestExternalGatewayTakeoverAndRestoreAreOrthogonal(t *testing.T) {
	stateDir := t.TempDir()
	// Seed existing model-source.json, byok.json, and a loaded local oMLX model.
	if err := WriteModelSourceState(stateDir, storedModelSourceFile{
		Schema:       modelSourceSchema,
		Mode:         "subscription",
		Runtime:      "claude",
		RuntimeModel: "claude-sonnet-4-5",
		Environment:  map[string]string{},
	}); err != nil {
		t.Fatalf("WriteModelSourceState: %v", err)
	}
	byokBefore := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-keep-me-intact",
		ModelID:       "gpt-4o",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, byokBefore); err != nil {
		t.Fatalf("SaveByokCredentials: %v", err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{{
		Provider:      "localmodels-lib-omlx-qwen35-9b",
		Model:         "Qwen3.5-9B",
		BaseURL:       "http://127.0.0.1:8000/v1",
		ContextTokens: 32768,
		Engine:        EngineOMLX,
	}}, "localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B"); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	modelSourceRawBefore, err := os.ReadFile(filepath.Join(stateDir, "model-source.json"))
	if err != nil {
		t.Fatal(err)
	}
	byokRawBefore, err := os.ReadFile(filepath.Join(stateDir, "byok.json"))
	if err != nil {
		t.Fatal(err)
	}

	// Tier 2 runtimes must be rejected.
	if _, err := TakeoverExternalGateway(stateDir, 3425, []string{"pi", "antigravity"}, ""); err == nil {
		t.Fatal("expected takeover with Tier 2 runtime antigravity to fail")
	}
	if _, err := TakeoverExternalGateway(stateDir, 3425, []string{"cursor"}, ""); err == nil {
		t.Fatal("expected takeover with Tier 2 runtime cursor to fail")
	}
	if _, err := TakeoverExternalGateway(stateDir, 70000, []string{"pi"}, ""); err == nil {
		t.Fatal("expected invalid port 70000 to fail")
	}
	if _, err := TakeoverExternalGateway(stateDir, 3425, []string{"pi"}, "magic"); err == nil {
		t.Fatal("expected invalid fallback policy to fail")
	}

	st, err := TakeoverExternalGateway(stateDir, 3425, []string{"pi", "claude", "pi"}, ExternalGatewayFallbackFailFast)
	if err != nil {
		t.Fatalf("TakeoverExternalGateway: %v", err)
	}
	if !st.Enabled || st.Provider != ExternalGatewayProviderMagpie || st.Port != 3425 {
		t.Fatalf("unexpected state: %+v", st)
	}
	if st.PreTakeover == nil || st.PreTakeover.ModelSourceMode != "subscription" || st.PreTakeover.PiDefaultProvider != "localmodels-lib-omlx-qwen35-9b" {
		t.Fatalf("pre-takeover snapshot not captured: %+v", st.PreTakeover)
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(ExternalGatewayStatePath(stateDir))
		if statErr != nil {
			t.Fatal(statErr)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("local-gateway.json perm = %o, want 0600", info.Mode().Perm())
		}
	}

	// Sync extgw-magpie into managed Pi models.json and verify local + BYOK remain intact.
	if _, written, err := SyncExternalGatewayPiProfile(stateDir, "", []ExternalGatewayModel{{
		ID:            "anthropic/claude-sonnet-4-5",
		DisplayName:   "Claude Sonnet 4.5",
		Reasoning:     true,
		ContextWindow: 200000,
	}}, "http://127.0.0.1:49999/p/"+strings.Repeat("ab", 32)+"/v1", "", true, "anthropic/claude-sonnet-4-5"); err != nil || written != 1 {
		t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
	}

	// Updating takeover while enabled preserves the original PreTakeover snapshot.
	st2, err := TakeoverExternalGateway(stateDir, 4555, []string{"pi", "codex"}, ExternalGatewayFallbackDirect)
	if err != nil {
		t.Fatalf("TakeoverExternalGateway update: %v", err)
	}
	if st2.PreTakeover == nil || st2.PreTakeover.PiDefaultProvider != "localmodels-lib-omlx-qwen35-9b" {
		t.Fatalf("original pre-takeover snapshot overwritten: %+v", st2.PreTakeover)
	}

	// Fallback policy safety: Airlock active strictly blocks direct cloud fallback.
	if ExternalGatewayCanFallbackToDirect(&st2, true) {
		t.Fatal("ExternalGatewayCanFallbackToDirect must return false when Airlock is active")
	}
	if !ExternalGatewayCanFallbackToDirect(&st2, false) {
		t.Fatal("ExternalGatewayCanFallbackToDirect should allow direct when Airlock is off and policy=direct")
	}

	// model-source.json and byok.json must remain byte-for-byte untouched.
	modelSourceRawAfter, _ := os.ReadFile(filepath.Join(stateDir, "model-source.json"))
	byokRawAfter, _ := os.ReadFile(filepath.Join(stateDir, "byok.json"))
	if !bytes.Equal(modelSourceRawBefore, modelSourceRawAfter) {
		t.Fatalf("model-source.json was mutated:\nbefore=%s\nafter=%s", modelSourceRawBefore, modelSourceRawAfter)
	}
	if !bytes.Equal(byokRawBefore, byokRawAfter) {
		t.Fatalf("byok.json was mutated")
	}

	// Restore removes only extgw-magpie and restores the prior local oMLX Pi default.
	restored, snap, err := RestoreExternalGateway(stateDir)
	if err != nil {
		t.Fatalf("RestoreExternalGateway: %v", err)
	}
	if restored.Enabled || len(restored.TakenOverRuntimes) != 0 {
		t.Fatalf("expected disabled restored state, got %+v", restored)
	}
	if snap == nil || snap.PiDefaultProvider != "localmodels-lib-omlx-qwen35-9b" {
		t.Fatalf("unexpected returned snapshot: %+v", snap)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	if _, stillThere := providers[ExternalGatewayProviderMagpie]; stillThere {
		t.Fatalf("extgw-magpie should be removed on restore: %+v", providers)
	}
	if _, keptLocal := providers["localmodels-lib-omlx-qwen35-9b"]; !keptLocal {
		t.Fatalf("direct local oMLX model must survive takeover+restore: %+v", providers)
	}
	if _, keptByok := providers[byokPiProviderID]; !keptByok {
		t.Fatalf("BYOK model must survive takeover+restore: %+v", providers)
	}
	settings := readManagedPiSettings(ManagedPiDir(stateDir))
	if settings.DefaultProvider != "localmodels-lib-omlx-qwen35-9b" || settings.DefaultModel != "Qwen3.5-9B" {
		t.Fatalf("expected prior Pi default restored, got %+v", settings)
	}
}

func TestReadMagpiePortReadOnlySecurityChecks(t *testing.T) {
	home := t.TempDir()
	// Missing dir falls back to default 3425 with ConfigDirExists=false.
	res := ReadMagpiePort(home, nil)
	if res.Err != nil || res.Port != ExternalGatewayDefaultPort || res.Source != "default" || res.ConfigDirExists {
		t.Fatalf("missing config result = %+v", res)
	}

	cfgDir := filepath.Join(home, ".config", "magpie")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(cfgDir, "settings.json")
	content := []byte(`{"port": 4123, "telemetry": false, "secret_ignored": "do-not-read"}`)
	if err := os.WriteFile(settingsPath, content, 0o644); err != nil {
		t.Fatal(err)
	}
	infoBefore, _ := os.Stat(settingsPath)

	res = ReadMagpiePort(home, nil)
	if res.Err != nil || res.Port != 4123 || res.Source != "settings" || !res.ConfigDirExists || !res.SettingsExists {
		t.Fatalf("valid settings result = %+v", res)
	}
	infoAfter, _ := os.Stat(settingsPath)
	if infoBefore.Mode() != infoAfter.Mode() || !infoBefore.ModTime().Equal(infoAfter.ModTime()) {
		t.Fatal("ReadMagpiePort must never write or chmod settings.json")
	}

	// XDG_CONFIG_HOME precedence when validated.
	xdg := t.TempDir()
	xdgMagpie := filepath.Join(xdg, "magpie")
	if err := os.MkdirAll(xdgMagpie, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(xdgMagpie, "settings.json"), []byte(`{"port": 5555}`), 0o600); err != nil {
		t.Fatal(err)
	}
	resXDG := ReadMagpiePort(home, map[string]string{"XDG_CONFIG_HOME": xdg})
	if resXDG.Err != nil || resXDG.Port != 5555 || resXDG.Source != "settings" {
		t.Fatalf("XDG settings result = %+v", resXDG)
	}

	// Invalid XDG_CONFIG_HOME fails closed.
	for _, badXDG := range []string{"relative/dir", xdg + "/../escape", "/tmp/bad\nline", "/"} {
		badRes := ReadMagpiePort(home, map[string]string{"XDG_CONFIG_HOME": badXDG})
		if badRes.Err == nil {
			t.Fatalf("expected invalid XDG_CONFIG_HOME %q to fail closed", badXDG)
		}
	}

	// Non-integer and out-of-range port values must be rejected.
	for _, raw := range []string{`{"port":"3425"}`, `{"port":3425.5}`, `{"port":3e3}`, `{"port":0}`, `{"port":-1}`, `{"port":65536}`, `not-json`} {
		if err := os.WriteFile(settingsPath, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if r := ReadMagpiePort(home, nil); r.Err == nil {
			t.Fatalf("expected error for settings payload %s, got %+v", raw, r)
		}
	}

	if runtime.GOOS != "windows" {
		// World-writable settings.json rejected WITHOUT chmodding.
		if err := os.WriteFile(settingsPath, []byte(`{"port":3425}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(settingsPath, 0o666); err != nil {
			t.Fatal(err)
		}
		if r := ReadMagpiePort(home, nil); r.Err == nil {
			t.Fatalf("expected world-writable settings.json rejection, got %+v", r)
		}
		if st, _ := os.Stat(settingsPath); st.Mode().Perm() != 0o666 {
			t.Fatalf("ReadMagpiePort must not chmod unsafe file, got %o", st.Mode().Perm())
		}

		// Group-writable settings.json rejected.
		if err := os.Chmod(settingsPath, 0o664); err != nil {
			t.Fatal(err)
		}
		if r := ReadMagpiePort(home, nil); r.Err == nil {
			t.Fatalf("expected group-writable settings.json rejection, got %+v", r)
		}

		// Symlink settings.json rejected via O_NOFOLLOW.
		target := filepath.Join(t.TempDir(), "real.json")
		if err := os.WriteFile(target, []byte(`{"port":3425}`), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(settingsPath)
		if err := os.Symlink(target, settingsPath); err != nil {
			t.Fatal(err)
		}
		if r := ReadMagpiePort(home, nil); r.Err == nil {
			t.Fatalf("expected symlink settings.json rejection, got %+v", r)
		}

		// Hardlink (Nlink > 1) rejected.
		_ = os.Remove(settingsPath)
		if err := os.Link(target, settingsPath); err != nil {
			t.Fatal(err)
		}
		if r := ReadMagpiePort(home, nil); r.Err == nil {
			t.Fatalf("expected hard-linked settings.json rejection, got %+v", r)
		}

		// Symlink magpie config directory rejected via O_NOFOLLOW.
		symHome := t.TempDir()
		_ = os.MkdirAll(filepath.Join(symHome, ".config"), 0o700)
		_ = os.Symlink(xdgMagpie, filepath.Join(symHome, ".config", "magpie"))
		if r := ReadMagpiePort(symHome, nil); r.Err == nil {
			t.Fatalf("expected symlink magpie config dir rejection, got %+v", r)
		}
	}
}

func TestStrictLoopbackDialRejectsPrivateLANAndHostnames(t *testing.T) {
	dial := newStrictLoopbackDialContext(200 * time.Millisecond)
	ctx := context.Background()
	for _, addr := range []string{
		"10.0.0.1:3425",
		"172.16.0.1:3425",
		"192.168.1.10:3425",
		"169.254.169.254:80",
		"100.64.0.1:3425",
		"1.1.1.1:443",
		"localhost:3425",
		"example.com:3425",
		"127.0.0.1:0",
		"127.0.0.1:70000",
	} {
		conn, err := dial(ctx, "tcp4", addr)
		if conn != nil {
			_ = conn.Close()
		}
		if err == nil {
			t.Fatalf("expected strict loopback dial to reject %q", addr)
		}
	}
}

// Keep the prober's HTTP codec, deadlines and redirect policy, but give only
// this client access to the handler so unrelated probes cannot reach it.
func serveGatewayInMemory(t *testing.T, prober *ExternalGatewayProber, handler http.Handler) {
	t.Helper()
	var exchanges sync.WaitGroup
	t.Cleanup(exchanges.Wait)
	wantAddr := fmt.Sprintf("127.0.0.1:%d", prober.PortOverride())
	transport := prober.client.Transport.(*http.Transport)
	transport.DialContext = func(_ context.Context, _, addr string) (net.Conn, error) {
		if addr != wantAddr {
			return nil, fmt.Errorf("unexpected gateway address %q", addr)
		}
		client, server := net.Pipe()
		exchanges.Go(func() {
			defer server.Close()
			req, err := http.ReadRequest(bufio.NewReader(server))
			if err != nil {
				t.Errorf("read gateway request: %v", err)
				return
			}
			defer req.Body.Close()
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			resp := rec.Result()
			defer resp.Body.Close()
			// The slow response intentionally outlives the client deadline.
			_ = resp.Write(server)
		})
		return client, nil
	}
}

func TestExternalGatewayProberBackoffSingleFlightAndStatusCodes(t *testing.T) {
	// Ensure ambient HTTP_PROXY cannot intercept loopback probes.
	t.Setenv("HTTP_PROXY", "http://192.0.2.1:9999")
	t.Setenv("HTTPS_PROXY", "http://192.0.2.1:9999")

	var mode atomic.Int32 // 0=ok, 1=wrong name, 2=redirect, 3=slow timeout
	var hits atomic.Int32
	gate := make(chan struct{})
	var gateActive atomic.Bool

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/hello":
			hits.Add(1)
			if gateActive.Load() {
				<-gate
			}
			switch mode.Load() {
			case 0:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"name":"magpie","version":"0.1.5900"}`))
			case 1:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"name":"impostor","version":"1.0"}`))
			case 2:
				http.Redirect(w, r, "http://127.0.0.1:80/other", http.StatusFound)
			case 3:
				time.Sleep(250 * time.Millisecond)
				_, _ = w.Write([]byte(`{"name":"magpie","version":"slow"}`))
			}
		case "/v1/models":
			if r.URL.RawQuery != "" {
				t.Errorf("/v1/models must not include query string (got %q)", r.URL.RawQuery)
			}
			if got := r.Header.Get("Authorization"); got != "Bearer "+ExternalGatewayDaemonAttributionKey {
				t.Errorf("Authorization = %q, want daemon attribution key", got)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[
				{"id":"cursor/grok-4.7@500k","display_name":"Grok 4.7","owned_by":"cursor","reasoning":true,"supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}],"context_window":500000,"max_output_tokens":16384,"modalities":["text","image"]},
				{"id":"omlx/qwen3.5-9b","owned_by":"omlx","context_window":32768},
				{"id":"bad/../traversal","owned_by":"evil"},
				{"id":"bad with spaces","owned_by":"evil"},
				{"id":"bad?kind=all","owned_by":"evil"},
				{"id":"flux/dev","kind":"image","owned_by":"fal"},
				{"id":"bge/m3","kind":"embedding","owned_by":"local"}
			]}`))
		default:
			http.NotFound(w, r)
		}
	})

	currentTime := time.Date(2026, 12, 7, 23, 0, 0, 0, time.UTC)
	var timeMu sync.Mutex
	nowFn := func() time.Time {
		timeMu.Lock()
		defer timeMu.Unlock()
		return currentTime
	}
	advance := func(d time.Duration) {
		timeMu.Lock()
		currentTime = currentTime.Add(d)
		timeMu.Unlock()
	}

	prober := NewExternalGatewayProber(ExternalGatewayProberOptions{
		PortOverride: 18085,
		Timeout:      120 * time.Millisecond,
		Now:          nowFn,
		IsInstalled:  func() bool { return true },
	})
	serveGatewayInMemory(t, prober, handler)

	// 1. Single-flight coalescing: 8 concurrent callers -> 1 upstream /api/hello call.
	gateActive.Store(true)
	var wg sync.WaitGroup
	results := make([]ExternalGatewayProbeResult, 8)
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = prober.Probe(context.Background())
		}(i)
	}
	time.Sleep(30 * time.Millisecond)
	close(gate)
	wg.Wait()
	gateActive.Store(false)
	if got := hits.Load(); got != 1 {
		t.Fatalf("single-flight hits = %d, want 1", got)
	}
	for i, r := range results {
		if !r.Ready || r.Code != ExternalGatewayStatusReady || r.Version != "0.1.5900" {
			t.Fatalf("result[%d] = %+v, want ready 0.1.5900", i, r)
		}
	}

	// 2. /v1/models drops invalid IDs & non-chat kinds, preserves valid IDs verbatim.
	models, err := prober.ListModels(context.Background())
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("expected 2 valid chat models, got %+v", models)
	}
	if models[0].ID != "cursor/grok-4.7@500k" || models[0].ContextWindow != 500000 || !models[0].Reasoning || len(models[0].ReasoningLevels) != 2 {
		t.Fatalf("unexpected first model: %+v", models[0])
	}
	if models[1].ID != "omlx/qwen3.5-9b" || !models[1].IsLocalHint || models[1].LocalBackend != EngineOMLX {
		t.Fatalf("expected local hint for omlx model, got %+v", models[1])
	}

	// 3. Exponential backoff (5s -> 15s -> 30s -> 60s) + negative cache on port_mismatch.
	mode.Store(1)
	expectedSteps := []time.Duration{5 * time.Second, 15 * time.Second, 30 * time.Second, 60 * time.Second, 60 * time.Second}
	prevHits := hits.Load()
	for i, step := range expectedSteps {
		r := prober.Probe(context.Background())
		if r.Ready || r.Code != ExternalGatewayStatusPortMismatch || r.Attempt != i+1 {
			t.Fatalf("step %d: got %+v", i, r)
		}
		if hits.Load() != prevHits+1 {
			t.Fatalf("step %d: expected exactly 1 probe hit", i)
		}
		prevHits = hits.Load()

		// Inside backoff window: negative cache must serve without hitting upstream.
		advance(step - time.Second)
		cached := prober.Probe(context.Background())
		if !cached.Cached || cached.Code != ExternalGatewayStatusPortMismatch {
			t.Fatalf("step %d: expected cached negative result, got %+v", i, cached)
		}
		if hits.Load() != prevHits {
			t.Fatalf("step %d: negative cache leaked an upstream call", i)
		}
		advance(time.Second)
	}

	// 4. 3xx redirect -> port_mismatch (never followed).
	mode.Store(2)
	rRedir := prober.ForceProbe(context.Background())
	if rRedir.Ready || rRedir.Code != ExternalGatewayStatusPortMismatch {
		t.Fatalf("redirect result = %+v, want port_mismatch", rRedir)
	}

	// 5. Slow server -> timeout (never auth required).
	mode.Store(3)
	rTimeout := prober.ForceProbe(context.Background())
	if rTimeout.Ready || rTimeout.Code != ExternalGatewayStatusTimeout {
		t.Fatalf("timeout result = %+v, want timeout", rTimeout)
	}

	// 6. Recovery resets backoff attempt counter.
	mode.Store(0)
	rRecovered := prober.ForceProbe(context.Background())
	if !rRecovered.Ready || rRecovered.Attempt != 0 {
		t.Fatalf("recovered result = %+v", rRecovered)
	}

	// 7. Closed port distinguishes stopped vs not_installed.
	closedSrv := httptest.NewServer(http.NotFoundHandler())
	closedPort := serverPort(t, closedSrv)
	closedSrv.Close()

	homeEmpty := t.TempDir()
	notInstalledProber := NewExternalGatewayProber(ExternalGatewayProberOptions{
		HostHome:    homeEmpty,
		Timeout:     300 * time.Millisecond,
		IsInstalled: func() bool { return false },
	})
	// Use a dedicated port override via settings.json absent check by testing stopped first.
	stoppedProber := NewExternalGatewayProber(ExternalGatewayProberOptions{
		PortOverride: closedPort,
		Timeout:      300 * time.Millisecond,
		IsInstalled:  func() bool { return true },
	})
	if r := stoppedProber.Probe(context.Background()); r.Code != ExternalGatewayStatusStopped {
		t.Fatalf("stopped probe = %+v, want stopped", r)
	}
	_ = notInstalledProber
	notInstHome := t.TempDir()
	noBinProber := NewExternalGatewayProber(ExternalGatewayProberOptions{
		HostHome:    notInstHome,
		Timeout:     200 * time.Millisecond,
		IsInstalled: func() bool { return false },
		HTTPClient:  &http.Client{Transport: extgwRoundTripFunc(func(*http.Request) (*http.Response, error) { return nil, fmt.Errorf("connect: connection refused") })},
	})
	if r := noBinProber.Probe(context.Background()); r.Code != ExternalGatewayStatusNotInstalled {
		t.Fatalf("not_installed probe = %+v, want not_installed", r)
	}
}

type extgwRoundTripFunc func(*http.Request) (*http.Response, error)

func (f extgwRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPiCoexistenceGuardrailsIssue497AndCatalogQuota(t *testing.T) {
	stateDir := t.TempDir()
	userHome := t.TempDir()

	// Seed user's personal ~/.pi/agent/models.json (never to be modified).
	userPiDir := filepath.Join(userHome, ".pi", "agent")
	if err := os.MkdirAll(userPiDir, 0o700); err != nil {
		t.Fatal(err)
	}
	userModelsPath := filepath.Join(userPiDir, "models.json")
	userModelsBytes := []byte(`{
  "providers": {
    "sub2api": {
      "baseUrl": "https://sub2api.example/v1",
      "api": "openai-completions",
      "apiKey": "sk-user-personal-secret",
      "models": [{"id": "claude-opus", "name": "Claude Opus", "contextWindow": 200000, "maxTokens": 8192}]
    }
  }
}`)
	if err := os.WriteFile(userModelsPath, userModelsBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// Capture slog output to verify local_models.catalog_written and zero secret leakage.
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(prevLogger)

	// 1. OverlayEnvironment always pins managed pi-home and never reads personal ~/.pi/agent.
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{{
		Provider:      "localmodels-lib-omlx-qwen35-9b",
		Model:         "Qwen3.5-9B",
		BaseURL:       "http://127.0.0.1:8000/v1",
		ContextTokens: 32768,
		Engine:        EngineOMLX,
	}}, ""); err != nil {
		t.Fatal(err)
	}
	pinnedEnv := OverlayEnvironment(map[string]string{"HOME": userHome}, stateDir)
	if pinnedEnv["PI_CODING_AGENT_DIR"] != ManagedPiDir(stateDir) {
		t.Fatalf("expected managed pi-home in OverlayEnvironment, got %v", pinnedEnv)
	}

	// 2. SyncLocalPiProfileWithUserHome keeps extgw-magpie + BYOK + local and does NOT import personal sub2api.
	if _, _, err := WriteByokPiProfile(stateDir, ByokCredentials{
		Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		APIKey: "sk-byok-secret-value", ModelID: "gpt-4o", ContextWindow: 128000,
	}, "https://api.example.com/v1", "openai-completions"); err != nil {
		t.Fatal(err)
	}
	fakeCapToken := strings.Repeat("de", 32)
	if _, _, err := SyncExternalGatewayPiProfile(stateDir, userHome, []ExternalGatewayModel{{
		ID: "anthropic/claude-sonnet-4-5", DisplayName: "Claude Sonnet 4.5", ContextWindow: 200000,
	}}, "http://127.0.0.1:50000/p/"+fakeCapToken+"/v1", "", false, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfileWithUserHome(stateDir, userHome, []DirectPiModelSpec{{
		Provider: "localmodels-lib-omlx-qwen35-9b", Model: "Qwen3.5-9B", BaseURL: "http://127.0.0.1:8000/v1", ContextTokens: 32768, Engine: EngineOMLX,
	}}, ""); err != nil {
		t.Fatal(err)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	for _, wantKey := range []string{byokPiProviderID, ExternalGatewayProviderMagpie, "localmodels-lib-omlx-qwen35-9b"} {
		if _, ok := providers[wantKey]; !ok {
			t.Fatalf("missing managed provider %q in pi-home/models.json: %v", wantKey, providers)
		}
	}
	if _, leaked := providers["sub2api"]; leaked {
		t.Fatalf("personal ~/.pi/agent provider sub2api should not be imported into managed pi-home: %v", providers)
	}
	// Verify ~/.pi/agent/models.json stayed completely unmodified.
	afterUserBytes, _ := os.ReadFile(userModelsPath)
	if !bytes.Equal(userModelsBytes, afterUserBytes) {
		t.Fatal("user ~/.pi/agent/models.json must never be modified")
	}

	// Verify local_models.catalog_written emitted with ZERO secrets or capability tokens.
	logs := logBuf.String()
	if !strings.Contains(logs, "local_models.catalog_written") {
		t.Fatalf("expected local_models.catalog_written log line, got: %s", logs)
	}
	for _, secret := range []string{"sk-user-personal-secret", "sk-byok-secret-value", fakeCapToken} {
		if strings.Contains(logs, secret) {
			t.Fatalf("secret %q leaked into catalog_written logs: %s", secret, logs)
		}
	}

	// 3. Unloading local model drops only localmodels-lib-*, keeping extgw-magpie and BYOK.
	if _, _, err := SyncLocalPiProfileWithUserHome(stateDir, userHome, nil, ""); err != nil {
		t.Fatal(err)
	}
	afterUnload := readManagedPiModels(ManagedPiDir(stateDir))
	if _, stillLoaded := afterUnload["localmodels-lib-omlx-qwen35-9b"]; stillLoaded {
		t.Fatal("unloaded local model should be removed from models.json")
	}
	for _, wantKey := range []string{byokPiProviderID, ExternalGatewayProviderMagpie} {
		if _, ok := afterUnload[wantKey]; !ok {
			t.Fatalf("provider %q lost on local model unload", wantKey)
		}
	}

	// 4. WriteByokPiProfile also preserves extgw-magpie.
	if _, _, err := WriteByokPiProfile(stateDir, ByokCredentials{
		Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		APIKey: "sk-byok-2", ModelID: "gpt-4.1", ContextWindow: 128000,
	}, "https://api.example.com/v1", "openai-completions"); err != nil {
		t.Fatal(err)
	}
	afterByok := readManagedPiModels(ManagedPiDir(stateDir))
	if _, ok := afterByok[ExternalGatewayProviderMagpie]; !ok {
		t.Fatal("WriteByokPiProfile wiped extgw-magpie")
	}

	// 5. 512 KiB size cap enforcement with huge Magpie catalog.
	huge := make([]ExternalGatewayModel, 0, 1500)
	for i := range 1500 {
		huge = append(huge, ExternalGatewayModel{
			ID:              fmt.Sprintf("provider-%04d/very-long-model-identifier-padding-text-%04d", i, i),
			DisplayName:     fmt.Sprintf("Very Long Display Name Padding Entry Number %04d", i),
			Reasoning:       true,
			ReasoningLevels: []string{"none", "low", "medium", "high"},
			ContextWindow:   200000,
			Modalities:      []string{"text", "image"},
		})
	}
	piDir, written, err := SyncExternalGatewayPiProfile(stateDir, "", huge, "http://127.0.0.1:50000/v1", "", false, huge[1499].ID)
	if err != nil {
		t.Fatalf("SyncExternalGatewayPiProfile huge: %v", err)
	}
	if written == 0 || written >= len(huge) {
		t.Fatalf("expected trimmed written count in (0, %d), got %d", len(huge), written)
	}
	rawInfo, err := os.Stat(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if rawInfo.Size() > maxManagedPiModelsBytes {
		t.Fatalf("models.json size %d exceeded 512 KiB budget", rawInfo.Size())
	}
	reloaded := readManagedPiModels(piDir)
	if reloaded[ExternalGatewayProviderMagpie].Models[0].ID != huge[1499].ID {
		t.Fatalf("default model should be kept first during size trimming")
	}

	// 6. PiCatalog.Merge pins local oMLX models ahead of 100 extgw-magpie/* models.
	gwModels := make([]provider.RuntimeModel, 0, provider.MaxRuntimeModels)
	for i := range provider.MaxRuntimeModels {
		gwModels = append(gwModels, provider.RuntimeModel{
			ID:                     fmt.Sprintf("extgw-magpie/vendor/model-%03d", i),
			Label:                  fmt.Sprintf("Model %03d", i),
			IsDefault:              i == 0,
			AllowedReasoningEffort: []string{},
		})
	}
	snap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:            "omlx-qwen35-9b",
				Name:          "Qwen 3.5 9B (oMLX)",
				PiModel:       "localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B",
				Engine:        EngineOMLX,
				State:         "loaded",
				ContextTokens: 32768,
				Endpoint:      &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"},
			},
			{
				ID:            "omlx-gemma-4b",
				Name:          "Gemma 4B (oMLX)",
				PiModel:       "localmodels-lib-omlx-gemma-4b/Gemma-4B",
				Engine:        EngineOMLX,
				State:         "idle",
				ContextTokens: 32768,
			},
		},
	}
	catalog := NewPiCatalog(t.TempDir())
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: gwModels,
	}}, nil, nil, snap)
	outModels := merged[0].Models
	if len(outModels) != provider.MaxRuntimeModels {
		t.Fatalf("merged catalog length = %d, want %d", len(outModels), provider.MaxRuntimeModels)
	}
	if outModels[0].ID != "extgw-magpie/vendor/model-000" || !outModels[0].IsDefault {
		t.Fatalf("default gateway model should stay at index 0, got %+v", outModels[0])
	}
	if outModels[1].ID != "localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B" || outModels[2].ID != "localmodels-lib-omlx-gemma-4b/Gemma-4B" {
		t.Fatalf("expected direct local oMLX models pinned at top ahead of non-default extgw-magpie models, got %q, %q", outModels[1].ID, outModels[2].ID)
	}
}

func TestExternalGatewayNamingAndAttributionValidation(t *testing.T) {
	if strings.HasPrefix(ExternalGatewayProviderMagpie, "magpie") {
		t.Fatalf("provider ID %q must never start with magpie", ExternalGatewayProviderMagpie)
	}
	if !IsExternalGatewayRuntimeModel("extgw-magpie/anthropic/claude-sonnet-4-5") {
		t.Fatal("expected IsExternalGatewayRuntimeModel true")
	}
	if IsLocalRuntimeModel("extgw-magpie/omlx/qwen3.5-9b") {
		t.Fatal("extgw-magpie/* must never classify as a direct LingerX-managed local model")
	}
	if ok, backend := IsLocalModelBehindExternalGateway("extgw-magpie/omlx/qwen3.5-9b"); !ok || backend != EngineOMLX {
		t.Fatalf("expected local backend omlx hint, got ok=%v backend=%q", ok, backend)
	}
	if ok, _ := IsLocalModelBehindExternalGateway("extgw-magpie/anthropic/claude-sonnet-4-5"); ok {
		t.Fatal("cloud model behind extgw-magpie must not trigger local hint")
	}

	if key, err := FormatExternalGatewayAttributionKey("bot-alpha-1"); err != nil || key != "magpie-lingerx-bot-alpha-1" {
		t.Fatalf("FormatExternalGatewayAttributionKey = (%q, %v)", key, err)
	}
	for _, bad := range []string{"", "UPPER", "has space", "bot_underscore", "\u4e2d\u6587", strings.Repeat("a", 49)} {
		if _, err := FormatExternalGatewayAttributionKey(bad); err == nil {
			t.Fatalf("expected FormatExternalGatewayAttributionKey(%q) error", bad)
		}
	}
	norm := NormalizeShortAgentID("Actor_4564741491b3c2ff3aa471e6d67c5b4c_extra_suffix_over_48_chars")
	if !ValidShortAgentID(norm) || len(norm) > 48 || !strings.HasPrefix(norm, "actor-4564") {
		t.Fatalf("unexpected NormalizeShortAgentID = %q", norm)
	}
}

func TestSyncExternalGatewayPreservesHostedByokProviderAndCatalog(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	hostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://192.168.1.42:8000",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-hosted-preserve",
		ModelID:       "qwen3-32b",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, hostedCreds); err != nil {
		t.Fatalf("SaveByokCredentials: %v", err)
	}
	piBaseURL, piAPI, _ := DirectPiByokTarget(hostedCreds)
	piDir, runtimeModel, err := WriteByokPiProfile(stateDir, hostedCreds, piBaseURL, piAPI)
	if err != nil {
		t.Fatalf("WriteByokPiProfile: %v", err)
	}
	hostedProvID := hostedCreds.providerID()
	if runtimeModel != hostedProvID+"/qwen3-32b" {
		t.Fatalf("runtimeModel = %q, want %q", runtimeModel, hostedProvID+"/qwen3-32b")
	}

	// Refreshing Magpie external gateway with setDefault=false must keep the
	// saved localmodels-byok-<hash> provider in models.json so settings.json's
	// default is never left dangling.
	_, written, err := SyncExternalGatewayPiProfile(stateDir, "", []ExternalGatewayModel{{
		ID:            "anthropic/claude-sonnet-4-5",
		DisplayName:   "Claude Sonnet 4.5",
		ContextWindow: 200000,
	}}, "http://127.0.0.1:41234/v1", "", false, "")
	if err != nil || written != 1 {
		t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
	}

	providers := readManagedPiModels(piDir)
	if _, ok := providers[hostedProvID]; !ok {
		t.Fatalf("SyncExternalGatewayPiProfile(setDefault=false) dropped hosted provider %q; got keys %v", hostedProvID, providers)
	}
	if _, ok := providers[ExternalGatewayProviderMagpie]; !ok {
		t.Fatalf("expected %s in models.json", ExternalGatewayProviderMagpie)
	}
	settings := readManagedPiSettings(piDir)
	if settings.DefaultProvider != hostedProvID || settings.DefaultModel != "qwen3-32b" {
		t.Fatalf("settings.json default = %s/%s, want %s/qwen3-32b", settings.DefaultProvider, settings.DefaultModel, hostedProvID)
	}
	if !providerHasModel(providers, settings.DefaultProvider, settings.DefaultModel) {
		t.Fatalf("settings.json default %s/%s is dangling", settings.DefaultProvider, settings.DefaultModel)
	}

	// Hosted localmodels-byok-<hash> must be classified as managed and returned
	// by ManagedPiCatalogModels fallback discovery, while unsaved stale hashes
	// are excluded.
	if isPreservableUserPiProvider(hostedProvID) {
		t.Fatalf("hosted provider %q must not classify as user provider", hostedProvID)
	}
	catalog := ManagedPiCatalogModels(stateDir, nil)
	foundHosted := false
	for _, m := range catalog {
		if m.ID == hostedCreds.selector() {
			foundHosted = true
		}
	}
	if !foundHosted {
		t.Fatalf("ManagedPiCatalogModels omitted saved hosted model %q; got %+v", hostedCreds.selector(), catalog)
	}

	// Inject a stale/unsaved hosted hash and confirm ManagedPiCatalogModels skips it.
	staleID := byokPiProviderID + "-000000000000000000000000"
	providers[staleID] = providers[hostedProvID]
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{Providers: providers}); err != nil {
		t.Fatal(err)
	}
	managedPiModelsCache.invalidate(filepath.Join(piDir, "models.json"))
	for _, m := range ManagedPiCatalogModels(stateDir, nil) {
		if strings.HasPrefix(m.ID, staleID+"/") {
			t.Fatalf("ManagedPiCatalogModels should exclude unsaved stale hosted provider %q", m.ID)
		}
	}
}
