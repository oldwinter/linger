package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestOMLXWaitForExplicitSettledState(t *testing.T) {
	for _, tc := range []struct {
		name, first       string
		admin, wantLoaded bool
	}{
		{name: "catalog_only", first: `{"id":"fake/Alpha"}`},
		{name: "loading", first: `{"id":"fake/Alpha","status":"loading"}`},
		{name: "admin_idle_while_loading", first: `{"id":"fake/Alpha","loaded":false,"loading":true}`, admin: true},
		{name: "loaded_while_loading", first: `{"id":"fake/Alpha","loaded":true,"is_loading":true}`, wantLoaded: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if tc.admin && req.URL.Path == "/v1/models/status" {
					return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
				}
				reads++
				row := tc.first
				if reads > 1 {
					row = fmt.Sprintf(`{"id":"fake/Alpha","loaded":%t}`, tc.wantLoaded)
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(strings.NewReader(`{"models":[` + row + `]}`)),
				}, nil
			})
			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL: "http://127.0.0.1:8000", TotalMemoryBytes: 24 << 30,
				HTTPClient: &http.Client{Transport: transport},
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := b.waitModelLoadedState(t.Context(), "fake/Alpha", tc.wantLoaded, time.Millisecond, time.Second, false, 0, nil); err != nil {
				t.Fatal(err)
			}
			if reads != 2 {
				t.Fatalf("settled after %d status reads, want 2", reads)
			}
		})
	}
}

func TestOMLXConfigValidationAnd24GBServeArgs(t *testing.T) {
	t.Parallel()
	// Reject non-loopback host to prevent interactive prompt hang / exposure.
	badHost := OMLXConfig{Host: "0.0.0.0", Port: 8000}
	if err := badHost.Validate(); err == nil {
		t.Fatal("expected error for non-loopback host 0.0.0.0")
	}

	// 24 GiB Apple Silicon defaults.
	cfg24 := OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BasePath:         "/tmp/linger-state/omlx",
		ModelDir:         "/tmp/linger-models",
		Port:             18080,
		TotalMemoryBytes: 24 << 30,
	}
	args, err := cfg24.ServeArgs()
	if err != nil {
		t.Fatalf("ServeArgs 24GB: %v", err)
	}
	wantPairs := [][2]string{
		{"--host", "127.0.0.1"},
		{"--port", "18080"},
		{"--memory-guard", "safe"},
		{"--memory-guard-gb", "15"},
		{"--max-concurrent-requests", "2"},
		{"--hot-cache-max-size", "1GB"},
		{"--paged-ssd-cache-max-size", "32GB"},
	}
	if len(args) < 2 || args[0] != "serve" || args[1] != "--headless" {
		t.Fatalf("args must start with serve --headless, got %v", args)
	}
	for _, pair := range wantPairs {
		idx := slices.Index(args, pair[0])
		if idx < 0 || idx+1 >= len(args) || args[idx+1] != pair[1] {
			t.Fatalf("missing flag %s %s in args %v", pair[0], pair[1], args)
		}
	}
	if cfg24.EffectiveGracefulShutdownTimeout() != 10*time.Second {
		t.Fatalf("shutdown timeout = %v, want 10s", cfg24.EffectiveGracefulShutdownTimeout())
	}

	// Verify OMLX_BASE_PATH isolation overrides inherited env cleanly.
	baseEnv := map[string]string{
		"PATH":           "/usr/bin",
		"OMLX_BASE_PATH": "/Users/someone/.omlx",
	}
	procEnv := cfg24.ProcessEnv(baseEnv)
	expectedBasePath := filepath.Clean("/tmp/linger-state/omlx")
	if !slices.Contains(procEnv, "OMLX_BASE_PATH="+expectedBasePath) {
		t.Fatalf("isolated OMLX_BASE_PATH missing from %v", procEnv)
	}
	if baseEnv["OMLX_BASE_PATH"] != "/Users/someone/.omlx" {
		t.Fatal("ProcessEnv mutated caller map")
	}

	// Larger hosts scale guard automatically.
	guard64 := AdaptiveOMLXMemoryGuard(64 << 30)
	if guard64.Mode != "balanced" || guard64.MaxConcurrentRequests != 4 {
		t.Fatalf("64GB guard = %+v", guard64)
	}
}

func TestOMLXBackendSnapshotMicroProbeWarmupAndLibraryIntegration(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var recordedRequests []struct {
		Path          string
		CacheStore    string
		MaxTokens     float64
		HasStrataPin  bool
		SystemContent string
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0,"completed_requests":4,"total_generated_tokens":1200}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"cache_efficiency":0.91,"avg_prefill_tps":1180.5,"avg_generation_tps":58.4,"loaded_models":2}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{
				"object": "list",
				"data": [
					{
						"id": "mlx-community/Qwen3.5-9B-oQ4e",
						"owned_by": "Qwen",
						"context_length": 65536,
						"vision": true,
						"quantization": "oQ4e",
						"memory_bytes": 6200000000
					},
					{
						"id": "gpt-oss-20b-MXFP4-Q8",
						"owned_by": "OpenAI",
						"context_length": 131072,
						"quantization": "MXFP4-Q8",
						"memory_bytes": 12800000000
					}
				]
			}`))
		case "/v1/chat/completions":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, hasStrata := body["strata_pin"]
			maxTok, _ := body["max_tokens"].(float64)
			sysContent := ""
			if msgs, ok := body["messages"].([]any); ok && len(msgs) > 0 {
				if first, ok := msgs[0].(map[string]any); ok && first["role"] == "system" {
					sysContent, _ = first["content"].(string)
				}
			}
			mu.Lock()
			recordedRequests = append(recordedRequests, struct {
				Path          string
				CacheStore    string
				MaxTokens     float64
				HasStrataPin  bool
				SystemContent string
			}{
				Path:          r.URL.Path,
				CacheStore:    r.Header.Get(OMLXCacheStoreHeader),
				MaxTokens:     maxTok,
				HasStrataPin:  hasStrata,
				SystemContent: sysContent,
			})
			mu.Unlock()
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          server.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	// Verify MicroProbe sends X-oMLX-Cache-Store: off and max_tokens=1.
	if err := backend.MicroProbe(context.Background(), "mlx-community/Qwen3.5-9B-oQ4e"); err != nil {
		t.Fatalf("MicroProbe: %v", err)
	}
	// Verify WarmupPrefix seeds cache WITHOUT X-oMLX-Cache-Store: off and WITHOUT strata_pin.
	if err := backend.WarmupPrefix(context.Background(), "mlx-community/Qwen3.5-9B-oQ4e", "Static system prompt prefix"); err != nil {
		t.Fatalf("WarmupPrefix: %v", err)
	}

	mu.Lock()
	if len(recordedRequests) != 2 {
		mu.Unlock()
		t.Fatalf("recordedRequests = %d, want 2", len(recordedRequests))
	}
	probeReq := recordedRequests[0]
	warmReq := recordedRequests[1]
	mu.Unlock()

	if probeReq.CacheStore != OMLXCacheStoreOff || probeReq.MaxTokens != 1 || probeReq.HasStrataPin {
		t.Fatalf("unexpected MicroProbe request: %+v", probeReq)
	}
	if warmReq.CacheStore != "" || warmReq.MaxTokens != 1 || warmReq.HasStrataPin || warmReq.SystemContent != "Static system prompt prefix" {
		t.Fatalf("unexpected WarmupPrefix request: %+v", warmReq)
	}

	// Wire OMLXBackend into Library with Tool: nil (completely decoupled from closed-source localmodels kit!).
	stateDir := t.TempDir()
	warmedCh := make(chan PrefixWarmupTarget, 4)
	library := New(Options{
		Tool:           nil,
		StateDirectory: stateDir,
		Backends:       []LocalModelBackend{backend},
		WarmupOMLXPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			warmedCh <- target
			return true, nil
		},
	})
	t.Cleanup(library.Close)

	snap := library.Refresh(context.Background())
	if !snap.Available {
		t.Fatalf("expected Available=true from OMLXBackend without legacy Tool: %+v", snap)
	}
	if len(snap.Models) != 2 {
		t.Fatalf("expected 2 oMLX models, got %d: %+v", len(snap.Models), snap.Models)
	}
	qwenRow := snap.Models[0]
	if qwenRow.Engine != EngineOMLX || qwenRow.EngineDisplayName != "oMLX" {
		t.Fatalf("unexpected oMLX engine metadata: engine=%q display=%q", qwenRow.Engine, qwenRow.EngineDisplayName)
	}
	if !ValidModelID(qwenRow.ID) || strings.Contains(qwenRow.ID, "/") {
		t.Fatalf("expected contract-valid normalized wire model ID, got %q", qwenRow.ID)
	}
	if qwenRow.TokensPerSecond == nil || *qwenRow.TokensPerSecond != 58.4 {
		t.Fatalf("TokensPerSecond = %v, want 58.4", qwenRow.TokensPerSecond)
	}
	if !library.SupportsNativeJSONSchema(qwenRow.PiModel, false) {
		t.Fatalf("SupportsNativeJSONSchema(%q) = false, want true for oMLX", qwenRow.PiModel)
	}

	// Verify Pi models.json was synced cleanly even without legacy Tool.
	modelsJSONPath := filepath.Join(ManagedPiDir(stateDir), "models.json")
	if _, err := os.Stat(modelsJSONPath); err != nil {
		t.Fatalf("expected managed Pi models.json without legacy Tool: %v", err)
	}

	// Verify Act(ActionRefresh) succeeds with pluggable backend and no legacy Tool.
	refusal, answered := library.Act(context.Background(), Action{Name: ActionRefresh}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("Act(Refresh) without Tool = (%+v, %v), want (nil, true)", refusal, answered)
	}

	// Verify OMLX prefix warmup hook fired with PrefixWarmupModeOMLXPrefill.
	select {
	case target := <-warmedCh:
		if target.Engine != EngineOMLX || target.WarmupMode != PrefixWarmupModeOMLXPrefill {
			t.Fatalf("unexpected oMLX warmup target: %+v", target)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for WarmupOMLXPrefix invocation")
	}
}

func TestOMLXBackendCoexistsWithLegacyTool(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"Qwen3.5-9B-oQ4e","context_length":32768}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: server.URL})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	fake := newFakeTool(t)
	llamaRow := model(testModel, "loaded")
	llamaRow["engine"] = "llama.cpp"
	fake.write("status.json", status(llamaRow))

	library := New(Options{
		Tool:             &fake.tool,
		Backends:         []LocalModelBackend{backend},
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: time.Second,
	})
	t.Cleanup(library.Close)

	snap := library.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 2 {
		t.Fatalf("expected merged snapshot with legacy + oMLX models, got available=%v models=%d", snap.Available, len(snap.Models))
	}
	enginesSeen := map[string]bool{}
	for _, m := range snap.Models {
		enginesSeen[m.Engine] = true
	}
	if !enginesSeen["llama.cpp"] || !enginesSeen[EngineOMLX] {
		t.Fatalf("expected both llama.cpp and omlx engines, got %v", enginesSeen)
	}
}

func TestMapStatusPreservesOMLXAndMLXEngines(t *testing.T) {
	t.Parallel()
	omlxRow := model("qwen35-9b:oq4e", "loaded")
	omlxRow["engine"] = "omlx"
	omlxRow["engine_display_name"] = "oMLX"

	mlxRow := model("gemma4-26b:4bit", "idle")
	mlxRow["engine"] = "mlx"
	mlxRow["engine_display_name"] = "MLX"

	raw, err := json.Marshal(status(omlxRow, mlxRow))
	if err != nil {
		t.Fatalf("marshal status: %v", err)
	}
	snap, _, err := mapStatusWithSpecs(raw, time.Now())
	if err != nil {
		t.Fatalf("mapStatusWithSpecs: %v", err)
	}
	if len(snap.Models) != 2 {
		t.Fatalf("expected 2 models, got %d", len(snap.Models))
	}
	if snap.Models[0].Engine != "omlx" || snap.Models[0].EngineDisplayName != "oMLX" {
		t.Fatalf("omlx row sanitized unexpectedly: engine=%q display=%q", snap.Models[0].Engine, snap.Models[0].EngineDisplayName)
	}
	if snap.Models[1].Engine != "mlx" || snap.Models[1].EngineDisplayName != "MLX" {
		t.Fatalf("mlx row sanitized unexpectedly: engine=%q display=%q", snap.Models[1].Engine, snap.Models[1].EngineDisplayName)
	}
}

func TestOMLXSecurityHardening(t *testing.T) {
	t.Parallel()
	badConfigs := []struct {
		name string
		cfg  OMLXConfig
	}{
		{name: "binary traversal", cfg: OMLXConfig{BinaryPath: "../evil/omlx"}},
		{name: "binary leading dash", cfg: OMLXConfig{BinaryPath: "-omlx"}},
		{name: "binary shell metachar", cfg: OMLXConfig{BinaryPath: "omlx;id"}},
		{name: "extra arg host override", cfg: OMLXConfig{ExtraArgs: []string{"--host=0.0.0.0"}}},
		{name: "extra arg short host override", cfg: OMLXConfig{ExtraArgs: []string{"-H", "0.0.0.0"}}},
		{name: "extra arg port override", cfg: OMLXConfig{ExtraArgs: []string{"-p", "9999"}}},
		{name: "extra arg memory guard override", cfg: OMLXConfig{ExtraArgs: []string{"--memory-guard-gb=999"}}},
		{name: "extra arg mcp config", cfg: OMLXConfig{ExtraArgs: []string{"--mcp-config=/tmp/evil.json"}}},
		{name: "extra arg shell metachar", cfg: OMLXConfig{ExtraArgs: []string{"--verbose|cat"}}},
		{name: "extra arg newline", cfg: OMLXConfig{ExtraArgs: []string{"--verbose\n--host"}}},
	}
	for _, tc := range badConfigs {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.cfg.Validate(); err == nil {
				t.Fatalf("OMLXConfig.Validate(%s) = nil, want error", tc.name)
			}
		})
	}

	// Refuse HTTP 307 redirects even when caller supplies custom HTTPClient without CheckRedirect.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:    redirectSrv.URL,
		HTTPClient: &http.Client{Timeout: 2 * time.Second},
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	if backend.Healthy(context.Background()) {
		t.Fatal("expected Healthy to return false on HTTP 307 redirect instead of following")
	}
	if err := backend.MicroProbe(context.Background(), "Qwen3.5-9B-oQ4e"); err == nil {
		t.Fatal("expected MicroProbe to fail on HTTP 307 redirect instead of following")
	}
}

func TestMergeBackendSnapshotsMergesUnifiedPoolAndRespectsWireCaps(t *testing.T) {
	t.Parallel()
	// Base snapshot has an existing unified pool with 0 used bytes and a full
	// 1024-model catalog from a decoupled localmodels release.
	baseModels := make([]wire.LocalModel, 0, maxLocalModelsSnapshotModels)
	for i := 0; i < maxLocalModelsSnapshotModels; i++ {
		baseModels = append(baseModels, wire.LocalModel{
			ID: fmt.Sprintf("catalog-model-%04d:Q4", i), Name: "Catalog", Quant: "Q4",
			Fit: "unified", Pool: "unified", State: "absent",
		})
	}
	base := wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: "2026-12-05T00:00:00Z",
		Pools: []wire.LocalModelPool{{
			ID: "unified", Kind: "unified", TotalBytes: 24 << 30, UsedBytes: 0,
			Holders: []wire.LocalModelPoolHolder{},
		}},
		Models: baseModels,
	}
	omlxModel := wire.LocalModel{
		ID: "mlx-community--Qwen3.5-9B-oQ4e", Name: "Qwen3.5-9B-oQ4e", Quant: "oQ4e",
		Fit: "unified", Pool: "unified", State: "loaded", Engine: EngineOMLX,
		EngineDisplayName: "oMLX", EngineLabel: "oMLX · Apple Silicon Metal",
		MemoryBytes: 6_200_000_000,
		Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18080/v1"},
		PiModel:     "localmodels-lib-omlx-qwen35/mlx-community/Qwen3.5-9B-oQ4e",
	}
	bs := wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: "2026-12-05T00:00:00Z",
		Pools: []wire.LocalModelPool{{
			ID: "unified", Kind: "unified", TotalBytes: 24 << 30, UsedBytes: 6_200_000_000,
			Holders: []wire.LocalModelPoolHolder{{
				Kind: "model", ID: omlxModel.ID, Name: omlxModel.Name, Bytes: 6_200_000_000,
			}},
		}},
		Models: []wire.LocalModel{omlxModel},
	}

	merged, _ := mergeBackendSnapshots(base, nil, []wire.LocalModelsSnapshot{bs}, nil)
	if len(merged.Models) != maxLocalModelsSnapshotModels {
		t.Fatalf("merged models = %d, want contract cap %d", len(merged.Models), maxLocalModelsSnapshotModels)
	}
	if modelState(merged, omlxModel.ID) == nil {
		t.Fatal("loaded oMLX model was dropped instead of evicting an absent catalog row")
	}
	if len(merged.Pools) != 1 || merged.Pools[0].UsedBytes != 6_200_000_000 || len(merged.Pools[0].Holders) != 1 {
		t.Fatalf("unified pool failed to merge oMLX holder accounting: %+v", merged.Pools)
	}
	// Verify caller-owned base pool was not mutated.
	if base.Pools[0].UsedBytes != 0 || len(base.Pools[0].Holders) != 0 {
		t.Fatalf("mergeBackendSnapshots mutated caller base pool: %+v", base.Pools[0])
	}
}

func TestOMLXBackendHandlesDowngradedEmptyEngineAndRejectsOversizedModelsList(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"mlx-community/Qwen3.5-9B-oQ4e","context_length":65536,"memory_bytes":6200000000}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if snap.Host == nil || snap.Host.RamTotalBytes != 24<<30 {
		t.Fatalf("expected Host.RamTotalBytes = 24 GiB, got %+v", snap.Host)
	}
	// Simulate an older Agent Service forward-compat downgrade clearing Engine to "".
	downgraded := snap.Models[0]
	downgraded.Engine = ""
	if !backend.HandlesModel(downgraded) {
		t.Fatalf("HandlesModel returned false for forward-compat downgraded oMLX model: %+v", downgraded)
	}
	if !backend.SupportsNativeJSONSchema(downgraded) {
		t.Fatalf("SupportsNativeJSONSchema returned false for forward-compat downgraded oMLX model")
	}
	// Non-oMLX engine must still be rejected even if endpoint matched.
	llamaModel := downgraded
	llamaModel.Engine = "llama.cpp"
	if backend.HandlesModel(llamaModel) {
		t.Fatal("HandlesModel must not claim llama.cpp models")
	}

	// Oversized /v1/models payload must fail cleanly instead of truncating JSON.
	oversizedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		_, _ = w.Write(make([]byte, maxOMLXModelsBodyBytes+32))
	}))
	defer oversizedSrv.Close()
	oversizedBackend, err := NewOMLXBackend(OMLXConfig{BaseURL: oversizedSrv.URL})
	if err != nil {
		t.Fatalf("NewOMLXBackend oversized: %v", err)
	}
	t.Cleanup(func() { _ = oversizedBackend.Close(context.Background()) })
	if _, _, err := oversizedBackend.Snapshot(context.Background(), time.Now().UTC()); err == nil {
		t.Fatal("expected oversized /v1/models response to return an error")
	}
}

func TestOMLXBackend24GBRedlineAndDecoupledLibraryLifecycle(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	modelsLoaded := map[string]bool{
		"mlx-community/Qwen3.5-9B-oQ4e": true,
		"custom/Big-20B-MLX":            true,
		"custom/Oversized-32B-MLX":      true,
	}
	var unloadedPaths []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/v1/models":
			mu.Lock()
			var entries []map[string]any
			if modelsLoaded["mlx-community/Qwen3.5-9B-oQ4e"] {
				entries = append(entries, map[string]any{
					"id":             "mlx-community/Qwen3.5-9B-oQ4e",
					"context_length": 65536,
					"memory_bytes":   uint64(6) << 30,
				})
			}
			if modelsLoaded["custom/Big-20B-MLX"] {
				entries = append(entries, map[string]any{
					"id":             "custom/Big-20B-MLX",
					"context_length": 65536,
					"memory_bytes":   uint64(13) << 30,
				})
			}
			if modelsLoaded["custom/Oversized-32B-MLX"] {
				entries = append(entries, map[string]any{
					"id":             "custom/Oversized-32B-MLX",
					"context_length": 65536,
					"memory_bytes":   uint64(16) << 30,
				})
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": entries})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/unload"):
			mu.Lock()
			unloadedPaths = append(unloadedPaths, r.URL.RawPath)
			for served := range modelsLoaded {
				if strings.Contains(r.URL.Path, served) || strings.Contains(r.URL.RawPath, strings.ReplaceAll(served, "/", "%2F")) {
					modelsLoaded[served] = false
				}
			}
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"unloaded"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	stateDir := t.TempDir()
	lib := New(Options{
		Tool:           nil,
		StateDirectory: stateDir,
		Backends:       []LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)

	// Cold-start EnsureLoaded hydrates decoupled oMLX backend without legacy Tool.
	expectedQwenPi := localPiProviderID("omlx-"+normalizeOMLXWireModelID("mlx-community/Qwen3.5-9B-oQ4e")) + "/mlx-community/Qwen3.5-9B-oQ4e"
	if err := lib.EnsureLoaded(context.Background(), expectedQwenPi); err != nil {
		t.Fatalf("EnsureLoaded cold decoupled oMLX: %v", err)
	}
	snapPtr := lib.Snapshot()
	if snapPtr == nil || !snapPtr.Available || len(snapPtr.Models) != 3 {
		t.Fatalf("expected 3 hydrated oMLX models, got %+v", snapPtr)
	}

	// Verify 24 GiB 15.5 GiB safe redline concurrency cap, FitsNow, and pressure warnings.
	qwenRow := modelState(*snapPtr, normalizeOMLXWireModelID("mlx-community/Qwen3.5-9B-oQ4e"))
	bigRow := modelState(*snapPtr, normalizeOMLXWireModelID("custom/Big-20B-MLX"))
	overRow := modelState(*snapPtr, normalizeOMLXWireModelID("custom/Oversized-32B-MLX"))
	if qwenRow == nil || qwenRow.Concurrency == nil || *qwenRow.Concurrency != 2 || qwenRow.FitsNow == nil || !*qwenRow.FitsNow || qwenRow.MemoryPressureWarning != nil {
		t.Fatalf("6 GiB model row unexpected: %+v", qwenRow)
	}
	if bigRow == nil || bigRow.Concurrency == nil || *bigRow.Concurrency != 1 || bigRow.FitsNow == nil || !*bigRow.FitsNow || bigRow.MemoryPressureWarning == nil || bigRow.MemoryPressureWarning.Level != "soft" {
		t.Fatalf("13 GiB model row unexpected: %+v", bigRow)
	}
	if overRow == nil || overRow.Concurrency == nil || *overRow.Concurrency != 1 || overRow.FitsNow == nil || *overRow.FitsNow || overRow.MemoryPressureWarning == nil || overRow.MemoryPressureWarning.Level != "high" {
		t.Fatalf("16 GiB model row unexpected: %+v", overRow)
	}

	// Verify EngineForModel works even when cached row.Engine is downgraded to "".
	if got := lib.EngineForModel(qwenRow.PiModel); got != EngineOMLX {
		t.Fatalf("EngineForModel(qwen) = %q, want %q", got, EngineOMLX)
	}
	lib.mu.Lock()
	for i := range lib.current.Models {
		if lib.current.Models[i].ID == qwenRow.ID {
			lib.current.Models[i].Engine = ""
		}
	}
	lib.mu.Unlock()
	if got := lib.EngineForModel(qwenRow.PiModel); got != EngineOMLX {
		t.Fatalf("EngineForModel(downgraded qwen) = %q, want %q", got, EngineOMLX)
	}

	// Verify FastLoadedSpecsForApply works without legacy Tool and preserves oMLX Engine/Family.
	specs, preferred, ok := lib.FastLoadedSpecsForApply(context.Background(), qwenRow.ID)
	if !ok || preferred != qwenRow.PiModel || len(specs) != 3 {
		t.Fatalf("FastLoadedSpecsForApply decoupled = (len=%d, preferred=%q, ok=%v)", len(specs), preferred, ok)
	}
	var qwenSpec *DirectPiModelSpec
	for i := range specs {
		if sameLocalPiModel(specs[i].PiModel, qwenRow.PiModel) {
			qwenSpec = &specs[i]
			break
		}
	}
	if qwenSpec == nil || qwenSpec.Engine != EngineOMLX || qwenSpec.Family != "qwen" {
		t.Fatalf("FastLoadedSpecsForApply qwenSpec = %+v, want engine=omlx family=qwen", qwenSpec)
	}

	// Verify EnsureLoadedByID succeeds for loaded decoupled oMLX model.
	if err := lib.EnsureLoadedByID(context.Background(), qwenRow.ID); err != nil {
		t.Fatalf("EnsureLoadedByID decoupled oMLX: %v", err)
	}

	// Verify Act(ActionUnload) routes to OMLXBackend.UnloadModel without legacy Tool.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: overRow.ID}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("Act(ActionUnload) decoupled oMLX = (%+v, %v), want (nil, true)", refusal, answered)
	}
	if got := lib.EngineForModel(overRow.PiModel); got != "" {
		t.Fatalf("EngineForModel after unload = %q, want empty", got)
	}

	// Verify UnloadAllLoaded unloads remaining oMLX models via backend.
	lib.UnloadAllLoaded(context.Background())
	mu.Lock()
	remaining := 0
	for _, loaded := range modelsLoaded {
		if loaded {
			remaining++
		}
	}
	unloadCount := len(unloadedPaths)
	mu.Unlock()
	if remaining != 0 || unloadCount < 3 {
		t.Fatalf("UnloadAllLoaded left remaining=%d unloadCount=%d", remaining, unloadCount)
	}
}

func TestRuntimeIndexAndWireEnginePreserveOMLXWithoutClobberingToLlamaCpp(t *testing.T) {
	t.Parallel()
	if got := canonicalWireEngine("omlx-server"); got != EngineOMLX {
		t.Fatalf("canonicalWireEngine(omlx-server) = %q, want %q", got, EngineOMLX)
	}
	if got := canonicalWireEngine("omlx-serve"); got != EngineOMLX {
		t.Fatalf("canonicalWireEngine(omlx-serve) = %q, want %q", got, EngineOMLX)
	}

	stateDir := t.TempDir()
	runtimeIndex := `{
  "schema": "localmodels.runtime-index/v1",
  "models": [
    {
      "id": "qwen35-9b:oq4e",
      "state": "loaded",
      "endpoint": {"base_url": "http://127.0.0.1:8000/v1"},
      "pi_spec": {
        "provider": "localmodels-lib-omlx-qwen35-9b",
        "model": "mlx-community/Qwen3.5-9B-oQ4e",
        "pi_model": "localmodels-lib-omlx-qwen35-9b/mlx-community/Qwen3.5-9B-oQ4e",
        "api": "openai-completions",
        "base_url": "http://127.0.0.1:8000/v1",
        "context_tokens": 65536,
        "engine": "omlx"
      }
    },
    {
      "id": "custom-unlabeled:q4",
      "state": "loaded",
      "endpoint": {"base_url": "http://127.0.0.1:8000/v1"},
      "pi_spec": {
        "provider": "localmodels-lib-custom-unlabeled",
        "model": "custom-unlabeled",
        "pi_model": "localmodels-lib-custom-unlabeled/custom-unlabeled",
        "api": "openai-completions",
        "base_url": "http://127.0.0.1:8000/v1",
        "context_tokens": 32768
      }
    }
  ]
}`
	if err := os.WriteFile(filepath.Join(stateDir, runtimeIndexFilename), []byte(runtimeIndex), 0o600); err != nil {
		t.Fatal(err)
	}

	scan := readDiskModelRecords(stateDir)
	if len(scan.records) != 2 {
		t.Fatalf("readDiskModelRecords = %d records, want 2", len(scan.records))
	}
	if scan.records[0].Engine != EngineOMLX {
		t.Fatalf("record[0].Engine = %q, want %q", scan.records[0].Engine, EngineOMLX)
	}
	if scan.records[1].Engine != "" {
		t.Fatalf("record[1].Engine = %q, want empty (must not coerce to llama.cpp)", scan.records[1].Engine)
	}
	spec0, ok := scan.records[0].toDirectPiSpec()
	if !ok || spec0.Engine != EngineOMLX || spec0.Family != "qwen" || len(spec0.Efforts) == 0 {
		t.Fatalf("record[0].toDirectPiSpec() = (%+v, %v), want oMLX profile with Engine/Family/Efforts", spec0, ok)
	}

	// Verify specsFromSnapshot merges parsed specs with missing loaded oMLX rows
	// and propagates Engine/Family.
	snap := wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:            "qwen35-9b:oq4e",
				Name:          "Qwen3.5-9B-oQ4e",
				State:         "loaded",
				Engine:        EngineOMLX,
				Family:        "qwen",
				ContextTokens: 65536,
				PiModel:       "localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B-oQ4e",
				Endpoint:      &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"},
			},
			{
				ID:            "gemma-4-26b:4bit",
				Name:          "Gemma-4-26B-4bit",
				State:         "loaded",
				Engine:        EngineOMLX,
				Family:        "gemma",
				ContextTokens: 32768,
				PiModel:       "localmodels-lib-omlx-gemma4/Gemma-4-26B-4bit",
				Endpoint:      &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"},
			},
		},
	}
	mergedSpecs := specsFromSnapshot(t.TempDir(), snap, []DirectPiModelSpec{
		{
			Provider:      "localmodels-lib-omlx-qwen35-9b",
			Model:         "Qwen3.5-9B-oQ4e",
			PiModel:       "localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B-oQ4e",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:8000/v1",
			ContextTokens: 65536,
		},
	})
	if len(mergedSpecs) != 2 {
		t.Fatalf("specsFromSnapshot = %d specs, want 2: %+v", len(mergedSpecs), mergedSpecs)
	}
	if mergedSpecs[0].Engine != EngineOMLX || mergedSpecs[0].Family != "qwen" {
		t.Fatalf("mergedSpecs[0] = %+v, want Engine=omlx Family=qwen", mergedSpecs[0])
	}
	if mergedSpecs[1].Engine != EngineOMLX || mergedSpecs[1].Family != "gemma" || len(mergedSpecs[1].Efforts) == 0 {
		t.Fatalf("mergedSpecs[1] = %+v, want Engine=omlx Family=gemma with oMLX efforts", mergedSpecs[1])
	}
}
