package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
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

func TestOMLXConfigValidationAnd24GBServeArgs(t *testing.T) {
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
	if !library.SupportsNativeJSONSchema(qwenRow.PiModel) {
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
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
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
